// Board layer for the M5Stack StamPLC (K141). Everything that touches hardware lives here.
#pragma once
#include <Arduino.h>
#include <freertos/FreeRTOS.h>
#include <freertos/semphr.h>
#include "plc/runtime.h"

namespace board {

constexpr const char* kFirmwareVersion = "0.5.1";

// Serialises access to the internal I2C bus (IO expanders, RTC, INA226, LM75B).
struct I2cLock {
    I2cLock();
    ~I2cLock();
};

class StamPlcHal : public plc::IHal {
public:
    void begin();
    uint64_t nowUs() override;
    void readInputs(uint8_t* I) override;
    void writeOutputs(const uint8_t* Q) override;
    void safeState() override;
    void idle(uint32_t budgetUs) override;

    // cached values for the display
    uint8_t diBits() const { return di_; }
    uint8_t relayBits() const { return relays_; }
    float tempC() const { return temp_; }
    float vin() const { return vin_; }
    float amps() const { return amps_; }
    uint8_t buttonBits() const { return buttons_; }
    uint8_t auxBits() const { return aux_; }
    // Button events for the screen menu, collected by idle(): bit0..2 click A/B/C, bit4..6 hold A/B/C
    uint8_t takeButtonEvents();
    // Short key beep, only when the PLC program does not drive the buzzer (%QX1.3)
    void keyBeep();
    // PLC core load over the last ~1 s, percent (busy time of the scan engine)
    void noteBusy(uint32_t busyUs);
    uint8_t cpuLoad() const { return load_; }

private:
    void applyOutputs(uint8_t relays, uint8_t aux, bool force);
    volatile uint8_t di_ = 0, buttons_ = 0, relays_ = 0xFF, aux_ = 0xFF;
    volatile float temp_ = 0, vin_ = 0, amps_ = 0;
    uint32_t lastButtonsMs_ = 0, lastSensorsMs_ = 0;
    uint8_t sensorPhase_ = 0;
    volatile uint8_t events_ = 0;
    uint64_t busyAcc_ = 0, loadWindowStartUs_ = 0;
    volatile uint8_t load_ = 0;
};

// Probe the on-board I2C chips; returns the DIAG hw_ok bits (b0 AW9523 .. b4 RX8130, b5 LCD, b6 SD)
uint8_t probeHardware();
float chipTempC();

// RTC helpers (RX8130CE + system clock)
int64_t rtcUnix();            // 0 if the clock was never set
bool rtcSet(int64_t unixSeconds);
void rtcLoadToSystem();       // at boot: RX8130 -> system time

// Log ring buffer (TRACE_I/TRACE_F and runtime events), drained by LOG_READ.
void logf(const char* fmt, ...);
size_t logDrain(char* out, size_t cap);
// Non-destructive copy of the newest log lines for the screen (oldest first). Returns count.
constexpr size_t kLogLineLen = 40;
size_t logRecent(char (*lines)[kLogLineLen], size_t maxLines);

}  // namespace board
