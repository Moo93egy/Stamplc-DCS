#pragma once
#include <cstddef>
#include <cstdint>

namespace plc {

// SPLC bytecode v1 VM. Implements /spec/bytecode.md (owned by the IDE).

// 0.5: code runs from memory-mapped flash on the device (no RAM copy), so the code limit is the
// flash slot size. Data addresses are u16, so data_base 0x100 + data_size must stay <= 0x10000.
constexpr uint32_t kMaxCode = 252 * 1024;  // 256 KiB flash slot minus its 4 KiB header
constexpr uint32_t kMaxData = 32 * 1024;  // 0.5.0 had 65280: Vm RAM + Modbus shadow (2 x 64 KiB) left too little heap for USB/Wi-Fi/LCD tasks on the board (no PSRAM)
constexpr uint32_t kMaxRetain = 4 * 1024;
constexpr size_t kRamSize = 0x100 + kMaxData;
constexpr size_t kMaxTasks = 8;
constexpr size_t kEvalStack = 256;
constexpr size_t kCallStack = 32;
constexpr size_t kHeaderSize = 96;

enum class Fault : uint8_t {
    None = 0, Div0 = 1, Bounds = 2, StackOverflow = 3, StackUnderflow = 4,
    BadOpcode = 5, BadAddress = 6, Watchdog = 7, CallDepth = 8, BadSys = 9,
};
const char* faultName(Fault f);

struct TaskDef {
    uint32_t entry;
    uint32_t intervalMs;
    uint8_t priority;
    uint32_t watchdogMs;  // resolved: 0 in image => 2 x interval
};

struct ImageHeader {
    uint16_t version, headerSize;
    uint32_t totalSize, crc32;
    uint8_t projectId[16];
    uint32_t buildHash, layoutHash;
    uint32_t codeOffset, codeSize, initOffset, initSize;
    uint16_t dataBase, dataSize, retainStart, retainSize;
    uint32_t taskOffset;
    uint16_t taskCount;
    uint32_t debugOffset, debugSize, flags;
};

// Random-access source of an image (RAM buffer on host, LittleFS file on the device).
class ImageReader {
public:
    virtual ~ImageReader() = default;
    virtual size_t size() const = 0;
    virtual bool read(uint32_t off, void* buf, size_t len) = 0;
};

class MemReader : public ImageReader {
public:
    MemReader(const uint8_t* p, size_t n) : p_(p), n_(n) {}
    size_t size() const override { return n_; }
    bool read(uint32_t off, void* buf, size_t len) override;
private:
    const uint8_t* p_;
    size_t n_;
};

// Services the VM needs from the platform.
struct VmEnv {
    uint64_t (*nowUs)(void* ctx) = nullptr;
    int64_t (*rtcUnix)(void* ctx) = nullptr;
    void (*trace)(void* ctx, const char* text) = nullptr;
    // Optional code store (device: memory-mapped flash slots). place() copies the code section
    // [off, off+size) of the image somewhere readable and returns a pointer to it; it must not
    // touch the memory of `keep` (the running program). release() frees a placed copy.
    // Without these the code is copied to the heap.
    const uint8_t* (*codePlace)(void* ctx, ImageReader& r, uint32_t off, uint32_t size, const uint8_t* keep, const char** err) = nullptr;
    void (*codeRelease)(void* ctx, const uint8_t* code) = nullptr;
    // Optional: microseconds the CPU was stalled by flash writes (monotonic). The watchdog does not
    // count stalls against a task.
    uint64_t (*stallUs)(void* ctx) = nullptr;
    // Optional: SYS 0x50 SOE_LOG (program event into the sequence-of-events log).
    void (*event)(void* ctx, uint16_t id, uint16_t value) = nullptr;
    void* ctx = nullptr;
};

struct LoadedProgram {
    ImageHeader hdr{};
    TaskDef tasks[kMaxTasks]{};
    const uint8_t* code = nullptr;  // heap or placed by VmEnv::codePlace
};

enum class RunResult : uint8_t { Ok = 0, Fault = 1 };

class Vm {
public:
    explicit Vm(VmEnv env = {}) : env_(env) {}
    ~Vm();
    Vm(const Vm&) = delete;
    Vm& operator=(const Vm&) = delete;

    // Validate header + CRC and parse an image header without loading it.
    static bool parseHeader(ImageReader& r, ImageHeader& h, const char** err);
    // Validate and load code + tasks into a staged slot (allocates code memory).
    bool stage(ImageReader& r, const char** err);
    bool hasStaged() const { return staged_.code != nullptr; }
    const ImageHeader& stagedHeader() const { return staged_.hdr; }
    void discardStaged();
    // Make the staged program active (frees the old code).
    void activate();
    void unload();
    bool loaded() const { return active_.code != nullptr; }
    const LoadedProgram& program() const { return active_; }

    // Cold start: zero %M and data, copy init data from image. Does not touch %I/%Q.
    bool coldInit(ImageReader& activeImage);
    void markFirstScan();  // FIRST_SCAN = 1 for every task's next cycle

    // Run one task body to HALT. deadlineUs: absolute time for the watchdog.
    RunResult runTask(size_t idx, uint64_t deadlineUs);
    Fault fault() const { return fault_; }
    uint32_t faultPc() const { return faultPc_; }
    uint32_t lastCycleUs(size_t idx) const { return idx < kMaxTasks ? cycleUs_[idx] : 0; }
    void setLastCycleUs(size_t idx, uint32_t us) { if (idx < kMaxTasks) cycleUs_[idx] = us; }

    uint8_t* ram() { return ram_; }
    size_t ramUsed() const { return loaded() ? static_cast<size_t>(active_.hdr.dataBase) + active_.hdr.dataSize : kDataBaseOnly; }

private:
    static constexpr size_t kDataBaseOnly = 0x100;
    void freeProgram(LoadedProgram& p);
    bool doSys(uint8_t id);
    bool strSys(uint8_t id);
    bool doNfb(uint8_t id, uint32_t inst);
    uint64_t now() const { return env_.nowUs ? env_.nowUs(env_.ctx) : 0; }
public:
    uint64_t stallUs() const { return env_.stallUs ? env_.stallUs(env_.ctx) : 0; }
private:

    VmEnv env_;
    LoadedProgram active_{}, staged_{};
    uint8_t ram_[kRamSize] = {};
    uint64_t stack_[kEvalStack];
    struct Frame { uint32_t pc; uint16_t self; };
    Frame calls_[kCallStack];
    Fault fault_ = Fault::None;
    uint32_t faultPc_ = 0;
    uint8_t firstScan_ = 0;  // bit per task
    uint32_t cycleUs_[kMaxTasks] = {};
    size_t curTask_ = 0;
    // execution registers (valid during runTask)
    size_t sp_ = 0;
};

}  // namespace plc
