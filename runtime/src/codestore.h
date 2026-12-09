#pragma once
#include <cstdint>
#include "plc/vm.h"

// Program code in flash: the "plccode" partition holds two slots (A/B) of kMaxCode + 4 KiB each.
// The VM executes code straight from the memory-mapped slot, so code costs no RAM. A download or
// online change writes the slot that is not running; a slot that already holds the same code
// (same size and CRC, e.g. after a reboot) is reused without writing.
namespace codestore {
bool begin();  // false if the partition is missing (old partition table): code then goes to heap
bool available();
const uint8_t* place(void* ctx, plc::ImageReader& r, uint32_t off, uint32_t size, const uint8_t* keep, const char** err);
void release(void* ctx, const uint8_t* code);
uint64_t stallUs(void* ctx);           // CPU time spent in flash writes (watchdog grace)
void addStall(uint32_t us);            // other flash writers (LittleFS) report here too
uint32_t slotBytes();
int activeSlot(const uint8_t* code);   // 0/1, -1 if not in a slot
uint32_t writes(int slot);
int runningSlot();                    // slot placed last and still mapped, -1 if none             // how many times a slot was written since boot
}  // namespace codestore
