// Host unit tests for the portable runtime core (VM, scheduler, forcing, retain, runtime, protocol).
// Build & run: make -C test/host
#include <cmath>
#include <cstdio>
#include <cstring>
#include <string>
#include <vector>

#include "image_builder.h"
#include "plc/crc.h"
#include "plc/commcfg.h"
#include "plc/exchange.h"
#include "plc/modbus.h"
#include "plc/protocol.h"
#include "plc/runtime.h"
#include "plc/vm.h"
#include "plc/sha256.h"

using namespace plc;

static int g_fail = 0, g_pass = 0;
#define CHECK(c) do { if (c) g_pass++; else { g_fail++; std::printf("  FAIL %s:%d: %s\n", __FILE__, __LINE__, #c); } } while (0)
#define CHECK_EQ(a, b) do { auto _a = (a); auto _b = (b); if (_a == _b) g_pass++; else { g_fail++; \
    std::printf("  FAIL %s:%d: %s == %s (%lld vs %lld)\n", __FILE__, __LINE__, #a, #b, (long long)_a, (long long)_b); } } while (0)

// ------------------------------------------------------------------ fakes
static uint64_t g_now = 1000000;
static uint64_t fakeNow(void*) { return g_now; }
static std::string g_trace;
static void fakeTrace(void*, const char* t) { g_trace += t; g_trace += "\n"; }
static VmEnv env() { VmEnv e; e.nowUs = fakeNow; e.trace = fakeTrace; e.rtcUnix = [](void*) -> int64_t { return 1765000000; }; return e; }

struct FakeHal : IHal {
    uint8_t in[64] = {}, out[64] = {};
    int safeCalls = 0, writes = 0;
    uint64_t ioCostUs = 0;
    uint64_t nowUs() override { return g_now; }
    void readInputs(uint8_t* I) override { std::memcpy(I, in, 64); g_now += ioCostUs; }
    void writeOutputs(const uint8_t* Q) override { std::memcpy(out, Q, 64); writes++; }
    void safeState() override { std::memset(out, 0, 64); safeCalls++; }
};

struct VecReader : ImageReader {
    std::vector<uint8_t>* v;
    explicit VecReader(std::vector<uint8_t>* p) : v(p) {}
    size_t size() const override { return v->size(); }
    bool read(uint32_t off, void* buf, size_t len) override {
        if (off > v->size() || len > v->size() - off) return false;
        std::memcpy(buf, v->data() + off, len);
        return true;
    }
};

struct MemStore : IProgramStore {
    std::vector<uint8_t> stg, act;
    bool hasStg = false, hasAct = false, runFlag = false;
    VecReader rs{&stg}, ra{&act};
    bool stagingBegin(uint32_t size) override { stg.assign(size, 0); hasStg = true; return true; }
    bool stagingWrite(uint32_t off, const uint8_t* d, size_t n) override {
        if (off + n > stg.size()) return false;
        std::memcpy(stg.data() + off, d, n); return true;
    }
    ImageReader* staging() override { return hasStg ? &rs : nullptr; }
    bool promoteStaging() override { if (!hasStg) return false; act = stg; hasAct = true; hasStg = false; return true; }
    ImageReader* active() override { return hasAct ? &ra : nullptr; }
    void eraseActive() override { hasAct = false; act.clear(); }
    void saveRunFlag(bool r) override { runFlag = r; }
    bool loadRunFlag() override { return runFlag; }
    void install(const std::vector<uint8_t>& img) { stagingBegin((uint32_t)img.size()); stagingWrite(0, img.data(), img.size()); }
};

struct MemRetain : IRetainStore {
    std::vector<uint8_t> data; uint32_t hash = 0; bool has = false; int saves = 0;
    bool load(uint32_t h, uint8_t* buf, size_t len) override {
        if (!has || h != hash || len != data.size()) return false;
        std::memcpy(buf, data.data(), len); return true;
    }
    bool save(uint32_t h, const uint8_t* buf, size_t len) override { hash = h; data.assign(buf, buf + len); has = true; saves++; return true; }
    void erase() override { has = false; }
};

struct FakeDevice : IDevice {
    std::vector<uint8_t> archive, archStg;
    bool rebooted = false;
    char ssid[33] = {};
    int64_t rtc = 0;
    const char* firmwareVersion() override { return "0.1.0-test"; }
    const char* deviceName() override { return "StamPLC-TEST"; }
    void mac(uint8_t o[6]) override { for (int i = 0; i < 6; i++) o[i] = (uint8_t)i; }
    uint32_t uptimeMs() override { return (uint32_t)(g_now / 1000); }
    void requestReboot() override { rebooted = true; }
    uint32_t maxArchive() override { return 1024 * 1024; }
    bool archiveBegin(uint32_t s) override { archStg.assign(s, 0); return true; }
    bool archiveWrite(uint32_t o, const uint8_t* d, size_t n) override { std::memcpy(archStg.data() + o, d, n); return true; }
    bool archiveCommit(uint32_t, uint32_t crc) override { if (crc32(archStg.data(), archStg.size()) != crc) return false; archive = archStg; return true; }
    uint32_t archiveSize() override { return (uint32_t)archive.size(); }
    bool archiveRead(uint32_t o, uint8_t* d, size_t n) override { std::memcpy(d, archive.data() + o, n); return true; }
    bool wifiSet(const char* s, const char*) override { std::strncpy(ssid, s, 32); return true; }
    void wifiStatus(uint8_t& st, uint8_t ip[4], int8_t& rssi, char* s, size_t cap) override {
        st = 2; ip[0] = 192; ip[1] = 168; ip[2] = 1; ip[3] = 50; rssi = -60; std::strncpy(s, ssid, cap - 1);
    }
    int64_t rtcGet() override { return rtc; }
    bool rtcSet(int64_t t) override { rtc = t; return true; }
    std::vector<uint8_t> cfg, cfgStg; std::string cfgErr; CommConfig applied;
    bool configBegin(uint32_t s) override { cfgStg.assign(s, 0); return true; }
    bool configWrite(uint32_t o, const uint8_t* d, size_t n) override { std::memcpy(cfgStg.data() + o, d, n); return true; }
    bool configCommit(uint32_t, uint32_t crc) override {
        if (crc32(cfgStg.data(), cfgStg.size()) != crc) return false;
        CommConfig c;
        if (!commParse((const char*)cfgStg.data(), cfgStg.size(), 0, c, cfgErr)) return false;
        applied = c; cfg = cfgStg; return true;
    }
    uint32_t configSize() override { return (uint32_t)cfg.size(); }
    bool configRead(uint32_t o, uint8_t* d, size_t n) override { std::memcpy(d, cfg.data() + o, n); return true; }
    void diag(DiagInfo& d) override { d.freeHeap = 200000; d.pollCount = 2; d.polls[1].err = 7; d.polls[1].lastExc = 0xFF; d.canState = 1; }
    size_t logDrain(char* out, size_t cap) override { const char* m = "hello log"; size_t n = std::strlen(m); if (n > cap) n = cap; std::memcpy(out, m, n); return n; }
    // v1.2
    bool hasKey = false; uint8_t key[32] = {0};
    std::string hist = "[]"; std::vector<uint8_t> ota; bool otaOk = false;
    uint32_t caps() override { return 0x7F; }
    bool authKey(uint8_t k[32]) override { if (hasKey) std::memcpy(k, key, 32); return hasKey; }
    bool setAuthKey(const uint8_t* k) override { hasKey = k != nullptr; if (k) std::memcpy(key, k, 32); return true; }
    bool historyAppend(const char* j, size_t n) override { hist = hist.size() > 2 ? hist.substr(0, hist.size() - 1) + "," + std::string(j, n) + "]" : "[" + std::string(j, n) + "]"; return true; }
    uint32_t historySize() override { return (uint32_t)hist.size(); }
    bool historyRead(uint32_t o, uint8_t* d, size_t n) override { std::memcpy(d, hist.data() + o, n); return true; }
    bool otaBegin(uint32_t) override { ota.clear(); return true; }
    bool otaWrite(uint32_t off, const uint8_t* d, size_t n) override { if (off != ota.size()) return false; ota.insert(ota.end(), d, d + n); return true; }
    bool otaCommit(uint32_t size, uint32_t crc) override { otaOk = ota.size() == size && crc32(ota.data(), ota.size()) == crc; return otaOk; }
};

// ------------------------------------------------------------------ helpers
template <typename T> static T ramRd(Vm& vm, uint16_t a) { T v; std::memcpy(&v, vm.ram() + a, sizeof v); return v; }

static bool loadInto(Vm& vm, const std::vector<uint8_t>& img, const char** err = nullptr) {
    MemReader r(img.data(), img.size());
    const char* e = nullptr;
    if (!vm.stage(r, &e)) { if (err) *err = e; return false; }
    vm.activate();
    return vm.coldInit(r);
}

// blink: TON(IN := NOT Q, PT := 500ms); IF Q THEN %QX0.0 := NOT %QX0.0; count := count + 1
static ImageSpec blinkSpec() {
    Asm a;
    a.ld(0x10, 0x108).op(0x64).st(0x18, 0x100);  // TON.IN := NOT TON.Q
    a.push(0x100).op(0xB1).u8(0x01);            // NFB TON
    a.ld(0x10, 0x108).op(0xA1); size_t j = a.pos(); a.u32(0);
    a.op(0x0C).u16(0x40).u8(0).op(0x64).op(0x0D).u16(0x40).u8(0);
    a.ld(0x13, 0x120).push(1).op(0x40).op(0x71).st(0x19, 0x120);
    a.patch32(j, (uint32_t)a.pos());
    a.halt();
    ImageSpec s;
    s.code = a.c;
    s.init.assign(0x24, 0);
    int32_t pt = 500; std::memcpy(&s.init[4], &pt, 4);  // TON.PT at 0x104
    s.dataSize = 0x40;
    return s;
}

// ------------------------------------------------------------------ tests
static void testCrc() {
    std::printf("crc\n");
    CHECK_EQ(crc32("123456789", 9), 0xCBF43926u);
    CHECK_EQ(crc16_ccitt("123456789", 9), 0x29B1);
}

static void testHeaderValidation() {
    std::printf("header validation\n");
    auto img = buildImage(blinkSpec());
    Vm vm(env());
    const char* err = nullptr;
    CHECK(loadInto(vm, img, &err));
    auto bad = img; bad[200 < bad.size() ? 120 : 100] ^= 0x55;
    MemReader r(bad.data(), bad.size());
    ImageHeader h;
    CHECK(!Vm::parseHeader(r, h, &err));
    CHECK(std::string(err) == "image CRC mismatch");
    auto s = blinkSpec(); s.dataSize = 32 * 1024 + 1;  // > kMaxData
    auto big = buildImage(s);
    MemReader r2(big.data(), big.size());
    CHECK(!Vm::parseHeader(r2, h, &err));
    auto s3 = blinkSpec(); s3.tasks[0].entry = 9999;
    Vm vm3(env());
    CHECK(!loadInto(vm3, buildImage(s3), &err));
}

static void testArithmetic() {
    std::printf("arithmetic & conversions\n");
    Asm a;
    a.push(-7).push(2).op(0x43).st(0x1B, 0x100);          // DIV -> -3
    a.push(-7).push(2).op(0x44).st(0x1B, 0x108);          // MOD -> -1
    a.push(200).push(100).op(0x40).op(0x70).st(0x1B, 0x110);  // SINT overflow 300 -> 44
    a.pushf(2.5).op(0x8E).st(0x1B, 0x118);               // F2I 2.5 -> 3
    a.pushf(-2.5).op(0x8E).st(0x1B, 0x120);              // -> -3
    a.pushf(-2.7).op(0x8F).st(0x1B, 0x128);              // FTRUNC -> -2
    a.push(0x81).push(1).op(0x68).u8(8).st(0x1B, 0x130); // ROL8 0x81,1 -> 0x03
    a.push(1).push(64).op(0x65).st(0x1B, 0x138);         // SHL by 64 -> 0
    a.push(-16).push(2).op(0x67).st(0x1B, 0x140);        // SAR -> -4
    a.pushf(2.0).op(0xB0).u8(0x10).st(0x1C, 0x148);      // SQRT -> REAL
    a.pushf(1e10).op(0x8E).st(0x1B, 0x150);              // big
    a.op(0x06).f32(1.5f).op(0x06).f32(2.0f).op(0x82).st(0x1C, 0x158);  // 3.0f
    a.push(5).push(3).op(0x49).st(0x1B, 0x160);          // MIN 3
    a.push(-1).op(0x75).st(0x1B, 0x168);                 // ZEXT32 -> 0xFFFFFFFF
    a.push(-1).push(1).op(0x58).st(0x1B, 0x170);         // GTU: 0xFFFF... > 1 -> 1
    a.push(42).op(0xB0).u8(0x30);                        // TRACE_I
    a.halt();
    ImageSpec s; s.code = a.c; s.dataSize = 0x100;
    Vm vm(env());
    CHECK(loadInto(vm, buildImage(s)));
    CHECK(vm.runTask(0, UINT64_MAX) == RunResult::Ok);
    CHECK_EQ(ramRd<int64_t>(vm, 0x100), -3);
    CHECK_EQ(ramRd<int64_t>(vm, 0x108), -1);
    CHECK_EQ(ramRd<int64_t>(vm, 0x110), 44);
    CHECK_EQ(ramRd<int64_t>(vm, 0x118), 3);
    CHECK_EQ(ramRd<int64_t>(vm, 0x120), -3);
    CHECK_EQ(ramRd<int64_t>(vm, 0x128), -2);
    CHECK_EQ(ramRd<int64_t>(vm, 0x130), 3);
    CHECK_EQ(ramRd<int64_t>(vm, 0x138), 0);
    CHECK_EQ(ramRd<int64_t>(vm, 0x140), -4);
    CHECK(std::fabs(ramRd<float>(vm, 0x148) - 1.41421356f) < 1e-6);
    CHECK_EQ(ramRd<int64_t>(vm, 0x150), 10000000000LL);
    CHECK(ramRd<float>(vm, 0x158) == 3.0f);
    CHECK_EQ(ramRd<int64_t>(vm, 0x160), 3);
    CHECK_EQ(ramRd<int64_t>(vm, 0x168), 0xFFFFFFFFLL);
    CHECK_EQ(ramRd<int64_t>(vm, 0x170), 1);
    CHECK(g_trace.find("42") != std::string::npos);
}

static void testCallsAndIndex() {
    std::printf("calls, THIS, INDEX\n");
    // FB body at 'fb': THIS+0 (DINT) += THIS+4 (DINT); RET
    Asm a;
    a.op(0xA4); size_t c1 = a.pos(); a.u32(0).u16(0x100);   // CALLFB fb, inst 0x100
    a.op(0xA4); size_t c2 = a.pos(); a.u32(0).u16(0x108);   // CALLFB fb, inst 0x108
    // arr[3] (DINT ARRAY[1..5] at 0x120) := 77
    a.push(0x120).push(3).op(0x0F).u16(4).u32(1).u32(5).push(77).op(0x3A);
    a.halt();
    size_t fb = a.pos();
    a.op(0x25).u16(0).op(0x25).u16(4).op(0x40).op(0x72).op(0x2A).u16(0).op(0xA6);
    a.patch32(c1, (uint32_t)fb); a.patch32(c2, (uint32_t)fb);
    ImageSpec s; s.code = a.c; s.dataSize = 0x80;
    s.init.assign(0x10, 0);
    int32_t v[4] = {10, 5, 100, 1};
    std::memcpy(s.init.data(), v, 16);
    Vm vm(env());
    CHECK(loadInto(vm, buildImage(s)));
    CHECK(vm.runTask(0, UINT64_MAX) == RunResult::Ok);
    CHECK(vm.runTask(0, UINT64_MAX) == RunResult::Ok);
    CHECK_EQ(ramRd<int32_t>(vm, 0x100), 20);
    CHECK_EQ(ramRd<int32_t>(vm, 0x108), 102);
    CHECK_EQ(ramRd<int32_t>(vm, 0x128), 77);
}

static void expectFault(const char* name, Asm a, Fault f, uint16_t dataSize = 0x40) {
    ImageSpec s; s.code = a.c; s.dataSize = dataSize;
    VmEnv e = env(); e.nowUs = [](void*) -> uint64_t { return g_now += 10; };  // clock advances per read
    Vm vm(e);
    CHECK(loadInto(vm, buildImage(s)));
    RunResult r = vm.runTask(0, g_now + 50000);
    bool ok = r == RunResult::Fault && vm.fault() == f;
    if (!ok) std::printf("  fault test %s: got %s\n", name, faultName(vm.fault()));
    CHECK(ok);
}

static void testFaults() {
    std::printf("faults\n");
    { Asm a; a.push(1).push(0).op(0x43).halt(); expectFault("div0", a, Fault::Div0); }
    { Asm a; a.push(0x100).push(9).op(0x0F).u16(1).u32(0).u32(5).halt(); expectFault("bounds", a, Fault::Bounds); }
    { Asm a; a.op(0x40).halt(); expectFault("underflow", a, Fault::StackUnderflow); }
    { Asm a; for (int i = 0; i < 300; i++) a.push(1); a.halt(); expectFault("overflow", a, Fault::StackOverflow); }
    { Asm a; a.op(0xEE); expectFault("badop", a, Fault::BadOpcode); }
    { Asm a; a.ld(0x10, 0x9000).halt(); expectFault("badaddr", a, Fault::BadAddress); }
    { Asm a; a.op(0xA3).u32(0); expectFault("calldepth", a, Fault::CallDepth); }
    { Asm a; a.op(0xB0).u8(0x77); expectFault("badsys", a, Fault::BadSys); }
    { Asm a; a.op(0xA0).u32(0); expectFault("pc-loop", a, Fault::Watchdog); }  // needs time to pass:
}

static void testNativeFbs() {
    std::printf("native FBs\n");
    // generic: call NFB id on instance 0x100 each cycle
    auto mk = [](uint8_t id) { Asm a; a.push(0x100).op(0xB1).u8(id).halt(); ImageSpec s; s.code = a.c; s.dataSize = 0x40; return buildImage(s); };
    // TON
    {
        Vm vm(env()); CHECK(loadInto(vm, mk(1)));
        uint8_t* p = vm.ram() + 0x100; int32_t pt = 100; std::memcpy(p + 4, &pt, 4);
        p[0] = 1; vm.runTask(0, UINT64_MAX); CHECK_EQ(p[8], 0);
        g_now += 99000; vm.runTask(0, UINT64_MAX); CHECK_EQ(p[8], 0); CHECK_EQ(ramRd<int32_t>(vm, 0x10C), 99);
        g_now += 2000; vm.runTask(0, UINT64_MAX); CHECK_EQ(p[8], 1); CHECK_EQ(ramRd<int32_t>(vm, 0x10C), 100);
        p[0] = 0; vm.runTask(0, UINT64_MAX); CHECK_EQ(p[8], 0); CHECK_EQ(ramRd<int32_t>(vm, 0x10C), 0);
    }
    // TOF
    {
        Vm vm(env()); CHECK(loadInto(vm, mk(2)));
        uint8_t* p = vm.ram() + 0x100; int32_t pt = 50; std::memcpy(p + 4, &pt, 4);
        p[0] = 1; vm.runTask(0, UINT64_MAX); CHECK_EQ(p[8], 1);
        p[0] = 0; vm.runTask(0, UINT64_MAX); CHECK_EQ(p[8], 1);
        g_now += 60000; vm.runTask(0, UINT64_MAX); CHECK_EQ(p[8], 0);
    }
    // TP
    {
        Vm vm(env()); CHECK(loadInto(vm, mk(3)));
        uint8_t* p = vm.ram() + 0x100; int32_t pt = 50; std::memcpy(p + 4, &pt, 4);
        p[0] = 1; vm.runTask(0, UINT64_MAX); CHECK_EQ(p[8], 1);
        p[0] = 0; g_now += 10000; vm.runTask(0, UINT64_MAX); CHECK_EQ(p[8], 1);  // pulse continues
        g_now += 50000; vm.runTask(0, UINT64_MAX); CHECK_EQ(p[8], 0);
    }
    // R_TRIG / F_TRIG
    {
        Vm vm(env()); CHECK(loadInto(vm, mk(4)));
        uint8_t* p = vm.ram() + 0x100;
        p[0] = 1; vm.runTask(0, UINT64_MAX); CHECK_EQ(p[1], 1);
        vm.runTask(0, UINT64_MAX); CHECK_EQ(p[1], 0);
        Vm vf(env()); CHECK(loadInto(vf, mk(5)));
        uint8_t* q = vf.ram() + 0x100;
        vf.runTask(0, UINT64_MAX); CHECK_EQ(q[1], 0);   // no pulse on first scan
        q[0] = 1; vf.runTask(0, UINT64_MAX); CHECK_EQ(q[1], 0);
        q[0] = 0; vf.runTask(0, UINT64_MAX); CHECK_EQ(q[1], 1);
    }
    // CTU
    {
        Vm vm(env()); CHECK(loadInto(vm, mk(8)));
        uint8_t* p = vm.ram() + 0x100; int16_t pv = 2; std::memcpy(p + 2, &pv, 2);
        for (int i = 0; i < 2; i++) { p[0] = 1; vm.runTask(0, UINT64_MAX); p[0] = 0; vm.runTask(0, UINT64_MAX); }
        CHECK_EQ(ramRd<int16_t>(vm, 0x106), 2); CHECK_EQ(p[4], 1);
        p[1] = 1; vm.runTask(0, UINT64_MAX); CHECK_EQ(ramRd<int16_t>(vm, 0x106), 0);
    }
    // SR / RS
    {
        Vm vm(env()); CHECK(loadInto(vm, mk(7)));
        uint8_t* p = vm.ram() + 0x100;
        p[0] = 1; p[1] = 1; vm.runTask(0, UINT64_MAX); CHECK_EQ(p[2], 0);  // RS: reset dominant
        Vm v2(env()); CHECK(loadInto(v2, mk(6)));
        uint8_t* q = v2.ram() + 0x100;
        q[0] = 1; q[1] = 1; v2.runTask(0, UINT64_MAX); CHECK_EQ(q[2], 1);  // SR: set dominant
    }
}

struct Rig {
    FakeHal hal; Vm vm{env()}; MemRetain ret; MemStore store;
    Runtime rt{hal, vm, ret, store};
    void runFor(uint64_t us, uint64_t stepUs = 1000) {
        uint64_t end = g_now + us;
        while (g_now < end) { rt.step(); g_now += stepUs; }
    }
};

static void testRuntimeBlink() {
    std::printf("runtime: blink, scheduling, stop\n");
    Rig r;
    r.store.install(buildImage(blinkSpec()));
    ActivateResult res; const char* err = nullptr;
    CHECK(r.rt.activateStaged(Activate::ColdRun, res, &err));
    CHECK(res == ActivateResult::ColdStarted);
    CHECK(r.rt.state() == PlcState::Running);
    r.runFor(2050000);
    int16_t count = ramRd<int16_t>(r.vm, 0x120);
    CHECK(count >= 3 && count <= 4);
    auto st = r.rt.status();
    CHECK(st.tasks[0].cycles >= 200 && st.tasks[0].cycles <= 206);
    r.rt.stop();
    CHECK(r.rt.state() == PlcState::Stopped);
    CHECK_EQ(r.hal.out[0], 0);
    CHECK(r.store.runFlag == false);
}

static void testForcing() {
    std::printf("runtime: forcing\n");
    // copy %IX0.0 to %QX0.1 each scan
    Asm a; a.op(0x0C).u16(0x00).u8(0).op(0x0D).u16(0x40).u8(1).halt();
    ImageSpec s; s.code = a.c; s.dataSize = 8;
    Rig r; r.store.install(buildImage(s));
    ActivateResult res; CHECK(r.rt.activateStaged(Activate::ColdRun, res, nullptr));
    r.runFor(20000);
    CHECK_EQ(r.hal.out[0] & 2, 0);
    CHECK(r.rt.forceSet(0x00, 0x01, 0x01));   // force DI1 on
    r.runFor(20000);
    CHECK_EQ(r.hal.out[0] & 2, 2);
    CHECK(r.rt.forceSet(0x40, 0x02, 0x00));   // force relay 2 off overrides program
    r.runFor(20000);
    CHECK_EQ(r.hal.out[0] & 2, 0);
    r.rt.forceClearAll();
    r.runFor(20000);
    CHECK_EQ(r.hal.out[0] & 2, 0);
    for (int i = 0; i < 64; i++) CHECK(r.rt.forceSet((uint16_t)(0x200 + i), 1, 1));
    CHECK(!r.rt.forceSet(0x300, 1, 1));  // table full
}

static void testOnlineChangeAndRetain() {
    std::printf("runtime: online change, cold start, retain\n");
    // counter at 0x100 (retain DINT) and 0x108 (normal DINT), both ++ each scan
    auto prog = [](int step, uint32_t layout) {
        Asm a;
        a.ld(0x15, 0x100).push(step).op(0x40).op(0x72).st(0x1A, 0x100);
        a.ld(0x15, 0x108).push(step).op(0x40).op(0x72).st(0x1A, 0x108);
        a.halt();
        ImageSpec s; s.code = a.c; s.dataSize = 0x10; s.retainStart = 0x100; s.retainSize = 4; s.layoutHash = layout;
        return buildImage(s);
    };
    Rig r;
    r.store.install(prog(1, 0xAAAA));
    ActivateResult res; CHECK(r.rt.activateStaged(Activate::ColdRun, res, nullptr));
    r.runFor(100000);  // 10 scans
    int32_t c1 = ramRd<int32_t>(r.vm, 0x108);
    CHECK(c1 >= 9 && c1 <= 11);
    // online change, same layout, step 100: data kept
    r.store.install(prog(100, 0xAAAA));
    CHECK(r.rt.activateStaged(Activate::OnlineChange, res, nullptr));
    CHECK(res == ActivateResult::OnlineChanged);
    CHECK(r.rt.state() == PlcState::Running);
    r.runFor(10000);  // 1 scan with new code
    int32_t c2 = ramRd<int32_t>(r.vm, 0x108);
    CHECK(c2 >= c1 + 100 && c2 <= c1 + 202);
    // retain is flushed (stop forces a write)
    r.rt.stop();
    int32_t retained = ramRd<int32_t>(r.vm, 0x100);
    CHECK(r.ret.has);
    // power cycle: new VM/runtime on the same stores; was stopped -> stays stopped, retain restored
    {
        FakeHal hal2; Vm vm2(env()); Runtime rt2(hal2, vm2, r.ret, r.store);
        rt2.boot();
        CHECK(rt2.state() == PlcState::Stopped);
        CHECK_EQ(ramRd<int32_t>(vm2, 0x100), retained);
        CHECK_EQ(ramRd<int32_t>(vm2, 0x108), 0);
        // cold start resets retain too
        CHECK(rt2.start(StartMode::Cold));
        CHECK_EQ(ramRd<int32_t>(vm2, 0x100), 0);
    }
    // autostart after power cycle when it was running
    r.rt.start(StartMode::Warm);
    CHECK(r.store.runFlag);
    {
        FakeHal hal3; Vm vm3(env()); Runtime rt3(hal3, vm3, r.ret, r.store);
        rt3.boot();
        CHECK(rt3.state() == PlcState::Running);
    }
    // layout change with OnlineChange -> cold start, keeps run state
    r.store.install(prog(1, 0xBBBB));
    CHECK(r.rt.activateStaged(Activate::OnlineChange, res, nullptr));
    CHECK(res == ActivateResult::ColdStarted);
    CHECK_EQ(ramRd<int32_t>(r.vm, 0x108), 0);
    CHECK(r.rt.state() == PlcState::Running);
    // bad image keeps the old program
    r.store.install(std::vector<uint8_t>(200, 0x55));
    const char* err = nullptr;
    CHECK(!r.rt.activateStaged(Activate::OnlineChange, res, &err));
    CHECK(r.rt.state() == PlcState::Running);
}

static void testWatchdogAndFault() {
    std::printf("runtime: watchdog -> fault -> outputs off\n");
    Asm a;
    a.op(0x0D).u16(0x40).u8(0);  // would set relay... (stack underflow) - use proper:
    Asm b;
    b.push(1).op(0x0D).u16(0x40).u8(0);         // relay1 on
    b.ld(0x10, 0x100).op(0xA1); size_t j = b.pos(); b.u32(0);
    size_t loop = b.pos(); b.op(0xA0).u32((uint32_t)loop);  // spin forever when flag set
    b.patch32(j, (uint32_t)b.pos());
    b.halt();
    ImageSpec s; s.code = b.c; s.dataSize = 8; s.tasks = {{0, 10, 0, 20}};
    Rig r; r.store.install(buildImage(s));
    ActivateResult res; CHECK(r.rt.activateStaged(Activate::ColdRun, res, nullptr));
    r.runFor(30000);
    CHECK_EQ(r.hal.out[0] & 1, 1);
    uint8_t one = 1; CHECK(r.rt.writeMem(0x100, &one, 1));
    r.hal.ioCostUs = 0;
    // make time advance inside the VM loop: the fake clock only moves via step; emulate by a nowUs hook
    struct Ticker { static uint64_t now(void*) { g_now += 50; return g_now; } };
    VmEnv e = env(); e.nowUs = Ticker::now;
    Vm vm2(e); MemRetain ret2; FakeHal hal2; Runtime rt2(hal2, vm2, ret2, r.store);
    rt2.boot();
    CHECK(rt2.start(StartMode::Cold));
    uint8_t flag = 1; rt2.writeMem(0x100, &flag, 1);
    for (int i = 0; i < 5 && rt2.state() == PlcState::Running; i++) { rt2.step(); g_now += 1000; }
    auto st = rt2.status();
    CHECK(st.state == PlcState::Faulted);
    CHECK(st.fault == Fault::Watchdog);
    CHECK_EQ(hal2.out[0], 0);
    CHECK(!rt2.start(StartMode::Warm));  // must reset fault first
    CHECK(rt2.resetFault());
    CHECK(rt2.state() == PlcState::Stopped);
}

// ------------------------------------------------------------------ protocol
struct Client {
    ProtocolHandler& h; uint8_t seq = 0;
    std::vector<uint8_t> call(uint8_t cmd, const std::vector<uint8_t>& p) {
        uint8_t frame[1100], out[1100];
        size_t n = encodeFrame(++seq, cmd, p.data(), (uint16_t)p.size(), frame);
        FrameDecoder d;
        bool got = false;
        for (size_t i = 0; i < n; i++) got = d.feed(frame[i]);
        if (!got) return {};
        size_t m = h.handleFrame(d, out);
        FrameDecoder d2;
        bool ok = false;
        for (size_t i = 0; i < m; i++) ok = d2.feed(out[i]);
        if (!ok || d2.cmd() != (cmd | 0x80) || d2.seq() != seq) return {};
        return std::vector<uint8_t>(d2.payload(), d2.payload() + d2.len());
    }
};
static void p16(std::vector<uint8_t>& v, uint16_t x) { v.push_back(x & 0xFF); v.push_back(x >> 8); }
static void p32(std::vector<uint8_t>& v, uint32_t x) { p16(v, x & 0xFFFF); p16(v, x >> 16); }

static void testProtocol() {
    std::printf("protocol: framing + download + monitor + force\n");
    // decoder resync + CRC drop
    {
        uint8_t f[16]; size_t n = encodeFrame(7, 0x01, nullptr, 0, f);
        FrameDecoder d; int frames = 0;
        uint8_t junk[] = {0x00, 0xA5, 0x11, 0xA5};
        for (uint8_t b : junk) frames += d.feed(b);
        for (size_t i = 0; i < n; i++) frames += d.feed(f[i]);
        CHECK_EQ(frames, 1);
        f[n - 1] ^= 1;
        for (size_t i = 0; i < n; i++) frames += d.feed(f[i]);
        CHECK_EQ(frames, 1);
        CHECK_EQ(d.crcErrors(), 1u);
    }
    Rig r; FakeDevice dev; ProtocolHandler h(r.rt, r.store, dev); Client c{h};
    auto hello = c.call(0x01, {});
    CHECK(hello.size() > 20 && hello[0] == 0);
    CHECK_EQ(hello[1] | (hello[2] << 8), 1);
    auto st = c.call(0x02, {});
    CHECK(st.size() >= 2 && st[0] == 0 && st[1] == 0);  // NO_PROGRAM
    CHECK_EQ(c.call(0x11, {0})[0], 3);  // START without program -> BAD_STATE

    auto img = buildImage(blinkSpec());
    std::vector<uint8_t> b; b.push_back(0); p32(b, (uint32_t)img.size()); p32(b, crc32(img.data(), img.size()));
    CHECK_EQ(c.call(0x20, b)[0], 0);
    for (size_t off = 0; off < img.size(); off += 100) {
        std::vector<uint8_t> d; p32(d, (uint32_t)off);
        size_t n = std::min<size_t>(100, img.size() - off);
        d.insert(d.end(), img.begin() + off, img.begin() + off + n);
        CHECK_EQ(c.call(0x21, d)[0], 0);
        if (off == 100) CHECK_EQ(c.call(0x21, d)[0], 0);  // duplicate retry is harmless
    }
    auto end = c.call(0x22, {2});
    CHECK(end.size() == 2 && end[0] == 0 && end[1] == 2);
    st = c.call(0x02, {});
    CHECK_EQ(st[1], 2);  // RUNNING
    CHECK(std::memcmp(&st[8], &img[16], 16) == 0);  // project id
    r.runFor(600000);
    // READ_MEM counter
    std::vector<uint8_t> rm; p16(rm, 0x120); p16(rm, 2);
    auto mem = c.call(0x30, rm);
    CHECK(mem.size() == 3 && mem[0] == 0 && (mem[1] | (mem[2] << 8)) >= 1);
    // READ_MULTI: %Q byte + counter
    std::vector<uint8_t> mm{2}; p16(mm, 0x40); mm.push_back(1); p16(mm, 0x120); mm.push_back(2);
    auto multi = c.call(0x32, mm);
    CHECK(multi.size() == 4 && multi[0] == 0);
    // WRITE_MEM
    std::vector<uint8_t> wm; p16(wm, 0x120); wm.push_back(0x34); wm.push_back(0x12);
    CHECK_EQ(c.call(0x31, wm)[0], 0);
    CHECK_EQ(ramRd<int16_t>(r.vm, 0x120), 0x1234);
    // FORCE_SET / LIST / CLEAR
    std::vector<uint8_t> fs{1}; p16(fs, 0x40); fs.push_back(0x08); fs.push_back(0x08);
    CHECK_EQ(c.call(0x38, fs)[0], 0);
    auto fl = c.call(0x3A, {});
    CHECK(fl.size() == 6 && fl[1] == 1 && fl[4] == 0x08);
    r.runFor(20000);
    CHECK_EQ(r.hal.out[0] & 0x08, 0x08);
    CHECK_EQ(c.call(0x39, {0})[0], 0);
    CHECK_EQ(c.call(0x3A, {})[1], 0);
    // bad CRC in DL_BEGIN -> CRC_MISMATCH at end
    std::vector<uint8_t> b2; b2.push_back(0); p32(b2, (uint32_t)img.size()); p32(b2, 0xDEADBEEF);
    c.call(0x20, b2);
    for (size_t off = 0; off < img.size(); off += 500) {
        std::vector<uint8_t> d; p32(d, (uint32_t)off);
        size_t n = std::min<size_t>(500, img.size() - off);
        d.insert(d.end(), img.begin() + off, img.begin() + off + n);
        c.call(0x21, d);
    }
    CHECK_EQ(c.call(0x22, {1})[0], 4);
    CHECK_EQ(c.call(0x02, {})[1], 2);  // still running the old program
    // upload program back
    auto ub = c.call(0x23, {0});
    CHECK(ub.size() == 9 && ub[0] == 0);
    uint32_t usz; std::memcpy(&usz, &ub[1], 4);
    CHECK_EQ(usz, (uint32_t)img.size());
    std::vector<uint8_t> ud; p32(ud, 0); p16(ud, 96);
    auto up = c.call(0x24, ud);
    CHECK(up.size() == 97 && std::memcmp(&up[1], img.data(), 96) == 0);
    // archive round trip
    std::vector<uint8_t> arch(3000); for (size_t i = 0; i < arch.size(); i++) arch[i] = (uint8_t)(i * 7);
    std::vector<uint8_t> ab{1}; p32(ab, (uint32_t)arch.size()); p32(ab, crc32(arch.data(), arch.size()));
    CHECK_EQ(c.call(0x20, ab)[0], 0);
    for (size_t off = 0; off < arch.size(); off += 1000) {
        std::vector<uint8_t> d; p32(d, (uint32_t)off); d.insert(d.end(), arch.begin() + off, arch.begin() + off + 1000);
        CHECK_EQ(c.call(0x21, d)[0], 0);
    }
    CHECK_EQ(c.call(0x22, {0})[0], 0);
    CHECK(dev.archive == arch);
    // settings
    std::vector<uint8_t> ws{4, 'h', 'o', 'm', 'e', 3, 'p', 'w', 'd'};
    CHECK_EQ(c.call(0x40, ws)[0], 0);
    auto wst = c.call(0x41, {});
    CHECK(wst.size() >= 8 && wst[1] == 2 && wst[2] == 192 && wst[7] == 4);
    std::vector<uint8_t> rs; p32(rs, 1765000000); p32(rs, 0);
    CHECK_EQ(c.call(0x49, rs)[0], 0);
    CHECK_EQ(dev.rtc, 1765000000);
    auto log = c.call(0x50, {});
    CHECK(log.size() == 10);
    CHECK_EQ(c.call(0x7E, {})[0], 1);  // UNKNOWN_CMD
    CHECK_EQ(c.call(0x10, {})[0], 0);  // STOP
    CHECK_EQ(c.call(0x02, {})[1], 1);
}


// ------------------------------------------------------------------ comms
struct RamLock : IRamLock {
    uint8_t ram[0x400] = {};
    int locks = 0;
    uint8_t* lockRam(size_t& size) override { locks++; size = sizeof ram; return ram; }
    void unlockRam() override {}
};

static const char* kCfg = R"({
  "version": 1, "build_hash": 0,
  "net": { "dhcp": false, "ip": "192.168.1.50", "mask": "255.255.255.0", "gw": "192.168.1.1", "hostname": "line3-plc" },
  "rs485": { "mode": "modbus_rtu_master", "baud": 19200, "parity": "E", "stop": 1, "unit_id": 5, "timeout_ms": 150 },
  "modbus_tcp": { "server": true, "port": 502, "unit_id": 1 },
  "map": [
    { "table": "coil", "start": 0, "count": 4, "addr": 64, "bit": 0, "type": "BOOL", "access": "rw" },
    { "table": "di", "start": 0, "count": 8, "addr": 0, "bit": 0, "type": "BOOL" },
    { "table": "hr", "start": 0, "count": 2, "addr": 296, "type": "REAL", "access": "rw" },
    { "table": "hr", "start": 2, "count": 1, "addr": 300, "type": "INT", "access": "r" },
    { "table": "hr", "start": 10, "count": 4, "addr": 304, "type": "DINT", "access": "rw", "swap": true },
    { "table": "ir", "start": 0, "count": 2, "addr": 4, "type": "REAL" }
  ],
  "poll": [
    { "via": "rs485", "unit": 2, "fc": 3, "start": 100, "count": 2, "addr": 320, "type": "REAL", "period_ms": 500, "status_addr": 330 },
    { "via": "tcp", "host": "192.168.1.60", "unit": 1, "fc": 16, "start": 0, "count": 1, "addr": 332, "type": "INT", "period_ms": 1000 },
    { "via": "rs485", "unit": 3, "fc": 1, "start": 0, "count": 3, "addr": 340, "bit": 2, "type": "BOOL" }
  ],
  "can": { "enabled": true, "bitrate": 250000,
    "rx": [ { "id": 384, "addr": 352, "len": 8, "status_addr": 360, "timeout_ms": 1000 } ],
    "tx": [ { "id": 512, "addr": 362, "len": 2, "period_ms": 100 } ] }
})";

static void testCommConfig() {
    std::printf("comms: config parsing\n");
    CommConfig c; std::string err;
    CHECK(commParse(kCfg, std::strlen(kCfg), 0x1234, c, err));
    if (!err.empty()) std::printf("  err: %s\n", err.c_str());
    CHECK(!c.dhcp && c.ip[3] == 50 && c.gw[0] == 192);
    CHECK(std::string(c.hostname) == "line3-plc");
    CHECK(c.rsMode == Rs485Mode::RtuMaster && c.baud == 19200 && c.parity == 'E' && c.unitId == 5 && c.timeoutMs == 150);
    CHECK_EQ(c.mapCount, 6u);
    CHECK_EQ(c.pollCount, 3u);
    CHECK(c.poll[1].via == PollVia::Tcp && c.poll[1].host[3] == 60 && c.poll[1].port == 502);
    CHECK_EQ(c.canCount, 2u);
    CHECK(c.canEnabled && c.canBitrate == 250000 && !c.can[0].tx && c.can[1].tx && c.can[0].id == 384);
    // build_hash mismatch: lists ignored, default map kept
    std::string j = kCfg; j.replace(j.find("\"build_hash\": 0"), 15, "\"build_hash\": 99");
    CHECK(commParse(j.data(), j.size(), 0x1234, c, err));
    CHECK(!c.listsActive && c.pollCount == 0 && c.canCount == 0 && c.mapCount == 4);
    // errors
    CHECK(!commParse("{\"version\":1, \"rs485\":{\"mode\":\"x\"}}", 33, 0, c, err));
    CHECK(!commParse("{nope", 5, 0, c, err)); CHECK(err.find("JSON") == 0);
    const char* bad = R"({"version":1,"poll":[{"via":"rs485","fc":3}]})";
    CHECK(!commParse(bad, std::strlen(bad), 0, c, err));  // rs485 not master
    const char* badc = R"({"version":1,"map":[{"table":"hr","start":0,"count":1,"addr":256,"type":"REAL"}]})";
    CHECK(!commParse(badc, std::strlen(badc), 0, c, err));  // REAL needs 2 registers
    // compact map (0.3): 300 entries, writable HR BOOL, REAL with swap
    {
        std::string mc;
        for (int i = 0; i < 300; i++) { if (i) mc += ','; mc += "3:" + std::to_string(1000 + i * 2) + ":2:" + std::to_string(256 + i * 4) + ":-1:REAL:" + (i % 2 ? "3" : "0"); }
        mc += ",3:2000:1:300:-1:BOOL:1,0:5:1:64:2:BOOL:1";
        std::string jc = std::string(R"({"version":1,"build_hash":0,"mapc":")") + mc + "\"}";
        CHECK(commParse(jc.data(), jc.size(), 0, c, err));
        CHECK_EQ(c.mapCount, 302u);
        CHECK(c.map[1].type == MbType::F32 && c.map[1].start == 1002 && c.map[1].addr == 260 && c.map[1].writable && c.map[1].swap);
        CHECK(!c.map[0].writable && !c.map[0].swap);
        CHECK(c.map[300].table == MbTable::Hr && c.map[300].type == MbType::Bool && c.map[300].writable);
        CHECK(c.map[301].table == MbTable::Coil && c.map[301].bit == 2);
        const char* bm = R"({"version":1,"mapc":"3:0:1:256:-1:REAL:0"})";
        CHECK(!commParse(bm, std::strlen(bm), 0, c, err));
        const char* bm2 = R"({"version":1,"mapc":"3:0:2:256"})";
        CHECK(!commParse(bm2, std::strlen(bm2), 0, c, err));
    }
    // defaults
    commDefaults(c);
    CHECK(c.rsMode == Rs485Mode::RtuSlave && c.tcpServer && c.tcpPort == 502 && c.mapCount == 4 && !c.canEnabled);
}

static size_t pdu(std::vector<uint8_t> q, ModbusSlave& s, uint8_t* r) { return s.handle(q.data(), q.size(), r); }

static void testModbusSlave() {
    std::printf("comms: modbus slave\n");
    CommConfig c; std::string err;
    CHECK(commParse(kCfg, std::strlen(kCfg), 0, c, err));
    RamLock m; ModbusSlave s(c, m);
    uint8_t r[260];
    m.ram[0x00] = 0xA5;                       // DI
    m.ram[0x40] = 0x05;                       // relays 1 and 3
    float f = 12.5f; std::memcpy(m.ram + 296, &f, 4);
    int16_t iv = -2; std::memcpy(m.ram + 300, &iv, 2);
    float t = 21.75f; std::memcpy(m.ram + 4, &t, 4);
    // FC1 read coils 0..3
    CHECK_EQ(pdu({1, 0, 0, 0, 4}, s, r), 3u); CHECK(r[1] == 1 && r[2] == 0x05);
    // FC2 read DI
    CHECK_EQ(pdu({2, 0, 0, 0, 8}, s, r), 3u); CHECK_EQ(r[2], 0xA5);
    // FC3 REAL high word first + INT
    CHECK_EQ(pdu({3, 0, 0, 0, 3}, s, r), 8u);
    uint32_t bits; std::memcpy(&bits, &f, 4);
    CHECK_EQ((r[2] << 8 | r[3]), (int)(bits >> 16));
    CHECK_EQ((r[4] << 8 | r[5]), (int)(bits & 0xFFFF));
    CHECK(r[6] == 0xFF && r[7] == 0xFE);
    // FC4 input registers
    CHECK_EQ(pdu({4, 0, 0, 0, 2}, s, r), 6u);
    // gap -> exception 02
    CHECK_EQ(pdu({3, 0, 2, 0, 2}, s, r), 2u); CHECK(r[0] == 0x83 && r[1] == 2);
    // write to read-only -> 02
    CHECK_EQ(pdu({6, 0, 2, 0, 1}, s, r), 2u); CHECK_EQ(r[1], 2);
    // FC5 coil 1 on
    CHECK_EQ(pdu({5, 0, 1, 0xFF, 0}, s, r), 5u); CHECK_EQ(m.ram[0x40], 0x07);
    // FC15 coils 0..3 = 1010b
    CHECK_EQ(pdu({15, 0, 0, 0, 4, 1, 0x0A}, s, r), 5u); CHECK_EQ(m.ram[0x40], 0x0A);
    // FC16 REAL 3.0
    float three = 3.0f; uint32_t tb; std::memcpy(&tb, &three, 4);
    CHECK_EQ(pdu({16, 0, 0, 0, 2, 4, (uint8_t)(tb >> 24), (uint8_t)(tb >> 16), (uint8_t)(tb >> 8), (uint8_t)tb}, s, r), 5u);
    float back; std::memcpy(&back, m.ram + 296, 4); CHECK(back == 3.0f);
    // swapped DINT (low word first): reg10 = low, reg11 = high
    CHECK_EQ(pdu({16, 0, 10, 0, 2, 4, 0x56, 0x78, 0x12, 0x34}, s, r), 5u);
    int32_t dv; std::memcpy(&dv, m.ram + 304, 4); CHECK_EQ(dv, 0x12345678);
    // FC6 single register inside the swapped DINT array (second element low word)
    CHECK_EQ(pdu({6, 0, 12, 0x00, 0x2A}, s, r), 5u);
    std::memcpy(&dv, m.ram + 308, 4); CHECK_EQ(dv, 42);
    // unknown function / bad quantity
    CHECK_EQ(pdu({0x2B, 0, 0, 0, 1}, s, r), 2u); CHECK_EQ(r[1], 1);
    CHECK_EQ(pdu({3, 0, 0, 0, 200}, s, r), 2u); CHECK_EQ(r[1], 3);
    CHECK(s.counters.errors == 4 && s.counters.rx == 13);
    // default map: holding registers on %MW
    CommConfig d; commDefaults(d); ModbusSlave sd(d, m);
    m.ram[0x80] = 0x34; m.ram[0x81] = 0x12;
    CHECK_EQ(pdu({3, 0, 0, 0, 1}, sd, r), 4u); CHECK(r[2] == 0x12 && r[3] == 0x34);
    CHECK_EQ(pdu({6, 0, 63, 0xAB, 0xCD}, sd, r), 5u); CHECK(m.ram[0xFE] == 0xCD && m.ram[0xFF] == 0xAB);
    CHECK_EQ(pdu({6, 0, 64, 0, 1}, sd, r), 2u);
    // framing
    uint8_t fr[16]; uint8_t p5[] = {3, 0, 0, 0, 1};
    size_t n = mb::rtuEncode(1, p5, 5, fr);
    CHECK(n == 8 && fr[6] == 0x84 && fr[7] == 0x0A);  // well-known: 01 03 00 00 00 01 84 0A
    CHECK(mb::rtuValid(fr, n));
    fr[2] ^= 1; CHECK(!mb::rtuValid(fr, n));
}

static void testModbusMaster() {
    std::printf("comms: modbus master\n");
    CommConfig c; std::string err;
    CHECK(commParse(kCfg, std::strlen(kCfg), 0, c, err));
    RamLock m; uint8_t q[260];
    // poll 0: FC3 read 2 regs REAL into 320
    size_t n = mbBuildRequest(c.poll[0], m, q);
    CHECK(n == 5 && q[0] == 3 && q[1] == 0 && q[2] == 100 && q[4] == 2);
    float f = -7.25f; uint32_t b; std::memcpy(&b, &f, 4);
    uint8_t resp[] = {3, 4, (uint8_t)(b >> 24), (uint8_t)(b >> 16), (uint8_t)(b >> 8), (uint8_t)b};
    CHECK_EQ(mbApplyResponse(c.poll[0], resp, sizeof resp, m), 0);
    float got; std::memcpy(&got, m.ram + 320, 4); CHECK(got == -7.25f);
    uint8_t exc[] = {0x83, 2};
    CHECK_EQ(mbApplyResponse(c.poll[0], exc, 2, m), 2);
    mbWriteStatus(c.poll[0], 0xFF, 3, m);
    CHECK(m.ram[330] == 0xFF && m.ram[331] == 3);
    // poll 1: FC16 write INT from 332
    int16_t v = 1234; std::memcpy(m.ram + 332, &v, 2);
    n = mbBuildRequest(c.poll[1], m, q);
    CHECK(n == 8 && q[0] == 16 && q[5] == 2 && q[6] == 0x04 && q[7] == 0xD2);
    uint8_t echo[] = {16, 0, 0, 0, 1};
    CHECK_EQ(mbApplyResponse(c.poll[1], echo, 5, m), 0);
    // poll 2: FC1 3 coils into packed bits starting at 340.2
    uint8_t cr[] = {1, 1, 0x05};
    CHECK_EQ(mbApplyResponse(c.poll[2], cr, 3, m), 0);
    CHECK_EQ(m.ram[340], 0x14);
    uint8_t wrong[] = {1, 2, 0, 0};
    CHECK_EQ(mbApplyResponse(c.poll[2], wrong, 4, m), mb::kFrameError);
}

static void testExchange() {
    std::printf("comms: cycle-boundary exchange\n");
    CommConfig c; commDefaults(c);
    CommExchange x(0x400);
    ModbusSlave s(c, x);
    uint8_t ram[0x400] = {0};
    uint8_t r[260];
    ram[0x40] = 0x01;                       // %QX0.0 on
    x.copyOut(ram, 0x200);                  // snapshot after output write
    CHECK_EQ(pdu({1, 0, 0, 0, 8}, s, r), 3u); CHECK_EQ(r[2], 0x01);
    // coil 2 on via Modbus: snapshot changes, RAM does not (yet)
    CHECK_EQ(pdu({5, 0, 2, 0xFF, 0}, s, r), 5u);
    CHECK_EQ(ram[0x40], 0x01);
    CHECK_EQ(pdu({1, 0, 0, 0, 8}, s, r), 3u); CHECK_EQ(r[2], 0x05);
    // meanwhile the program sets coil 1 in the same byte: copy-in must keep it
    ram[0x40] |= 0x02;
    x.copyIn(ram, 0x200);
    CHECK_EQ(ram[0x40], 0x07);
    // holding register 0 -> %MW0 (0x80), written after copy-in: visible in snapshot after copy-out
    CHECK_EQ(pdu({6, 0, 0, 0x12, 0x34}, s, r), 5u);
    x.copyOut(ram, 0x200);
    CHECK_EQ(pdu({3, 0, 0, 0, 1}, s, r), 4u); CHECK(r[2] == 0x12 && r[3] == 0x34);
    x.copyIn(ram, 0x200);
    CHECK(ram[0x80] == 0x34 && ram[0x81] == 0x12);
    CHECK_EQ(x.overflows(), 0u);
}

static void testProtocolV12() {
    std::printf("protocol v1.2: auth, history, firmware update, failsafe\n");
    // SHA-256 known answers
    uint8_t d[32];
    sha256("abc", 3, d);
    CHECK(d[0] == 0xba && d[1] == 0x78 && d[31] == 0xad);
    hmacSha256(reinterpret_cast<const uint8_t*>("key"), 3, "The quick brown fox jumps over the lazy dog", 43, d);
    CHECK(d[0] == 0xf7 && d[1] == 0xbc && d[31] == 0xd8);
    Rig r; FakeDevice dev; ProtocolHandler h(r.rt, r.store, dev); Client c{h};
    h.openSession(0, true); h.openSession(1, false);
    h.select(1);
    auto hello = c.call(0x01, {});
    CHECK(hello.size() >= 4 && hello[hello.size() - 4] == 0x7F);
    // no password: network session may stop
    CHECK(c.call(0x10, {})[0] == 0);
    // set a password from the trusted USB session
    h.select(0);
    uint8_t k[32]; sha256("secret", 6, k);
    std::vector<uint8_t> ps{32}; ps.insert(ps.end(), k, k + 32);
    CHECK(c.call(0x42, ps)[0] == 0);
    CHECK(c.call(0x10, {})[0] == 0);   // USB stays trusted
    h.select(1);
    CHECK(c.call(0x10, {})[0] == 9);   // network: NOT_AUTHORIZED
    CHECK(c.call(0x30, {0, 0, 4, 0})[0] == 0);  // reads stay open
    auto ch = c.call(0x04, {});
    CHECK(ch.size() == 19 && ch[1] == 1 && ch[2] == 0);
    std::vector<uint8_t> wrong(32, 1);
    CHECK(c.call(0x05, wrong)[0] == 9);
    ch = c.call(0x05, wrong); CHECK(ch[0] == 3);  // nonce used up
    ch = c.call(0x04, {});
    uint8_t msg[25]; std::memcpy(msg, &ch[3], 16); std::memcpy(msg + 16, "SPLC-AUTH", 9);
    uint8_t mac[32]; hmacSha256(k, 32, msg, 25, mac);
    CHECK(c.call(0x05, std::vector<uint8_t>(mac, mac + 32))[0] == 0);
    CHECK(c.call(0x10, {})[0] == 0);
    h.openSession(1, false);           // reconnect: authorization gone
    CHECK(c.call(0x10, {})[0] == 9);
    h.select(0);
    // history (kind 3)
    std::string rec = R"({"version":3,"user":"moo","comment":"tuning"})";
    std::vector<uint8_t> b{3}; p32(b, (uint32_t)rec.size()); p32(b, crc32(rec.data(), rec.size()));
    CHECK(c.call(0x20, b)[0] == 0);
    std::vector<uint8_t> dd; p32(dd, 0); dd.insert(dd.end(), rec.begin(), rec.end());
    CHECK(c.call(0x21, dd)[0] == 0);
    CHECK(c.call(0x22, {0})[0] == 0);
    CHECK(dev.hist == "[" + rec + "]");
    auto ub = c.call(0x23, {3});
    uint32_t hs; std::memcpy(&hs, &ub[1], 4); CHECK_EQ(hs, (uint32_t)dev.hist.size());
    // firmware (kind 4), with a repeated chunk
    std::vector<uint8_t> fw(3000); for (size_t i = 0; i < fw.size(); i++) fw[i] = (uint8_t)(i * 7);
    b = {4}; p32(b, (uint32_t)fw.size()); p32(b, crc32(fw.data(), fw.size()));
    CHECK(c.call(0x20, b)[0] == 0);
    for (uint32_t off = 0; off < fw.size(); off += 1000) {
        std::vector<uint8_t> ch2; p32(ch2, off); ch2.insert(ch2.end(), fw.begin() + off, fw.begin() + off + 1000);
        CHECK(c.call(0x21, ch2)[0] == 0);
        if (off == 1000) CHECK(c.call(0x21, ch2)[0] == 0);  // lost response, resent
    }
    auto e = c.call(0x22, {1});
    CHECK(e[0] == 0 && e[1] == 3 && dev.otaOk && dev.rebooted);
    // fail-safe outputs: relay 2 on, relay 1 holds its last value
    const char* fsj = R"({"version":1,"failsafe":{"q":[{"byte":0,"bit":1,"mode":"on"},{"byte":0,"bit":0,"mode":"hold"}]},"net":{"dhcp":true,"ntp":"pool.ntp.org"},"modbus_tcp":{"server":true,"allow_write":["192.168.1.10"]}})";
    CommConfig cc; std::string err;
    CHECK(commParse(fsj, std::strlen(fsj), 0, cc, err));
    CHECK(cc.fsOn[0] == 2 && cc.fsHold[0] == 1 && std::string(cc.ntp) == "pool.ntp.org" && cc.allowCount == 1 && cc.allow[0][3] == 10);
}

static void testProtocolV11() {
    std::printf("protocol v1.1: DIAG + device config\n");
    Rig r; FakeDevice dev; ProtocolHandler h(r.rt, r.store, dev); Client c{h};
    auto d = c.call(0x03, {});
    CHECK(d.size() == 1 + 4 + 4 + 1 + 2 + 1 + 4 + 1 + 1 + 12 + 1 + 8 + 1 + 12 + 1 + 2 * 9);
    CHECK(d[0] == 0);
    uint32_t heap; std::memcpy(&heap, &d[1], 4); CHECK_EQ(heap, 200000u);
    // download config (kind 2)
    std::vector<uint8_t> js(kCfg, kCfg + std::strlen(kCfg));
    std::vector<uint8_t> b{2}; p32(b, (uint32_t)js.size()); p32(b, crc32(js.data(), js.size()));
    CHECK_EQ(c.call(0x20, b)[0], 0);
    for (size_t off = 0; off < js.size(); off += 1000) {
        std::vector<uint8_t> dd; p32(dd, (uint32_t)off);
        size_t n = std::min<size_t>(1000, js.size() - off);
        dd.insert(dd.end(), js.begin() + off, js.begin() + off + n);
        CHECK_EQ(c.call(0x21, dd)[0], 0);
    }
    CHECK_EQ(c.call(0x22, {0})[0], 0);
    CHECK_EQ(dev.applied.pollCount, 3u);
    auto ub = c.call(0x23, {2});
    uint32_t sz; std::memcpy(&sz, &ub[1], 4); CHECK_EQ(sz, (uint32_t)js.size());
    // invalid config -> BAD_IMAGE
    std::string bad = "{\"version\":2}";
    std::vector<uint8_t> b2{2}; p32(b2, (uint32_t)bad.size()); p32(b2, crc32(bad.data(), bad.size()));
    c.call(0x20, b2);
    std::vector<uint8_t> dd; p32(dd, 0); dd.insert(dd.end(), bad.begin(), bad.end());
    c.call(0x21, dd);
    CHECK_EQ(c.call(0x22, {0})[0], 8);
    CHECK_EQ(dev.applied.pollCount, 3u);  // previous config kept
    // too big
    std::vector<uint8_t> b3{2}; p32(b3, 40000); p32(b3, 0);  // > 32 KiB
    CHECK_EQ(c.call(0x20, b3)[0], 5);
}


// 0.5: code placed by the platform (flash slots on the device) instead of the heap
struct FakeSlots { std::vector<uint8_t> slot[2]; int placed = 0, released = 0; uint64_t stall = 0; };
static FakeSlots g_slots;
static const uint8_t* fakePlace(void*, ImageReader& r, uint32_t off, uint32_t size, const uint8_t* keep, const char** err) {
    int i = (keep && keep == g_slots.slot[0].data()) ? 1 : 0;
    g_slots.slot[i].assign(size, 0);
    if (!r.read(off, g_slots.slot[i].data(), size)) { *err = "read error"; return nullptr; }
    g_slots.placed++;
    g_slots.stall += 5000;  // pretend each flash write stalled the CPU for 5 ms
    return g_slots.slot[i].data();
}
static void testCodeStore() {
    std::printf("code store hook (code in flash slots)\n");
    VmEnv e = env();
    e.codePlace = fakePlace;
    e.codeRelease = [](void*, const uint8_t*) { g_slots.released++; };
    e.stallUs = [](void*) -> uint64_t { return g_slots.stall; };
    Vm vm(e);
    Asm a; a.push(7).st(0x1B, 0x100).halt();
    ImageSpec s; s.code = a.c; s.dataSize = 0x40;
    CHECK(loadInto(vm, buildImage(s)));
    CHECK(vm.program().code == g_slots.slot[0].data());
    CHECK(vm.runTask(0, UINT64_MAX) == RunResult::Ok);
    CHECK_EQ(ramRd<int64_t>(vm, 0x100), 7);
    Asm b; b.push(9).st(0x1B, 0x100).halt();
    ImageSpec s2; s2.code = b.c; s2.dataSize = 0x40;
    auto img2 = buildImage(s2);
    MemReader r2(img2.data(), img2.size());
    const char* err = nullptr;
    CHECK(vm.stage(r2, &err));
    CHECK(vm.stagedHeader().codeSize == b.c.size());
    CHECK(g_slots.slot[0][1] == 7);  // running slot untouched while staging
    vm.activate();
    CHECK(vm.program().code == g_slots.slot[1].data());
    CHECK_EQ(g_slots.released, 1);
    CHECK(vm.runTask(0, UINT64_MAX) == RunResult::Ok);
    CHECK_EQ(ramRd<int64_t>(vm, 0x100), 9);
    CHECK(vm.stallUs() == 10000);
    // full data area: data_size up to kMaxData (32 KiB since 0.5.1)
    Asm c; c.push(5).st(0x1B, 0x80F0).halt();
    ImageSpec s3; s3.code = c.c; s3.dataSize = kMaxData;
    Vm v3(env());
    CHECK(loadInto(v3, buildImage(s3)));
    CHECK(v3.runTask(0, UINT64_MAX) == RunResult::Ok);
    CHECK_EQ(ramRd<int64_t>(v3, 0x80F0), 5);
}

#include "plc/soe.h"
#include "plc/mqtt.h"
static void testSoe() {
    std::printf("SOE ring + Modbus view + SYS SOE_LOG\n");
    Soe soe;
    static int64_t clk = 1765000000000;
    soe.setClock([](void*) -> int64_t { return clk++; }, nullptr);
    soe.scan(0x00, 0x00);          // primes, no events
    CHECK_EQ(soe.lastSeq(), 0u);
    soe.scan(0x05, 0x02);          // DI1, DI3 up, relay 2 on
    CHECK_EQ(soe.lastSeq(), 3u);
    SoeEvent ev[8];
    CHECK_EQ(soe.read(0, ev, 8), 3u);
    CHECK(ev[0].source == soe::kDi && ev[0].value == 1);
    CHECK(ev[1].source == soe::kDi + 2);
    CHECK(ev[2].source == soe::kRelay + 1 && ev[2].value == 1);
    CHECK_EQ(soe.read(2, ev, 8), 1u);
    uint16_t v = 0;
    CHECK(soe.reg(soe::kRegBase + 1, v) && v == 3);
    CHECK(soe.reg(soe::kRegSlots + 8 * 2 + 6, v) && v == soe::kRelay + 1);
    CHECK(soe.reg(soe::kRegSlots + 8 * 0 + 5, v) && v == static_cast<uint16_t>(1765000000000LL));
    CHECK(!soe.reg(0x6FFF, v));
    for (int i = 0; i < 600; i++) soe.log(soe::kUser + 1, static_cast<uint16_t>(i));
    CHECK_EQ(soe.lastSeq(), 603u);
    CHECK_EQ(soe.read(0, ev, 1), 1u);
    CHECK_EQ(ev[0].seq, 603u - 512u + 1u);  // oldest kept
    // Modbus slave serves the block through IR
    CommConfig cfg; commDefaults(cfg);
    struct L : IRamLock { uint8_t ram[0x200] = {}; uint8_t* lockRam(size_t& n) override { n = sizeof ram; return ram; } void unlockRam() override {} } lock;
    ModbusSlave sl(cfg, lock);
    sl.setSoe(&soe);
    uint8_t req[5] = {4, 0x70, 0x00, 0, 2}, resp[260];
    size_t n = sl.handle(req, 5, resp);
    CHECK_EQ(n, 6u);
    CHECK_EQ((resp[2] << 8 | resp[3]) << 16 | (resp[4] << 8 | resp[5]), 603);
    // VM SYS 0x50 -> env.event
    static int got = -1;
    VmEnv e = env();
    e.event = [](void*, uint16_t id, uint16_t val) { got = id * 1000 + val; };
    Vm vm(e);
    Asm a; a.push(7).push(42).op(0xB0).u8(0x50).halt();
    ImageSpec is; is.code = a.c; is.dataSize = 0x40;
    CHECK(loadInto(vm, buildImage(is)));
    CHECK(vm.runTask(0, UINT64_MAX) == RunResult::Ok);
    CHECK_EQ(got, 7042);
}

struct SfMemStore : IByteStore {
    std::vector<uint8_t> b;
    explicit SfMemStore(size_t n) : b(n, 0xFF) {}
    size_t capacity() const override { return b.size(); }
    bool read(uint32_t o, void* p, size_t n) override { if (o + n > b.size()) return false; std::memcpy(p, b.data() + o, n); return true; }
    bool write(uint32_t o, const void* p, size_t n) override { if (o + n > b.size()) return false; std::memcpy(b.data() + o, p, n); return true; }
};
static void testMqtt() {
    std::printf("MQTT codec, config, store-and-forward\n");
    mqtt::ConnectOpts o; o.clientId = "plc1"; o.willTopic = "s/status"; o.willMsg = "offline"; o.user = "u"; o.pass = "p";
    auto c = mqtt::connect(o);
    CHECK_EQ(c[0], 0x10);
    CHECK_EQ(c[9], 0x02 | 0x04 | 0x20 | 0x80 | 0x40);  // flags
    const uint8_t pl[3] = {'1', '2', '3'};
    auto p = mqtt::publish("a/b", pl, 3, 1, true, 0x1234);
    CHECK_EQ(p[0], 0x33);
    CHECK_EQ(p[1], 2 + 3 + 2 + 3);
    mqtt::Reader r;
    std::vector<uint8_t> big = mqtt::publish(std::string(200, 't'), pl, 3, 0, false, 0);
    r.feed(big.data(), 10);
    uint8_t ty, fl; std::vector<uint8_t> body;
    CHECK(!r.next(ty, fl, body));
    r.feed(big.data() + 10, big.size() - 10);
    CHECK(r.next(ty, fl, body) && ty == mqtt::PUBLISH && body.size() == 205u);
    uint8_t ack[4] = {0x40, 2, 0x12, 0x34};
    r.feed(ack, 4);
    CHECK(r.next(ty, fl, body) && ty == mqtt::PUBACK && body[0] == 0x12);
    float f = 21.5f; uint8_t m[4]; std::memcpy(m, &f, 4);
    CHECK(mqtt::valuePayload(MbType::F32, m, -1, 1765000000123LL) == "{\"v\":21.5,\"ts\":1765000000123}");
    uint8_t bits = 0x04;
    CHECK(mqtt::valuePayload(MbType::Bool, &bits, 2, 0) == "{\"v\":true}");
    // config
    const char* js = "{\"version\":1,\"mqtt\":{\"host\":\"10.0.0.5\",\"base_topic\":\"plant/plc1\",\"buffer_kb\":64,"
                     "\"items\":[{\"topic\":\"TT101/PV\",\"addr\":256,\"type\":\"REAL\",\"deadband\":0.1},{\"topic\":\"P101/RUN\",\"addr\":300,\"type\":\"BOOL\",\"bit\":3}]}}";
    CommConfig* cc = new CommConfig; std::string err;
    CHECK(commParse(js, std::strlen(js), 0, *cc, err));
    CHECK(cc->mqtt.enabled && cc->mqtt.itemCount == 2 && cc->mqtt.port == 1883 && cc->mqtt.bufferKb == 64);
    CHECK(std::string(cc->mqtt.items[1].topic) == "P101/RUN" && cc->mqtt.items[1].bit == 3);
    {  // exactly what the IDE 0.5 generates for the demo with two MQTT tags
        const char* ide = "{\"version\":1,\"build_hash\":3652201433,\"net\":{\"dhcp\":true},\"modbus_tcp\":{\"server\":true,\"port\":502,\"unit_id\":1},\"map\":[{\"table\":\"ir\",\"start\":0,\"count\":2,\"addr\":4,\"type\":\"REAL\",\"access\":\"r\"},{\"table\":\"ir\",\"start\":2,\"count\":2,\"addr\":8,\"type\":\"REAL\",\"access\":\"r\"},{\"table\":\"coil\",\"start\":0,\"count\":1,\"addr\":64,\"bit\":0,\"type\":\"BOOL\",\"access\":\"r\"},{\"table\":\"coil\",\"start\":1,\"count\":1,\"addr\":64,\"bit\":1,\"type\":\"BOOL\",\"access\":\"r\"},{\"table\":\"coil\",\"start\":2,\"count\":1,\"addr\":64,\"bit\":2,\"type\":\"BOOL\",\"access\":\"r\"},{\"table\":\"di\",\"start\":1,\"count\":1,\"addr\":256,\"type\":\"BOOL\",\"access\":\"r\"},{\"table\":\"di\",\"start\":0,\"count\":1,\"addr\":257,\"type\":\"BOOL\",\"access\":\"r\"},{\"table\":\"hr\",\"start\":0,\"count\":2,\"addr\":260,\"type\":\"DINT\",\"access\":\"rw\"}],\"can\":{\"enabled\":false},\"mqtt\":{\"enabled\":true,\"host\":\"10.0.0.5\",\"port\":1883,\"user\":\"u\",\"password\":\"p\",\"keepalive_s\":30,\"scan_ms\":500,\"publish_ms\":60000,\"soe\":true,\"retain\":true,\"buffer_kb\":256,\"items\":[{\"topic\":\"Flow\",\"addr\":264,\"type\":\"REAL\",\"deadband\":0.5},{\"topic\":\"Pump\",\"addr\":268,\"type\":\"BOOL\",\"bit\":0}]}}";
        CommConfig* c2 = new CommConfig; std::string e2;
        CHECK(commParse(ide, std::strlen(ide), 3652201433u, *c2, e2));
        CHECK(c2->mqtt.enabled && c2->mqtt.itemCount == 2 && c2->mqtt.items[0].deadband == 0.5f && c2->mqtt.items[1].bit == 0);
        CHECK(std::string(c2->mqtt.user) == "u" && std::string(c2->mqtt.pass) == "p");
        delete c2;
    }
    const char* bad = "{\"version\":1,\"mqtt\":{\"host\":\"x\",\"items\":[{\"topic\":\"a\",\"addr\":1,\"type\":\"BOOL\"}]}}";
    CHECK(!commParse(bad, std::strlen(bad), 0, *cc, err));
    delete cc;
    // store-and-forward
    SfMemStore ms(1024);
    SfQueue q(ms);
    CHECK(q.open());
    for (int i = 0; i < 80; i++) CHECK(q.push("t/" + std::to_string(i), "{\"v\":" + std::to_string(i) + "}", false));
    CHECK(q.dropped() > 0);              // ring of ~1 KiB overflowed, oldest dropped
    uint32_t cnt = q.count();
    std::string t, pay; bool ret;
    CHECK(q.peek(t, pay, ret));
    CHECK(t == "t/" + std::to_string(80 - cnt));
    SfQueue q2(ms);                      // "reboot": queue survives
    CHECK(q2.open());
    CHECK_EQ(q2.count(), cnt);
    uint32_t got = 0; std::string last;
    while (q2.peek(t, pay, ret)) { last = t; q2.pop(); got++; }
    CHECK_EQ(got, cnt);
    CHECK(last == "t/79");
    CHECK_EQ(q2.usedBytes(), 0u);
}

int main() {
    testSoe();
    testMqtt();
    testCodeStore();
    testCrc();
    testHeaderValidation();
    testArithmetic();
    testCallsAndIndex();
    testFaults();
    testNativeFbs();
    testRuntimeBlink();
    testForcing();
    testOnlineChangeAndRetain();
    testWatchdogAndFault();
    testProtocol();
    testCommConfig();
    testModbusSlave();
    testModbusMaster();
    testExchange();
    testProtocolV11();
    testProtocolV12();
    std::printf("\n%d checks passed, %d failed\n", g_pass, g_fail);
    return g_fail ? 1 : 0;
}
