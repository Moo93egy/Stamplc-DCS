#include "plc/exchange.h"

#include <cstring>

namespace plc {

CommExchange::CommExchange(size_t capacity) : shadow_(capacity, 0) {}

uint8_t* CommExchange::lockRam(size_t& size) {
    mu_.lock();
    size = size_;
    return shadow_.data();
}

void CommExchange::unlockRam() { mu_.unlock(); }

void CommExchange::noteWrite(uint32_t addr, uint32_t len, uint8_t mask) {
    for (uint32_t i = 0; i < len; i++) {
        uint32_t a = addr + i;
        if (a >= size_) return;
        uint8_t v = shadow_[a];
        if (n_ && log_[n_ - 1].addr == a) {  // same byte again: merge
            log_[n_ - 1].mask |= mask;
            log_[n_ - 1].val = v;
            continue;
        }
        if (n_ >= kLogSize) { overflows_++; continue; }
        log_[n_++] = W{static_cast<uint16_t>(a), mask, v};
    }
}

void CommExchange::copyIn(uint8_t* ram, size_t size) {
    std::lock_guard<std::mutex> l(mu_);
    for (size_t i = 0; i < n_; i++) {
        const W& w = log_[i];
        if (w.addr < size) ram[w.addr] = static_cast<uint8_t>((ram[w.addr] & ~w.mask) | (w.val & w.mask));
    }
    n_ = 0;
}

void CommExchange::copyOut(const uint8_t* ram, size_t size) {
    std::lock_guard<std::mutex> l(mu_);
    if (size > shadow_.size()) size = shadow_.size();
    std::memcpy(shadow_.data(), ram, size);
    size_ = size;
    // writes that arrived after copyIn stay visible to readers until applied next cycle
    for (size_t i = 0; i < n_; i++) {
        const W& w = log_[i];
        if (w.addr < size) shadow_[w.addr] = static_cast<uint8_t>((shadow_[w.addr] & ~w.mask) | (w.val & w.mask));
    }
}

}  // namespace plc
