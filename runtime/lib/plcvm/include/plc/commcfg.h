#pragma once
// Industrial communication configuration (protocol.md 4.9: DL/UL kind 2, UTF-8 JSON).
#include <cstddef>
#include <cstdint>
#include <string>

namespace plc {

enum class MbTable : uint8_t { Coil = 0, Di = 1, Ir = 2, Hr = 3 };
enum class MbType : uint8_t { Bool, I8, U8, I16, U16, I32, U32, F32, I64, U64, F64 };

// Number of 16-bit registers a type occupies (BOOL in a register table = 1)
uint8_t mbTypeRegs(MbType t);
uint8_t mbTypeBytes(MbType t);  // bytes in PLC RAM

struct MapEntry {
    MbTable table;
    MbType type;
    uint16_t start;     // Modbus address (0-based) of the first element
    uint16_t count;     // registers (coil/di: bits); elements follow at addr + n * element size
    uint16_t addr;      // PLC RAM address
    int8_t bit;         // -1 = none; 0..7 = packed bit (BOOL only)
    bool writable;      // access "rw" (coils/hr only)
    bool swap;          // multi-register: low word first
    uint32_t span() const;  // registers/bits covered
};

enum class PollVia : uint8_t { Rs485 = 0, Tcp = 1 };

struct PollEntry {
    PollVia via;
    uint8_t host[4];    // tcp only, IPv4 literal
    uint16_t port;      // tcp only (default 502)
    uint8_t unit;
    uint8_t fc;         // 1,2,3,4,5,6,15,16
    uint16_t start, count;  // count = registers (fc 1/2/5/15: bits)
    uint16_t addr;
    int8_t bit;
    MbType type;
    bool swap;
    uint16_t periodMs;
    uint16_t statusAddr;  // 0xFFFF = none
};

struct CanEntry {
    bool tx;
    bool ext;
    uint32_t id;
    uint16_t addr;
    uint8_t len;
    uint16_t periodMs;    // tx
    uint16_t statusAddr;  // 0xFFFF = none
    uint16_t timeoutMs;   // rx
};

// MQTT publisher (v1.3, protocol.md 4.9.6)
struct MqttItem {
    char topic[48];     // relative to base topic
    uint16_t addr;      // PLC RAM address
    int8_t bit;         // BOOL: 0..7, else -1
    MbType type;
    float deadband;     // publish when |change| > deadband (0 = any change)
};

struct MqttConfig {
    static constexpr size_t kMaxItems = 128;
    bool enabled = false;
    char host[64] = {0};
    uint16_t port = 1883;
    char clientId[33] = {0};   // "" = device name
    char user[33] = {0};
    char pass[65] = {0};
    char base[64] = {0};       // "" = "stamplc/<device name>"
    uint16_t keepAliveS = 30;
    uint16_t scanMs = 500;     // change detection period
    uint32_t publishMs = 60000;  // republish everything (0 = only on change)
    bool soe = true;           // publish SOE events to <base>/soe
    bool retain = true;        // retained value messages
    uint16_t bufferKb = 256;   // store-and-forward buffer in flash while the broker is away (0 = off)
    size_t itemCount = 0;
    MqttItem items[kMaxItems];
};

enum class Rs485Mode : uint8_t { Off = 0, RtuSlave = 1, RtuMaster = 2 };

struct CommConfig {
    static constexpr size_t kMaxMap = 512, kMaxPoll = 64, kMaxCanPerDir = 32, kMaxCan = 64, kMaxTcpHosts = 4;
    static constexpr size_t kMaxJson = 32 * 1024;  // 24 KiB before 0.5

    bool fromJson = false;     // false = device defaults
    uint32_t buildHash = 0;    // 0 = not given
    bool listsActive = true;   // false when build_hash didn't match the running program

    // network
    bool dhcp = true;
    uint8_t ip[4] = {0}, mask[4] = {0}, gw[4] = {0};
    char hostname[33] = {0};

    // rs485
    Rs485Mode rsMode = Rs485Mode::RtuSlave;
    uint32_t baud = 0;         // 0 = device setting
    char parity = 'N';         // N E O
    uint8_t stopBits = 1;
    uint8_t unitId = 0;        // 0 = device setting
    uint16_t timeoutMs = 200;

    // modbus tcp server
    bool tcpServer = true;
    uint16_t tcpPort = 502;
    uint8_t tcpUnitId = 1;     // 0 and 255 are always accepted too

    // v1.2
    char ntp[48] = {0};        // SNTP server ("" = off)
    uint8_t fsOn[2] = {0, 0}, fsHold[2] = {0, 0};  // fail-safe outputs (%QB0, %QB1)
    static constexpr size_t kMaxAllow = 4;
    uint8_t allow[kMaxAllow][4] = {};  // Modbus TCP: only these clients may write (0 = anyone)
    size_t allowCount = 0;

    // can
    bool canEnabled = false;
    uint32_t canBitrate = 250000;

    MqttConfig mqtt;

    size_t mapCount = 0, pollCount = 0, canCount = 0;
    MapEntry map[kMaxMap];
    PollEntry poll[kMaxPoll];
    CanEntry can[kMaxCan];
};

// Fill `c` with the device defaults (no config downloaded).
void commDefaults(CommConfig& c);
// Parse JSON. On failure returns false and sets err (static string or into errBuf).
// runningBuildHash: build hash of the active program (lists ignored if config names another).
bool commParse(const char* json, size_t len, uint32_t runningBuildHash, CommConfig& c, std::string& err);

}  // namespace plc
