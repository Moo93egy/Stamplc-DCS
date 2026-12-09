// On-device screen and settings menu (1.14" ST7789, 240x135 landscape), in the style of the
// factory firmware. Runs in a low-priority task on core 0.
//
// Buttons (top of the StamPLC, A left / B middle / C right):
//   pages:      A previous page, C next page, B page action (shown in the footer)
//   settings:   B opens the menu; A/C move, B changes or runs the item, hold B leaves the menu
//   value edit: A/C decrease/increase (hold to repeat), B saves
#include "display.h"
#include "codestore.h"

#include <M5StamPLC.h>
#include <WiFi.h>
#include <esp_system.h>
#include <cstdarg>
#include <ctime>

#include "comms.h"
#include "fieldbus.h"
#include "settings.h"

namespace display {

static plc::Runtime* s_rt;
static board::StamPlcHal* s_hal;
static const char* s_name;

static constexpr int W = 240, H = 135, kTop = 20, kFoot = 124, kLine = 10;
static constexpr uint16_t kBg = TFT_BLACK, kFg = TFT_WHITE, kDim = 0x9CF3, kAccent = 0x05FF, kPanel = 0x18E3;

enum Page { PStatus, PIo, PLog, PWifi, PComms, PSystem, PSettings, PCount };
static const char* kPageNames[PCount] = {"STATUS", "I/O", "LOG", "WI-FI", "COMMS", "SYSTEM", "SETTINGS"};

enum Item { IUnit, IBaud, IParity, IWifi, IAp, IBeep, ITz, IScreen, IRestart, IFactory, ICount };
static const char* kItemNames[ICount] = {"Modbus address", "RS485 baud", "RS485 format", "Wi-Fi",
                                         "Wi-Fi setup AP", "Key beep", "Time zone", "Screen off",
                                         "Restart device", "Factory reset"};

struct Ui {
    int page = PStatus;
    bool menu = false, editing = false, confirm = false;
    int item = 0;
    int editValue = 0;
    int logScroll = 0;
    uint32_t lastInputMs = 0;
    bool screenOn = true;
    bool dirty = true;  // full redraw needed
};
static Ui ui;

static uint16_t stateColor(plc::PlcState s) {
    switch (s) {
        case plc::PlcState::Running: return 0x0560;
        case plc::PlcState::Stopped: return 0xC300;
        case plc::PlcState::Faulted: return TFT_RED;
        default: return 0x4208;
    }
}

// Draws one padded text row so old characters are overwritten without clearing (no flicker).
static void row(LGFX_Device& d, int y, uint16_t fg, const char* fmt, ...) {
    char buf[48];
    va_list ap;
    va_start(ap, fmt);
    int n = vsnprintf(buf, sizeof buf, fmt, ap);
    va_end(ap);
    if (n < 0) n = 0;
    for (int i = n; i < 39 && i < (int)sizeof buf - 1; i++) buf[i] = ' ';
    buf[39] = 0;
    d.setTextColor(fg, kBg);
    d.drawString(buf, 4, y);
}

static void header(LGFX_Device& d, const plc::RuntimeStatus& st) {
    d.fillRect(0, 0, W, kTop - 2, kPanel);
    d.setTextColor(kFg, kPanel);
    d.setTextSize(1);
    d.drawString(kPageNames[ui.page], 4, 5);
    // page dots
    for (int i = 0; i < PCount; i++) {
        int x = 88 + i * 9;
        if (i == ui.page) d.fillCircle(x, 9, 3, kAccent); else d.drawCircle(x, 9, 2, kDim);
    }
    uint16_t c = stateColor(st.state);
    d.fillRoundRect(W - 62, 2, 58, 14, 3, c);
    d.setTextColor(kFg, c);
    const char* s = plc::stateName(st.state);
    d.drawString(st.forceCount ? "FORCED" : s, W - 58, 5);
}

static char s_footKey[64];
static void footer(LGFX_Device& d, const char* a, const char* b, const char* c) {
    char key[64];
    snprintf(key, sizeof key, "%s|%s|%s", a, b, c);
    if (!strcmp(key, s_footKey)) return;
    strlcpy(s_footKey, key, sizeof s_footKey);
    d.fillRect(0, kFoot, W, H - kFoot, kPanel);
    d.setTextColor(kDim, kPanel);
    d.drawString(a, 4, kFoot + 2);
    d.drawCentreString(b, W / 2, kFoot + 2);
    d.drawRightString(c, W - 4, kFoot + 2);
}

static void bits(LGFX_Device& d, int x, int y, const char* label, uint8_t v, int count, uint16_t on, int w = 22) {
    d.setTextColor(kDim, kBg);
    d.drawString(label, x, y + 4);
    for (int i = 0; i < count; i++) {
        int bx = x + 30 + i * (w + 3);
        bool b = v & (1u << i);
        d.fillRoundRect(bx, y, w, 15, 3, b ? on : 0x2104);
        d.setTextColor(b ? TFT_BLACK : kDim);
        d.drawCentreString(String(i + 1), bx + w / 2, y + 4);
    }
}

static void fmtUptime(char* out, size_t cap, uint32_t s) {
    snprintf(out, cap, "%lud %02lu:%02lu:%02lu", (unsigned long)(s / 86400), (unsigned long)(s / 3600 % 24),
             (unsigned long)(s / 60 % 60), (unsigned long)(s % 60));
}

static const char* resetName(esp_reset_reason_t r) {
    switch (r) {
        case ESP_RST_POWERON: return "power-on";
        case ESP_RST_EXT: return "external";
        case ESP_RST_SW: return "software";
        case ESP_RST_PANIC: return "panic";
        case ESP_RST_INT_WDT: return "int watchdog";
        case ESP_RST_TASK_WDT: return "task watchdog";
        case ESP_RST_WDT: return "watchdog";
        case ESP_RST_BROWNOUT: return "brownout";
        default: return "other";
    }
}

static const char* rsModeName(plc::Rs485Mode m) {
    switch (m) {
        case plc::Rs485Mode::RtuSlave: return "RTU slave";
        case plc::Rs485Mode::RtuMaster: return "RTU master";
        default: return "off";
    }
}

static const char* canStateName(uint8_t s) {
    static const char* n[] = {"off", "active", "passive", "BUS OFF"};
    return n[s & 3];
}

// ---------------------------------------------------------------- pages
static void pageStatus(LGFX_Device& d, const plc::RuntimeStatus& st) {
    int y = kTop + 2;
    if (st.state == plc::PlcState::Faulted)
        row(d, y, TFT_RED, "FAULT %s task %u pc %lu", plc::faultName(st.fault), st.faultTask, (unsigned long)st.faultPc);
    else if (st.taskCount)
        row(d, y, kFg, "Program %08lX  %u task%s", (unsigned long)st.buildHash, st.taskCount, st.taskCount > 1 ? "s" : "");
    else
        row(d, y, kDim, "No program loaded");
    y += kLine;
    if (st.taskCount)
        row(d, y, kFg, "Cycle T0 %lu us  max %lu us", (unsigned long)st.tasks[0].lastUs, (unsigned long)st.tasks[0].maxUs);
    else
        row(d, y, kDim, "Download from StamPLC Engineering");
    y += kLine;
    uint8_t ws, ip[4]; int8_t rssi; char ssid[33];
    comms::wifiStatus(ws, ip, rssi, ssid, sizeof ssid);
    if (ws == 2) row(d, y, kFg, "IP %u.%u.%u.%u  %d dBm", ip[0], ip[1], ip[2], ip[3], rssi);
    else if (ws == 1) row(d, y, kDim, "Wi-Fi connecting %.20s", ssid);
    else row(d, y, kDim, "Wi-Fi off  (USB: COM port)");
    y += kLine;
    row(d, y, kFg, "%.1f C   %.2f V   %.3f A", s_hal->tempC(), s_hal->vin(), s_hal->amps());
    bits(d, 4, 66, "IN", s_hal->diBits(), 8, TFT_GREENYELLOW);
    bits(d, 4, 86, "OUT", s_hal->relayBits(), 4, TFT_ORANGE);
    fieldbus::Summary fb = fieldbus::summary();
    row(d, 108, kDim, "RS485 %s %u  TCP %u cl  CAN %s", fb.rsMode == plc::Rs485Mode::Off ? "off" : "addr", fb.unit,
        fb.tcpClients, canStateName(fb.canState));
}

static void pageIo(LGFX_Device& d, const plc::RuntimeStatus& st) {
    bits(d, 4, kTop + 2, "DI", s_hal->diBits(), 8, TFT_GREENYELLOW);
    bits(d, 4, kTop + 21, "RLY", s_hal->relayBits(), 4, TFT_ORANGE);
    uint8_t aux = s_hal->auxBits(), btn = s_hal->buttonBits();
    int y = kTop + 40;
    d.setTextColor(kDim, kBg);
    d.drawString("LED", 4, y + 4);
    const uint16_t rgb[3] = {TFT_RED, TFT_GREEN, TFT_BLUE};
    const char* rgbN[3] = {"R", "G", "B"};
    for (int i = 0; i < 3; i++) {
        bool on = aux & (1u << i);
        d.fillRoundRect(34 + i * 25, y, 22, 15, 3, on ? rgb[i] : 0x2104);
        d.setTextColor(on ? TFT_BLACK : kDim);
        d.drawCentreString(rgbN[i], 45 + i * 25, y + 4);
    }
    bool bz = aux & 0x08;
    d.fillRoundRect(112, y, 40, 15, 3, bz ? TFT_YELLOW : 0x2104);
    d.setTextColor(bz ? TFT_BLACK : kDim);
    d.drawCentreString("BUZ", 132, y + 4);
    const char* bn[3] = {"A", "B", "C"};
    for (int i = 0; i < 3; i++) {
        bool on = btn & (1u << i);
        d.fillRoundRect(162 + i * 25, y, 22, 15, 3, on ? kAccent : 0x2104);
        d.setTextColor(on ? TFT_BLACK : kDim);
        d.drawCentreString(bn[i], 173 + i * 25, y + 4);
    }
    y += 22;
    row(d, y, kFg, "Temp %.1f C  (%%ID4)", s_hal->tempC()); y += kLine;
    row(d, y, kFg, "Supply %.2f V  (%%ID8)", s_hal->vin()); y += kLine;
    row(d, y, kFg, "Out current %.3f A  (%%ID12)", s_hal->amps()); y += kLine;
    row(d, y, st.forceCount ? TFT_YELLOW : kDim, "%u forced value%s", (unsigned)st.forceCount, st.forceCount == 1 ? "" : "s");
}

static void pageLog(LGFX_Device& d) {
    static char lines[24][board::kLogLineLen];
    size_t n = board::logRecent(lines, 24);
    const int rows = 10;
    int maxScroll = n > (size_t)rows ? (int)n - rows : 0;
    if (ui.logScroll > maxScroll) ui.logScroll = maxScroll;
    int first = (int)n - rows - ui.logScroll;
    if (first < 0) first = 0;
    for (int i = 0; i < rows; i++) {
        int idx = first + i;
        const char* t = idx < (int)n ? lines[idx] : "";
        uint16_t c = strstr(t, "FAULT") || strstr(t, "fail") || strstr(t, "invalid") || strstr(t, "rejected") ? TFT_RED : kFg;
        row(d, kTop + 2 + i * kLine, c, "%s", t);
    }
}

static void pageWifi(LGFX_Device& d) {
    uint8_t ws, ip[4]; int8_t rssi; char ssid[33];
    comms::wifiStatus(ws, ip, rssi, ssid, sizeof ssid);
    int y = kTop + 2;
    const char* st = ws == 2 ? "connected" : ws == 1 ? "connecting" : settings::get().wifiEnabled ? "not set up" : "switched off";
    row(d, y, ws == 2 ? TFT_GREENYELLOW : kDim, "State    %s", st); y += kLine;
    row(d, y, kFg, "SSID     %.28s", ssid[0] ? ssid : "-"); y += kLine;
    if (ws == 2) {
        row(d, y, kFg, "IP       %u.%u.%u.%u", ip[0], ip[1], ip[2], ip[3]); y += kLine;
        IPAddress gw = WiFi.gatewayIP(), m = WiFi.subnetMask();
        row(d, y, kFg, "Mask     %u.%u.%u.%u", m[0], m[1], m[2], m[3]); y += kLine;
        row(d, y, kFg, "Gateway  %u.%u.%u.%u", gw[0], gw[1], gw[2], gw[3]); y += kLine;
        row(d, y, kFg, "Signal   %d dBm", rssi); y += kLine;
    } else {
        for (int i = 0; i < 4; i++) { row(d, y, kDim, "%s", ""); y += kLine; }
    }
    row(d, y, kFg, "MAC      %s", WiFi.macAddress().c_str()); y += kLine;
    row(d, y, kFg, "Ports    SPLC 5020  Modbus %u", fieldbus::summary().tcpPort); y += kLine;
    if (comms::apActive()) {
        row(d, y, kAccent, "AP %s", comms::apSsid()); y += kLine;
        row(d, y, kAccent, "Key %s  open 192.168.4.1", comms::apPassword());
    } else {
        row(d, y, kDim, "Hold B: setup access point"); y += kLine;
        row(d, y, kDim, "%s", "");
    }
}

static void pageComms(LGFX_Device& d) {
    fieldbus::Summary s = fieldbus::summary();
    int y = kTop + 2;
    row(d, y, kAccent, "RS485  %s", rsModeName(s.rsMode)); y += kLine;
    row(d, y, kFg, " addr %u%s  %lu %c%u%s", s.unit, s.unitFromProject ? "*" : "", (unsigned long)s.baud,
        s.parity, s.stopBits, s.baudFromProject ? "*" : ""); y += kLine;
    row(d, y, kFg, " rx %lu tx %lu err %lu", (unsigned long)s.rtuRx, (unsigned long)s.rtuTx, (unsigned long)s.rtuErr); y += kLine;
    row(d, y, kAccent, "Modbus TCP  %s", s.tcpServer ? "server on" : "server off"); y += kLine;
    row(d, y, kFg, " port %u unit %u  clients %u", s.tcpPort, s.tcpUnit, s.tcpClients); y += kLine;
    row(d, y, kFg, " req %lu  exceptions %lu", (unsigned long)s.tcpReq, (unsigned long)s.tcpErr); y += kLine;
    row(d, y, kAccent, "CAN  %s", s.canEnabled ? canStateName(s.canState) : "off"); y += kLine;
    if (s.canEnabled)
        row(d, y, kFg, " %luk rx %lu tx %lu err %lu", (unsigned long)(s.canBitrate / 1000), (unsigned long)s.canRxFrames,
            (unsigned long)s.canTxFrames, (unsigned long)s.canErr);
    else
        row(d, y, kDim, " enable in the engineering tool");
    y += kLine;
    if (s.fromJson)
        row(d, y, s.listsActive ? kDim : TFT_YELLOW, "Project cfg: %u map %u poll (%u err)%s", (unsigned)s.mapCount,
            (unsigned)s.pollCount, (unsigned)s.pollErrors, s.listsActive ? "" : " OLD");
    else
        row(d, y, kDim, "Default map  (* = set by project)");
    y += kLine;
    auto mq = fieldbus::mqttStatus();
    if (mq.enabled)
        row(d, y, mq.connected ? kFg : TFT_YELLOW, "MQTT %s sent %lu buf %lu", mq.connected ? "on" : "WAIT", (unsigned long)mq.sent, (unsigned long)mq.queued);
    else
        row(d, y, kDim, "MQTT off");
}

static void pageSystem(LGFX_Device& d, const plc::RuntimeStatus& st) {
    static uint8_t hw = 0;
    static uint32_t hwAt = 0;
    if (!hwAt || millis() - hwAt > 5000) { hw = board::probeHardware(); hwAt = millis() | 1; }
    int y = kTop + 2;
    char up[24];
    fmtUptime(up, sizeof up, millis() / 1000);
    row(d, y, kFg, "%s  fw %s", s_name, board::kFirmwareVersion); y += kLine;
    row(d, y, kFg, "Uptime   %s", up); y += kLine;
    row(d, y, kFg, "Heap     %lu free, %lu min", (unsigned long)(esp_get_free_heap_size() / 1024),
        (unsigned long)(esp_get_minimum_free_heap_size() / 1024)); y += kLine;
    row(d, y, kFg, "PLC load %u%%   chip %.0f C", s_hal->cpuLoad(), board::chipTempC()); y += kLine;
    {
        int slot = codestore::runningSlot();
        if (slot >= 0) row(d, y, kFg, "Code     flash slot %c, max %lu KiB", 'A' + slot, (unsigned long)(codestore::slotBytes() / 1024));
        else row(d, y, kDim, "Code     %s", codestore::available() ? "-" : "in RAM (old partitions)");
        y += kLine;
    }
    row(d, y, kFg, "Reset    %s", resetName(esp_reset_reason())); y += kLine;
    static const char* chips[5] = {"IO", "IO2", "PWR", "TMP", "RTC"};
    char line[48] = "Chips   ";
    for (int i = 0; i < 5; i++) {
        strlcat(line, " ", sizeof line);
        strlcat(line, chips[i], sizeof line);
        strlcat(line, (hw & (1u << i)) ? "+" : "!", sizeof line);
    }
    row(d, y, (hw & 0x1F) == 0x1F ? kFg : TFT_YELLOW, "%s", line); y += kLine;
    time_t t = time(nullptr);
    if (t > 1600000000) {
        t += settings::get().tzHours * 3600;
        struct tm tmv;
        gmtime_r(&t, &tmv);
        row(d, y, kFg, "Clock    %04d-%02d-%02d %02d:%02d:%02d", tmv.tm_year + 1900, tmv.tm_mon + 1, tmv.tm_mday,
            tmv.tm_hour, tmv.tm_min, tmv.tm_sec);
    } else {
        row(d, y, kDim, "Clock    not set (set from the tool)");
    }
    y += kLine;
    row(d, y, kFg, "Retain writes %lu", (unsigned long)st.retainWrites); y += kLine;
    row(d, y, kDim, "+ chip answers   ! no answer");
}

static void itemValue(int i, char* out, size_t cap, int editVal) {
    const settings::Settings& s = settings::get();
    switch (i) {
        case IUnit: snprintf(out, cap, "%d", editVal >= 0 ? editVal : s.rsUnit); break;
        case IBaud: snprintf(out, cap, "%lu", (unsigned long)settings::kBauds[editVal >= 0 ? editVal : 0]); break;
        case IParity: {
            static const char* f[] = {"8N1", "8E1", "8O1", "8N2"};
            int k = editVal >= 0 ? editVal : (s.rsStop == 2 ? 3 : s.rsParity == 'E' ? 1 : s.rsParity == 'O' ? 2 : 0);
            snprintf(out, cap, "%s", f[k]);
            break;
        }
        case IWifi: snprintf(out, cap, "%s", s.wifiEnabled ? "on" : "off"); break;
        case IAp: snprintf(out, cap, "%s", comms::apActive() ? "running" : "start"); break;
        case IBeep: snprintf(out, cap, "%s", s.keyBeep ? "on" : "off"); break;
        case ITz: { int v = editVal != -100 ? editVal : s.tzHours; snprintf(out, cap, "UTC%+d", v); break; }
        case IScreen: {
            static const uint8_t m[] = {0, 1, 5, 10};
            int k = editVal >= 0 ? editVal : 0;
            if (m[k]) snprintf(out, cap, "%u min", m[k]); else snprintf(out, cap, "never");
            break;
        }
        default: out[0] = 0;
    }
}

static int baudIndex(uint32_t b) {
    for (int i = 0; i < settings::kBaudCount; i++) if (settings::kBauds[i] == b) return i;
    return settings::kBaudCount - 1;
}

static int screenIndex(uint8_t m) { return m >= 10 ? 3 : m >= 5 ? 2 : m >= 1 ? 1 : 0; }

static bool s_settingsDirty = true;
static void pageSettings(LGFX_Device& d) {
    const int rows = 10;
    int first = ui.item >= rows ? ui.item - rows + 1 : 0;
    const settings::Settings& s = settings::get();
    for (int r = 0; r < rows; r++) {
        int i = first + r;
        int y = kTop + 2 + r * kLine;
        if (i >= ICount) { row(d, y, kDim, "%s", ""); continue; }
        char val[20];
        int ev = -1;
        if (ui.editing && i == ui.item) ev = ui.editValue;
        else if (i == IBaud) ev = baudIndex(s.rsBaud);
        else if (i == IScreen) ev = screenIndex(s.screenOffMin);
        if (i == ITz && !(ui.editing && i == ui.item)) ev = -100;
        itemValue(i, val, sizeof val, ev);
        bool sel = ui.menu && i == ui.item;
        uint16_t bg = sel ? (ui.editing ? 0x8400 : kAccent) : kBg;
        uint16_t fg = sel ? TFT_BLACK : (i >= IRestart ? kDim : kFg);
        char buf[48];
        snprintf(buf, sizeof buf, "%-16s %-20s", kItemNames[i], val);
        buf[38] = 0;
        static char cache[10][48];
        static uint16_t cacheBg[10];
        if (!s_settingsDirty && cacheBg[r] == bg && !strcmp(cache[r], buf)) continue;
        strlcpy(cache[r], buf, sizeof cache[r]);
        cacheBg[r] = bg;
        d.fillRect(0, y - 1, W, kLine, bg);
        d.setTextColor(fg, bg);
        d.drawString(buf, 4, y);
    }
    s_settingsDirty = false;
}

// ---------------------------------------------------------------- input
static void applyEdit() {
    settings::Settings& s = settings::get();
    bool rs = false;
    switch (ui.item) {
        case IUnit: rs = s.rsUnit != ui.editValue; s.rsUnit = static_cast<uint8_t>(ui.editValue); break;
        case IBaud: rs = true; s.rsBaud = settings::kBauds[ui.editValue]; break;
        case IParity: {
            rs = true;
            static const char p[] = {'N', 'E', 'O', 'N'};
            s.rsParity = p[ui.editValue];
            s.rsStop = ui.editValue == 3 ? 2 : 1;
            break;
        }
        case ITz: s.tzHours = static_cast<int8_t>(ui.editValue); break;
        case IScreen: { static const uint8_t m[] = {0, 1, 5, 10}; s.screenOffMin = m[ui.editValue]; break; }
    }
    settings::save();
    if (rs) fieldbus::reapply();
    board::logf("setting %s changed", kItemNames[ui.item]);
}

static void startEdit() {
    const settings::Settings& s = settings::get();
    switch (ui.item) {
        case IUnit: ui.editValue = s.rsUnit; break;
        case IBaud: ui.editValue = baudIndex(s.rsBaud); break;
        case IParity: ui.editValue = s.rsStop == 2 ? 3 : s.rsParity == 'E' ? 1 : s.rsParity == 'O' ? 2 : 0; break;
        case ITz: ui.editValue = s.tzHours; break;
        case IScreen: ui.editValue = screenIndex(s.screenOffMin); break;
    }
    ui.editing = true;
}

static void stepEdit(int dir) {
    switch (ui.item) {
        case IUnit: ui.editValue += dir; if (ui.editValue < 1) ui.editValue = 247; if (ui.editValue > 247) ui.editValue = 1; break;
        case IBaud: ui.editValue = (ui.editValue + dir + settings::kBaudCount) % settings::kBaudCount; break;
        case IParity: ui.editValue = (ui.editValue + dir + 4) % 4; break;
        case ITz: ui.editValue += dir; if (ui.editValue < -12) ui.editValue = 14; if (ui.editValue > 14) ui.editValue = -12; break;
        case IScreen: ui.editValue = (ui.editValue + dir + 4) % 4; break;
    }
}

static void activateItem() {
    settings::Settings& s = settings::get();
    switch (ui.item) {
        case IUnit: case IBaud: case IParity: case ITz: case IScreen: startEdit(); break;
        case IWifi:
            s.wifiEnabled = !s.wifiEnabled;
            settings::save();
            comms::setWifiEnabled(s.wifiEnabled);
            break;
        case IAp: if (comms::apActive()) comms::apStop(); else comms::apStart(); break;
        case IBeep: s.keyBeep = !s.keyBeep; settings::save(); break;
        case IRestart: case IFactory: ui.confirm = true; break;
    }
}

static void handleEvents(uint8_t ev, bool& redrawAll) {
    bool clickA = ev & 0x01, clickB = ev & 0x02, clickC = ev & 0x04, holdA = ev & 0x10, holdB = ev & 0x20, holdC = ev & 0x40;
    if (ui.confirm) {
        if (holdB) {
            if (ui.item == IFactory) {
                board::logf("factory reset of settings");
                settings::factoryReset();
            }
            board::logf("restart from screen");
            delay(200);
            ESP.restart();
        }
        if (clickA || clickB || clickC) ui.confirm = false;
        redrawAll = true;
        return;
    }
    if (ui.editing) {
        if (clickA || holdA) stepEdit(-1);
        if (clickC || holdC) stepEdit(+1);
        if (clickB) { applyEdit(); ui.editing = false; }
        if (holdB) ui.editing = false;  // cancel
        return;
    }
    if (ui.menu) {
        if (clickA) ui.item = (ui.item + ICount - 1) % ICount;
        if (clickC) ui.item = (ui.item + 1) % ICount;
        if (clickB) activateItem();
        if (holdB) { ui.menu = false; redrawAll = true; }
        return;
    }
    if (clickA) { ui.page = (ui.page + PCount - 1) % PCount; redrawAll = true; }
    if (clickC) { ui.page = (ui.page + 1) % PCount; redrawAll = true; }
    if (clickB) {
        if (ui.page == PSettings) { ui.menu = true; ui.item = 0; redrawAll = true; }
        else if (ui.page == PLog) ui.logScroll += 5;
    }
    if (holdB) {
        if (ui.page == PLog) ui.logScroll = 0;
        else if (ui.page == PWifi) { if (comms::apActive()) comms::apStop(); else comms::apStart(); }
    }
}

static void drawFooter(LGFX_Device& d) {
    if (ui.confirm) { footer(d, "cancel", "HOLD B to confirm", "cancel"); return; }
    if (ui.editing) { footer(d, "< -", "B save", "+ >"); return; }
    if (ui.menu) { footer(d, "< up", "B select / hold exit", "down >"); return; }
    const char* b = "";
    switch (ui.page) {
        case PLog: b = "B older / hold newest"; break;
        case PWifi: b = comms::apActive() ? "hold B: stop AP" : "hold B: setup AP"; break;
        case PSettings: b = "B: open menu"; break;
    }
    footer(d, "< prev", b, "next >");
}

static void setBacklight(bool on) {
    board::I2cLock l;  // backlight is on the I2C IO expander
    M5StamPLC.setBacklight(on);
}

static void task(void*) {
    auto& d = M5StamPLC.Display();
    setBacklight(true);
    // The panel is mounted landscape: M5GFX applies the board's rotation offset, so rotation 0 is
    // 240x135. Guard against a library that does not.
    d.setRotation(0);
    if (d.width() < d.height()) d.setRotation(1);
    d.fillScreen(kBg);
    d.setTextFont(1);
    d.setTextSize(1);
    ui.lastInputMs = millis();
    int lastPage = -1;
    bool lastMenu = false;
    plc::PlcState lastState = static_cast<plc::PlcState>(0xFF);
    size_t lastForces = SIZE_MAX;
    for (;;) {
        uint8_t ev = s_hal->takeButtonEvents();
        bool redrawAll = false;
        if (ev) {
            ui.lastInputMs = millis();
            if (settings::get().keyBeep) s_hal->keyBeep();
            if (!ui.screenOn) {  // first press only wakes the screen
                ui.screenOn = true;
                setBacklight(true);
                ev = 0;
            }
            if (ev) handleEvents(ev, redrawAll);
        }
        if ((ui.menu || ui.editing) && millis() - ui.lastInputMs > 30000) { ui.menu = ui.editing = ui.confirm = false; redrawAll = true; }
        uint8_t off = settings::get().screenOffMin;
        if (ui.screenOn && off && millis() - ui.lastInputMs > off * 60000UL) {
            ui.screenOn = false;
            setBacklight(false);
        }
        if (!ui.screenOn) { vTaskDelay(pdMS_TO_TICKS(50)); continue; }

        plc::RuntimeStatus st = s_rt->status();
        if (redrawAll || ui.page != lastPage || ui.menu != lastMenu) {
            d.fillRect(0, kTop - 2, W, kFoot - kTop + 2, kBg);
            s_footKey[0] = 0;
            s_settingsDirty = true;
            lastPage = ui.page;
            lastMenu = ui.menu;
            lastState = static_cast<plc::PlcState>(0xFF);
        }
        if (st.state != lastState || st.forceCount != lastForces || ev) {
            header(d, st);
            lastState = st.state;
            lastForces = st.forceCount;
        }
        // auto-repeat for A/C held while editing a value
        static uint32_t holdStart = 0, lastRepeat = 0;
        uint8_t held = s_hal->buttonBits() & 0x05;
        if (ui.editing && held) {
            uint32_t now = millis();
            if (!holdStart) holdStart = now;
            if (now - holdStart > 600 && now - lastRepeat > 80) {
                stepEdit(held & 1 ? -1 : +1);
                lastRepeat = now;
                ui.lastInputMs = now;
            }
        } else {
            holdStart = 0;
        }
        if (ui.confirm) {
            if (redrawAll || ev) {
                d.fillRoundRect(30, 45, 180, 40, 6, TFT_RED);
                d.setTextColor(kFg, TFT_RED);
                d.drawCentreString(ui.item == IFactory ? "Factory reset settings?" : "Restart the StamPLC?", W / 2, 52);
                d.drawCentreString("Hold B to confirm", W / 2, 68);
            }
            drawFooter(d);
            vTaskDelay(pdMS_TO_TICKS(50));
            continue;
        }
        switch (ui.page) {
            case PStatus: pageStatus(d, st); break;
            case PIo: pageIo(d, st); break;
            case PLog: pageLog(d); break;
            case PWifi: pageWifi(d); break;
            case PComms: pageComms(d); break;
            case PSystem: pageSystem(d, st); break;
            case PSettings: pageSettings(d); break;
        }
        drawFooter(d);
        // fast refresh while the user is pressing buttons, slower otherwise
        vTaskDelay(pdMS_TO_TICKS(millis() - ui.lastInputMs < 2000 ? 50 : 250));
    }
}

void begin(plc::Runtime& rt, board::StamPlcHal& hal, const char* deviceName) {
    s_rt = &rt; s_hal = &hal; s_name = deviceName;
    if (xTaskCreatePinnedToCore(task, "splc-lcd", 8192, nullptr, 1, nullptr, 0) != pdPASS) board::logf("task splc-lcd: no memory");
}

}  // namespace display
