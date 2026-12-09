#pragma once
// Cycle-boundary data exchange between the PLC and the communication drivers (protocol.md 4.9.1).
// Drivers (Modbus RTU/TCP, CAN) work on a snapshot of PLC RAM taken after task 0 wrote its
// outputs; their writes are logged and copied into RAM together with the input image of the next
// task 0 cycle, before forces are applied.
#include <cstddef>
#include <cstdint>
#include <mutex>
#include <vector>
#include "plc/modbus.h"

namespace plc {

class CommExchange : public IRamLock {
public:
    explicit CommExchange(size_t capacity);
    // driver side
    uint8_t* lockRam(size_t& size) override;
    void unlockRam() override;
    void noteWrite(uint32_t addr, uint32_t len, uint8_t mask) override;
    // PLC side, called by Runtime with its own lock held
    void copyIn(uint8_t* ram, size_t size);         // apply pending driver writes
    void copyOut(const uint8_t* ram, size_t size);  // refresh the snapshot
    uint32_t overflows() const { return overflows_; }
    static constexpr size_t kLogSize = 2048;

private:
    struct W { uint16_t addr; uint8_t mask, val; };
    std::mutex mu_;
    std::vector<uint8_t> shadow_;
    size_t size_ = 0;
    W log_[kLogSize];
    size_t n_ = 0;
    uint32_t overflows_ = 0;
};

}  // namespace plc
