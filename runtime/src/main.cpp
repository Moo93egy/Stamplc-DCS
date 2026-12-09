#include "codestore.h"
// StamPLC IEC 61131-3 runtime: executes SPLC bytecode downloaded from the desktop IDE.
//   core 1: PLC scan engine (highest priority)       core 0: USB/TCP protocol, Wi-Fi, display
#include <Arduino.h>
#include <M5StamPLC.h>
#include <esp_mac.h>
#include <esp_task_wdt.h>
#include <esp_system.h>
#include <esp_timer.h>
#include <esp_heap_caps.h>
#include <esp_ota_ops.h>
#include <esp_random.h>
#include <LittleFS.h>
#include <Preferences.h>
#include "plc/crc.h"

#include "board.h"
#include "comms.h"
#include "display.h"
#include "fieldbus.h"
#include "plc/protocol.h"
#include "plc/runtime.h"
#include "plc/vm.h"
#include "settings.h"
#include "storage.h"

static uint64_t envNow(void*) { return static_cast<uint64_t>(esp_timer_get_time()); }
static int64_t envRtc(void*) { return board::rtcUnix(); }
static void envTrace(void*, const char* t) { board::logf("TRACE %s", t); }

static board::StamPlcHal g_hal;
static plc::Soe g_soe;
static int64_t soeClock(void*) {
    struct timeval tv;
    gettimeofday(&tv, nullptr);
    return tv.tv_sec > 1600000000 ? static_cast<int64_t>(tv.tv_sec) * 1000 + tv.tv_usec / 1000 : 0;  // 0 = clock not set
}
static plc::Vm* g_vm;  // large (RAM image + stacks): heap-allocated at boot
static storage::ProgramStore g_store;
static storage::NvsRetainStore g_retain;
static plc::Runtime* g_rt;
static char g_name[20];

class Device : public plc::IDevice {
public:
    const char* firmwareVersion() override { return board::kFirmwareVersion; }
    const char* deviceName() override { return g_name; }
    void mac(uint8_t out[6]) override { esp_read_mac(out, ESP_MAC_WIFI_STA); }
    uint32_t uptimeMs() override { return millis(); }
    void requestReboot() override { comms::requestReboot(); }
    uint32_t maxArchive() override { return storage::kMaxArchive; }
    bool archiveBegin(uint32_t s) override { return storage::archiveBegin(s); }
    bool archiveWrite(uint32_t o, const uint8_t* d, size_t n) override { return storage::archiveWrite(o, d, n); }
    bool archiveCommit(uint32_t s, uint32_t c) override { return storage::archiveCommit(s, c); }
    uint32_t archiveSize() override { return storage::archiveSize(); }
    bool archiveRead(uint32_t o, uint8_t* d, size_t n) override { return storage::archiveRead(o, d, n); }
    bool wifiSet(const char* s, const char* p) override { return comms::wifiConfigure(s, p); }
    void wifiStatus(uint8_t& st, uint8_t ip[4], int8_t& r, char* s, size_t c) override { comms::wifiStatus(st, ip, r, s, c); }
    int64_t rtcGet() override { return board::rtcUnix(); }
    bool rtcSet(int64_t t) override { return board::rtcSet(t); }
    size_t logDrain(char* out, size_t cap) override { return board::logDrain(out, cap); }
    bool configBegin(uint32_t s) override { return fieldbus::configBegin(s); }
    bool configWrite(uint32_t o, const uint8_t* d, size_t n) override { return fieldbus::configWrite(o, d, n); }
    bool configCommit(uint32_t s, uint32_t c) override { return fieldbus::configCommit(s, c); }
    uint32_t configSize() override { return fieldbus::configSize(); }
    bool configRead(uint32_t o, uint8_t* d, size_t n) override { return fieldbus::configRead(o, d, n); }
    // ---- v1.2
    uint32_t caps() override {
        using namespace plc::proto;
        return CAP_AUTH | CAP_HISTORY | CAP_OTA | CAP_MAPC | CAP_SNTP | CAP_FAILSAFE | CAP_MB_ALLOW |
               CAP_MQTT | CAP_SOE | CAP_STRING | (codestore::available() ? CAP_CODE_FLASH : 0u);
    }
    bool authKey(uint8_t key[32]) override {
        Preferences p;
        if (!p.begin("dev", true)) return false;
        size_t n = p.getBytes("auth", key, 32);
        p.end();
        return n == 32;
    }
    bool setAuthKey(const uint8_t* key) override {
        Preferences p;
        if (!p.begin("dev", false)) return false;
        bool ok = key ? p.putBytes("auth", key, 32) == 32 : (p.remove("auth"), true);
        p.end();
        board::logf(key ? "download password set" : "download password removed");
        return ok;
    }
    void randomBytes(uint8_t* out, size_t n) override { esp_fill_random(out, n); }

    // download history: JSON array of the last 20 records in /plc/history.json
    static constexpr const char* kHist = "/plc/history.json";
    std::string histCache_;
    bool histLoaded_ = false;
    void loadHist() {
        if (histLoaded_) return;
        histLoaded_ = true;
        fs::File f = LittleFS.open(kHist, "r");
        histCache_.clear();
        if (f) { histCache_.resize(f.size()); f.read(reinterpret_cast<uint8_t*>(&histCache_[0]), histCache_.size()); f.close(); }
        if (histCache_.size() < 2 || histCache_[0] != '[') histCache_ = "[]";
    }
    bool historyAppend(const char* json, size_t n) override {
        loadHist();
        // split the array into top-level records (records never contain ']' at depth 0)
        std::vector<std::string> recs;
        int depth = 0; bool str = false, esc = false; size_t start = 0;
        for (size_t i = 1; i + 1 < histCache_.size(); i++) {
            char c = histCache_[i];
            if (str) { if (esc) esc = false; else if (c == '\\') esc = true; else if (c == '"') str = false; continue; }
            if (c == '"') str = true;
            else if (c == '{') { if (depth++ == 0) start = i; }
            else if (c == '}') { if (--depth == 0) recs.emplace_back(histCache_.substr(start, i - start + 1)); }
        }
        recs.emplace_back(json, n);
        while (recs.size() > 20) recs.erase(recs.begin());
        std::string out = "[";
        for (size_t i = 0; i < recs.size(); i++) { if (i) out += ','; out += recs[i]; }
        out += ']';
        fs::File f = LittleFS.open("/plc/history.tmp", "w");
        if (!f) return false;
        bool ok = f.write(reinterpret_cast<const uint8_t*>(out.data()), out.size()) == out.size();
        f.close();
        ok = ok && (!LittleFS.exists(kHist) || LittleFS.remove(kHist)) && LittleFS.rename("/plc/history.tmp", kHist);
        if (ok) histCache_ = out;
        return ok;
    }
    uint32_t historySize() override { loadHist(); return static_cast<uint32_t>(histCache_.size()); }
    bool historyRead(uint32_t off, uint8_t* d, size_t n) override {
        loadHist();
        if (off > histCache_.size() || n > histCache_.size() - off) return false;
        memcpy(d, histCache_.data() + off, n);
        return true;
    }

    // firmware update into the inactive OTA slot
    esp_ota_handle_t ota_ = 0;
    const esp_partition_t* otaPart_ = nullptr;
    uint32_t otaCrc_ = 0, otaWritten_ = 0;
    bool otaBegin(uint32_t size) override {
        if (ota_) { esp_ota_abort(ota_); ota_ = 0; }
        otaPart_ = esp_ota_get_next_update_partition(nullptr);
        if (!otaPart_ || size > otaPart_->size) return false;
        if (esp_ota_begin(otaPart_, size, &ota_) != ESP_OK) { ota_ = 0; return false; }
        otaCrc_ = 0; otaWritten_ = 0;
        board::logf("firmware update: %lu bytes to %s", (unsigned long)size, otaPart_->label);
        return true;
    }
    bool otaWrite(uint32_t off, const uint8_t* d, size_t n) override {
        if (!ota_ || off != otaWritten_) return false;
        if (esp_ota_write(ota_, d, n) != ESP_OK) return false;
        otaCrc_ = plc::crc32(d, n, otaCrc_);
        otaWritten_ += n;
        return true;
    }
    bool otaCommit(uint32_t size, uint32_t crc) override {
        if (!ota_) return false;
        esp_ota_handle_t h = ota_; ota_ = 0;
        if (otaWritten_ != size || otaCrc_ != crc) { esp_ota_abort(h); board::logf("firmware update: CRC mismatch"); return false; }
        if (esp_ota_end(h) != ESP_OK) { board::logf("firmware update: image not valid"); return false; }
        if (esp_ota_set_boot_partition(otaPart_) != ESP_OK) return false;
        board::logf("firmware update stored; boots from %s on restart", otaPart_->label);
        return true;
    }

    void diag(plc::DiagInfo& d) override {
        static uint8_t hw = 0;
        static uint32_t hwAt = 0;
        if (!hwAt || millis() - hwAt > 5000) { hw = board::probeHardware(); hwAt = millis() | 1; }
        d.freeHeap = esp_get_free_heap_size();
        d.minFreeHeap = esp_get_minimum_free_heap_size();
        d.cpuLoad = g_hal.cpuLoad();
        d.chipTempDeci = static_cast<int16_t>(board::chipTempC() * 10.0f);
        d.resetReason = static_cast<uint8_t>(esp_reset_reason());
        d.uptimeMs = millis();
        d.hwOk = hw;
        uint8_t st, ip[4]; int8_t rssi; char ssid[33];
        comms::wifiStatus(st, ip, rssi, ssid, sizeof ssid);
        d.wifiRssi = st == 2 ? rssi : 0;
        fieldbus::fillDiag(d);
    }
};
static Device g_device;
static plc::ProtocolHandler* g_proto;

// PLC scan engine. Sleeps between tasks; short gaps are busy-waited for 1 ms task accuracy.
static void plcTask(void*) {
    esp_task_wdt_add(nullptr);  // reboot if the engine itself hangs (e.g. stuck I2C)
    plc::PlcState last = plc::PlcState::NoProgram;
    for (;;) {
        esp_task_wdt_reset();
        uint64_t t0 = esp_timer_get_time();
        uint32_t sleepUs = g_rt->step();
        g_hal.noteBusy(static_cast<uint32_t>(esp_timer_get_time() - t0));
        plc::PlcState s = g_rt->state();
        if (s != last) {
            if (s == plc::PlcState::Faulted) {
                auto st = g_rt->status();
                board::logf("FAULT %s task %u pc %lu", plc::faultName(st.fault), st.faultTask, (unsigned long)st.faultPc);
            } else {
                board::logf("state %s", plc::stateName(s));
            }
            last = s;
        }
        if (sleepUs == 0) continue;
        g_hal.idle(sleepUs);
        uint32_t target = sleepUs > 10000 ? 10000 : sleepUs;
        if (target >= 1000) vTaskDelay(pdMS_TO_TICKS(target / 1000));
        else delayMicroseconds(target);
    }
}

void setup() {
    Serial.begin(115200);
    Serial.setDebugOutput(false);  // USB CDC carries the binary protocol only

    auto cfg = M5StamPLC.config();
    cfg.enableModbusSlave = false;  // the PLC program owns RS485
    cfg.enableCan = false;
    cfg.enableSdCard = false;
    M5StamPLC.config(cfg);
    M5StamPLC.begin();
    g_hal.begin();

    uint8_t mac[6];
    esp_read_mac(mac, ESP_MAC_WIFI_STA);
    snprintf(g_name, sizeof g_name, "StamPLC-%02X%02X", mac[4], mac[5]);

    board::rtcLoadToSystem();
    if (!storage::begin()) board::logf("storage init failed");
    settings::load();

    plc::VmEnv env;
    env.nowUs = envNow;
    env.rtcUnix = envRtc;
    env.trace = envTrace;
    if (codestore::begin()) {  // code runs from flash (0.5+); without the partition: heap as before
        env.codePlace = codestore::place;
        env.codeRelease = codestore::release;
    } else {
        board::logf("no plccode partition: code in RAM");
    }
    env.stallUs = codestore::stallUs;
    env.event = [](void*, uint16_t id, uint16_t v) { g_soe.log(static_cast<uint16_t>(plc::soe::kUser + (id < 0xF000 ? id : 0xEFFF)), v); };
    g_soe.setClock(soeClock, nullptr);
    g_soe.log(plc::soe::kPowerUp, 0);
    g_vm = new plc::Vm(env);
    g_rt = new plc::Runtime(g_hal, *g_vm, g_retain, g_store);
    g_rt->setSoe(&g_soe);
    fieldbus::setSoe(&g_soe);
    fieldbus::setDeviceName(g_name);
    g_rt->boot();
    board::logf("boot %s fw %s, state %s", g_name, board::kFirmwareVersion, plc::stateName(g_rt->state()));

    g_proto = new plc::ProtocolHandler(*g_rt, g_store, g_device);
    fieldbus::begin(*g_rt);
    comms::begin(*g_proto);
    display::begin(*g_rt, g_hal, g_name);
    // The scan engine starts last: it runs at top priority on core 1, the same core as setup(), and
    // busy-waits gaps under 1 ms, so a fast task created earlier could starve the rest of setup().
    esp_task_wdt_init(5, true);
    if (xTaskCreatePinnedToCore(plcTask, "splc-plc", 8192, nullptr, configMAX_PRIORITIES - 2, nullptr, 1) != pdPASS)
        board::logf("task splc-plc: no memory");
    board::logf("heap after boot: %lu free, largest block %lu", (unsigned long)esp_get_free_heap_size(),
                (unsigned long)heap_caps_get_largest_free_block(MALLOC_CAP_8BIT));
}

void loop() { vTaskDelete(nullptr); }
