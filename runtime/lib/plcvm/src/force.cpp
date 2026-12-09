#include "plc/force.h"

namespace plc {

bool ForceTable::set(uint16_t addr, uint8_t mask, uint8_t value) {
    for (size_t i = 0; i < count_; i++)
        if (e_[i].addr == addr) {
            if (mask == 0) return clear(addr);
            e_[i].mask = mask; e_[i].value = value;
            return true;
        }
    if (mask == 0) return true;
    if (count_ >= kMax) return false;
    e_[count_++] = ForceEntry{addr, mask, value};
    return true;
}

bool ForceTable::clear(uint16_t addr) {
    for (size_t i = 0; i < count_; i++)
        if (e_[i].addr == addr) {
            e_[i] = e_[--count_];
            return true;
        }
    return false;
}

void ForceTable::apply(uint8_t* ram, size_t ramSize) const {
    for (size_t i = 0; i < count_; i++) {
        const auto& f = e_[i];
        if (f.addr < ramSize) ram[f.addr] = static_cast<uint8_t>((ram[f.addr] & ~f.mask) | (f.value & f.mask));
    }
}

}  // namespace plc
