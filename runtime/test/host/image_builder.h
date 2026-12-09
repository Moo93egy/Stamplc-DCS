// Test helper: builds SPLC v1 images (bytecode.md section 3) and assembles code.
#pragma once
#include <cstdint>
#include <cstring>
#include <string>
#include <vector>
#include "plc/crc.h"

struct Asm {
    std::vector<uint8_t> c;
    size_t pos() const { return c.size(); }
    Asm& op(uint8_t o) { c.push_back(o); return *this; }
    Asm& u8(uint8_t v) { c.push_back(v); return *this; }
    Asm& u16(uint16_t v) { u8(v & 0xFF); return u8(v >> 8); }
    Asm& u32(uint32_t v) { u16(v & 0xFFFF); return u16(v >> 16); }
    Asm& i64(int64_t v) { uint64_t u = (uint64_t)v; u32((uint32_t)u); return u32((uint32_t)(u >> 32)); }
    Asm& f64(double d) { uint64_t u; std::memcpy(&u, &d, 8); return i64((int64_t)u); }
    Asm& f32(float f) { uint32_t u; std::memcpy(&u, &f, 4); return u32(u); }
    // common shorthands
    Asm& push(int32_t v) { return op(0x04).u32((uint32_t)v); }
    Asm& pushf(double d) { return op(0x07).f64(d); }
    Asm& ld(uint8_t opc, uint16_t a) { return op(opc).u16(a); }
    Asm& st(uint8_t opc, uint16_t a) { return op(opc).u16(a); }
    Asm& halt() { return op(0x01); }
    void patch32(size_t at, uint32_t v) { std::memcpy(&c[at], &v, 4); }
};

struct TaskSpec { uint32_t entry, intervalMs; uint8_t prio; uint32_t wdMs; };

struct ImageSpec {
    std::vector<uint8_t> code;
    std::vector<uint8_t> init;
    uint16_t dataSize = 256;
    uint16_t retainStart = 0, retainSize = 0;
    uint32_t layoutHash = 0x1234;
    std::vector<TaskSpec> tasks{{0, 10, 0, 0}};
    std::string debug;
};

inline void put16(std::vector<uint8_t>& b, size_t at, uint16_t v) { std::memcpy(&b[at], &v, 2); }
inline void put32(std::vector<uint8_t>& b, size_t at, uint32_t v) { std::memcpy(&b[at], &v, 4); }

inline std::vector<uint8_t> buildImage(const ImageSpec& s) {
    const size_t taskOff = 96, codeOff = taskOff + 16 * s.tasks.size();
    const size_t initOff = codeOff + s.code.size(), dbgOff = initOff + s.init.size();
    const size_t total = dbgOff + s.debug.size();
    std::vector<uint8_t> b(total, 0);
    std::memcpy(&b[0], "SPLC", 4);
    put16(b, 4, 1); put16(b, 6, 96); put32(b, 8, (uint32_t)total);
    for (int i = 0; i < 16; i++) b[16 + i] = (uint8_t)(0xA0 + i);
    put32(b, 36, s.layoutHash);
    put32(b, 40, (uint32_t)codeOff); put32(b, 44, (uint32_t)s.code.size());
    put32(b, 48, (uint32_t)initOff); put32(b, 52, (uint32_t)s.init.size());
    put16(b, 56, 0x100); put16(b, 58, s.dataSize);
    put16(b, 60, s.retainStart); put16(b, 62, s.retainSize);
    put32(b, 64, (uint32_t)taskOff); put16(b, 68, (uint16_t)s.tasks.size());
    if (!s.debug.empty()) { put32(b, 72, (uint32_t)dbgOff); put32(b, 76, (uint32_t)s.debug.size()); }
    for (size_t i = 0; i < s.tasks.size(); i++) {
        size_t o = taskOff + 16 * i;
        put32(b, o, s.tasks[i].entry); put32(b, o + 4, s.tasks[i].intervalMs);
        b[o + 8] = s.tasks[i].prio; put32(b, o + 12, s.tasks[i].wdMs);
    }
    std::memcpy(&b[codeOff], s.code.data(), s.code.size());
    if (!s.init.empty()) std::memcpy(&b[initOff], s.init.data(), s.init.size());
    if (!s.debug.empty()) std::memcpy(&b[dbgOff], s.debug.data(), s.debug.size());
    std::vector<uint8_t> ci(b.begin() + codeOff, b.begin() + dbgOff);
    put32(b, 32, plc::crc32(ci.data(), ci.size()));
    put32(b, 12, plc::crc32(b.data(), b.size()));
    return b;
}
