#include "codestore.h"
#include <esp_timer.h>
#include "storage.h"

#include <LittleFS.h>
#include <Preferences.h>
#include <nvs.h>
#include <nvs_flash.h>
#include "plc/crc.h"

namespace storage {

static const char* kStaging = "/plc/staging.splc";
static const char* kActive = "/plc/active.splc";
static const char* kArchTmp = "/plc/archive.tmp";
static const char* kArchive = "/plc/archive.zip";
static const char* kRetPart = "plcret";

bool begin() {
    if (!LittleFS.begin(true, "/littlefs", 10, "littlefs")) return false;
    if (!LittleFS.exists("/plc")) LittleFS.mkdir("/plc");
    LittleFS.remove(kStaging);
    LittleFS.remove(kArchTmp);
    esp_err_t e = nvs_flash_init_partition(kRetPart);
    if (e == ESP_ERR_NVS_NO_FREE_PAGES || e == ESP_ERR_NVS_NEW_VERSION_FOUND) {
        nvs_flash_erase_partition(kRetPart);
        e = nvs_flash_init_partition(kRetPart);
    }
    return e == ESP_OK;
}

// ---------------------------------------------------------------- FileReader
bool FileReader::open(const char* path) {
    close();
    f_ = LittleFS.open(path, "r");
    if (!f_) return false;
    size_ = f_.size();
    return true;
}
void FileReader::close() {
    if (f_) f_.close();
    size_ = 0;
}
bool FileReader::read(uint32_t off, void* buf, size_t len) {
    if (!f_ || off > size_ || len > size_ - off) return false;
    if (!f_.seek(off)) return false;
    return f_.read(static_cast<uint8_t*>(buf), len) == len;
}

// ---------------------------------------------------------------- ProgramStore
bool ProgramStore::stagingBegin(uint32_t size) {
    stgR_.close();
    if (stgW_) stgW_.close();
    LittleFS.remove(kStaging);
    if (size > LittleFS.totalBytes() - LittleFS.usedBytes()) return false;
    stgW_ = LittleFS.open(kStaging, "w");
    stgSize_ = size;
    return (bool)stgW_;
}

bool ProgramStore::stagingWrite(uint32_t off, const uint8_t* data, size_t len) {
    if (!stgW_) return false;
    if (!stgW_.seek(off)) return false;  // retries rewrite the same offset
    uint64_t t0 = esp_timer_get_time();
    bool ok = stgW_.write(data, len) == len;
    codestore::addStall(static_cast<uint32_t>(esp_timer_get_time() - t0));
    return ok;
}

plc::ImageReader* ProgramStore::staging() {
    if (stgW_) { stgW_.close(); }
    if (!stgR_.isOpen() && !stgR_.open(kStaging)) return nullptr;
    return &stgR_;
}

bool ProgramStore::promoteStaging() {
    stgR_.close();
    actR_.close();
    if (stgW_) stgW_.close();
    if (!LittleFS.exists(kStaging)) return false;
    return LittleFS.rename(kStaging, kActive);  // littlefs rename replaces atomically
}

plc::ImageReader* ProgramStore::active() {
    if (!actR_.isOpen() && !actR_.open(kActive)) return nullptr;
    return &actR_;
}

void ProgramStore::eraseActive() {
    actR_.close();
    LittleFS.remove(kActive);
}

void ProgramStore::saveRunFlag(bool running) {
    Preferences p;
    p.begin("plc", false);
    p.putBool("run", running);
    p.end();
}

bool ProgramStore::loadRunFlag() {
    Preferences p;
    p.begin("plc", true);
    bool r = p.getBool("run", false);
    p.end();
    return r;
}

// ---------------------------------------------------------------- Retain
bool NvsRetainStore::load(uint32_t layoutHash, uint8_t* buf, size_t len) {
    nvs_handle_t h;
    if (nvs_open_from_partition(kRetPart, "retain", NVS_READONLY, &h) != ESP_OK) return false;
    uint32_t hash = 0;
    size_t n = len;
    bool ok = nvs_get_u32(h, "hash", &hash) == ESP_OK && hash == layoutHash &&
              nvs_get_blob(h, "data", nullptr, &n) == ESP_OK && n == len &&
              nvs_get_blob(h, "data", buf, &n) == ESP_OK;
    nvs_close(h);
    return ok;
}

bool NvsRetainStore::save(uint32_t layoutHash, const uint8_t* buf, size_t len) {
    nvs_handle_t h;
    if (nvs_open_from_partition(kRetPart, "retain", NVS_READWRITE, &h) != ESP_OK) return false;
    bool ok = nvs_set_u32(h, "hash", layoutHash) == ESP_OK && nvs_set_blob(h, "data", buf, len) == ESP_OK &&
              nvs_commit(h) == ESP_OK;
    nvs_close(h);
    return ok;
}

void NvsRetainStore::erase() {
    nvs_handle_t h;
    if (nvs_open_from_partition(kRetPart, "retain", NVS_READWRITE, &h) != ESP_OK) return;
    nvs_erase_all(h);
    nvs_commit(h);
    nvs_close(h);
}

// ---------------------------------------------------------------- Archive
static fs::File s_archW;
bool archiveBegin(uint32_t size) {
    if (s_archW) s_archW.close();
    LittleFS.remove(kArchTmp);
    if (size > kMaxArchive || size > LittleFS.totalBytes() - LittleFS.usedBytes()) return false;
    s_archW = LittleFS.open(kArchTmp, "w");
    return (bool)s_archW;
}
bool archiveWrite(uint32_t off, const uint8_t* d, size_t n) {
    uint64_t t0 = esp_timer_get_time();
    bool ok = s_archW && s_archW.seek(off) && s_archW.write(d, n) == n;
    codestore::addStall(static_cast<uint32_t>(esp_timer_get_time() - t0));
    return ok;
}
bool archiveCommit(uint32_t size, uint32_t crc) {
    if (s_archW) s_archW.close();
    fs::File f = LittleFS.open(kArchTmp, "r");
    if (!f || f.size() != size) return false;
    uint8_t buf[512];
    uint32_t c = 0;
    while (f.available()) {
        size_t n = f.read(buf, sizeof buf);
        c = plc::crc32(buf, n, c);
    }
    f.close();
    if (c != crc) { LittleFS.remove(kArchTmp); return false; }
    return LittleFS.rename(kArchTmp, kArchive);
}
uint32_t archiveSize() {
    fs::File f = LittleFS.open(kArchive, "r");
    uint32_t s = f ? f.size() : 0;
    if (f) f.close();
    return s;
}
bool archiveRead(uint32_t off, uint8_t* d, size_t n) {
    fs::File f = LittleFS.open(kArchive, "r");
    if (!f) return false;
    bool ok = off + n <= f.size() && f.seek(off) && f.read(d, n) == n;
    f.close();
    return ok;
}

// ---------------------------------------------------------------- Settings
bool saveWifi(const char* ssid, const char* pass) {
    Preferences p;
    if (!p.begin("net", false)) return false;
    p.putString("ssid", ssid);
    p.putString("pass", pass);
    p.end();
    return true;
}
void loadWifi(char* ssid, size_t ssidCap, char* pass, size_t passCap) {
    Preferences p;
    p.begin("net", true);
    String s = p.getString("ssid", ""), w = p.getString("pass", "");
    p.end();
    strlcpy(ssid, s.c_str(), ssidCap);
    strlcpy(pass, w.c_str(), passCap);
}

}  // namespace storage
