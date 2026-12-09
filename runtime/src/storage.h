// Flash storage: program images and project archive on LittleFS, RETAIN data and settings in NVS.
#pragma once
#include <FS.h>
#include "plc/retain.h"
#include "plc/runtime.h"

namespace storage {

bool begin();  // mounts LittleFS (formats on first use) and opens NVS partitions

class FileReader : public plc::ImageReader {
public:
    bool open(const char* path);
    void close();
    bool isOpen() { return (bool)f_; }
    size_t size() const override { return size_; }
    bool read(uint32_t off, void* buf, size_t len) override;
private:
    fs::File f_;
    size_t size_ = 0;
};

class ProgramStore : public plc::IProgramStore {
public:
    bool stagingBegin(uint32_t size) override;
    bool stagingWrite(uint32_t off, const uint8_t* data, size_t len) override;
    plc::ImageReader* staging() override;
    bool promoteStaging() override;
    plc::ImageReader* active() override;
    void eraseActive() override;
    void saveRunFlag(bool running) override;
    bool loadRunFlag() override;
private:
    fs::File stgW_;
    uint32_t stgSize_ = 0;
    FileReader stgR_, actR_;
};

// RETAIN block in the dedicated "plcret" NVS partition (wear-levelled by NVS).
class NvsRetainStore : public plc::IRetainStore {
public:
    bool load(uint32_t layoutHash, uint8_t* buf, size_t len) override;
    bool save(uint32_t layoutHash, const uint8_t* buf, size_t len) override;
    void erase() override;
};

// Project archive (opaque zip from the IDE)
constexpr uint32_t kMaxArchive = 1024 * 1024;
bool archiveBegin(uint32_t size);
bool archiveWrite(uint32_t off, const uint8_t* d, size_t n);
bool archiveCommit(uint32_t size, uint32_t crc);
uint32_t archiveSize();
bool archiveRead(uint32_t off, uint8_t* d, size_t n);

// Settings (default NVS partition)
bool saveWifi(const char* ssid, const char* pass);
void loadWifi(char* ssid, size_t ssidCap, char* pass, size_t passCap);

}  // namespace storage
