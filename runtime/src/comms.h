// Transports for the SPLC protocol: USB CDC, TCP 5020, UDP 5021 discovery; plus Wi-Fi management.
#pragma once
#include "plc/protocol.h"

namespace comms {

void begin(plc::ProtocolHandler& handler);  // starts USB + network tasks
// Wi-Fi
bool wifiConfigure(const char* ssid, const char* pass);  // stores and (re)connects; empty ssid = off
void wifiStatus(uint8_t& state, uint8_t ip[4], int8_t& rssi, char* ssid, size_t cap);
bool rebootRequested();
void requestReboot();
bool sessionActive();  // a client talked to us in the last 5 s
// Network settings from the device configuration document (net: dhcp/ip/mask/gw/hostname)
void setNetConfig(bool dhcp, const uint8_t ip[4], const uint8_t mask[4], const uint8_t gw[4], const char* hostname);
// SNTP server from the device configuration ("" = off); ntpTick() once a second
void setNtp(const char* server);
void ntpTick();
// On-screen Wi-Fi switch (credentials are kept when off)
void setWifiEnabled(bool on);
bool wifiHasCredentials();
// Setup access point: phone connects to it and enters the Wi-Fi credentials in a web page
bool apStart();
void apStop();
bool apActive();
const char* apSsid();
const char* apPassword();

}  // namespace comms
