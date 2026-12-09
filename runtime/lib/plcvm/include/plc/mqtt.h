#pragma once
// Minimal MQTT 3.1.1 client codec (CONNECT, PUBLISH QoS 0/1, PUBACK, PINGREQ, DISCONNECT) and a
// store-and-forward queue. Transport (TCP socket) and file access live in the board layer.
#include <cstddef>
#include <cstdint>
#include <string>
#include <vector>
#include "plc/commcfg.h"

namespace plc {
namespace mqtt {

enum : uint8_t { CONNECT = 1, CONNACK = 2, PUBLISH = 3, PUBACK = 4, SUBSCRIBE = 8, SUBACK = 9, PINGREQ = 12, PINGRESP = 13, DISCONNECT = 14 };

struct ConnectOpts {
    std::string clientId, user, pass, willTopic, willMsg;
    uint16_t keepAliveS = 30;
    bool willRetain = true;
};
std::vector<uint8_t> connect(const ConnectOpts& o);
std::vector<uint8_t> publish(const std::string& topic, const uint8_t* payload, size_t len, uint8_t qos, bool retain, uint16_t packetId, bool dup = false);
std::vector<uint8_t> pingreq();
std::vector<uint8_t> disconnect();

// Incremental packet reader: feed bytes, take complete packets.
class Reader {
public:
    void feed(const uint8_t* d, size_t n) { buf_.insert(buf_.end(), d, d + n); }
    // true when a whole packet is available: type (high nibble), flags, body
    bool next(uint8_t& type, uint8_t& flags, std::vector<uint8_t>& body);
    void clear() { buf_.clear(); }
private:
    std::vector<uint8_t> buf_;
};

// Value of one item as JSON payload {"v":..,"ts":..} (ts = Unix ms, omitted when 0).
std::string valuePayload(MbType t, const uint8_t* mem, int8_t bit, int64_t unixMs);
double itemValue(MbType t, const uint8_t* mem, int8_t bit);

}  // namespace mqtt

// Store-and-forward ring of (topic, payload, retain) records in a byte store of fixed capacity.
// Records survive a reboot when the store is a flash file. Oldest records are dropped when full.
class IByteStore {
public:
    virtual ~IByteStore() = default;
    virtual size_t capacity() const = 0;
    virtual bool read(uint32_t off, void* buf, size_t n) = 0;
    virtual bool write(uint32_t off, const void* buf, size_t n) = 0;
};

class SfQueue {
public:
    static constexpr uint32_t kHeader = 32;
    explicit SfQueue(IByteStore& s) : s_(s) {}
    bool open();  // read header (formats an empty ring if invalid)
    bool push(const std::string& topic, const std::string& payload, bool retain);
    // oldest record without removing it
    bool peek(std::string& topic, std::string& payload, bool& retain);
    bool pop();
    void flush();  // write the header now (pops update it lazily)
    uint32_t count() const { return count_; }
    uint32_t dropped() const { return dropped_; }
    uint32_t usedBytes() const;
private:
    bool writeHeader();
    uint32_t space() const { return static_cast<uint32_t>(s_.capacity()) - kHeader; }
    IByteStore& s_;
    uint32_t head_ = 0, tail_ = 0, count_ = 0, dropped_ = 0;  // offsets relative to data start
    uint32_t dirtyPops_ = 0;
};

}  // namespace plc
