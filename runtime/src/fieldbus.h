// Industrial communication: RS485 Modbus RTU (slave or master), Modbus TCP server and client,
// CAN (TWAI). Configured by the device configuration document (protocol.md 4.9, DL kind 2) and,
// for the RS485 address/baud, by the on-screen settings. Data is exchanged with the PLC program
// at the task 0 cycle boundary through plc::CommExchange.
#pragma once
#include <cstddef>
#include <cstdint>
#include "plc/commcfg.h"
#include "plc/protocol.h"
#include "plc/runtime.h"

namespace fieldbus {

struct MqttStatus { bool enabled, connected; uint32_t sent, replayed, queued, dropped; };
MqttStatus mqttStatus();
void setDeviceName(const char* name);  // default MQTT client id / base topic
void setSoe(const plc::Soe* s);  // before begin(): serve the SOE input-register block
void begin(plc::Runtime& rt);  // loads the stored document (or defaults) and starts the drivers
void reapply();                // on-screen settings changed: re-open ports with the new values

// Device configuration document (kind 2)
bool configBegin(uint32_t size);
bool configWrite(uint32_t off, const uint8_t* d, size_t n);
bool configCommit(uint32_t size, uint32_t crc);  // validates + applies; false keeps the old one
uint32_t configSize();
bool configRead(uint32_t off, uint8_t* d, size_t n);

void fillDiag(plc::DiagInfo& d);

// For the screen
struct Summary {
    bool fromJson, listsActive;
    plc::Rs485Mode rsMode;
    uint8_t unit;
    uint32_t baud;
    char parity;
    uint8_t stopBits;
    bool unitFromProject, baudFromProject;
    bool tcpServer;
    uint16_t tcpPort;
    uint8_t tcpUnit, tcpClients;
    bool canEnabled;
    uint32_t canBitrate;
    uint8_t canState;  // 0 off, 1 active, 2 passive, 3 bus off
    size_t mapCount, pollCount, pollErrors, canRx, canTx;
    uint32_t rtuRx, rtuTx, rtuErr, tcpReq, tcpErr, canRxFrames, canTxFrames, canErr;
};
Summary summary();

}  // namespace fieldbus
