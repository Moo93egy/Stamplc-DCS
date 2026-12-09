#pragma once
#include <cstddef>
#include <cstdint>

namespace plc {

// Force table per protocol.md 4.7: entries (addr, mask, value) on the flat VM RAM.
// Applied after the input image is read and again before the output image is written:
//   RAM[addr] = (RAM[addr] & ~mask) | (value & mask)
// Forces survive STOP/START but not reboot.
struct ForceEntry {
    uint16_t addr;
    uint8_t mask;
    uint8_t value;
};

class ForceTable {
public:
    static constexpr size_t kMax = 64;
    bool set(uint16_t addr, uint8_t mask, uint8_t value);  // same addr replaces; false if full
    bool clear(uint16_t addr);
    void clearAll() { count_ = 0; }
    size_t count() const { return count_; }
    const ForceEntry& at(size_t i) const { return e_[i]; }
    void apply(uint8_t* ram, size_t ramSize) const;
    bool any() const { return count_ != 0; }

private:
    ForceEntry e_[kMax] = {};
    size_t count_ = 0;
};

}  // namespace plc
