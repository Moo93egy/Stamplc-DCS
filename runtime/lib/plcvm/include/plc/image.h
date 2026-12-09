#pragma once
#include <cstddef>
#include <cstdint>
#include <cstring>

namespace plc {

// Flat VM RAM layout (bytecode.md section 1)
constexpr uint16_t kAddrI = 0x0000;     // %I  64 bytes
constexpr uint16_t kAddrQ = 0x0040;     // %Q  64 bytes
constexpr uint16_t kAddrM = 0x0080;     // %M  128 bytes
constexpr uint16_t kDataBase = 0x0100;  // program data
constexpr size_t kImageSize = 64;
constexpr size_t kMarkerSize = 128;

// StamPLC I/O map (bytecode.md 1.1), offsets inside the I / Q images
namespace io {
constexpr uint8_t kDiByte = 0;          // %IX0.0..7 = DI1..DI8
constexpr uint8_t kButtonByte = 1;      // %IX1.0..2 = buttons A, B, C (1 = pressed)
constexpr uint8_t kTempOffset = 4;      // %ID4  REAL degC
constexpr uint8_t kVinOffset = 8;       // %ID8  REAL V
constexpr uint8_t kCurrentOffset = 12;  // %ID12 REAL A
constexpr uint8_t kRelayByte = 0;       // %QX0.0..3 = relays 1..4
constexpr uint8_t kAuxByte = 1;         // %QX1.0 R, %QX1.1 G, %QX1.2 B, %QX1.3 buzzer
}  // namespace io

inline void putReal(uint8_t* p, float f) { std::memcpy(p, &f, 4); }
inline float getReal(const uint8_t* p) { float f; std::memcpy(&f, p, 4); return f; }

}  // namespace plc
