#include "codestore.h"
#include <Arduino.h>
#include <esp_partition.h>
#include <esp_spi_flash.h>
#include <atomic>
#include <cstring>
#include "plc/crc.h"

namespace codestore {
namespace {
constexpr uint32_t kMagic = 0x43434C53;  // "SLCC"
constexpr uint32_t kHdr = 4096;          // first sector of a slot: header
struct SlotHeader { uint32_t magic, size, crc, seq; };

const esp_partition_t* s_part = nullptr;
uint32_t s_slotBytes = 0;
struct Slot { const uint8_t* ptr = nullptr; spi_flash_mmap_handle_t h = 0; uint32_t writes = 0; };
Slot s_slot[2];
std::atomic<uint64_t> s_stall{0};
uint32_t s_seq = 0;
volatile int s_last = -1;

bool readHeader(int i, SlotHeader& h) {
    return esp_partition_read(s_part, i * s_slotBytes, &h, sizeof h) == ESP_OK && h.magic == kMagic && h.size <= s_slotBytes - kHdr;
}
void unmap(int i) {
    if (s_slot[i].ptr) { spi_flash_munmap(s_slot[i].h); s_slot[i].ptr = nullptr; s_slot[i].h = 0; }
}
const uint8_t* map(int i, uint32_t size) {
    unmap(i);
    const void* p = nullptr;
    if (esp_partition_mmap(s_part, i * s_slotBytes + kHdr, size, SPI_FLASH_MMAP_DATA, &p, &s_slot[i].h) != ESP_OK) return nullptr;
    s_slot[i].ptr = static_cast<const uint8_t*>(p);
    return s_slot[i].ptr;
}
template <class F> esp_err_t timed(F f) {
    uint64_t t0 = esp_timer_get_time();
    esp_err_t e = f();
    s_stall += esp_timer_get_time() - t0;
    return e;
}
}  // namespace

bool begin() {
    s_part = esp_partition_find_first(ESP_PARTITION_TYPE_DATA, static_cast<esp_partition_subtype_t>(0x40), "plccode");
    if (!s_part) return false;
    s_slotBytes = (s_part->size / 2) & ~0xFFFFu;  // 64 KiB aligned slots (MMU pages)
    for (int i = 0; i < 2; i++) { SlotHeader h; if (readHeader(i, h) && h.seq > s_seq) s_seq = h.seq; }
    return s_slotBytes >= kHdr + 64 * 1024;
}
bool available() { return s_part != nullptr; }
uint32_t slotBytes() { return s_slotBytes ? s_slotBytes - kHdr : 0; }
uint64_t stallUs(void*) { return s_stall.load(); }
void addStall(uint32_t us) { s_stall += us; }
uint32_t writes(int i) { return (i == 0 || i == 1) ? s_slot[i].writes : 0; }
int runningSlot() { int i = s_last; return (i >= 0 && s_slot[i].ptr) ? i : -1; }
int activeSlot(const uint8_t* code) {
    for (int i = 0; i < 2; i++) if (code && s_slot[i].ptr == code) return i;
    return -1;
}

const uint8_t* place(void*, plc::ImageReader& r, uint32_t off, uint32_t size, const uint8_t* keep, const char** err) {
    if (!s_part) { if (err) *err = "no plccode partition"; return nullptr; }
    if (size > s_slotBytes - kHdr) { if (err) *err = "code too big for flash slot"; return nullptr; }
    // CRC of the new code
    uint8_t buf[512];
    uint32_t crc = 0;
    for (uint32_t o = 0; o < size;) {
        size_t n = std::min<size_t>(sizeof buf, size - o);
        if (!r.read(off + o, buf, n)) { if (err) *err = "read error"; return nullptr; }
        crc = plc::crc32(buf, n, crc);
        o += n;
    }
    int keepSlot = activeSlot(keep);
    // reuse a slot that already holds this code (boot, re-download of the same build)
    for (int i = 0; i < 2; i++) {
        if (i == keepSlot) continue;
        SlotHeader h;
        if (readHeader(i, h) && h.size == size && h.crc == crc) {
            if (const uint8_t* p = map(i, size)) { s_last = i; return p; }
        }
    }
    int slot = keepSlot == 0 ? 1 : 0;
    if (keepSlot < 0) {  // nothing running: write the older slot
        SlotHeader a{}, b{};
        bool va = readHeader(0, a), vb = readHeader(1, b);
        slot = (va && (!vb || a.seq > b.seq)) ? 1 : 0;
    }
    unmap(slot);
    uint32_t base = slot * s_slotBytes;
    uint32_t span = (kHdr + size + 4095) & ~4095u;
    // erase sector by sector so each CPU stall stays short
    for (uint32_t o = 0; o < span; o += 4096)
        if (timed([&] { return esp_partition_erase_range(s_part, base + o, 4096); }) != ESP_OK) { if (err) *err = "flash erase failed"; return nullptr; }
    for (uint32_t o = 0; o < size;) {
        size_t n = std::min<size_t>(sizeof buf, size - o);
        if (!r.read(off + o, buf, n)) { if (err) *err = "read error"; return nullptr; }
        if (timed([&] { return esp_partition_write(s_part, base + kHdr + o, buf, (n + 3) & ~3u); }) != ESP_OK) { if (err) *err = "flash write failed"; return nullptr; }
        o += n;
    }
    SlotHeader h{kMagic, size, crc, ++s_seq};
    if (timed([&] { return esp_partition_write(s_part, base, &h, sizeof h); }) != ESP_OK) { if (err) *err = "flash write failed"; return nullptr; }
    s_slot[slot].writes++;
    const uint8_t* p = map(slot, size);
    if (!p) { if (err) *err = "flash map failed"; return nullptr; }
    // verify
    uint32_t c2 = plc::crc32(p, size, 0);
    if (c2 != crc) { unmap(slot); if (err) *err = "flash verify failed"; return nullptr; }
    s_last = slot;
    return p;
}

void release(void*, const uint8_t* code) {
    int i = activeSlot(code);
    if (i >= 0) unmap(i);
}
}  // namespace codestore
