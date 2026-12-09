#include "plc/runtime.h"
#include <cstring>

namespace plc {

const char* stateName(PlcState s) {
    switch (s) {
        case PlcState::NoProgram: return "NO PROGRAM";
        case PlcState::Stopped: return "STOP";
        case PlcState::Running: return "RUN";
        case PlcState::Faulted: return "FAULT";
    }
    return "?";
}

void Runtime::setState(PlcState s) {
    bool wasRun = state_ == PlcState::Running;
    if (soe_ && s != state_) soe_->log(soe::kState, static_cast<uint16_t>(s));
    state_ = s;
    bool isRun = s == PlcState::Running;
    if (wasRun != isRun) store_.saveRunFlag(isRun);
}

void Runtime::configureTasks() {
    sched_.clear();
    const auto& p = vm_.program();
    for (size_t i = 0; i < p.hdr.taskCount; i++)
        sched_.configure(i, p.tasks[i].intervalMs * 1000u, p.tasks[i].priority, p.tasks[i].watchdogMs * 1000u);
    retain_.configure(p.hdr.layoutHash, p.hdr.retainStart, p.hdr.retainSize);
}

void Runtime::boot() {
    std::lock_guard<std::mutex> lk(mu_);
    hal_.safeState();
    ImageReader* img = store_.active();
    const char* err = nullptr;
    if (!img || !vm_.stage(*img, &err)) { state_ = PlcState::NoProgram; return; }
    vm_.activate();
    configureTasks();
    vm_.coldInit(*img);                                       // initial values
    retain_.restore(retainStore_, vm_.ram(), vm_.ramUsed());  // + RETAIN values from flash
    state_ = PlcState::Stopped;
    if (store_.loadRunFlag()) startLocked(StartMode::Warm);
}

bool Runtime::startLocked(StartMode mode) {
    if (state_ == PlcState::NoProgram || state_ == PlcState::Faulted || !vm_.loaded()) return false;
    if (state_ == PlcState::Running) return true;
    if (mode == StartMode::Cold) {
        // IEC 61131-3 cold restart: every variable, RETAIN included, back to its initial value.
        ImageReader* img = store_.active();
        if (!img || !vm_.coldInit(*img)) return false;
        retain_.poll(retainStore_, vm_.ram(), vm_.ramUsed(), hal_.nowUs(), true);
    }
    vm_.markFirstScan();
    std::memset(vm_.ram() + kAddrQ, 0, kImageSize);
    sched_.reset(hal_.nowUs());
    sched_.resetStats();
    setState(PlcState::Running);
    return true;
}

bool Runtime::start(StartMode mode) {
    std::lock_guard<std::mutex> lk(mu_);
    return startLocked(mode);
}

void Runtime::setFailsafe(const uint8_t on[2], const uint8_t hold[2]) {
    std::lock_guard<std::mutex> lk(mu_);
    for (int i = 0; i < 2; i++) { fsOn_[i] = on[i]; fsHold_[i] = hold[i]; }
    if (state_ != PlcState::Running) writeStoppedOutputs();
}

void Runtime::captureLastOutputs() {
    if (state_ == PlcState::Running) { lastQ_[0] = vm_.ram()[kAddrQ]; lastQ_[1] = vm_.ram()[kAddrQ + 1]; }
}

void Runtime::writeStoppedOutputs() {
    uint8_t* q = vm_.ram() + kAddrQ;
    std::memset(q, 0, kImageSize);
    bool fs = false;
    for (int i = 0; i < 2; i++) {
        q[i] = static_cast<uint8_t>((lastQ_[i] & fsHold_[i]) | (fsOn_[i] & ~fsHold_[i]));
        fs = fs || q[i];
    }
    if (forces_.any() || fs) {  // forced outputs stay forced in STOP, like a real PLC
        forces_.apply(vm_.ram(), kAddrQ + kImageSize);
        hal_.writeOutputs(q);
    } else {
        hal_.safeState();
    }
}

void Runtime::stopLocked() {
    captureLastOutputs();
    if (state_ == PlcState::Running) {
        setState(PlcState::Stopped);
        retain_.poll(retainStore_, vm_.ram(), vm_.ramUsed(), hal_.nowUs(), true);
    }
    pendingOnlineChange_ = false;
    writeStoppedOutputs();
}

void Runtime::stop() {
    std::lock_guard<std::mutex> lk(mu_);
    stopLocked();
}

void Runtime::enterFault(Fault f, uint8_t task, uint32_t pc) {
    fault_ = f; faultTask_ = task; faultPc_ = pc;
    if (soe_) soe_->log(soe::kFault, static_cast<uint16_t>(f));
    captureLastOutputs();
    setState(PlcState::Faulted);
    store_.saveRunFlag(false);
    writeStoppedOutputs();
    retain_.poll(retainStore_, vm_.ram(), vm_.ramUsed(), hal_.nowUs(), true);
}

bool Runtime::resetFault() {
    std::lock_guard<std::mutex> lk(mu_);
    if (state_ != PlcState::Faulted) return false;
    fault_ = Fault::None;
    state_ = PlcState::Stopped;
    return true;
}

uint32_t Runtime::step() {
    std::lock_guard<std::mutex> lk(mu_);
    uint8_t* ram = vm_.ram();
    if (state_ != PlcState::Running) {
        // keep %I fresh for online monitoring while stopped
        hal_.readInputs(ram + kAddrI);
        if (soe_) soe_->scan(ram[kAddrI + io::kDiByte], ram[kAddrQ + io::kRelayByte]);
        if (exchange_) exchange_->copyIn(ram, vm_.ramUsed());
        forces_.apply(ram, kAddrQ);  // I-area forces only
        if (forces_.any()) writeStoppedOutputs();
        if (exchange_) exchange_->copyOut(ram, vm_.ramUsed());
        return 10000;
    }
    uint64_t now = hal_.nowUs();
    if (pendingOnlineChange_) {  // swap code at a cycle boundary, RAM kept
        vm_.activate();
        pendingOnlineChange_ = false;
        configureTasks();
        sched_.reset(now);
    }
    int t = sched_.pickDue(now);
    if (t < 0) return sched_.usUntilNext(now);

    uint64_t start = hal_.nowUs();
    hal_.readInputs(ram + kAddrI);
    if (t == 0 && exchange_) exchange_->copyIn(ram, vm_.ramUsed());
    forces_.apply(ram, vm_.ramUsed());
    uint64_t vmStart = hal_.nowUs();
    uint64_t deadline = start + sched_.watchdogUs(static_cast<size_t>(t));
    const uint64_t stall0 = vm_.stallUs();
    RunResult r = vm_.runTask(static_cast<size_t>(t), deadline);
    uint64_t vmEnd = hal_.nowUs();
    if (r != RunResult::Ok) {
        enterFault(vm_.fault(), static_cast<uint8_t>(t), vm_.faultPc());
        return 10000;
    }
    if (vmEnd > deadline + (vm_.stallUs() - stall0)) {
        enterFault(Fault::Watchdog, static_cast<uint8_t>(t), 0);
        return 10000;
    }
    forces_.apply(ram, vm_.ramUsed());
    hal_.writeOutputs(ram + kAddrQ);
    if (soe_) soe_->scan(ram[kAddrI + io::kDiByte], ram[kAddrQ + io::kRelayByte]);
    if (t == 0 && exchange_) exchange_->copyOut(ram, vm_.ramUsed());
    uint64_t end = hal_.nowUs();
    vm_.setLastCycleUs(static_cast<size_t>(t), static_cast<uint32_t>(end - start));
    (void)vmStart;
    sched_.completed(static_cast<size_t>(t), start, static_cast<uint32_t>(end - start));
    retain_.poll(retainStore_, ram, vm_.ramUsed(), end);
    return 0;
}

bool Runtime::activateStaged(Activate mode, ActivateResult& result, const char** err) {
    // Stage (write the code to its flash slot) without holding the runtime lock, so the running
    // program keeps scanning during a download / online change. Only one activation at a time.
    std::lock_guard<std::mutex> act(activateMu_);
    {
        std::lock_guard<std::mutex> lk(mu_);
        if (pendingOnlineChange_) { if (err) *err = "previous online change still pending"; return false; }
    }
    ImageReader* st = store_.staging();
    if (!st) { if (err) *err = "nothing downloaded"; return false; }
    if (!vm_.stage(*st, err)) return false;
    std::lock_guard<std::mutex> lk(mu_);
    bool hadProgram = vm_.loaded();
    uint32_t oldLayout = hadProgram ? vm_.program().hdr.layoutHash : 0;
    uint16_t oldData = hadProgram ? vm_.program().hdr.dataSize : 0;
    bool wasRunning = state_ == PlcState::Running;

    const ImageHeader nh = vm_.stagedHeader();
    if (!store_.promoteStaging()) { vm_.discardStaged(); if (err) *err = "flash write failed"; return false; }
    ImageReader* img = store_.active();

    bool sameLayout = hadProgram && nh.layoutHash == oldLayout && nh.dataSize == oldData;
    if (mode == Activate::OnlineChange && sameLayout) {
        if (wasRunning) pendingOnlineChange_ = true;  // swapped by step() at the next cycle boundary
        else { vm_.activate(); configureTasks(); }
        fault_ = Fault::None;
        result = ActivateResult::OnlineChanged;
        if (soe_) soe_->log(soe::kDownload, static_cast<uint16_t>(result));
        return true;
    }
    // Full download: stop, load, initialise.
    if (wasRunning) stopLocked();
    vm_.activate();
    configureTasks();
    vm_.coldInit(*img);
    if (mode != Activate::ColdRun) retain_.restore(retainStore_, vm_.ram(), vm_.ramUsed());  // keep RETAIN if layout matches
    else retain_.poll(retainStore_, vm_.ram(), vm_.ramUsed(), hal_.nowUs(), true);
    fault_ = Fault::None;
    state_ = PlcState::Stopped;
    bool run = mode == Activate::ColdRun || (mode == Activate::OnlineChange && wasRunning);
    if (run) {
        startLocked(StartMode::Warm);  // data already initialised above
        result = ActivateResult::ColdStarted;
    } else {
        result = ActivateResult::Stored;
    }
    if (soe_) soe_->log(soe::kDownload, static_cast<uint16_t>(result));
    return true;
}

void Runtime::clearProgram() {
    std::lock_guard<std::mutex> lk(mu_);
    stopLocked();
    vm_.unload();
    store_.eraseActive();
    sched_.clear();
    state_ = PlcState::NoProgram;
}

void Runtime::resetRetain() {
    std::lock_guard<std::mutex> lk(mu_);
    retainStore_.erase();
}

RuntimeStatus Runtime::status() {
    std::lock_guard<std::mutex> lk(mu_);
    RuntimeStatus s{};
    s.state = state_; s.fault = fault_; s.faultTask = faultTask_; s.faultPc = faultPc_;
    if (vm_.loaded()) {
        const auto& h = vm_.program().hdr;
        std::memcpy(s.projectId, h.projectId, 16);
        s.buildHash = h.buildHash; s.layoutHash = h.layoutHash;
        s.taskCount = static_cast<uint8_t>(h.taskCount);
        for (size_t i = 0; i < s.taskCount; i++) {
            const auto& ts = sched_.slot(i).stats;
            s.tasks[i] = TaskStatus{ts.runs, ts.lastUs, ts.maxUs, static_cast<uint16_t>(ts.overruns > 0xFFFF ? 0xFFFF : ts.overruns)};
        }
    }
    s.retainWrites = retain_.writes();
    s.forceCount = forces_.count();
    return s;
}

bool Runtime::readMem(uint16_t addr, uint8_t* out, size_t len) {
    std::lock_guard<std::mutex> lk(mu_);
    if (static_cast<size_t>(addr) + len > vm_.ramUsed()) return false;
    std::memcpy(out, vm_.ram() + addr, len);
    return true;
}

bool Runtime::writeMem(uint16_t addr, const uint8_t* in, size_t len) {
    std::lock_guard<std::mutex> lk(mu_);
    if (static_cast<size_t>(addr) + len > vm_.ramUsed()) return false;
    std::memcpy(vm_.ram() + addr, in, len);
    return true;
}

bool Runtime::forceSet(uint16_t addr, uint8_t mask, uint8_t value) {
    std::lock_guard<std::mutex> lk(mu_);
    if (addr >= kRamSize) return false;
    return forces_.set(addr, mask, value);
}
bool Runtime::forceClear(uint16_t addr) { std::lock_guard<std::mutex> lk(mu_); return forces_.clear(addr); }
void Runtime::forceClearAll() { std::lock_guard<std::mutex> lk(mu_); forces_.clearAll(); if (state_ != PlcState::Running) writeStoppedOutputs(); }
size_t Runtime::forceList(ForceEntry* out, size_t cap) {
    std::lock_guard<std::mutex> lk(mu_);
    size_t n = forces_.count() < cap ? forces_.count() : cap;
    for (size_t i = 0; i < n; i++) out[i] = forces_.at(i);
    return n;
}

}  // namespace plc
