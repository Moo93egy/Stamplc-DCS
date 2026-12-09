#include "plc/modbus.h"

#include <cstring>

namespace plc {
namespace mb {

uint16_t crc(const uint8_t* d, size_t n) {
    uint16_t c = 0xFFFF;
    while (n--) {
        c ^= *d++;
        for (int i = 0; i < 8; i++) c = (c & 1) ? static_cast<uint16_t>((c >> 1) ^ 0xA001) : static_cast<uint16_t>(c >> 1);
    }
    return c;
}

size_t rtuEncode(uint8_t unit, const uint8_t* pdu, size_t len, uint8_t* out) {
    out[0] = unit;
    std::memcpy(out + 1, pdu, len);
    uint16_t c = crc(out, len + 1);
    out[len + 1] = static_cast<uint8_t>(c);
    out[len + 2] = static_cast<uint8_t>(c >> 8);
    return len + 3;
}

bool rtuValid(const uint8_t* f, size_t len) {
    if (len < 4) return false;
    uint16_t c = crc(f, len - 2);
    return f[len - 2] == static_cast<uint8_t>(c) && f[len - 1] == static_cast<uint8_t>(c >> 8);
}

size_t tcpEncode(uint16_t tid, uint8_t unit, const uint8_t* pdu, size_t len, uint8_t* out) {
    out[0] = static_cast<uint8_t>(tid >> 8); out[1] = static_cast<uint8_t>(tid);
    out[2] = 0; out[3] = 0;
    uint16_t l = static_cast<uint16_t>(len + 1);
    out[4] = static_cast<uint8_t>(l >> 8); out[5] = static_cast<uint8_t>(l);
    out[6] = unit;
    std::memcpy(out + 7, pdu, len);
    return len + 7;
}

// PLC RAM is little-endian. Registers: default high word first (word 0 = most significant).
void elemToRegs(MbType t, bool swap, const uint8_t* m, uint16_t* r) {
    switch (t) {
        case MbType::Bool: r[0] = m[0] ? 1 : 0; return;
        case MbType::I8: r[0] = static_cast<uint16_t>(static_cast<int16_t>(static_cast<int8_t>(m[0]))); return;
        case MbType::U8: r[0] = m[0]; return;
        case MbType::I16: case MbType::U16: r[0] = static_cast<uint16_t>(m[0] | (m[1] << 8)); return;
        default: {
            int n = mbTypeRegs(t);
            for (int i = 0; i < n; i++) {
                int lw = n - 1 - i;  // little-endian word index for register i (high first)
                if (swap) lw = i;
                r[i] = static_cast<uint16_t>(m[2 * lw] | (m[2 * lw + 1] << 8));
            }
        }
    }
}

void regsToElem(MbType t, bool swap, const uint16_t* r, uint8_t* m) {
    switch (t) {
        case MbType::Bool: m[0] = r[0] ? 1 : 0; return;
        case MbType::I8: case MbType::U8: m[0] = static_cast<uint8_t>(r[0]); return;
        case MbType::I16: case MbType::U16: m[0] = static_cast<uint8_t>(r[0]); m[1] = static_cast<uint8_t>(r[0] >> 8); return;
        default: {
            int n = mbTypeRegs(t);
            for (int i = 0; i < n; i++) {
                int lw = swap ? i : n - 1 - i;
                m[2 * lw] = static_cast<uint8_t>(r[i]);
                m[2 * lw + 1] = static_cast<uint8_t>(r[i] >> 8);
            }
        }
    }
}
}  // namespace mb

// ---------------------------------------------------------------- slave
const MapEntry* ModbusSlave::find(MbTable t, uint16_t a) const {
    for (size_t i = 0; i < cfg_.mapCount; i++) {
        const MapEntry& e = cfg_.map[i];
        if (e.table == t && a >= e.start && a < e.start + e.span()) return &e;
    }
    return nullptr;
}

static bool bitLoc(const MapEntry& e, uint16_t a, uint32_t& byte, uint8_t& bit, bool& packed) {
    uint32_t idx = a - e.start;
    packed = e.bit >= 0;
    if (packed) { uint32_t pos = e.bit + idx; byte = e.addr + pos / 8; bit = pos % 8; }
    else { byte = e.addr + idx; bit = 0; }
    return true;
}

bool ModbusSlave::getBit(uint8_t* ram, size_t size, MbTable t, uint16_t a, bool& v) const {
    const MapEntry* e = find(t, a);
    if (!e) return false;
    uint32_t byte; uint8_t bit; bool packed;
    bitLoc(*e, a, byte, bit, packed);
    if (byte >= size) return false;
    v = packed ? ((ram[byte] >> bit) & 1) : ram[byte] != 0;
    return true;
}

bool ModbusSlave::setBit(uint8_t* ram, size_t size, uint16_t a, bool v) const {
    const MapEntry* e = find(MbTable::Coil, a);
    if (!e || !e->writable) return false;
    uint32_t byte; uint8_t bit; bool packed;
    bitLoc(*e, a, byte, bit, packed);
    if (byte >= size) return false;
    if (packed) {
        if (v) ram[byte] |= static_cast<uint8_t>(1u << bit); else ram[byte] &= static_cast<uint8_t>(~(1u << bit));
        ram_.noteWrite(byte, 1, static_cast<uint8_t>(1u << bit));
    } else {
        ram[byte] = v ? 1 : 0;
        ram_.noteWrite(byte, 1, 0xFF);
    }
    return true;
}

bool ModbusSlave::getReg(uint8_t* ram, size_t size, MbTable t, uint16_t a, uint16_t& v) const {
    const MapEntry* e = find(t, a);
    if (!e) return t == MbTable::Ir && soe_ ? soe_->reg(a, v) : false;
    uint8_t n = mbTypeRegs(e->type);
    uint32_t off = a - e->start, idx = off / n, w = off % n;
    uint32_t bytes = mbTypeBytes(e->type);
    if (e->type == MbType::Bool && e->bit >= 0) {  // packed bit in a register table
        uint32_t pos = e->bit + idx;
        uint32_t byte = e->addr + pos / 8;
        if (byte >= size) return false;
        v = (ram[byte] >> (pos % 8)) & 1;
        return true;
    }
    uint32_t addr = e->addr + idx * bytes;
    if (addr + bytes > size) return false;
    uint16_t regs[4];
    mb::elemToRegs(e->type, e->swap, ram + addr, regs);
    v = regs[w];
    return true;
}

bool ModbusSlave::setReg(uint8_t* ram, size_t size, uint16_t a, uint16_t v) const {
    const MapEntry* e = find(MbTable::Hr, a);
    if (!e || !e->writable) return false;
    uint8_t n = mbTypeRegs(e->type);
    uint32_t off = a - e->start, idx = off / n, w = off % n;
    uint32_t bytes = mbTypeBytes(e->type);
    if (e->type == MbType::Bool && e->bit >= 0) {
        uint32_t pos = e->bit + idx, byte = e->addr + pos / 8;
        if (byte >= size) return false;
        if (v) ram[byte] |= static_cast<uint8_t>(1u << (pos % 8)); else ram[byte] &= static_cast<uint8_t>(~(1u << (pos % 8)));
        ram_.noteWrite(byte, 1, static_cast<uint8_t>(1u << (pos % 8)));
        return true;
    }
    uint32_t addr = e->addr + idx * bytes;
    if (addr + bytes > size) return false;
    uint16_t regs[4];
    mb::elemToRegs(e->type, e->swap, ram + addr, regs);  // read-modify-write of one word
    regs[w] = v;
    mb::regsToElem(e->type, e->swap, regs, ram + addr);
    ram_.noteWrite(addr, bytes, 0xFF);
    return true;
}

size_t ModbusSlave::handle(const uint8_t* q, size_t len, uint8_t* r) {
    counters.rx++;
    auto ex = [&](uint8_t code) {
        r[0] = static_cast<uint8_t>(q[0] | 0x80);
        r[1] = code;
        counters.errors++;
        counters.lastException = code;
        counters.tx++;
        return static_cast<size_t>(2);
    };
    if (len < 1) return 0;
    uint8_t fc = q[0];
    auto u16 = [&](size_t i) { return static_cast<uint16_t>((q[i] << 8) | q[i + 1]); };
    size_t size = 0;
    size_t out = 0;
    uint8_t exc = 0;
    switch (fc) {
        case 1: case 2: case 3: case 4: case 5: case 6: case 15: case 16: break;
        default: return ex(mb::kIllegalFunction);
    }
    if (len < 5) return ex(mb::kIllegalValue);
    uint16_t a = u16(1), n = u16(3);
    uint8_t* ram = ram_.lockRam(size);
    switch (fc) {
        case 1: case 2: {
            if (n < 1 || n > 2000) { exc = mb::kIllegalValue; break; }
            uint8_t bytes = static_cast<uint8_t>((n + 7) / 8);
            r[0] = fc; r[1] = bytes;
            std::memset(r + 2, 0, bytes);
            for (uint16_t i = 0; i < n && !exc; i++) {
                bool v;
                if (!getBit(ram, size, fc == 1 ? MbTable::Coil : MbTable::Di, static_cast<uint16_t>(a + i), v)) exc = mb::kIllegalAddress;
                else if (v) r[2 + i / 8] |= static_cast<uint8_t>(1u << (i % 8));
            }
            out = 2u + bytes;
            break;
        }
        case 3: case 4: {
            if (n < 1 || n > 125) { exc = mb::kIllegalValue; break; }
            r[0] = fc; r[1] = static_cast<uint8_t>(n * 2);
            for (uint16_t i = 0; i < n && !exc; i++) {
                uint16_t v;
                if (!getReg(ram, size, fc == 3 ? MbTable::Hr : MbTable::Ir, static_cast<uint16_t>(a + i), v)) exc = mb::kIllegalAddress;
                else { r[2 + 2 * i] = static_cast<uint8_t>(v >> 8); r[3 + 2 * i] = static_cast<uint8_t>(v); }
            }
            out = 2u + 2u * n;
            break;
        }
        case 5: {
            if (n != 0xFF00 && n != 0x0000) { exc = mb::kIllegalValue; break; }
            if (!setBit(ram, size, a, n == 0xFF00)) { exc = mb::kIllegalAddress; break; }
            std::memcpy(r, q, 5); out = 5;
            break;
        }
        case 6: {
            if (!setReg(ram, size, a, n)) { exc = mb::kIllegalAddress; break; }
            std::memcpy(r, q, 5); out = 5;
            break;
        }
        case 15: {
            if (len < 6 || n < 1 || n > 1968 || q[5] != (n + 7) / 8 || len < 6u + q[5]) { exc = mb::kIllegalValue; break; }
            for (uint16_t i = 0; i < n; i++) {  // validate the whole range first: all or nothing
                const MapEntry* e = find(MbTable::Coil, static_cast<uint16_t>(a + i));
                if (!e || !e->writable) { exc = mb::kIllegalAddress; break; }
            }
            if (exc) break;
            for (uint16_t i = 0; i < n; i++) setBit(ram, size, static_cast<uint16_t>(a + i), (q[6 + i / 8] >> (i % 8)) & 1);
            std::memcpy(r, q, 5); out = 5;
            break;
        }
        case 16: {
            if (len < 6 || n < 1 || n > 123 || q[5] != n * 2 || len < 6u + q[5]) { exc = mb::kIllegalValue; break; }
            for (uint16_t i = 0; i < n; i++) {
                const MapEntry* e = find(MbTable::Hr, static_cast<uint16_t>(a + i));
                if (!e || !e->writable) { exc = mb::kIllegalAddress; break; }
            }
            if (exc) break;
            for (uint16_t i = 0; i < n; i++) setReg(ram, size, static_cast<uint16_t>(a + i), u16(6 + 2 * i));
            std::memcpy(r, q, 5); out = 5;
            break;
        }
    }
    ram_.unlockRam();
    if (exc) return ex(exc);
    counters.tx++;
    return out;
}

// ---------------------------------------------------------------- master
static bool readBit(const PollEntry& p, const uint8_t* ram, size_t size, uint16_t i) {
    if (p.bit >= 0) {
        uint32_t pos = p.bit + i, byte = p.addr + pos / 8;
        return byte < size && ((ram[byte] >> (pos % 8)) & 1);
    }
    return p.addr + i < size && ram[p.addr + i] != 0;
}

static void writeBit(const PollEntry& p, IRamLock& lock, uint8_t* ram, size_t size, uint16_t i, bool v) {
    if (p.bit >= 0) {
        uint32_t pos = p.bit + i, byte = p.addr + pos / 8;
        if (byte >= size) return;
        if (v) ram[byte] |= static_cast<uint8_t>(1u << (pos % 8)); else ram[byte] &= static_cast<uint8_t>(~(1u << (pos % 8)));
        lock.noteWrite(byte, 1, static_cast<uint8_t>(1u << (pos % 8)));
    } else if (p.addr + i < size) {
        ram[p.addr + i] = v ? 1 : 0;
        lock.noteWrite(p.addr + i, 1, 0xFF);
    }
}

static void readElemRegs(const PollEntry& p, const uint8_t* ram, size_t size, uint16_t* regs, uint16_t& nregs) {
    uint8_t n = mbTypeRegs(p.type), bytes = mbTypeBytes(p.type);
    nregs = 0;
    if (p.type == MbType::Bool && p.bit >= 0) {  // packed bits, one per register
        for (uint16_t i = 0; i < p.count; i++) regs[nregs++] = readBit(p, ram, size, i) ? 1 : 0;
        return;
    }
    uint16_t elems = static_cast<uint16_t>((p.count + n - 1) / n);
    for (uint16_t i = 0; i < elems; i++) {
        uint32_t addr = p.addr + static_cast<uint32_t>(i) * bytes;
        uint16_t tmp[4] = {0, 0, 0, 0};
        if (addr + bytes <= size) mb::elemToRegs(p.type, p.swap, ram + addr, tmp);
        for (int k = 0; k < n; k++) regs[nregs++] = tmp[k];
    }
}

size_t mbBuildRequest(const PollEntry& p, IRamLock& lock, uint8_t* q) {
    uint16_t qty = p.count;
    q[0] = p.fc;
    q[1] = static_cast<uint8_t>(p.start >> 8); q[2] = static_cast<uint8_t>(p.start);
    if (p.fc <= 4) { q[3] = static_cast<uint8_t>(qty >> 8); q[4] = static_cast<uint8_t>(qty); return 5; }
    size_t size;
    uint8_t* ram = lock.lockRam(size);
    size_t n = 0;
    if (p.fc == 5) {
        bool v = readBit(p, ram, size, 0);
        q[3] = v ? 0xFF : 0x00; q[4] = 0; n = 5;
    } else if (p.fc == 6) {
        uint16_t regs[4]; uint16_t nr;
        readElemRegs(p, ram, size, regs, nr);
        q[3] = static_cast<uint8_t>(regs[0] >> 8); q[4] = static_cast<uint8_t>(regs[0]); n = 5;
    } else if (p.fc == 15) {
        uint8_t bytes = static_cast<uint8_t>((qty + 7) / 8);
        q[3] = static_cast<uint8_t>(qty >> 8); q[4] = static_cast<uint8_t>(qty); q[5] = bytes;
        std::memset(q + 6, 0, bytes);
        for (uint16_t i = 0; i < qty; i++) if (readBit(p, ram, size, i)) q[6 + i / 8] |= static_cast<uint8_t>(1u << (i % 8));
        n = 6u + bytes;
    } else {  // 16
        uint16_t regs[123]; uint16_t nr;
        readElemRegs(p, ram, size, regs, nr);
        q[3] = static_cast<uint8_t>(qty >> 8); q[4] = static_cast<uint8_t>(qty); q[5] = static_cast<uint8_t>(qty * 2);
        for (uint16_t i = 0; i < qty; i++) { q[6 + 2 * i] = static_cast<uint8_t>(regs[i] >> 8); q[7 + 2 * i] = static_cast<uint8_t>(regs[i]); }
        n = 6u + 2u * qty;
    }
    lock.unlockRam();
    return n;
}

uint8_t mbApplyResponse(const PollEntry& p, const uint8_t* r, size_t len, IRamLock& lock) {
    if (len < 2) return mb::kFrameError;
    if (r[0] == (p.fc | 0x80)) return r[1] ? r[1] : mb::kFrameError;
    if (r[0] != p.fc) return mb::kFrameError;
    uint16_t qty = p.count;
    if (p.fc >= 5) return len >= 5 ? 0 : mb::kFrameError;  // write echo
    size_t size;
    if (p.fc <= 2) {
        if (r[1] != (qty + 7) / 8 || len < 2u + r[1]) return mb::kFrameError;
        uint8_t* ram = lock.lockRam(size);
        for (uint16_t i = 0; i < qty; i++) writeBit(p, lock, ram, size, i, (r[2 + i / 8] >> (i % 8)) & 1);
        lock.unlockRam();
        return 0;
    }
    if (r[1] != qty * 2 || len < 2u + r[1]) return mb::kFrameError;
    uint8_t n = mbTypeRegs(p.type), bytes = mbTypeBytes(p.type);
    if (p.type == MbType::Bool && p.bit >= 0) n = 1;
    uint16_t elems = static_cast<uint16_t>(qty / n);
    uint8_t* ram = lock.lockRam(size);
    for (uint16_t i = 0; i < elems; i++) {
        uint16_t regs[4];
        for (int k = 0; k < n; k++) {
            size_t o = 2u + 2u * (i * n + k);
            regs[k] = static_cast<uint16_t>((r[o] << 8) | r[o + 1]);
        }
        uint32_t addr = p.addr + static_cast<uint32_t>(i) * bytes;
        if (p.type == MbType::Bool && p.bit >= 0) writeBit(p, lock, ram, size, i, regs[0] != 0);
        else if (addr + bytes <= size) { mb::regsToElem(p.type, p.swap, regs, ram + addr); lock.noteWrite(addr, bytes, 0xFF); }
    }
    lock.unlockRam();
    return 0;
}

void mbWriteStatus(const PollEntry& p, uint8_t result, uint8_t errCount, IRamLock& lock) {
    if (p.statusAddr == 0xFFFF) return;
    size_t size;
    uint8_t* ram = lock.lockRam(size);
    if (p.statusAddr + 2u <= size) { ram[p.statusAddr] = result; ram[p.statusAddr + 1] = errCount; lock.noteWrite(p.statusAddr, 2, 0xFF); }
    lock.unlockRam();
}

}  // namespace plc
