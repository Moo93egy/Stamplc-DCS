#pragma once
#include <cstddef>
#include <cstdint>
#include <mutex>
#include "plc/force.h"
#include "plc/image.h"
#include "plc/exchange.h"
#include "plc/modbus.h"
#include "plc/retain.h"
#include "plc/scheduler.h"
#include "plc/soe.h"
#include "plc/vm.h"

namespace plc {

// Board layer (hal_stamplc.cpp on the device, a simulator on the host).
class IHal {
public:
    virtual ~IHal() = default;
    virtual uint64_t nowUs() = 0;
    virtual void readInputs(uint8_t* I) = 0;         // fill the 64-byte %I image
    virtual void writeOutputs(const uint8_t* Q) = 0; // drive hardware from the 64-byte %Q image
    virtual void safeState() = 0;                    // all outputs off
    virtual void idle(uint32_t budgetUs) { (void)budgetUs; }  // slow housekeeping between tasks
};

// Program image storage: a staging slot written by the downloader, and the active program.
class IProgramStore {
public:
    virtual ~IProgramStore() = default;
    virtual bool stagingBegin(uint32_t size) = 0;
    virtual bool stagingWrite(uint32_t off, const uint8_t* data, size_t len) = 0;
    virtual ImageReader* staging() = 0;   // nullptr if none
    virtual bool promoteStaging() = 0;    // staging becomes active (atomic replace)
    virtual ImageReader* active() = 0;    // nullptr if none
    virtual void eraseActive() = 0;
    virtual void saveRunFlag(bool running) = 0;  // autostart after power-up
    virtual bool loadRunFlag() = 0;
};

enum class PlcState : uint8_t { NoProgram = 0, Stopped = 1, Running = 2, Faulted = 3 };
enum class StartMode : uint8_t { Warm = 0, Cold = 1 };
// DL_END activate values (protocol.md 4.4)
enum class Activate : uint8_t { StoreOnly = 0, OnlineChange = 1, ColdRun = 2 };
// DL_END result values
enum class ActivateResult : uint8_t { Stored = 0, OnlineChanged = 1, ColdStarted = 2 };

struct TaskStatus {
    uint32_t cycles, lastUs, maxUs;
    uint16_t overruns;
};

struct RuntimeStatus {
    PlcState state;
    Fault fault;
    uint8_t faultTask;
    uint32_t faultPc;
    uint8_t projectId[16];
    uint32_t buildHash, layoutHash;
    uint8_t taskCount;
    TaskStatus tasks[kMaxTasks];
    uint32_t retainWrites;
    size_t forceCount;
};

class Runtime : public IRamLock {
public:
    Runtime(IHal& hal, Vm& vm, IRetainStore& retain, IProgramStore& store)
        : hal_(hal), vm_(vm), retainStore_(retain), store_(store) {}

    // Load the stored program; restore retain; autostart (warm) if it was running at power-down.
    void boot();
    // Run the PLC once; call in a loop from the PLC thread. Returns suggested sleep in us.
    uint32_t step();

    // ---- commands (thread-safe)
    bool start(StartMode mode);   // false: no program or faulted
    void stop();
    bool resetFault();
    // Validate the staged image and activate it. Returns false (err set) if invalid; the
    // previous program keeps running/stays loaded in that case.
    bool activateStaged(Activate mode, ActivateResult& result, const char** err);
    void clearProgram();
    void resetRetain();

    RuntimeStatus status();
    bool readMem(uint16_t addr, uint8_t* out, size_t len);
    bool writeMem(uint16_t addr, const uint8_t* in, size_t len);
    bool forceSet(uint16_t addr, uint8_t mask, uint8_t value);
    bool forceClear(uint16_t addr);
    void forceClearAll();
    size_t forceList(ForceEntry* out, size_t cap);
    std::mutex& mutex() { return mu_; }
    // IRamLock: exclusive RAM access between two task runs (Modbus, CAN exchange)
    uint8_t* lockRam(size_t& size) override { mu_.lock(); size = vm_.ramUsed(); return vm_.ram(); }
    void unlockRam() override { mu_.unlock(); }
    PlcState state() { std::lock_guard<std::mutex> l(mu_); return state_; }
    // Communication drivers exchange data at the task 0 cycle boundary through this object.
    void setExchange(CommExchange* x) { std::lock_guard<std::mutex> l(mu_); exchange_ = x; }
    // Fail-safe outputs on STOP and FAULT (v1.2): per %Q bit of bytes 0..1, hold the last value
    // (hold bit set) or take the "on" value; default all off.
    void setFailsafe(const uint8_t on[2], const uint8_t hold[2]);
    uint32_t ramUsed() { std::lock_guard<std::mutex> l(mu_); return vm_.ramUsed(); }

private:
    void configureTasks();
    bool startLocked(StartMode mode);
    void stopLocked();
    void enterFault(Fault f, uint8_t task, uint32_t pc);
    void setState(PlcState s);
    void writeStoppedOutputs();
    void captureLastOutputs();
    uint8_t fsOn_[2] = {0, 0}, fsHold_[2] = {0, 0}, lastQ_[2] = {0, 0};

    IHal& hal_;
    Vm& vm_;
    IRetainStore& retainStore_;
    IProgramStore& store_;
    std::mutex mu_;
    Soe* soe_ = nullptr;
public:
    void setSoe(Soe* s) { soe_ = s; }
private:
    std::mutex activateMu_;  // one activation (download / online change) at a time
    ForceTable forces_;
    Scheduler sched_;
    RetainManager retain_;
    PlcState state_ = PlcState::NoProgram;
    Fault fault_ = Fault::None;
    uint8_t faultTask_ = 0;
    uint32_t faultPc_ = 0;
    bool pendingOnlineChange_ = false;
    CommExchange* exchange_ = nullptr;
};

const char* stateName(PlcState s);

}  // namespace plc
