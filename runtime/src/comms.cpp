#include "comms.h"

#include <Arduino.h>
#include <WiFi.h>
#include <WiFiUdp.h>
#include <WebServer.h>
#include <esp_random.h>
#include "settings.h"
#include "board.h"
#include "storage.h"

namespace comms {

static plc::ProtocolHandler* s_handler = nullptr;
static SemaphoreHandle_t s_handlerMu = nullptr;  // one request at a time across transports
static volatile bool s_reboot = false;
static volatile uint32_t s_lastRxMs = 0;
static char s_ssid[33] = {0}, s_pass[65] = {0};
static volatile bool s_wifiEnabled = false;
// static IP / hostname (from the device configuration document)
static bool s_dhcp = true;
static uint8_t s_ip[4], s_mask[4], s_gw[4];
static char s_hostname[33] = {0};
static void applyNet() {
    if (s_hostname[0]) WiFi.setHostname(s_hostname);
    if (s_dhcp) WiFi.config(INADDR_NONE, INADDR_NONE, INADDR_NONE);
    else WiFi.config(IPAddress(s_ip[0], s_ip[1], s_ip[2], s_ip[3]), IPAddress(s_gw[0], s_gw[1], s_gw[2], s_gw[3]),
                     IPAddress(s_mask[0], s_mask[1], s_mask[2], s_mask[3]), IPAddress(s_gw[0], s_gw[1], s_gw[2], s_gw[3]));
}
static void startSta() {
    WiFi.disconnect(true);
    WiFi.mode(apActive() ? WIFI_AP_STA : WIFI_STA);
    applyNet();
    WiFi.setSleep(false);  // lower latency for online monitoring
    WiFi.begin(s_ssid, s_pass);
    s_wifiEnabled = true;
    board::logf("wifi connecting to %s", s_ssid);
}

bool rebootRequested() { return s_reboot; }
void requestReboot() { s_reboot = true; }
bool sessionActive() { return s_lastRxMs && millis() - s_lastRxMs < 5000; }

// Handle one decoded frame; returns encoded response length.
static size_t dispatch(const plc::FrameDecoder& d, uint8_t* out, int session) {
    s_lastRxMs = millis();
    xSemaphoreTake(s_handlerMu, portMAX_DELAY);
    s_handler->select(session);
    size_t n = s_handler->handleFrame(d, out);
    xSemaphoreGive(s_handlerMu);
    return n;
}

static void finishReboot() {
    if (s_reboot) {
        board::logf("reboot requested");
        delay(200);
        ESP.restart();
    }
}

// ---------------------------------------------------------------- USB CDC
static void usbTask(void*) {
    static plc::FrameDecoder dec;
    static uint8_t out[plc::proto::kMaxPayload + 8];
    for (;;) {
        int avail = Serial.available();
        if (avail <= 0) { vTaskDelay(1); continue; }
        while (avail-- > 0) {
            int c = Serial.read();
            if (c < 0) break;
            if (dec.feed(static_cast<uint8_t>(c))) {
                size_t n = dispatch(dec, out, 0);
                Serial.write(out, n);
                Serial.flush();
                finishReboot();
            }
        }
    }
}

// ---------------------------------------------------------------- TCP 5020 + UDP 5021
static WiFiServer s_server(5020);
static WiFiUDP s_udp;

static void netTask(void*) {
    static plc::FrameDecoder dec;
    static uint8_t out[plc::proto::kMaxPayload + 8];
    static uint8_t buf[512];
    WiFiClient client;
    bool serverUp = false;
    wl_status_t lastStatus = WL_IDLE_STATUS;
    uint32_t lastReconnect = 0;
    for (;;) {
        if (!s_wifiEnabled) {
            if (serverUp) { client.stop(); s_server.end(); s_udp.stop(); serverUp = false; }
            vTaskDelay(pdMS_TO_TICKS(200));
            continue;
        }
        wl_status_t st = WiFi.status();
        if (st != lastStatus) {
            if (st == WL_CONNECTED) board::logf("wifi connected, ip %s", WiFi.localIP().toString().c_str());
            else if (lastStatus == WL_CONNECTED) board::logf("wifi lost");
            lastStatus = st;
        }
        if (st != WL_CONNECTED) {
            if (serverUp) { client.stop(); s_server.end(); s_udp.stop(); serverUp = false; }
            if (millis() - lastReconnect > 10000) { lastReconnect = millis(); WiFi.reconnect(); }
            vTaskDelay(pdMS_TO_TICKS(100));
            continue;
        }
        if (!serverUp) {
            s_server.begin();
            s_server.setNoDelay(true);
            s_udp.begin(5021);
            serverUp = true;
        }
        ntpTick();
        // discovery: "SPLC" -> unframed HELLO payload
        int pkt = s_udp.parsePacket();
        if (pkt == 4) {
            char m[4];
            s_udp.read(reinterpret_cast<uint8_t*>(m), 4);
            if (memcmp(m, "SPLC", 4) == 0) {
                xSemaphoreTake(s_handlerMu, portMAX_DELAY);
                size_t n = s_handler->helloPayload(out);
                xSemaphoreGive(s_handlerMu);
                s_udp.beginPacket(s_udp.remoteIP(), s_udp.remotePort());
                s_udp.write(out, n);
                s_udp.endPacket();
            }
        } else if (pkt > 0) {
            s_udp.flush();
        }
        // one TCP client at a time; a new connection replaces the old one
        WiFiClient incoming = s_server.available();
        if (incoming) {
            if (client) client.stop();
            client = incoming;
            client.setNoDelay(true);
            xSemaphoreTake(s_handlerMu, portMAX_DELAY);
            s_handler->openSession(1, false);  // network session: password needed if one is set
            xSemaphoreGive(s_handlerMu);
            dec = plc::FrameDecoder();
            board::logf("tcp client %s", client.remoteIP().toString().c_str());
        }
        if (client && client.connected()) {
            int n = client.available();
            if (n > 0) {
                n = client.read(buf, n > (int)sizeof buf ? sizeof buf : n);
                for (int i = 0; i < n; i++) {
                    if (dec.feed(buf[i])) {
                        size_t m = dispatch(dec, out, 1);
                        client.write(out, m);
                        finishReboot();
                    }
                }
                continue;  // drain quickly while data flows
            }
        }
        vTaskDelay(pdMS_TO_TICKS(2));
    }
}

// ---------------------------------------------------------------- Wi-Fi
bool wifiConfigure(const char* ssid, const char* pass) {
    if (!storage::saveWifi(ssid, pass)) return false;
    strlcpy(s_ssid, ssid, sizeof s_ssid);
    strlcpy(s_pass, pass, sizeof s_pass);
    if (!s_ssid[0] || !settings::get().wifiEnabled) {
        s_wifiEnabled = false;
        WiFi.disconnect(true);
        WiFi.mode(apActive() ? WIFI_AP : WIFI_OFF);
        return true;
    }
    startSta();
    return true;
}

void wifiStatus(uint8_t& state, uint8_t ip[4], int8_t& rssi, char* ssid, size_t cap) {
    strlcpy(ssid, s_ssid, cap);
    if (!s_wifiEnabled) { state = 0; rssi = 0; memset(ip, 0, 4); return; }
    if (WiFi.status() == WL_CONNECTED) {
        state = 2;
        IPAddress a = WiFi.localIP();
        for (int i = 0; i < 4; i++) ip[i] = a[i];
        rssi = static_cast<int8_t>(WiFi.RSSI());
    } else {
        state = 1; rssi = 0; memset(ip, 0, 4);
    }
}

void setNetConfig(bool dhcp, const uint8_t ip[4], const uint8_t mask[4], const uint8_t gw[4], const char* hostname) {
    bool changed = dhcp != s_dhcp || memcmp(ip, s_ip, 4) || memcmp(mask, s_mask, 4) || memcmp(gw, s_gw, 4) ||
                   strcmp(hostname ? hostname : "", s_hostname);
    if (!changed) return;
    s_dhcp = dhcp;
    memcpy(s_ip, ip, 4); memcpy(s_mask, mask, 4); memcpy(s_gw, gw, 4);
    strlcpy(s_hostname, hostname ? hostname : "", sizeof s_hostname);
    if (dhcp) board::logf("net: DHCP%s%s", s_hostname[0] ? ", hostname " : "", s_hostname);
    else board::logf("net: static %u.%u.%u.%u", ip[0], ip[1], ip[2], ip[3]);
    if (s_wifiEnabled) startSta();
}

void setWifiEnabled(bool on) {
    if (on && s_ssid[0]) startSta();
    else if (!on) {
        s_wifiEnabled = false;
        WiFi.disconnect(true);
        WiFi.mode(apActive() ? WIFI_AP : WIFI_OFF);
        board::logf("wifi switched off");
    }
}

bool wifiHasCredentials() { return s_ssid[0] != 0; }

// ---------------------------------------------------------------- setup access point
static WebServer* s_web = nullptr;
static volatile bool s_ap = false;
static char s_apSsid[33], s_apPass[12];
static TaskHandle_t s_apTask = nullptr;
static char s_newSsid[33], s_newPass[65];
static volatile uint32_t s_apSaveAtMs = 0;

bool apActive() { return s_ap; }
const char* apSsid() { return s_apSsid; }
const char* apPassword() { return s_apPass; }

static String htmlEscape(const String& in) {
    String o;
    for (char c : in) {
        if (c == '<') o += "&lt;"; else if (c == '>') o += "&gt;"; else if (c == '&') o += "&amp;";
        else if (c == '"') o += "&quot;"; else o += c;
    }
    return o;
}

static void webRoot() {
    String page = F("<!DOCTYPE html><html><head><meta name=viewport content='width=device-width,initial-scale=1'>"
                    "<title>StamPLC Wi-Fi</title><style>body{font-family:sans-serif;margin:24px;max-width:420px}"
                    "input,select,button{font-size:16px;width:100%;margin:6px 0 14px;padding:8px}</style></head><body>"
                    "<h2>StamPLC Wi-Fi setup</h2><form method=post action=/save><label>Network</label>"
                    "<input name=ssid list=nets required maxlength=32><datalist id=nets>");
    int n = WiFi.scanComplete();
    if (n == WIFI_SCAN_FAILED) WiFi.scanNetworks(true);
    for (int i = 0; i < n && i < 20; i++) page += "<option value=\"" + htmlEscape(WiFi.SSID(i)) + "\">";
    page += F("</datalist><label>Password</label><input name=pass type=password maxlength=64>"
              "<button>Connect</button></form><p>The device joins the network and closes this access point.</p></body></html>");
    s_web->send(200, "text/html", page);
}

static void webSave() {
    String ssid = s_web->arg("ssid"), pass = s_web->arg("pass");
    if (!ssid.length() || ssid.length() > 32 || pass.length() > 64) { s_web->send(400, "text/plain", "invalid"); return; }
    s_web->send(200, "text/html", F("<html><body style='font-family:sans-serif'><h3>Saved. Connecting...</h3>"
                                    "<p>Check the IP address on the StamPLC Wi-Fi page.</p></body></html>"));
    strlcpy(s_newSsid, ssid.c_str(), sizeof s_newSsid);
    strlcpy(s_newPass, pass.c_str(), sizeof s_newPass);
    s_apSaveAtMs = millis() + 1000;  // let the page reach the phone first
}

static void apTaskFn(void*) {
    while (s_ap) {
        if (s_web) s_web->handleClient();
        if (s_apSaveAtMs && static_cast<int32_t>(millis() - s_apSaveAtMs) >= 0) {
            s_apSaveAtMs = 0;
            settings::get().wifiEnabled = true;
            settings::save();
            apStop();
            wifiConfigure(s_newSsid, s_newPass);
            break;
        }
        vTaskDelay(pdMS_TO_TICKS(5));
    }
    s_apTask = nullptr;
    vTaskDelete(nullptr);
}

bool apStart() {
    if (s_ap) return true;
    uint8_t mac[6];
    WiFi.macAddress(mac);
    snprintf(s_apSsid, sizeof s_apSsid, "StamPLC-%02X%02X-setup", mac[4], mac[5]);
    snprintf(s_apPass, sizeof s_apPass, "%08lu", static_cast<unsigned long>(esp_random() % 100000000UL));
    WiFi.mode(s_wifiEnabled ? WIFI_AP_STA : WIFI_AP);
    if (!WiFi.softAP(s_apSsid, s_apPass)) { board::logf("setup AP failed"); return false; }
    WiFi.scanNetworks(true);
    if (!s_web) {
        s_web = new WebServer(80);
        s_web->on("/", HTTP_GET, webRoot);
        s_web->on("/save", HTTP_POST, webSave);
        s_web->onNotFound(webRoot);
    }
    s_web->begin();
    s_ap = true;
    xTaskCreatePinnedToCore(apTaskFn, "splc-ap", 6144, nullptr, 2, &s_apTask, 0);
    board::logf("setup AP %s at 192.168.4.1", s_apSsid);
    return true;
}

void apStop() {
    if (!s_ap) return;
    s_ap = false;
    // the web task exits on its own; the server is closed here
    if (s_web) { s_web->stop(); }
    WiFi.softAPdisconnect(true);
    WiFi.mode(s_wifiEnabled ? WIFI_STA : WIFI_OFF);
    board::logf("setup AP closed");
}

void begin(plc::ProtocolHandler& handler) {
    s_handler = &handler;
    s_handlerMu = xSemaphoreCreateMutex();
    handler.openSession(0, true);   // USB: physical access, trusted
    handler.openSession(1, false);
    // USB first: it is the service port and must come up even when Wi-Fi cannot start
    if (xTaskCreatePinnedToCore(usbTask, "splc-usb", 8192, nullptr, 5, nullptr, 0) != pdPASS) board::logf("task splc-usb: no memory");
    char ssid[33], pass[65];
    storage::loadWifi(ssid, sizeof ssid, pass, sizeof pass);
    if (ssid[0]) wifiConfigure(ssid, pass);
    else strlcpy(s_ssid, "", sizeof s_ssid);
    if (xTaskCreatePinnedToCore(netTask, "splc-net", 8192, nullptr, 5, nullptr, 0) != pdPASS) board::logf("task splc-net: no memory");
}

}  // namespace comms

// ---------------------------------------------------------------- SNTP (v1.2)
namespace comms {
static char s_ntp[48];
void setNtp(const char* server) {
    if (!server) server = "";
    if (!strcmp(server, s_ntp)) return;
    strlcpy(s_ntp, server, sizeof s_ntp);
    if (s_ntp[0]) {
        configTime(0, 0, s_ntp);
        board::logf("sntp: %s", s_ntp);
    }
}
// Called once a second: copies a fresh SNTP time into the RTC every 10 minutes.
void ntpTick() {
    static uint32_t lastSync = 0;
    if (!s_ntp[0] || WiFi.status() != WL_CONNECTED) return;
    if (lastSync && millis() - lastSync < 600000) return;
    time_t now = time(nullptr);
    if (now < 1700000000) return;  // not synchronised yet
    if (board::rtcSet(static_cast<int64_t>(now))) {
        if (!lastSync) board::logf("sntp: clock set");
        lastSync = millis() | 1;
    }
}
}  // namespace comms
