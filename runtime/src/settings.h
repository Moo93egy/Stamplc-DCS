// Device settings edited on the StamPLC screen (factory-firmware style), kept in NVS "dev".
// A downloaded device configuration (protocol.md 4.9) can override the RS485 values.
#pragma once
#include <cstdint>

namespace settings {

struct Settings {
    uint8_t rsUnit = 1;          // Modbus slave address 1..247 (factory 1)
    uint32_t rsBaud = 115200;    // factory 115200 8N1
    char rsParity = 'N';         // N E O
    uint8_t rsStop = 1;
    bool keyBeep = true;         // short beep on button press
    int8_t tzHours = 0;          // display clock offset from UTC
    uint8_t screenOffMin = 0;    // 0 = never
    bool wifiEnabled = true;     // keep credentials but stay off when false
};

void load();
Settings& get();
bool save();
void factoryReset();  // settings + Wi-Fi credentials back to defaults

constexpr uint32_t kBauds[] = {9600, 19200, 38400, 57600, 115200};
constexpr int kBaudCount = 5;

}  // namespace settings
