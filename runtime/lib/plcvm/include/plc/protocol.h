#pragma once
#include <cstddef>
#include <cstdint>
#include <string>
#include "plc/runtime.h"

namespace plc {

// SPLC download/online protocol v1 (/spec/protocol.md, IDE-owned).
namespace proto {
constexpr uint8_t kSync0 = 0xA5, kSync1 = 0x5A;
constexpr size_t kMaxPayload = 1024;
constexpr uint16_t kVersion = 1;

enum Cmd : uint8_t {
    HELLO = 0x01, STATUS = 0x02, DIAG = 0x03, AUTH_CHALLENGE = 0x04, AUTH_RESPONSE = 0x05,
    STOP = 0x10, START = 0x11, RESET_FAULT = 0x12, REBOOT = 0x13,
    DL_BEGIN = 0x20, DL_DATA = 0x21, DL_END = 0x22, UL_BEGIN = 0x23, UL_DATA = 0x24,
    READ_MEM = 0x30, WRITE_MEM = 0x31, READ_MULTI = 0x32,
    FORCE_SET = 0x38, FORCE_CLEAR = 0x39, FORCE_LIST = 0x3A,
    WIFI_SET = 0x40, WIFI_STATUS = 0x41, PASSWORD_SET = 0x42, RTC_GET = 0x48, RTC_SET = 0x49, LOG_READ = 0x50,
};
enum Status : uint8_t {
    OK = 0, UNKNOWN_CMD = 1, BAD_ARG = 2, BAD_STATE = 3, CRC_MISMATCH = 4,
    TOO_BIG = 5, FLASH_ERROR = 6, BUSY = 7, BAD_IMAGE = 8, NOT_AUTHORIZED = 9,
};
// Download/upload kinds
enum Kind : uint8_t { KIND_PROGRAM = 0, KIND_ARCHIVE = 1, KIND_CONFIG = 2, KIND_HISTORY = 3, KIND_FIRMWARE = 4 };
// HELLO capability bits (v1.2, appended after mac)
enum Caps : uint32_t {
    CAP_AUTH = 1u << 0, CAP_HISTORY = 1u << 1, CAP_OTA = 1u << 2, CAP_MAPC = 1u << 3,
    CAP_SNTP = 1u << 4, CAP_FAILSAFE = 1u << 5, CAP_MB_ALLOW = 1u << 6,
    // v1.3 (firmware 0.5)
    CAP_MQTT = 1u << 7, CAP_SOE = 1u << 8, CAP_STRING = 1u << 9, CAP_CODE_FLASH = 1u << 10,
};
constexpr uint32_t kMaxHistoryRecord = 1024;
}  // namespace proto

// Incremental frame decoder: feed bytes, get complete CRC-valid frames.
class FrameDecoder {
public:
    // Returns true when a full valid frame is available in seq()/cmd()/payload()/len().
    bool feed(uint8_t b);
    uint8_t seq() const { return buf_[2]; }
    uint8_t cmd() const { return buf_[3]; }
    const uint8_t* payload() const { return buf_ + 4; }
    uint16_t len() const { return len_; }
    uint32_t crcErrors() const { return crcErrors_; }

private:
    enum class St { Sync0, Sync1, Header, Body } st_ = St::Sync0;
    uint8_t buf_[4 + proto::kMaxPayload + 2];  // len(2) seq cmd payload crc(2)
    size_t pos_ = 0;
    uint16_t len_ = 0;
    uint32_t crcErrors_ = 0;
};

// Build a frame into out (must hold len + 8 bytes). Returns total length.
size_t encodeFrame(uint8_t seq, uint8_t cmd, const uint8_t* payload, uint16_t len, uint8_t* out);

// DIAG (protocol.md 4.2a)
struct DiagInfo {
    uint32_t freeHeap = 0, minFreeHeap = 0;
    uint8_t cpuLoad = 0;
    int16_t chipTempDeci = 0;
    uint8_t resetReason = 0;
    uint32_t uptimeMs = 0;
    uint8_t hwOk = 0;
    int8_t wifiRssi = 0;
    uint32_t rtuRx = 0, rtuTx = 0, rtuErr = 0;
    uint8_t tcpClients = 0;
    uint32_t tcpReq = 0, tcpErr = 0;
    uint8_t canState = 0;
    uint32_t canRx = 0, canTx = 0, canErr = 0;
    uint8_t pollCount = 0;
    struct Poll { uint32_t ok, err; uint8_t lastExc; } polls[64];
};

// Device services the protocol needs beyond the PLC runtime.
class IDevice {
public:
    virtual ~IDevice() = default;
    virtual const char* firmwareVersion() = 0;
    virtual const char* deviceName() = 0;
    virtual void mac(uint8_t out[6]) = 0;
    virtual uint32_t uptimeMs() = 0;
    virtual void requestReboot() = 0;   // reboot after the response is sent
    // Project archive (opaque zip, <= maxArchive)
    virtual uint32_t maxArchive() = 0;
    virtual bool archiveBegin(uint32_t size) = 0;
    virtual bool archiveWrite(uint32_t off, const uint8_t* d, size_t n) = 0;
    virtual bool archiveCommit(uint32_t size, uint32_t crc) = 0;
    virtual uint32_t archiveSize() = 0;
    virtual bool archiveRead(uint32_t off, uint8_t* d, size_t n) = 0;
    // Device configuration document (kind 2, JSON <= 16 KiB). Commit validates and applies it;
    // on failure returns false, logs the reason and keeps the previous configuration.
    virtual bool configBegin(uint32_t size) = 0;
    virtual bool configWrite(uint32_t off, const uint8_t* d, size_t n) = 0;
    virtual bool configCommit(uint32_t size, uint32_t crc) = 0;
    virtual uint32_t configSize() = 0;
    virtual bool configRead(uint32_t off, uint8_t* d, size_t n) = 0;
    virtual void diag(DiagInfo& d) = 0;
    // Wi-Fi
    virtual bool wifiSet(const char* ssid, const char* pass) = 0;
    virtual void wifiStatus(uint8_t& state, uint8_t ip[4], int8_t& rssi, char* ssid, size_t ssidCap) = 0;
    // RTC
    virtual int64_t rtcGet() = 0;
    virtual bool rtcSet(int64_t unixSeconds) = 0;
    // Log ring buffer
    virtual size_t logDrain(char* out, size_t cap) = 0;

    // ---- v1.2, optional (defaults: not supported)
    virtual uint32_t caps() { return proto::CAP_MAPC; }
    // Download password: SHA-256 of the password, kept in device settings. false = no password set.
    virtual bool authKey(uint8_t key[32]) { (void)key; return false; }
    virtual bool setAuthKey(const uint8_t* key32OrNull) { (void)key32OrNull; return false; }
    virtual void randomBytes(uint8_t* out, size_t n);
    // Download history (kind 3): append one record (JSON object), read all as a JSON array.
    virtual bool historyAppend(const char* json, size_t n) { (void)json; (void)n; return false; }
    virtual uint32_t historySize() { return 0; }
    virtual bool historyRead(uint32_t off, uint8_t* d, size_t n) { (void)off; (void)d; (void)n; return false; }
    // Firmware update (kind 4): sequential writes into the inactive OTA slot.
    virtual bool otaBegin(uint32_t size) { (void)size; return false; }
    virtual bool otaWrite(uint32_t off, const uint8_t* d, size_t n) { (void)off; (void)d; (void)n; return false; }
    virtual bool otaCommit(uint32_t size, uint32_t crc) { (void)size; (void)crc; return false; }
};

// Command dispatcher; one instance per transport session is fine (download state is shared
// through the instance, so use one shared instance and serialise calls).
class ProtocolHandler {
public:
    ProtocolHandler(Runtime& rt, IProgramStore& store, IDevice& dev) : rt_(rt), store_(store), dev_(dev) {}
    // Handle one request; writes the response payload (starting with status) into resp.
    // Returns the response payload length.
    size_t handle(uint8_t seq, uint8_t cmd, const uint8_t* p, uint16_t len, uint8_t* resp);
    // Convenience: decode->handle->encode. Returns encoded response length (0 if none).
    size_t handleFrame(const FrameDecoder& f, uint8_t* out);
    // Builds the discovery answer (HELLO response payload).
    size_t helloPayload(uint8_t* resp);
    // Sessions (v1.2): each transport has its own authorization. Call select() before handle();
    // call open() when a new connection starts. Trusted sessions (USB) never need a password.
    static constexpr int kSessions = 4;
    void openSession(int sid, bool trusted) { if (sid >= 0 && sid < kSessions) { sess_[sid] = Session{}; sess_[sid].trusted = trusted; } }
    void select(int sid) { cur_ = (sid >= 0 && sid < kSessions) ? sid : 0; }
    bool authorized() const;

private:
    Runtime& rt_;
    IProgramStore& store_;
    IDevice& dev_;
    // download session
    bool dlActive_ = false;
    uint8_t dlKind_ = 0;
    uint32_t dlSize_ = 0, dlCrc_ = 0, dlNextOff_ = 0;
    uint8_t ulKind_ = 0;
    std::string hist_;   // kind 3 record being received
    struct Session { bool trusted = true; bool authed = false; bool nonceValid = false; uint8_t nonce[16] = {0}; };
    Session sess_[kSessions];
    int cur_ = 0;
};

}  // namespace plc
