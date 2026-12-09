#include "plc/soe.h"

namespace plc {

void Soe::log(uint16_t source, uint16_t value) {
    SoeEvent e;
    {
        std::lock_guard<std::mutex> lk(mu_);
        e = SoeEvent{++seq_, clock_ ? clock_(clockCtx_) : 0, source, value};
        ring_[(e.seq - 1) % soe::kSize] = e;
    }
    if (sink_) sink_(sinkCtx_, e);
}

void Soe::scan(uint8_t di, uint8_t relays) {
    relays &= 0x0F;
    if (!primed_) { di_ = di; rl_ = relays; primed_ = true; return; }
    uint8_t d = di ^ di_, r = relays ^ rl_;
    di_ = di; rl_ = relays;
    for (int i = 0; i < 8; i++) if (d & (1 << i)) log(soe::kDi + i, (di >> i) & 1);
    for (int i = 0; i < 4; i++) if (r & (1 << i)) log(soe::kRelay + i, (relays >> i) & 1);
}

uint32_t Soe::lastSeq() const {
    std::lock_guard<std::mutex> lk(mu_);
    return seq_;
}

size_t Soe::read(uint32_t after, SoeEvent* out, size_t n) const {
    std::lock_guard<std::mutex> lk(mu_);
    uint32_t first = seq_ > soe::kSize ? seq_ - soe::kSize + 1 : 1;
    if (after + 1 > first) first = after + 1;
    size_t k = 0;
    for (uint32_t s = first; s <= seq_ && k < n; s++) out[k++] = ring_[(s - 1) % soe::kSize];
    return k;
}

bool Soe::reg(uint16_t a, uint16_t& v) const {
    if (!regInBlock(a)) return false;
    std::lock_guard<std::mutex> lk(mu_);
    if (a < soe::kRegSlots) {
        uint32_t count = seq_ < soe::kSize ? seq_ : soe::kSize;
        switch (a - soe::kRegBase) {
            case 0: v = static_cast<uint16_t>(seq_ >> 16); break;
            case 1: v = static_cast<uint16_t>(seq_); break;
            case 2: v = static_cast<uint16_t>(count); break;
            case 3: v = static_cast<uint16_t>(soe::kSize); break;
            case 4: v = 1; break;  // layout version
            default: v = 0;
        }
        return true;
    }
    uint32_t off = a - soe::kRegSlots;
    const SoeEvent& e = ring_[off / 8];
    uint64_t ms = static_cast<uint64_t>(e.unixMs);
    switch (off % 8) {
        case 0: v = static_cast<uint16_t>(e.seq >> 16); break;
        case 1: v = static_cast<uint16_t>(e.seq); break;
        case 2: v = static_cast<uint16_t>(ms >> 48); break;
        case 3: v = static_cast<uint16_t>(ms >> 32); break;
        case 4: v = static_cast<uint16_t>(ms >> 16); break;
        case 5: v = static_cast<uint16_t>(ms); break;
        case 6: v = e.source; break;
        default: v = e.value; break;
    }
    return true;
}

}  // namespace plc
