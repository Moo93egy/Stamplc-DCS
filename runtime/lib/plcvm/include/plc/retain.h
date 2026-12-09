#pragma once
#include <cstddef>
#include <cstdint>

namespace plc {

// Persistent store for RETAIN variables (NVS on the device, a file/memory on the host).
class IRetainStore {
public:
    virtual ~IRetainStore() = default;
    virtual bool load(uint32_t layoutHash, uint8_t* buf, size_t len) = 0;  // false if absent/mismatch
    virtual bool save(uint32_t layoutHash, const uint8_t* buf, size_t len) = 0;
    virtual void erase() = 0;
};

// ESP32 has no battery-backed RAM, so retain values are written to flash when they change,
// rate-limited to protect flash (default: at most every 2 s), and always on STOP / download.
// A power cut can lose changes from the last <= flushIntervalUs.
class RetainManager {
public:
    void configure(uint32_t layoutHash, uint32_t offset, uint32_t size, uint32_t flushIntervalUs = 2000000);
    // After a cold/warm init: restore retain region from store (warm/power-up) if layout matches.
    bool restore(IRetainStore& store, uint8_t* data, size_t dataSize);
    // Call after each scan. Writes if the region changed and the interval elapsed. Returns true if written.
    bool poll(IRetainStore& store, const uint8_t* data, size_t dataSize, uint64_t nowUs, bool force = false);
    uint32_t writes() const { return writes_; }
    uint32_t size() const { return size_; }

private:
    uint32_t hash_ = 0, off_ = 0, size_ = 0, intervalUs_ = 2000000;
    uint32_t lastCrc_ = 0;
    uint64_t lastWriteUs_ = 0;
    uint32_t writes_ = 0;
};

}  // namespace plc
