#pragma once
// SHA-256 and HMAC-SHA256 (FIPS 180-4, RFC 2104) for protocol authentication (protocol.md 4.10).
#include <cstddef>
#include <cstdint>

namespace plc {

class Sha256 {
public:
    Sha256();
    void update(const void* data, size_t n);
    void final(uint8_t out[32]);

private:
    void block(const uint8_t* p);
    uint32_t h_[8];
    uint8_t buf_[64];
    uint64_t bits_ = 0;
    size_t used_ = 0;
};

void sha256(const void* data, size_t n, uint8_t out[32]);
void hmacSha256(const uint8_t* key, size_t keyLen, const void* msg, size_t n, uint8_t out[32]);

}  // namespace plc
