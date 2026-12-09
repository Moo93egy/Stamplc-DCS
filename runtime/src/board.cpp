#include "board.h"

#include <M5StamPLC.h>
#include <Wire.h>
#include <esp_timer.h>
#include <sys/time.h>
#include <cstdarg>
#include <ctime>

namespace board {

static SemaphoreHandle_t s_i2c = nullptr;
I2cLock::I2cLock() {
    if (!s_i2c) s_i2c = xSemaphoreCreateRecursiveMutex();
    xSemaphoreTakeRecursive(s_i2c, portMAX_DELAY);
}
I2cLock::~I2cLock() { xSemaphoreGiveRecursive(s_i2c); }

// AW9523B pin numbers (M5StamPLC library): relays 0..3, inputs 4..7 and 12..15
static constexpr uint8_t kInputPins[8] = {4, 5, 6, 7, 12, 13, 14, 15};

void StamPlcHal::begin() {
    I2cLock l;
    applyOutputs(0, 0, true);
}

uint64_t StamPlcHal::nowUs() { return static_cast<uint64_t>(esp_timer_get_time()); }

void StamPlcHal::readInputs(uint8_t* I) {
    uint16_t raw;
    {
        I2cLock l;
        raw = M5StamPLC.getIOExpanderB().inputGPIO();
    }
    uint8_t di = 0;
    for (int i = 0; i < 8; i++) if (raw & (1u << kInputPins[i])) di |= static_cast<uint8_t>(1u << i);
    di_ = di;
    I[plc::io::kDiByte] = di;
    I[plc::io::kButtonByte] = buttons_;
    plc::putReal(I + plc::io::kTempOffset, temp_);
    plc::putReal(I + plc::io::kVinOffset, vin_);
    plc::putReal(I + plc::io::kCurrentOffset, amps_);
}

void StamPlcHal::applyOutputs(uint8_t relays, uint8_t aux, bool force) {
    relays &= 0x0F;
    aux &= 0x0F;
    if (force || relays != relays_) {
        M5StamPLC.getIOExpanderB().outputGPIO(relays);  // port0 bits 0-3 = relays; other bits are inputs
        relays_ = relays;
    }
    if (force || (aux & 0x07) != (aux_ & 0x07)) {
        M5StamPLC.setStatusLight(aux & 1, (aux >> 1) & 1, (aux >> 2) & 1);
    }
    if (force || (aux & 0x08) != (aux_ & 0x08)) {
        if (aux & 0x08) M5StamPLC.tone(2700); else M5StamPLC.noTone();
    }
    aux_ = aux;
}

void StamPlcHal::writeOutputs(const uint8_t* Q) {
    I2cLock l;
    applyOutputs(Q[plc::io::kRelayByte], Q[plc::io::kAuxByte], false);
}

void StamPlcHal::safeState() {
    I2cLock l;
    applyOutputs(0, 0, true);
}

// Slow housekeeping between PLC tasks: buttons every 10 ms, one sensor every 100 ms.
void StamPlcHal::idle(uint32_t budgetUs) {
    if (budgetUs < 1500) return;  // not enough slack before the next task
    uint32_t ms = millis();
    if (ms - lastButtonsMs_ >= 10) {
        lastButtonsMs_ = ms;
        I2cLock l;
        M5StamPLC.update();
        buttons_ = (M5StamPLC.BtnA().isPressed() ? 1 : 0) | (M5StamPLC.BtnB().isPressed() ? 2 : 0) |
                   (M5StamPLC.BtnC().isPressed() ? 4 : 0);
        uint8_t ev = (M5StamPLC.BtnA().wasClicked() ? 0x01 : 0) | (M5StamPLC.BtnB().wasClicked() ? 0x02 : 0) |
                     (M5StamPLC.BtnC().wasClicked() ? 0x04 : 0) | (M5StamPLC.BtnA().wasHold() ? 0x10 : 0) |
                     (M5StamPLC.BtnB().wasHold() ? 0x20 : 0) | (M5StamPLC.BtnC().wasHold() ? 0x40 : 0);
        if (ev) events_ |= ev;
        return;
    }
    if (ms - lastSensorsMs_ >= 100) {
        lastSensorsMs_ = ms;
        I2cLock l;
        switch (sensorPhase_++ % 3) {
            case 0: temp_ = M5StamPLC.getTemp(); break;
            case 1: vin_ = M5StamPLC.getPowerVoltage(); break;
            default: amps_ = M5StamPLC.getIoSocketOutputCurrent(); break;
        }
    }
}

uint8_t StamPlcHal::takeButtonEvents() {
    uint8_t e = __atomic_exchange_n(&events_, 0, __ATOMIC_ACQ_REL);
    return e;
}

void StamPlcHal::keyBeep() {
    if (aux_ & 0x08) return;  // the program owns the buzzer right now
    M5StamPLC.tone(4000, 25);  // buzzer is a plain GPIO (G44), no I2C
}

void StamPlcHal::noteBusy(uint32_t busyUs) {
    uint64_t now = nowUs();
    busyAcc_ += busyUs;
    if (!loadWindowStartUs_) loadWindowStartUs_ = now;
    uint64_t win = now - loadWindowStartUs_;
    if (win >= 1000000) {
        uint64_t pct = busyAcc_ * 100 / win;
        load_ = static_cast<uint8_t>(pct > 100 ? 100 : pct);
        busyAcc_ = 0;
        loadWindowStartUs_ = now;
    }
}

uint8_t probeHardware() {
    static const uint8_t addr[5] = {0x59, 0x43, 0x40, 0x48, 0x32};
    uint8_t ok = 0;
    I2cLock l;
    for (int i = 0; i < 5; i++) {
        Wire.beginTransmission(addr[i]);
        if (Wire.endTransmission() == 0) ok |= static_cast<uint8_t>(1u << i);
    }
    ok |= 1u << 5;  // LCD: write-only SPI panel, initialised by M5GFX at boot
    return ok;      // b6 microSD: card slot not used by this firmware
}

float chipTempC() { return temperatureRead(); }

// ---------------------------------------------------------------- RTC
int64_t rtcUnix() {
    time_t t = time(nullptr);
    return t > 1600000000 ? static_cast<int64_t>(t) : 0;
}

bool rtcSet(int64_t unixSeconds) {
    if (unixSeconds < 1600000000) return false;
    timeval tv{static_cast<time_t>(unixSeconds), 0};
    settimeofday(&tv, nullptr);
    time_t t = static_cast<time_t>(unixSeconds);
    struct tm tmv;
    gmtime_r(&t, &tmv);
    I2cLock l;
    M5StamPLC.setRtcTime(&tmv);
    return true;
}

void rtcLoadToSystem() {
    struct tm tmv = {};
    {
        I2cLock l;
        M5StamPLC.getRtcTime(&tmv);
    }
    // RTC holds UTC; mktime uses TZ, which is UTC by default on ESP32
    time_t t = mktime(&tmv);
    if (t > 1600000000) {
        timeval tv{t, 0};
        settimeofday(&tv, nullptr);
    }
}

// ---------------------------------------------------------------- log ring
static char s_log[4096];
static size_t s_head = 0, s_len = 0;
static portMUX_TYPE s_logMux = portMUX_INITIALIZER_UNLOCKED;
static constexpr size_t kScreenLines = 24;
static char s_lines[kScreenLines][kLogLineLen];
static size_t s_lineHead = 0, s_lineCount = 0;

void logf(const char* fmt, ...) {
    char line[160];
    uint32_t ms = millis();
    int n = snprintf(line, sizeof line, "[%lu.%03lu] ", static_cast<unsigned long>(ms / 1000), static_cast<unsigned long>(ms % 1000));
    va_list ap;
    va_start(ap, fmt);
    n += vsnprintf(line + n, sizeof line - n, fmt, ap);
    va_end(ap);
    if (n > static_cast<int>(sizeof line) - 2) n = sizeof line - 2;
    line[n++] = '\n';
    portENTER_CRITICAL(&s_logMux);
    for (int i = 0; i < n; i++) {
        s_log[(s_head + s_len) % sizeof s_log] = line[i];
        if (s_len < sizeof s_log) s_len++;
        else s_head = (s_head + 1) % sizeof s_log;  // overwrite oldest
    }
    portEXIT_CRITICAL(&s_logMux);
    // screen copy: newest lines, timestamp stripped
    const char* body = strchr(line, ']');
    body = body ? body + 2 : line;
    portENTER_CRITICAL(&s_logMux);
    char* dst = s_lines[s_lineHead];
    size_t k = 0;
    for (; body[k] && body[k] != '\n' && k < kLogLineLen - 1; k++) dst[k] = body[k];
    dst[k] = 0;
    s_lineHead = (s_lineHead + 1) % kScreenLines;
    if (s_lineCount < kScreenLines) s_lineCount++;
    portEXIT_CRITICAL(&s_logMux);
}

size_t logRecent(char (*lines)[kLogLineLen], size_t maxLines) {
    portENTER_CRITICAL(&s_logMux);
    size_t n = s_lineCount < maxLines ? s_lineCount : maxLines;
    for (size_t i = 0; i < n; i++) {
        size_t idx = (s_lineHead + kScreenLines - n + i) % kScreenLines;
        memcpy(lines[i], s_lines[idx], kLogLineLen);
    }
    portEXIT_CRITICAL(&s_logMux);
    return n;
}

size_t logDrain(char* out, size_t cap) {
    portENTER_CRITICAL(&s_logMux);
    size_t n = s_len < cap ? s_len : cap;
    for (size_t i = 0; i < n; i++) out[i] = s_log[(s_head + i) % sizeof s_log];
    s_head = (s_head + n) % sizeof s_log;
    s_len -= n;
    portEXIT_CRITICAL(&s_logMux);
    return n;
}

}  // namespace board
