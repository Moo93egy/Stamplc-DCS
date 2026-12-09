#pragma once
// Sequence of events (SOE): a ring of time-stamped events recorded in the controller.
// Sources: DI and relay edges seen at the PLC scan, PLC state changes and faults, power-up, and
// program events (SYS 0x50 SOE_LOG). Served to the operator station as Modbus input registers
// (spec/protocol.md 4.11) and published over MQTT.
#include <cstddef>
#include <cstdint>
#include <mutex>

namespace plc {

struct SoeEvent {
    uint32_t seq;     // 1, 2, ... since power-up (0 = empty slot)
    int64_t unixMs;   // RTC time in ms; 0 if the clock is not set
    uint16_t source;  // see SoeSource
    uint16_t value;
};

namespace soe {
constexpr uint16_t kDi = 0x0001;        // + n (0..7): DI1..DI8, value 0/1
constexpr uint16_t kRelay = 0x0010;     // + n (0..3): relay 1..4, value 0/1
constexpr uint16_t kState = 0x0100;     // value: PlcState
constexpr uint16_t kFault = 0x0101;     // value: Fault code
constexpr uint16_t kPowerUp = 0x0102;   // value 0
constexpr uint16_t kDownload = 0x0103;  // value: ActivateResult
constexpr uint16_t kUser = 0x1000;      // + id (0..0xEFFF) from SOE_LOG
constexpr uint16_t kRegBase = 0x7000;   // Modbus input registers
constexpr uint16_t kRegSlots = 0x7010;  // slot k at kRegSlots + 8k
constexpr size_t kSize = 512;
}  // namespace soe

class Soe {
public:
    void setClock(int64_t (*unixMs)(void*), void* ctx) { clock_ = unixMs; clockCtx_ = ctx; }
    void setSink(void (*fn)(void*, const SoeEvent&), void* ctx) { sink_ = fn; sinkCtx_ = ctx; }
    void log(uint16_t source, uint16_t value);
    // Compare DI byte (%IB0) and relay byte (%QB0) with the previous scan, log edges.
    void scan(uint8_t di, uint8_t relays);
    uint32_t lastSeq() const;
    size_t read(uint32_t after, SoeEvent* out, size_t n) const;  // events with seq > after, oldest first
    // Modbus input register view; false outside the SOE block.
    bool reg(uint16_t a, uint16_t& v) const;
    static bool regInBlock(uint16_t a) { return a >= soe::kRegBase && a < soe::kRegSlots + 8 * soe::kSize; }

private:
    mutable std::mutex mu_;
    SoeEvent ring_[soe::kSize] = {};
    uint32_t seq_ = 0;
    bool primed_ = false;
    uint8_t di_ = 0, rl_ = 0;
    int64_t (*clock_)(void*) = nullptr;
    void* clockCtx_ = nullptr;
    void (*sink_)(void*, const SoeEvent&) = nullptr;
    void* sinkCtx_ = nullptr;
};

}  // namespace plc
