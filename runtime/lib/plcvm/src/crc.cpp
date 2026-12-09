#include "plc/crc.h"

namespace plc {
uint32_t crc32(const void* data, size_t len, uint32_t crc) {
    const uint8_t* p = static_cast<const uint8_t*>(data);
    crc = ~crc;
    while (len--) {
        crc ^= *p++;
        for (int k = 0; k < 8; k++) crc = (crc >> 1) ^ (0xEDB88320u & (0u - (crc & 1u)));
    }
    return ~crc;
}
uint16_t crc16_ccitt(const void* data, size_t len, uint16_t crc) {
    const uint8_t* p = static_cast<const uint8_t*>(data);
    while (len--) {
        crc ^= static_cast<uint16_t>(*p++) << 8;
        for (int k = 0; k < 8; k++) crc = (crc & 0x8000) ? static_cast<uint16_t>((crc << 1) ^ 0x1021) : static_cast<uint16_t>(crc << 1);
    }
    return crc;
}
}  // namespace plc
