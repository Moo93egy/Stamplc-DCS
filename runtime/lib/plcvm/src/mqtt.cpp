#include "plc/mqtt.h"
#include <cmath>
#include <cstdio>
#include <cstring>

namespace plc {
namespace mqtt {
namespace {
void putLen(std::vector<uint8_t>& o, size_t n) {
    do {
        uint8_t b = n % 128;
        n /= 128;
        if (n) b |= 0x80;
        o.push_back(b);
    } while (n);
}
void putStr(std::vector<uint8_t>& o, const std::string& s) {
    o.push_back(static_cast<uint8_t>(s.size() >> 8));
    o.push_back(static_cast<uint8_t>(s.size()));
    o.insert(o.end(), s.begin(), s.end());
}
std::vector<uint8_t> packet(uint8_t first, const std::vector<uint8_t>& body) {
    std::vector<uint8_t> o{first};
    putLen(o, body.size());
    o.insert(o.end(), body.begin(), body.end());
    return o;
}
}  // namespace

std::vector<uint8_t> connect(const ConnectOpts& c) {
    std::vector<uint8_t> b;
    putStr(b, "MQTT");
    b.push_back(4);  // 3.1.1
    uint8_t flags = 0x02;  // clean session
    if (!c.willTopic.empty()) flags |= 0x04 | (c.willRetain ? 0x20 : 0);
    if (!c.user.empty()) flags |= 0x80;
    if (!c.pass.empty()) flags |= 0x40;
    b.push_back(flags);
    b.push_back(static_cast<uint8_t>(c.keepAliveS >> 8));
    b.push_back(static_cast<uint8_t>(c.keepAliveS));
    putStr(b, c.clientId);
    if (!c.willTopic.empty()) { putStr(b, c.willTopic); putStr(b, c.willMsg); }
    if (!c.user.empty()) putStr(b, c.user);
    if (!c.pass.empty()) putStr(b, c.pass);
    return packet(CONNECT << 4, b);
}

std::vector<uint8_t> publish(const std::string& topic, const uint8_t* p, size_t n, uint8_t qos, bool retain, uint16_t id, bool dup) {
    std::vector<uint8_t> b;
    putStr(b, topic);
    if (qos) { b.push_back(static_cast<uint8_t>(id >> 8)); b.push_back(static_cast<uint8_t>(id)); }
    b.insert(b.end(), p, p + n);
    return packet(static_cast<uint8_t>(PUBLISH << 4 | (dup ? 8 : 0) | (qos & 3) << 1 | (retain ? 1 : 0)), b);
}
std::vector<uint8_t> pingreq() { return {PINGREQ << 4, 0}; }
std::vector<uint8_t> disconnect() { return {DISCONNECT << 4, 0}; }

bool Reader::next(uint8_t& type, uint8_t& flags, std::vector<uint8_t>& body) {
    if (buf_.size() < 2) return false;
    size_t len = 0, i = 1;
    uint32_t mul = 1;
    for (;; i++) {
        if (i >= buf_.size()) return false;
        if (i > 4) { buf_.clear(); return false; }  // malformed
        len += (buf_[i] & 0x7F) * mul;
        mul *= 128;
        if (!(buf_[i] & 0x80)) break;
    }
    size_t total = i + 1 + len;
    if (buf_.size() < total) return false;
    type = buf_[0] >> 4;
    flags = buf_[0] & 0x0F;
    body.assign(buf_.begin() + static_cast<long>(i + 1), buf_.begin() + static_cast<long>(total));
    buf_.erase(buf_.begin(), buf_.begin() + static_cast<long>(total));
    return true;
}

double itemValue(MbType t, const uint8_t* m, int8_t bit) {
    auto rd = [&](auto x) { std::memcpy(&x, m, sizeof x); return x; };
    switch (t) {
        case MbType::Bool: return (m[0] >> (bit < 0 ? 0 : bit)) & 1;
        case MbType::I8: return rd(int8_t{});
        case MbType::U8: return rd(uint8_t{});
        case MbType::I16: return rd(int16_t{});
        case MbType::U16: return rd(uint16_t{});
        case MbType::I32: return rd(int32_t{});
        case MbType::U32: return rd(uint32_t{});
        case MbType::F32: return rd(float{});
        case MbType::I64: return static_cast<double>(rd(int64_t{}));
        case MbType::U64: return static_cast<double>(rd(uint64_t{}));
        case MbType::F64: return rd(double{});
    }
    return 0;
}

std::string valuePayload(MbType t, const uint8_t* m, int8_t bit, int64_t unixMs) {
    char v[40];
    double d = itemValue(t, m, bit);
    if (t == MbType::Bool) std::snprintf(v, sizeof v, "%s", d != 0 ? "true" : "false");
    else if (t == MbType::F32) std::snprintf(v, sizeof v, std::isfinite(d) ? "%.7g" : "null", d);
    else if (t == MbType::F64) std::snprintf(v, sizeof v, std::isfinite(d) ? "%.15g" : "null", d);
    else if (t == MbType::I64) { int64_t x; std::memcpy(&x, m, 8); std::snprintf(v, sizeof v, "%lld", static_cast<long long>(x)); }
    else if (t == MbType::U64) { uint64_t x; std::memcpy(&x, m, 8); std::snprintf(v, sizeof v, "%llu", static_cast<unsigned long long>(x)); }
    else std::snprintf(v, sizeof v, "%.0f", d);
    char out[80];
    if (unixMs) std::snprintf(out, sizeof out, "{\"v\":%s,\"ts\":%lld}", v, static_cast<long long>(unixMs));
    else std::snprintf(out, sizeof out, "{\"v\":%s}", v);
    return out;
}
}  // namespace mqtt

// ---------------------------------------------------------------- store-and-forward ring
namespace {
constexpr uint32_t kMagic = 0x31465353;  // "SSF1"
}

bool SfQueue::writeHeader() {
    uint32_t h[8] = {kMagic, head_, tail_, count_, dropped_, 0, 0, 0};
    h[5] = usedBytes();
    h[7] = h[0] ^ h[1] ^ h[2] ^ h[3] ^ h[4] ^ h[5] ^ 0xA5A5A5A5u;
    dirtyPops_ = 0;
    return s_.write(0, h, sizeof h);
}

bool SfQueue::open() {
    if (s_.capacity() < kHeader + 256) return false;
    uint32_t h[8];
    if (s_.read(0, h, sizeof h) && h[0] == kMagic && h[7] == (h[0] ^ h[1] ^ h[2] ^ h[3] ^ h[4] ^ h[5] ^ 0xA5A5A5A5u) &&
        h[1] < space() && h[2] < space()) {
        head_ = h[1]; tail_ = h[2]; count_ = h[3]; dropped_ = h[4];
        return true;
    }
    head_ = tail_ = count_ = dropped_ = 0;
    return writeHeader();
}

uint32_t SfQueue::usedBytes() const {
    if (!count_) return 0;
    return tail_ > head_ ? tail_ - head_ : space() - head_ + tail_;
}

static bool ringIo(IByteStore& s, uint32_t space, uint32_t off, void* buf, size_t n, bool wr) {
    uint8_t* b = static_cast<uint8_t*>(buf);
    while (n) {
        uint32_t chunk = static_cast<uint32_t>(std::min<size_t>(n, space - off));
        bool ok = wr ? s.write(SfQueue::kHeader + off, b, chunk) : s.read(SfQueue::kHeader + off, b, chunk);
        if (!ok) return false;
        b += chunk; n -= chunk; off = (off + chunk) % space;
    }
    return true;
}

bool SfQueue::push(const std::string& topic, const std::string& payload, bool retain) {
    uint32_t need = 6 + static_cast<uint32_t>(topic.size() + payload.size());
    if (need >= space() || topic.size() > 0xFFFF || payload.size() > 0xFFFF) return false;
    while (count_ && space() - usedBytes() < need) { pop(); dropped_++; }  // full: drop oldest
    uint8_t h[6] = {0xA5, static_cast<uint8_t>(retain ? 1 : 0), static_cast<uint8_t>(topic.size() >> 8), static_cast<uint8_t>(topic.size()),
                    static_cast<uint8_t>(payload.size() >> 8), static_cast<uint8_t>(payload.size())};
    std::string rec(reinterpret_cast<char*>(h), 6);
    rec += topic;
    rec += payload;
    if (!ringIo(s_, space(), tail_, rec.data(), rec.size(), true)) return false;
    tail_ = (tail_ + need) % space();
    count_++;
    return writeHeader();
}

bool SfQueue::peek(std::string& topic, std::string& payload, bool& retain) {
    if (!count_) return false;
    uint8_t h[6];
    if (!ringIo(s_, space(), head_, h, 6, false) || h[0] != 0xA5) { head_ = tail_ = count_ = 0; writeHeader(); return false; }
    size_t tl = h[2] << 8 | h[3], pl = h[4] << 8 | h[5];
    retain = h[1] & 1;
    topic.assign(tl, 0);
    payload.assign(pl, 0);
    uint32_t o = (head_ + 6) % space();
    if (!ringIo(s_, space(), o, &topic[0], tl, false)) return false;
    o = (o + static_cast<uint32_t>(tl)) % space();
    return ringIo(s_, space(), o, &payload[0], pl, false);
}

bool SfQueue::pop() {
    if (!count_) return false;
    uint8_t h[6];
    if (!ringIo(s_, space(), head_, h, 6, false)) return false;
    uint32_t len = 6 + (h[2] << 8 | h[3]) + (h[4] << 8 | h[5]);
    head_ = (head_ + len) % space();
    if (--count_ == 0) head_ = tail_ = 0;
    if (++dirtyPops_ >= 16 || count_ == 0) writeHeader();  // a reboot may resend up to 16 records
    return true;
}

void SfQueue::flush() { writeHeader(); }

}  // namespace plc
