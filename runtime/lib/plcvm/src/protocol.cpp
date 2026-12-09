#include "plc/protocol.h"
#include "plc/sha256.h"
#include "plc/commcfg.h"
#include <cstring>
#include "plc/crc.h"

namespace plc {
using namespace proto;

// ---------------------------------------------------------------- framing
bool FrameDecoder::feed(uint8_t b) {
    switch (st_) {
        case St::Sync0:
            if (b == kSync0) st_ = St::Sync1;
            return false;
        case St::Sync1:
            if (b == kSync1) { st_ = St::Header; pos_ = 0; }
            else if (b != kSync0) st_ = St::Sync0;
            return false;
        case St::Header:
            buf_[pos_++] = b;
            if (pos_ == 4) {
                len_ = static_cast<uint16_t>(buf_[0] | (buf_[1] << 8));
                if (len_ > kMaxPayload) { st_ = St::Sync0; return false; }
                st_ = St::Body;
            }
            return false;
        case St::Body:
            buf_[pos_++] = b;
            if (pos_ == 4u + len_ + 2u) {
                st_ = St::Sync0;
                uint16_t want = static_cast<uint16_t>(buf_[4 + len_] | (buf_[5 + len_] << 8));
                if (crc16_ccitt(buf_, 4u + len_) != want) { crcErrors_++; return false; }
                return true;
            }
            return false;
    }
    return false;
}

size_t encodeFrame(uint8_t seq, uint8_t cmd, const uint8_t* payload, uint16_t len, uint8_t* out) {
    out[0] = kSync0; out[1] = kSync1;
    out[2] = static_cast<uint8_t>(len); out[3] = static_cast<uint8_t>(len >> 8);
    out[4] = seq; out[5] = cmd;
    if (len) std::memcpy(out + 6, payload, len);
    uint16_t c = crc16_ccitt(out + 2, 4u + len);
    out[6 + len] = static_cast<uint8_t>(c);
    out[7 + len] = static_cast<uint8_t>(c >> 8);
    return 8u + len;
}

// ---------------------------------------------------------------- helpers
namespace {
struct W {
    uint8_t* p; size_t n = 0;
    void u8(uint8_t v) { p[n++] = v; }
    void u16(uint16_t v) { u8(static_cast<uint8_t>(v)); u8(static_cast<uint8_t>(v >> 8)); }
    void u32(uint32_t v) { u16(static_cast<uint16_t>(v)); u16(static_cast<uint16_t>(v >> 16)); }
    void i64(int64_t v) { uint64_t u = static_cast<uint64_t>(v); u32(static_cast<uint32_t>(u)); u32(static_cast<uint32_t>(u >> 32)); }
    void bytes(const void* d, size_t k) { std::memcpy(p + n, d, k); n += k; }
    void str(const char* s) { size_t k = std::strlen(s); if (k > 255) k = 255; u8(static_cast<uint8_t>(k)); bytes(s, k); }
};
struct R {
    const uint8_t* p; size_t n; size_t i = 0; bool ok = true;
    bool need(size_t k) { if (i + k > n) ok = false; return ok; }
    uint8_t u8() { return need(1) ? p[i++] : 0; }
    uint16_t u16() { if (!need(2)) return 0; uint16_t v = static_cast<uint16_t>(p[i] | (p[i + 1] << 8)); i += 2; return v; }
    uint32_t u32() { uint32_t lo = u16(); return lo | (static_cast<uint32_t>(u16()) << 16); }
    int64_t i64() { uint64_t lo = u32(); return static_cast<int64_t>(lo | (static_cast<uint64_t>(u32()) << 32)); }
    // copies a u8-length string into out (NUL-terminated)
    bool str(char* out, size_t cap) {
        uint8_t k = u8();
        if (!need(k) || k >= cap) { ok = false; return false; }
        std::memcpy(out, p + i, k); out[k] = 0; i += k; return true;
    }
    size_t left() const { return n - i; }
};
}  // namespace

void IDevice::randomBytes(uint8_t* out, size_t n) {
    static uint32_t x = 0x9E3779B9u;
    for (size_t i = 0; i < n; i++) { x ^= x << 13; x ^= x >> 17; x ^= x << 5; x += uptimeMs(); out[i] = static_cast<uint8_t>(x >> 24); }
}

bool ProtocolHandler::authorized() const {
    const Session& s = sess_[cur_];
    if (s.trusted || s.authed) return true;
    uint8_t k[32];
    return !const_cast<IDevice&>(dev_).authKey(k);
}

static bool isProtected(uint8_t cmd) {
    switch (cmd) {
        case STOP: case START: case RESET_FAULT: case REBOOT:
        case DL_BEGIN: case DL_DATA: case DL_END:
        case WRITE_MEM: case FORCE_SET: case FORCE_CLEAR:
        case WIFI_SET: case RTC_SET: case PASSWORD_SET:
            return true;
        default: return false;
    }
}

size_t ProtocolHandler::helloPayload(uint8_t* resp) {
    W w{resp};
    w.u8(OK);
    w.u16(kVersion);
    w.u16(kMaxPayload);
    w.u32(kMaxCode);
    w.u32(kMaxData);
    w.u32(kMaxRetain);
    w.u32(dev_.maxArchive());
    w.str(dev_.firmwareVersion());
    w.str(dev_.deviceName());
    uint8_t mac[6]; dev_.mac(mac);
    w.bytes(mac, 6);
    w.u32(dev_.caps());
    return w.n;
}

size_t ProtocolHandler::handleFrame(const FrameDecoder& f, uint8_t* out) {
    uint8_t resp[kMaxPayload];
    size_t n = handle(f.seq(), f.cmd(), f.payload(), f.len(), resp);
    return encodeFrame(f.seq(), static_cast<uint8_t>(f.cmd() | 0x80), resp, static_cast<uint16_t>(n), out);
}

size_t ProtocolHandler::handle(uint8_t seq, uint8_t cmd, const uint8_t* p, uint16_t len, uint8_t* resp) {
    (void)seq;
    R r{p, len};
    W w{resp};
    auto status = [&](uint8_t s) { resp[0] = s; return static_cast<size_t>(1); };

    if (isProtected(cmd) && !authorized()) return status(NOT_AUTHORIZED);
    switch (cmd) {
        case HELLO: return helloPayload(resp);

        case AUTH_CHALLENGE: {
            Session& s = sess_[cur_];
            uint8_t k[32];
            bool required = dev_.authKey(k) && !s.trusted;
            dev_.randomBytes(s.nonce, 16);
            s.nonceValid = true;
            w.u8(OK); w.u8(required ? 1 : 0); w.u8(authorized() ? 1 : 0); w.bytes(s.nonce, 16);
            return w.n;
        }
        case AUTH_RESPONSE: {
            Session& s = sess_[cur_];
            if (len != 32) return status(BAD_ARG);
            uint8_t k[32];
            if (!dev_.authKey(k)) { s.authed = true; return status(OK); }
            if (!s.nonceValid) return status(BAD_STATE);
            s.nonceValid = false;  // single use
            uint8_t msg[16 + 9];
            std::memcpy(msg, s.nonce, 16); std::memcpy(msg + 16, "SPLC-AUTH", 9);
            uint8_t mac[32];
            hmacSha256(k, 32, msg, sizeof msg, mac);
            uint8_t diff = 0;
            for (int i = 0; i < 32; i++) diff |= static_cast<uint8_t>(mac[i] ^ p[i]);
            s.authed = diff == 0;
            return status(s.authed ? OK : NOT_AUTHORIZED);
        }
        case PASSWORD_SET: {
            uint8_t n = r.u8();
            if (!r.ok || (n != 0 && n != 32) || r.left() != n) return status(BAD_ARG);
            if (!dev_.setAuthKey(n ? p + 1 : nullptr)) return status(FLASH_ERROR);
            return status(OK);
        }

        case STATUS: {
            RuntimeStatus s = rt_.status();
            w.u8(OK);
            w.u8(static_cast<uint8_t>(s.state));
            w.u8(static_cast<uint8_t>(s.fault));
            w.u8(s.faultTask);
            w.u32(s.faultPc);
            w.bytes(s.projectId, 16);
            w.u32(s.buildHash);
            w.u32(s.layoutHash);
            w.u32(dev_.uptimeMs());
            w.u8(s.taskCount);
            for (size_t i = 0; i < s.taskCount; i++) {
                w.u32(s.tasks[i].cycles); w.u32(s.tasks[i].lastUs); w.u32(s.tasks[i].maxUs); w.u16(s.tasks[i].overruns);
            }
            return w.n;
        }

        case DIAG: {
            static DiagInfo d;  // large; handler calls are serialised
            d = DiagInfo{};
            dev_.diag(d);
            w.u8(OK);
            w.u32(d.freeHeap); w.u32(d.minFreeHeap); w.u8(d.cpuLoad); w.u16(static_cast<uint16_t>(d.chipTempDeci));
            w.u8(d.resetReason); w.u32(d.uptimeMs); w.u8(d.hwOk); w.u8(static_cast<uint8_t>(d.wifiRssi));
            w.u32(d.rtuRx); w.u32(d.rtuTx); w.u32(d.rtuErr);
            w.u8(d.tcpClients); w.u32(d.tcpReq); w.u32(d.tcpErr);
            w.u8(d.canState); w.u32(d.canRx); w.u32(d.canTx); w.u32(d.canErr);
            uint8_t n = d.pollCount > 64 ? 64 : d.pollCount;
            w.u8(n);
            for (uint8_t i = 0; i < n; i++) { w.u32(d.polls[i].ok); w.u32(d.polls[i].err); w.u8(d.polls[i].lastExc); }
            return w.n;
        }

        case STOP: rt_.stop(); return status(OK);
        case START: {
            uint8_t mode = r.u8();
            if (!r.ok || mode > 1) return status(BAD_ARG);
            return status(rt_.start(mode ? StartMode::Cold : StartMode::Warm) ? OK : BAD_STATE);
        }
        case RESET_FAULT: return status(rt_.resetFault() ? OK : BAD_STATE);
        case REBOOT: rt_.stop(); dev_.requestReboot(); return status(OK);

        case DL_BEGIN: {
            uint8_t kind = r.u8(); uint32_t size = r.u32(); uint32_t crc = r.u32();
            if (!r.ok || kind > KIND_FIRMWARE || size == 0) return status(BAD_ARG);
            if (kind == KIND_CONFIG && size > CommConfig::kMaxJson) return status(TOO_BIG);
            if (kind == KIND_HISTORY && size > kMaxHistoryRecord) return status(TOO_BIG);
            if (kind == KIND_HISTORY || kind == KIND_FIRMWARE) {
                bool ok = kind == KIND_HISTORY ? (hist_.assign(size, '\0'), true) : dev_.otaBegin(size);
                if (!ok) return status(kind == KIND_FIRMWARE && !(dev_.caps() & CAP_OTA) ? BAD_ARG : FLASH_ERROR);
                dlActive_ = true; dlKind_ = kind; dlSize_ = size; dlCrc_ = crc; dlNextOff_ = 0;
                return status(OK);
            }
            if (kind == 0 && size > kHeaderSize + 16u * kMaxTasks + kMaxCode + kMaxData + 512u * 1024u) return status(TOO_BIG);
            if (kind == 1 && size > dev_.maxArchive()) return status(TOO_BIG);
            bool ok = kind == 0 ? store_.stagingBegin(size) : kind == 1 ? dev_.archiveBegin(size) : dev_.configBegin(size);
            if (!ok) return status(FLASH_ERROR);
            dlActive_ = true; dlKind_ = kind; dlSize_ = size; dlCrc_ = crc;
            dlNextOff_ = 0;
            return status(OK);
        }
        case DL_DATA: {
            uint32_t off = r.u32();
            if (!r.ok) return status(BAD_ARG);
            if (!dlActive_) return status(BAD_STATE);
            size_t n = r.left();
            if (off > dlSize_ || n > dlSize_ - off) return status(BAD_ARG);
            const uint8_t* d = p + r.i;
            bool ok;
            if (dlKind_ == KIND_HISTORY) { std::memcpy(&hist_[off], d, n); ok = true; }
            else if (dlKind_ == KIND_FIRMWARE) {
                if (off > dlNextOff_) return status(BAD_ARG);
                ok = off + n <= dlNextOff_ ? true : dev_.otaWrite(dlNextOff_, d + (dlNextOff_ - off), off + n - dlNextOff_);  // sequential only
            }
            else ok = dlKind_ == 0 ? store_.stagingWrite(off, d, n) : dlKind_ == 1 ? dev_.archiveWrite(off, d, n) : dev_.configWrite(off, d, n);
            if (!ok) return status(FLASH_ERROR);
            // In-order chunks only; a retry of an already received chunk (lost response) is rewritten
            // idempotently. A gap is an error.
            if (off > dlNextOff_) return status(BAD_ARG);
            if (off + n > dlNextOff_) dlNextOff_ = static_cast<uint32_t>(off + n);
            return status(OK);
        }
        case DL_END: {
            uint8_t act = r.u8();
            if (!r.ok || act > 2) return status(BAD_ARG);
            if (!dlActive_) return status(BAD_STATE);
            dlActive_ = false;
            if (dlNextOff_ != dlSize_) return status(BAD_ARG);
            if (dlKind_ == 1) {
                if (!dev_.archiveCommit(dlSize_, dlCrc_)) return status(FLASH_ERROR);
                w.u8(OK); w.u8(0); return w.n;
            }
            if (dlKind_ == 2) {
                if (!dev_.configCommit(dlSize_, dlCrc_)) return status(BAD_IMAGE);
                w.u8(OK); w.u8(0); return w.n;
            }
            if (dlKind_ == KIND_HISTORY) {
                if (crc32(reinterpret_cast<const uint8_t*>(hist_.data()), hist_.size()) != dlCrc_) return status(CRC_MISMATCH);
                bool ok = !hist_.empty() && hist_[0] == '{' && dev_.historyAppend(hist_.data(), hist_.size());
                std::string().swap(hist_);
                if (!ok) return status(FLASH_ERROR);
                w.u8(OK); w.u8(0); return w.n;
            }
            if (dlKind_ == KIND_FIRMWARE) {
                if (!dev_.otaCommit(dlSize_, dlCrc_)) return status(BAD_IMAGE);
                if (act == 1) { rt_.stop(); dev_.requestReboot(); }
                w.u8(OK); w.u8(act == 1 ? 3 : 0); return w.n;
            }
            {   // verify what actually landed in flash
                ImageReader* st = store_.staging();
                if (!st || st->size() != dlSize_) return status(FLASH_ERROR);
                uint8_t buf[256]; uint32_t crc = 0;
                for (uint32_t o = 0; o < dlSize_;) {
                    size_t k = dlSize_ - o < sizeof buf ? dlSize_ - o : sizeof buf;
                    if (!st->read(o, buf, k)) return status(FLASH_ERROR);
                    crc = crc32(buf, k, crc); o += static_cast<uint32_t>(k);
                }
                if (crc != dlCrc_) return status(CRC_MISMATCH);
            }
            ActivateResult res;
            const char* err = nullptr;
            if (!rt_.activateStaged(static_cast<Activate>(act), res, &err)) {
                bool flash = err && std::strcmp(err, "flash write failed") == 0;
                return status(flash ? FLASH_ERROR : BAD_IMAGE);
            }
            w.u8(OK); w.u8(static_cast<uint8_t>(res));
            return w.n;
        }
        case UL_BEGIN: {
            uint8_t kind = r.u8();
            if (!r.ok || kind > KIND_HISTORY) return status(BAD_ARG);
            w.u8(OK);
            if (kind == KIND_HISTORY) {
                uint32_t sz = dev_.historySize(), crc = 0;
                uint8_t buf[256];
                for (uint32_t o = 0; o < sz;) {
                    size_t k = sz - o < sizeof buf ? sz - o : sizeof buf;
                    if (!dev_.historyRead(o, buf, k)) return status(FLASH_ERROR);
                    crc = crc32(buf, k, crc); o += static_cast<uint32_t>(k);
                }
                w.u32(sz); w.u32(crc);
            } else if (kind == 2) {
                uint32_t sz = dev_.configSize(), crc = 0;
                uint8_t buf[256];
                for (uint32_t o = 0; o < sz;) {
                    size_t k = sz - o < sizeof buf ? sz - o : sizeof buf;
                    if (!dev_.configRead(o, buf, k)) return status(FLASH_ERROR);
                    crc = crc32(buf, k, crc); o += static_cast<uint32_t>(k);
                }
                w.u32(sz); w.u32(crc);
            } else if (kind == 0) {
                ImageReader* a = store_.active();
                uint32_t sz = a ? static_cast<uint32_t>(a->size()) : 0, crc = 0;
                if (a) {
                    uint8_t buf[256];
                    for (uint32_t o = 0; o < sz;) {
                        size_t k = sz - o < sizeof buf ? sz - o : sizeof buf;
                        if (!a->read(o, buf, k)) return status(FLASH_ERROR);
                        crc = crc32(buf, k, crc); o += static_cast<uint32_t>(k);
                    }
                }
                w.u32(sz); w.u32(crc);
            } else {
                uint32_t sz = dev_.archiveSize(), crc = 0;
                uint8_t buf[256];
                for (uint32_t o = 0; o < sz;) {
                    size_t k = sz - o < sizeof buf ? sz - o : sizeof buf;
                    if (!dev_.archiveRead(o, buf, k)) return status(FLASH_ERROR);
                    crc = crc32(buf, k, crc); o += static_cast<uint32_t>(k);
                }
                w.u32(sz); w.u32(crc);
            }
            ulKind_ = kind;
            return w.n;
        }
        case UL_DATA: {
            uint32_t off = r.u32(); uint16_t n = r.u16();
            if (!r.ok || n > kMaxPayload - 1) return status(BAD_ARG);
            bool ok;
            if (ulKind_ == 0) {
                ImageReader* a = store_.active();
                ok = a && a->read(off, resp + 1, n);
            } else if (ulKind_ == KIND_HISTORY) {
                ok = off <= dev_.historySize() && n <= dev_.historySize() - off && dev_.historyRead(off, resp + 1, n);
            } else if (ulKind_ == 2) {
                ok = off <= dev_.configSize() && n <= dev_.configSize() - off && dev_.configRead(off, resp + 1, n);
            } else {
                ok = off <= dev_.archiveSize() && n <= dev_.archiveSize() - off && dev_.archiveRead(off, resp + 1, n);
            }
            if (!ok) return status(BAD_ARG);
            resp[0] = OK;
            return 1u + n;
        }

        case READ_MEM: {
            uint16_t addr = r.u16(), n = r.u16();
            if (!r.ok || n > 1000) return status(BAD_ARG);
            if (!rt_.readMem(addr, resp + 1, n)) return status(BAD_ARG);
            resp[0] = OK;
            return 1u + n;
        }
        case WRITE_MEM: {
            uint16_t addr = r.u16();
            if (!r.ok) return status(BAD_ARG);
            return status(rt_.writeMem(addr, p + r.i, r.left()) ? OK : BAD_ARG);
        }
        case READ_MULTI: {
            uint8_t count = r.u8();
            w.u8(OK);
            for (uint8_t i = 0; i < count; i++) {
                uint16_t a = r.u16(); uint8_t n = r.u8();
                if (!r.ok || w.n + n > kMaxPayload) return status(BAD_ARG);
                if (!rt_.readMem(a, resp + w.n, n)) return status(BAD_ARG);
                w.n += n;
            }
            return w.n;
        }

        case FORCE_SET: {
            uint8_t count = r.u8();
            if (!r.ok || r.left() != count * 4u) return status(BAD_ARG);
            for (uint8_t i = 0; i < count; i++) {
                uint16_t a = r.u16(); uint8_t m = r.u8(), v = r.u8();
                if (!rt_.forceSet(a, m, v)) return status(a >= kRamSize ? BAD_ARG : TOO_BIG);
            }
            return status(OK);
        }
        case FORCE_CLEAR: {
            uint8_t count = r.u8();
            if (!r.ok || r.left() != count * 2u) return status(BAD_ARG);
            if (count == 0) rt_.forceClearAll();
            for (uint8_t i = 0; i < count; i++) rt_.forceClear(r.u16());
            return status(OK);
        }
        case FORCE_LIST: {
            ForceEntry e[ForceTable::kMax];
            size_t n = rt_.forceList(e, ForceTable::kMax);
            w.u8(OK); w.u8(static_cast<uint8_t>(n));
            for (size_t i = 0; i < n; i++) { w.u16(e[i].addr); w.u8(e[i].mask); w.u8(e[i].value); }
            return w.n;
        }

        case WIFI_SET: {
            char ssid[33], pass[65];
            if (!r.str(ssid, sizeof ssid) || !r.str(pass, sizeof pass)) return status(BAD_ARG);
            return status(dev_.wifiSet(ssid, pass) ? OK : FLASH_ERROR);
        }
        case WIFI_STATUS: {
            uint8_t st = 0, ip[4] = {0, 0, 0, 0}; int8_t rssi = 0; char ssid[33] = {0};
            dev_.wifiStatus(st, ip, rssi, ssid, sizeof ssid);
            w.u8(OK); w.u8(st); w.bytes(ip, 4); w.u8(static_cast<uint8_t>(rssi)); w.str(ssid);
            return w.n;
        }
        case RTC_GET: w.u8(OK); w.i64(dev_.rtcGet()); return w.n;
        case RTC_SET: {
            int64_t t = r.i64();
            if (!r.ok) return status(BAD_ARG);
            return status(dev_.rtcSet(t) ? OK : BAD_STATE);
        }
        case LOG_READ: {
            resp[0] = OK;
            return 1u + dev_.logDrain(reinterpret_cast<char*>(resp + 1), 1000);
        }
        default: return status(UNKNOWN_CMD);
    }
}

}  // namespace plc
