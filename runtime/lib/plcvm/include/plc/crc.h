#pragma once
#include <cstddef>
#include <cstdint>

namespace plc {
// CRC-32 (IEEE 802.3, reflected, poly 0xEDB88320, init/xorout 0xFFFFFFFF). crc32("123456789") = 0xCBF43926
uint32_t crc32(const void* data, size_t len, uint32_t crc = 0);
// CRC-16/CCITT-FALSE (poly 0x1021, init 0xFFFF, no reflect). crc16("123456789") = 0x29B1
uint16_t crc16_ccitt(const void* data, size_t len, uint16_t crc = 0xFFFF);
}  // namespace plc
