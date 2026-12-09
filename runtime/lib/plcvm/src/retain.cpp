#include "plc/retain.h"
#include "plc/crc.h"

namespace plc {

void RetainManager::configure(uint32_t layoutHash, uint32_t offset, uint32_t size, uint32_t flushIntervalUs) {
    hash_ = layoutHash; off_ = offset; size_ = size; intervalUs_ = flushIntervalUs;
    lastCrc_ = 0; lastWriteUs_ = 0;
}

bool RetainManager::restore(IRetainStore& store, uint8_t* data, size_t dataSize) {
    if (!size_ || off_ + size_ > dataSize) return false;
    bool ok = store.load(hash_, data + off_, size_);
    lastCrc_ = crc32(data + off_, size_);
    return ok;
}

bool RetainManager::poll(IRetainStore& store, const uint8_t* data, size_t dataSize, uint64_t nowUs, bool force) {
    if (!size_ || off_ + size_ > dataSize) return false;
    if (!force && nowUs - lastWriteUs_ < intervalUs_) return false;
    uint32_t c = crc32(data + off_, size_);
    if (c == lastCrc_) return false;
    if (!store.save(hash_, data + off_, size_)) return false;
    lastCrc_ = c;
    lastWriteUs_ = nowUs;
    writes_++;
    return true;
}

}  // namespace plc
