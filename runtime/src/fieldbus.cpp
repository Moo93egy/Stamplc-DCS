#include "fieldbus.h"

#include <Arduino.h>
#include <LittleFS.h>
#include <WiFi.h>
#include <driver/twai.h>
#include <driver/uart.h>
#include <algorithm>
#include <string>
#include <vector>

#include "board.h"
#include "comms.h"
#include "plc/crc.h"
#include "plc/exchange.h"
#include "plc/modbus.h"
#include "plc/mqtt.h"
#include "plc/soe.h"
#include "codestore.h"
#include "settings.h"

namespace fieldbus {

using namespace plc;

static constexpr const char* kCfgFile = "/plc/config.json";
static constexpr uart_port_t kUart = UART_NUM_1;
static constexpr int kPinTx = 0, kPinRx = 39, kPinDir = 46;  // RS485 (SP3485 DE on G46)
static constexpr int kPinCanTx = 42, kPinCanRx = 43;

static Runtime* s_rt = nullptr;
static CommExchange* s_x = nullptr;
static const plc::Soe* s_soe = nullptr;
static SemaphoreHandle_t s_cfgMu = nullptr;
static CommConfig* s_cfg = nullptr;  // active configuration (guarded by s_cfgMu)
static volatile uint32_t s_gen = 1;  // bumped on every apply; drivers re-open on change
static uint32_t s_parsedBuild = 0;
static std::string s_doc;            // stored document ("" = none)
static std::vector<uint8_t> s_stage;

// effective RS485 parameters (document value, or the on-screen setting)
struct RsEff {
    Rs485Mode mode;
    uint8_t unit;
    uint32_t baud;
    char parity;
    uint8_t stop;
    uint16_t timeoutMs;
    bool unitFromProject, baudFromProject;
};
static RsEff s_rs;

struct PollStat {
    uint32_t ok, err;
    uint8_t lastExc, consecutive;
    uint32_t dueMs;
};
static PollStat s_poll[CommConfig::kMaxPoll];

static volatile uint32_t s_rtuRx, s_rtuTx, s_rtuErr, s_tcpReq, s_tcpErr, s_canRx, s_canTx, s_canErr;
static volatile uint8_t s_tcpClients, s_canState;

struct CfgLock {
    CfgLock() { xSemaphoreTake(s_cfgMu, portMAX_DELAY); }
    ~CfgLock() { xSemaphoreGive(s_cfgMu); }
};

// ---------------------------------------------------------------- apply
static void computeRs() {
    const settings::Settings& st = settings::get();
    const CommConfig& c = *s_cfg;
    s_rs.mode = c.rsMode;
    s_rs.unitFromProject = c.unitId != 0;
    s_rs.baudFromProject = c.baud != 0;
    s_rs.unit = c.unitId ? c.unitId : st.rsUnit;
    s_rs.baud = c.baud ? c.baud : st.rsBaud;
    s_rs.parity = c.baud ? c.parity : st.rsParity;  // framing goes with the baud source
    s_rs.stop = c.baud ? c.stopBits : st.rsStop;
    s_rs.timeoutMs = c.timeoutMs ? c.timeoutMs : 200;
}

static bool apply(const char* json, size_t len, std::string& err) {
    CommConfig* c = new (std::nothrow) CommConfig;
    if (!c) { err = "out of memory"; return false; }
    uint32_t bh = s_rt->status().buildHash;
    bool ok = true;
    if (json && len) ok = commParse(json, len, bh, *c, err);
    else commDefaults(*c);
    if (ok) {
        CfgLock l;
        *s_cfg = *c;
        s_parsedBuild = bh;
        memset(s_poll, 0, sizeof s_poll);
        // v0.4: poll status words read "no answer yet" (16#00FF) until the first answer
        for (size_t i = 0; i < s_cfg->pollCount; i++) { s_poll[i].lastExc = mb::kTimeout; if (s_x) mbWriteStatus(s_cfg->poll[i], mb::kTimeout, 0, *s_x); }
        computeRs();
        s_gen++;
    }
    if (ok && c->fromJson && !c->listsActive)
        board::logf("config: build_hash %08lX is not the running program (%08lX); map/poll/can ignored",
                    (unsigned long)c->buildHash, (unsigned long)bh);
    if (ok && c->fromJson) {
        comms::setNetConfig(c->dhcp, c->ip, c->mask, c->gw, c->hostname);
    }
    if (ok) {
        s_rt->setFailsafe(c->fsOn, c->fsHold);
        comms::setNtp(c->ntp);
    }
    delete c;
    return ok;
}

void reapply() {
    {
        CfgLock l;
        computeRs();
        s_gen++;
    }
    board::logf("rs485: unit %u, %lu %c%u", s_rs.unit, (unsigned long)s_rs.baud, s_rs.parity, s_rs.stop);
}

// ---------------------------------------------------------------- document storage
bool configBegin(uint32_t size) {
    if (size > CommConfig::kMaxJson) return false;
    s_stage.assign(size, 0);
    return true;
}

bool configWrite(uint32_t off, const uint8_t* d, size_t n) {
    if (off + n > s_stage.size()) return false;
    memcpy(s_stage.data() + off, d, n);
    return true;
}

bool configCommit(uint32_t size, uint32_t crc) {
    if (size != s_stage.size() || crc32(s_stage.data(), s_stage.size()) != crc) {
        board::logf("config: CRC mismatch");
        return false;
    }
    std::string err;
    if (!apply(reinterpret_cast<const char*>(s_stage.data()), s_stage.size(), err)) {
        board::logf("config rejected: %s", err.c_str());
        std::vector<uint8_t>().swap(s_stage);
        return false;
    }
    s_doc.assign(reinterpret_cast<const char*>(s_stage.data()), s_stage.size());
    std::vector<uint8_t>().swap(s_stage);
    fs::File f = LittleFS.open("/plc/config.tmp", "w");
    bool ok = f && f.write(reinterpret_cast<const uint8_t*>(s_doc.data()), s_doc.size()) == s_doc.size();
    if (f) f.close();
    ok = ok && (!LittleFS.exists(kCfgFile) || LittleFS.remove(kCfgFile)) && LittleFS.rename("/plc/config.tmp", kCfgFile);
    if (!ok) board::logf("config: flash write failed (applied until reboot)");
    board::logf("config applied (%u bytes)", (unsigned)s_doc.size());
    return true;
}

uint32_t configSize() { return static_cast<uint32_t>(s_doc.size()); }

bool configRead(uint32_t off, uint8_t* d, size_t n) {
    if (off + n > s_doc.size()) return false;
    memcpy(d, s_doc.data() + off, n);
    return true;
}

// ---------------------------------------------------------------- RS485 Modbus RTU
static uart_parity_t uartParity(char p) {
    return p == 'E' ? UART_PARITY_EVEN : p == 'O' ? UART_PARITY_ODD : UART_PARITY_DISABLE;
}

// Reads one RTU frame: waits up to firstMs for the first byte, then until a silent gap.
static size_t rtuReceive(uint8_t* buf, size_t cap, uint32_t firstMs, uint32_t gapMs) {
    int n = uart_read_bytes(kUart, buf, 1, pdMS_TO_TICKS(firstMs));
    if (n <= 0) return 0;
    size_t len = 1;
    for (;;) {
        int m = uart_read_bytes(kUart, buf + len, cap - len, pdMS_TO_TICKS(gapMs));
        if (m <= 0) break;
        len += m;
        if (len >= cap) break;
    }
    return len;
}

static void pollResult(size_t i, const PollEntry& p, uint8_t res) {
    PollStat& s = s_poll[i];
    if (res == 0) { s.ok++; s.consecutive = 0; }
    else { s.err++; if (s.consecutive < 255) s.consecutive++; }
    s.lastExc = res == mb::kFrameError ? mb::kTimeout : res;
    mbWriteStatus(p, s.lastExc, s.consecutive, *s_x);
}

static void rs485Task(void*) {
    uart_config_t uc = {};
    uc.baud_rate = 115200;
    uc.data_bits = UART_DATA_8_BITS;
    uc.parity = UART_PARITY_DISABLE;
    uc.stop_bits = UART_STOP_BITS_1;
    uc.flow_ctrl = UART_HW_FLOWCTRL_DISABLE;
    uc.source_clk = UART_SCLK_APB;
    uart_driver_install(kUart, 512, 512, 0, nullptr, 0);
    uart_param_config(kUart, &uc);
    uart_set_pin(kUart, kPinTx, kPinRx, kPinDir, UART_PIN_NO_CHANGE);
    uart_set_mode(kUart, UART_MODE_RS485_HALF_DUPLEX);

    static uint8_t frame[260], pdu[256], resp[260];
    uint32_t gen = 0, gapMs = 2;
    RsEff rs{};
    for (;;) {
        if (gen != s_gen) {
            { CfgLock l; gen = s_gen; rs = s_rs; }
            uc.baud_rate = static_cast<int>(rs.baud);
            uc.parity = uartParity(rs.parity);
            uc.stop_bits = rs.stop == 2 ? UART_STOP_BITS_2 : UART_STOP_BITS_1;
            uart_param_config(kUart, &uc);
            uart_flush_input(kUart);
            uint32_t charUs = 11000000u / (rs.baud ? rs.baud : 9600);  // 11 bits per character
            gapMs = (charUs * 35 / 10 + 999) / 1000 + 1;                 // t3.5 rounded up + 1 tick
            if (gapMs < 2) gapMs = 2;
        }
        if (rs.mode == Rs485Mode::Off) { vTaskDelay(pdMS_TO_TICKS(100)); continue; }

        if (rs.mode == Rs485Mode::RtuSlave) {
            size_t n = rtuReceive(frame, sizeof frame, 50, gapMs);
            if (!n) continue;
            if (!mb::rtuValid(frame, n)) { s_rtuErr++; continue; }
            uint8_t unit = frame[0];
            if (unit != rs.unit && unit != 0) continue;  // not for us
            s_rtuRx++;
            size_t rl;
            uint8_t exc;
            {
                CfgLock l;
                ModbusSlave slave(*s_cfg, *s_x);
                slave.setSoe(s_soe);
                rl = slave.handle(frame + 1, n - 3, pdu);
                exc = slave.counters.errors ? 1 : 0;
            }
            if (exc) s_rtuErr++;
            if (unit == 0 || !rl) continue;  // broadcast: no reply
            size_t fl = mb::rtuEncode(rs.unit, pdu, rl, resp);
            uart_write_bytes(kUart, reinterpret_cast<const char*>(resp), fl);
            uart_wait_tx_done(kUart, pdMS_TO_TICKS(100));
            s_rtuTx++;
            continue;
        }

        // master: run due entries one at a time in list order
        bool any = false;
        size_t count;
        { CfgLock l; count = s_cfg->pollCount; }
        for (size_t i = 0; i < count && gen == s_gen; i++) {
            PollEntry p;
            {
                CfgLock l;
                if (i >= s_cfg->pollCount) break;
                p = s_cfg->poll[i];
            }
            if (p.via != PollVia::Rs485) continue;
            uint32_t now = millis();
            if (static_cast<int32_t>(now - s_poll[i].dueMs) < 0) continue;
            s_poll[i].dueMs = now + p.periodMs;
            any = true;
            size_t ql = mbBuildRequest(p, *s_x, pdu);
            size_t fl = mb::rtuEncode(p.unit, pdu, ql, frame);
            uart_flush_input(kUart);
            uart_write_bytes(kUart, reinterpret_cast<const char*>(frame), fl);
            uart_wait_tx_done(kUart, pdMS_TO_TICKS(200));
            s_rtuTx++;
            if (p.unit == 0) { pollResult(i, p, 0); vTaskDelay(pdMS_TO_TICKS(gapMs * 2)); continue; }
            size_t n = rtuReceive(resp, sizeof resp, rs.timeoutMs, gapMs);
            uint8_t res;
            if (!n) { res = mb::kTimeout; s_rtuErr++; }
            else if (!mb::rtuValid(resp, n) || resp[0] != p.unit) { res = mb::kFrameError; s_rtuErr++; }
            else {
                s_rtuRx++;
                res = mbApplyResponse(p, resp + 1, n - 3, *s_x);
                if (res) s_rtuErr++;
            }
            pollResult(i, p, res);
            vTaskDelay(pdMS_TO_TICKS(gapMs));  // inter-frame silence
        }
        if (!any) vTaskDelay(pdMS_TO_TICKS(2));
    }
}

// ---------------------------------------------------------------- Modbus TCP server
struct TcpConn {
    WiFiClient c;
    uint8_t buf[260];
    size_t len = 0;
    uint32_t lastMs = 0;
};

static void tcpServerTask(void*) {
    static TcpConn conns[4];
    static uint8_t pdu[256], out[264];
    WiFiServer* server = nullptr;
    uint32_t gen = 0;
    bool enabled = false;
    uint16_t port = 502;
    uint8_t unit = 1;
    for (;;) {
        bool up = WiFi.status() == WL_CONNECTED;
        if (gen != s_gen) {
            CfgLock l;
            gen = s_gen;
            bool en = s_cfg->tcpServer;
            if (server && (s_cfg->tcpPort != port || !en)) {
                for (auto& k : conns) k.c.stop();
                server->end(); delete server; server = nullptr;
            }
            enabled = en; port = s_cfg->tcpPort; unit = s_cfg->tcpUnitId;
        }
        if (!enabled || !up) {
            if (server) { for (auto& k : conns) k.c.stop(); server->end(); delete server; server = nullptr; }
            s_tcpClients = 0;
            vTaskDelay(pdMS_TO_TICKS(200));
            continue;
        }
        if (!server) { server = new WiFiServer(port, 4); server->begin(); server->setNoDelay(true); }
        WiFiClient in = server->available();
        if (in) {
            TcpConn* slot = nullptr;
            for (auto& k : conns) if (!k.c.connected()) { slot = &k; break; }
            if (!slot) {  // all busy: drop the least recently active
                slot = &conns[0];
                for (auto& k : conns) if (k.lastMs < slot->lastMs) slot = &k;
            }
            slot->c.stop();
            slot->c = in;
            slot->c.setNoDelay(true);
            slot->len = 0;
            slot->lastMs = millis();
        }
        uint8_t clients = 0;
        bool busy = false;
        for (auto& k : conns) {
            if (!k.c.connected()) continue;
            clients++;
            int av = k.c.available();
            if (av > 0) {
                busy = true;
                int n = k.c.read(k.buf + k.len, sizeof k.buf - k.len);
                if (n > 0) { k.len += n; k.lastMs = millis(); }
            }
            while (k.len >= 7) {
                uint16_t plen = static_cast<uint16_t>((k.buf[4] << 8) | k.buf[5]);
                if (k.buf[2] || k.buf[3] || plen < 2 || plen > 254) { k.c.stop(); k.len = 0; break; }
                if (k.len < 6u + plen) break;
                uint16_t tid = static_cast<uint16_t>((k.buf[0] << 8) | k.buf[1]);
                uint8_t u = k.buf[6];
                if (u == unit || u == 0 || u == 255) {
                    size_t rl;
                    uint32_t errBefore;
                    {
                        CfgLock l;
                        uint8_t fc = k.buf[7];
                        bool write = fc == 5 || fc == 6 || fc == 15 || fc == 16;
                        bool allowed = !write || s_cfg->allowCount == 0;
                        if (!allowed) {
                            IPAddress ip = k.c.remoteIP();
                            for (size_t a = 0; a < s_cfg->allowCount; a++)
                                if (ip[0] == s_cfg->allow[a][0] && ip[1] == s_cfg->allow[a][1] && ip[2] == s_cfg->allow[a][2] && ip[3] == s_cfg->allow[a][3]) allowed = true;
                        }
                        if (!allowed) {  // exception 01: this client may not write
                            pdu[0] = static_cast<uint8_t>(fc | 0x80); pdu[1] = 0x01; rl = 2;
                            s_tcpErr++;
                        } else {
                            ModbusSlave slave(*s_cfg, *s_x);
                            slave.setSoe(s_soe);
                            errBefore = slave.counters.errors;
                            rl = slave.handle(k.buf + 7, plen - 1, pdu);
                            if (slave.counters.errors != errBefore) s_tcpErr++;
                        }
                    }
                    s_tcpReq++;
                    size_t ol = mb::tcpEncode(tid, u, pdu, rl, out);
                    k.c.write(out, ol);
                }
                size_t used = 6u + plen;
                memmove(k.buf, k.buf + used, k.len - used);
                k.len -= used;
            }
            if (k.len == sizeof k.buf) k.len = 0;  // garbage
        }
        s_tcpClients = clients;
        if (!busy) vTaskDelay(pdMS_TO_TICKS(2));
    }
}

// ---------------------------------------------------------------- Modbus TCP client (poll via tcp)
static void tcpMasterTask(void*) {
    struct Host { uint32_t ip; uint16_t port; WiFiClient c; uint32_t retryMs; };
    static Host hosts[CommConfig::kMaxTcpHosts];
    static uint8_t pdu[256], frame[264], resp[264];
    uint16_t tid = 0;
    uint32_t gen = 0;
    for (;;) {
        if (gen != s_gen) {
            gen = s_gen;
            for (auto& h : hosts) { h.c.stop(); h.ip = 0; h.port = 0; h.retryMs = 0; }
        }
        if (WiFi.status() != WL_CONNECTED) { vTaskDelay(pdMS_TO_TICKS(200)); continue; }
        bool any = false;
        size_t count;
        uint16_t timeoutMs;
        { CfgLock l; count = s_cfg->pollCount; timeoutMs = s_rs.timeoutMs; }
        for (size_t i = 0; i < count && gen == s_gen; i++) {
            PollEntry p;
            {
                CfgLock l;
                if (i >= s_cfg->pollCount) break;
                p = s_cfg->poll[i];
            }
            if (p.via != PollVia::Tcp) continue;
            uint32_t now = millis();
            if (static_cast<int32_t>(now - s_poll[i].dueMs) < 0) continue;
            s_poll[i].dueMs = now + p.periodMs;
            any = true;
            uint32_t ip = static_cast<uint32_t>(p.host[0]) | (p.host[1] << 8) | (p.host[2] << 16) | (static_cast<uint32_t>(p.host[3]) << 24);
            Host* h = nullptr;
            for (auto& k : hosts) if (k.ip == ip && k.port == p.port) { h = &k; break; }
            if (!h) for (auto& k : hosts) if (!k.ip) { h = &k; h->ip = ip; h->port = p.port; break; }
            if (!h) { pollResult(i, p, mb::kTimeout); continue; }
            if (!h->c.connected()) {
                if (static_cast<int32_t>(now - h->retryMs) < 0) { pollResult(i, p, mb::kTimeout); continue; }
                if (!h->c.connect(IPAddress(ip), p.port, timeoutMs < 1000 ? 1000 : timeoutMs)) {
                    h->retryMs = millis() + 2000;
                    pollResult(i, p, mb::kTimeout);
                    continue;
                }
                h->c.setNoDelay(true);
            }
            while (h->c.available()) h->c.read();  // stale bytes
            size_t ql = mbBuildRequest(p, *s_x, pdu);
            tid++;
            size_t fl = mb::tcpEncode(tid, p.unit, pdu, ql, frame);
            h->c.write(frame, fl);
            uint32_t t0 = millis();
            size_t got = 0, need = 7;
            while (millis() - t0 < timeoutMs && got < need) {
                int av = h->c.available();
                if (av > 0) {
                    int n = h->c.read(resp + got, need - got);
                    if (n > 0) got += n;
                    if (got >= 7 && need == 7) {
                        uint16_t plen = static_cast<uint16_t>((resp[4] << 8) | resp[5]);
                        need = 6u + (plen > 254 ? 254 : plen);
                    }
                } else {
                    if (!h->c.connected()) break;
                    vTaskDelay(1);
                }
            }
            uint8_t res;
            if (got < need || need <= 7) { res = mb::kTimeout; h->c.stop(); }
            else if (((resp[0] << 8) | resp[1]) != tid) res = mb::kFrameError;
            else res = mbApplyResponse(p, resp + 7, need - 7, *s_x);
            pollResult(i, p, res);
        }
        if (!any) vTaskDelay(pdMS_TO_TICKS(2));
    }
}

// ---------------------------------------------------------------- CAN (TWAI)
static bool canTiming(uint32_t bitrate, twai_timing_config_t& t) {
    switch (bitrate) {
        case 125000: t = TWAI_TIMING_CONFIG_125KBITS(); return true;
        case 250000: t = TWAI_TIMING_CONFIG_250KBITS(); return true;
        case 500000: t = TWAI_TIMING_CONFIG_500KBITS(); return true;
        case 1000000: t = TWAI_TIMING_CONFIG_1MBITS(); return true;
        default: return false;
    }
}

static void canTask(void*) {
    struct RxState { uint16_t counter; uint32_t lastMs; bool timedOut; };
    static RxState rx[CommConfig::kMaxCan];
    static uint32_t txDue[CommConfig::kMaxCan];
    static CanEntry ents[CommConfig::kMaxCan];
    size_t n = 0;
    bool installed = false;
    uint32_t gen = 0, lastBusErr = 0, lastStatusMs = 0;
    for (;;) {
        if (gen != s_gen) {
            bool en; uint32_t br;
            {
                CfgLock l;
                gen = s_gen;
                en = s_cfg->canEnabled;
                br = s_cfg->canBitrate;
                n = s_cfg->canCount;
                memcpy(ents, s_cfg->can, n * sizeof(CanEntry));
            }
            if (installed) { twai_stop(); twai_driver_uninstall(); installed = false; }
            uint32_t now = millis();
            for (size_t i = 0; i < n; i++) { rx[i] = RxState{0, now, false}; txDue[i] = now; }
            twai_timing_config_t t;
            if (en && canTiming(br, t)) {
                twai_general_config_t g = TWAI_GENERAL_CONFIG_DEFAULT((gpio_num_t)kPinCanTx, (gpio_num_t)kPinCanRx, TWAI_MODE_NORMAL);
                g.rx_queue_len = 32;
                g.tx_queue_len = 16;
                twai_filter_config_t f = TWAI_FILTER_CONFIG_ACCEPT_ALL();
                if (twai_driver_install(&g, &t, &f) == ESP_OK && twai_start() == ESP_OK) {
                    installed = true;
                    lastBusErr = 0;
                    board::logf("can: %lu bit/s, %u rx, %u tx", (unsigned long)br,
                                (unsigned)std::count_if(ents, ents + n, [](const CanEntry& e) { return !e.tx; }),
                                (unsigned)std::count_if(ents, ents + n, [](const CanEntry& e) { return e.tx; }));
                } else {
                    board::logf("can: driver start failed");
                }
            } else if (en) {
                board::logf("can: unsupported bitrate %lu", (unsigned long)br);
            }
        }
        if (!installed) { s_canState = 0; vTaskDelay(pdMS_TO_TICKS(100)); continue; }

        twai_message_t m;
        while (twai_receive(&m, pdMS_TO_TICKS(2)) == ESP_OK) {
            s_canRx++;
            if (m.rtr) continue;
            for (size_t i = 0; i < n; i++) {
                const CanEntry& e = ents[i];
                if (e.tx || e.id != m.identifier || e.ext != (bool)m.extd) continue;
                rx[i].counter = static_cast<uint16_t>((rx[i].counter + 1) & 0x7FFF);
                rx[i].lastMs = millis();
                rx[i].timedOut = false;
                size_t size;
                uint8_t* ram = s_x->lockRam(size);
                uint8_t len = m.data_length_code < e.len ? m.data_length_code : e.len;
                if (e.addr + len <= size) { memcpy(ram + e.addr, m.data, len); s_x->noteWrite(e.addr, len, 0xFF); }
                if (e.statusAddr != 0xFFFF && e.statusAddr + 2u <= size) {
                    ram[e.statusAddr] = static_cast<uint8_t>(rx[i].counter);
                    ram[e.statusAddr + 1] = static_cast<uint8_t>(rx[i].counter >> 8);
                    s_x->noteWrite(e.statusAddr, 2, 0xFF);
                }
                s_x->unlockRam();
            }
        }
        uint32_t now = millis();
        for (size_t i = 0; i < n; i++) {
            const CanEntry& e = ents[i];
            if (e.tx) {
                if (static_cast<int32_t>(now - txDue[i]) < 0) continue;
                txDue[i] = now + (e.periodMs ? e.periodMs : 100);
                twai_message_t t = {};
                t.identifier = e.id;
                t.extd = e.ext;
                t.data_length_code = e.len;
                size_t size;
                uint8_t* ram = s_x->lockRam(size);
                if (e.addr + e.len <= size) memcpy(t.data, ram + e.addr, e.len);
                s_x->unlockRam();
                if (twai_transmit(&t, 0) == ESP_OK) s_canTx++;
            } else if (e.timeoutMs && !rx[i].timedOut && now - rx[i].lastMs > e.timeoutMs) {
                rx[i].timedOut = true;
                if (e.statusAddr != 0xFFFF) {
                    size_t size;
                    uint8_t* ram = s_x->lockRam(size);
                    if (e.statusAddr + 2u <= size) {
                        uint16_t w = static_cast<uint16_t>(rx[i].counter | 0x8000);
                        ram[e.statusAddr] = static_cast<uint8_t>(w);
                        ram[e.statusAddr + 1] = static_cast<uint8_t>(w >> 8);
                        s_x->noteWrite(e.statusAddr, 2, 0xFF);
                    }
                    s_x->unlockRam();
                }
            }
        }
        if (now - lastStatusMs >= 100) {
            lastStatusMs = now;
            twai_status_info_t si;
            if (twai_get_status_info(&si) == ESP_OK) {
                if (si.bus_error_count > lastBusErr) { s_canErr += si.bus_error_count - lastBusErr; }
                lastBusErr = si.bus_error_count;
                if (si.state == TWAI_STATE_BUS_OFF) {
                    if (s_canState != 3) board::logf("can: bus off, recovering");
                    s_canState = 3;
                    twai_initiate_recovery();
                } else if (si.state == TWAI_STATE_RECOVERING) {
                    s_canState = 3;
                } else if (si.state == TWAI_STATE_STOPPED) {
                    if (s_canState == 3) { twai_start(); board::logf("can: recovered"); }
                    s_canState = 1;
                } else {
                    s_canState = (si.tx_error_counter >= 128 || si.rx_error_counter >= 128) ? 2 : 1;
                }
            }
        }
    }
}

// ---------------------------------------------------------------- program change watcher
// The document holds RAM addresses of one build: re-check it when another program is activated.
static void watchTask(void*) {
    for (;;) {
        vTaskDelay(pdMS_TO_TICKS(500));
        uint32_t bh = s_rt->status().buildHash;
        if (bh == s_parsedBuild) continue;
        std::string err;
        if (!apply(s_doc.empty() ? nullptr : s_doc.data(), s_doc.size(), err)) {
            board::logf("config: %s; using defaults", err.c_str());
            apply(nullptr, 0, err);
        }
    }
}

// ---------------------------------------------------------------- public
void setSoe(const plc::Soe* s) { s_soe = s; }

// ---------------------------------------------------------------- MQTT publisher (v0.5)
static char s_devName[33] = "StamPLC";
static volatile MqttStatus s_mq = {};
void setDeviceName(const char* n) { strncpy(s_devName, n, sizeof s_devName - 1); }
MqttStatus mqttStatus() { MqttStatus m; memcpy(&m, (const void*)&s_mq, sizeof m); return m; }

namespace {
class FileStore : public IByteStore {
public:
    bool open(const char* path, size_t cap) {
        cap_ = cap;
        if (!LittleFS.exists(path) || LittleFS.open(path, "r").size() != cap) {
            fs::File f = LittleFS.open(path, "w");
            if (!f) return false;
            uint8_t z[256];
            memset(z, 0xFF, sizeof z);
            for (size_t o = 0; o < cap; o += sizeof z) { f.write(z, std::min(sizeof z, cap - o)); vTaskDelay(1); }
            f.close();
        }
        f_ = LittleFS.open(path, "r+");
        return (bool)f_;
    }
    void close() { if (f_) f_.close(); }
    size_t capacity() const override { return cap_; }
    bool read(uint32_t off, void* b, size_t n) override { return f_.seek(off) && f_.read(static_cast<uint8_t*>(b), n) == n; }
    bool write(uint32_t off, const void* b, size_t n) override {
        uint64_t t0 = esp_timer_get_time();
        bool ok = f_.seek(off) && f_.write(static_cast<const uint8_t*>(b), n) == n;
        f_.flush();
        codestore::addStall(static_cast<uint32_t>(esp_timer_get_time() - t0));
        return ok;
    }
private:
    fs::File f_;
    size_t cap_ = 0;
};

struct Out { std::string topic, payload; bool retain; };

bool sendAll(WiFiClient& c, const std::vector<uint8_t>& p) { return c.connected() && c.write(p.data(), p.size()) == p.size(); }

// Wait for a packet of `want` type (PUBACK with id, CONNACK) for up to ms. Answers nothing else.
bool waitFor(WiFiClient& c, mqtt::Reader& rd, uint8_t want, uint16_t id, uint32_t ms, uint8_t* code = nullptr) {
    uint32_t t0 = millis();
    uint8_t buf[128], ty, fl;
    std::vector<uint8_t> body;
    while (millis() - t0 < ms && c.connected()) {
        int n = c.available() ? c.read(buf, sizeof buf) : 0;
        if (n > 0) rd.feed(buf, n);
        while (rd.next(ty, fl, body)) {
            if (ty == want && (want != mqtt::PUBACK || (body.size() >= 2 && (body[0] << 8 | body[1]) == id))) {
                if (code && body.size() >= 2) *code = body[1];
                return true;
            }
        }
        if (n <= 0) vTaskDelay(pdMS_TO_TICKS(5));
    }
    return false;
}
}  // namespace

static void mqttTask(void*) {
    MqttConfig* m = new MqttConfig;
    uint32_t gen = 0;
    WiFiClient cl;
    mqtt::Reader rd;
    FileStore store;
    SfQueue* q = nullptr;
    std::vector<double> last;
    std::vector<uint8_t> have;
    std::string base;
    uint32_t lastScan = 0, lastAll = 0, lastTry = 0, lastPing = 0, soeSeq = 0;
    uint16_t pid = 1;
    bool connected = false;
    auto drop = [&] {
        if (connected) { sendAll(cl, mqtt::disconnect()); }
        cl.stop(); rd.clear(); connected = false; s_mq.connected = false;
    };
    for (;;) {
        if (gen != s_gen) {
            { CfgLock l; gen = s_gen; *m = s_cfg->mqtt; }
            drop();
            if (q) { q->flush(); delete q; q = nullptr; store.close(); }
            last.assign(m->itemCount, 0);
            have.assign(m->itemCount, 0);
            base = *m->base ? m->base : std::string("stamplc/") + s_devName;
            if (m->enabled && m->bufferKb) {
                if (store.open("/plc/mqtt.sf", m->bufferKb * 1024u)) { q = new SfQueue(store); if (!q->open()) { delete q; q = nullptr; } }
                if (!q) board::logf("mqtt: no flash buffer");
            }
            soeSeq = s_soe ? s_soe->lastSeq() : 0;  // only events from now on (older ones are in the Modbus ring)
            s_mq.enabled = m->enabled;
        }
        if (!m->enabled) { vTaskDelay(pdMS_TO_TICKS(500)); continue; }
        uint32_t now = millis();
        // ---- collect messages: changed values, periodic republish, SOE events
        std::vector<Out> out;
        if (now - lastScan >= m->scanMs) {
            lastScan = now;
            bool all = m->publishMs && now - lastAll >= m->publishMs;
            if (all) lastAll = now;
            int64_t ts = 0;
            { struct timeval tv; gettimeofday(&tv, nullptr); if (tv.tv_sec > 1600000000) ts = (int64_t)tv.tv_sec * 1000 + tv.tv_usec / 1000; }
            size_t size = 0;
            uint8_t* ram = s_x->lockRam(size);
            for (size_t i = 0; i < m->itemCount; i++) {
                const MqttItem& it = m->items[i];
                if (it.addr + mbTypeBytes(it.type) > size) continue;
                double v = mqtt::itemValue(it.type, ram + it.addr, it.bit);
                bool changed = !have[i] || (it.deadband > 0 ? std::fabs(v - last[i]) > it.deadband : v != last[i]);
                if (changed || all) {
                    out.push_back({base + "/" + it.topic, mqtt::valuePayload(it.type, ram + it.addr, it.bit, ts), m->retain});
                    last[i] = v; have[i] = 1;
                }
            }
            s_x->unlockRam();
        }
        if (m->soe && s_soe) {
            SoeEvent ev[16];
            size_t n = s_soe->read(soeSeq, ev, 16);
            for (size_t i = 0; i < n; i++) {
                char pl[96];
                snprintf(pl, sizeof pl, "{\"seq\":%lu,\"ts\":%lld,\"src\":%u,\"v\":%u}", (unsigned long)ev[i].seq, (long long)ev[i].unixMs, ev[i].source, ev[i].value);
                out.push_back({base + "/soe", pl, false});
                soeSeq = ev[i].seq;
            }
        }
        // ---- connection
        if (!connected && WiFi.status() == WL_CONNECTED && now - lastTry > 5000) {
            lastTry = now;
            if (cl.connect(m->host, m->port, 3000)) {
                mqtt::ConnectOpts o;
                o.clientId = *m->clientId ? m->clientId : s_devName;
                o.user = m->user; o.pass = m->pass;
                o.willTopic = base + "/status"; o.willMsg = "offline";
                o.keepAliveS = m->keepAliveS;
                uint8_t code = 0xFF;
                if (sendAll(cl, mqtt::connect(o)) && waitFor(cl, rd, mqtt::CONNACK, 0, 3000, &code) && code == 0) {
                    connected = true; s_mq.connected = true; lastPing = now;
                    const char* on = "online";
                    sendAll(cl, mqtt::publish(base + "/status", (const uint8_t*)on, 6, 0, true, 0));
                    board::logf("mqtt: connected to %s", m->host);
                    std::fill(have.begin(), have.end(), 0);  // republish all values
                } else {
                    board::logf("mqtt: connect refused (%u)", code);
                    cl.stop();
                }
            }
        }
        if (connected && !cl.connected()) { drop(); board::logf("mqtt: connection lost"); }
        // ---- send: live directly when nothing is queued, else through the queue (keeps order)
        bool viaQueue = q && (!connected || q->count() > 0);
        for (auto& o : out) {
            if (viaQueue) { if (q->push(o.topic, o.payload, o.retain)) s_mq.queued = q->count(); }
            else if (connected) {
                if (sendAll(cl, mqtt::publish(o.topic, (const uint8_t*)o.payload.data(), o.payload.size(), 0, o.retain, 0))) s_mq.sent++;
                else drop();
            }
        }
        // drain the store-and-forward queue with QoS 1, a few records per turn
        if (connected && q) {
            std::string t, p; bool ret;
            for (int k = 0; k < 20 && q->peek(t, p, ret); k++) {
                uint16_t id = pid++; if (!pid) pid = 1;
                if (!sendAll(cl, mqtt::publish(t, (const uint8_t*)p.data(), p.size(), 1, ret, id)) || !waitFor(cl, rd, mqtt::PUBACK, id, 3000)) { drop(); break; }
                q->pop(); s_mq.sent++; s_mq.replayed++;
            }
            s_mq.queued = q->count();
            s_mq.dropped = q->dropped();
        }
        if (connected && now - lastPing > m->keepAliveS * 500u) {
            lastPing = now;
            if (!sendAll(cl, mqtt::pingreq())) drop();
        }
        if (connected) {  // swallow PINGRESP etc.
            uint8_t buf[64], ty, fl; std::vector<uint8_t> body;
            while (cl.available()) { int n = cl.read(buf, sizeof buf); if (n > 0) rd.feed(buf, n); else break; }
            while (rd.next(ty, fl, body)) {}
        }
        vTaskDelay(pdMS_TO_TICKS(20));
    }
}

void begin(Runtime& rt) {
    s_rt = &rt;
    s_cfgMu = xSemaphoreCreateMutex();
    s_cfg = new CommConfig;
    commDefaults(*s_cfg);
    s_x = new CommExchange(kRamSize);
    rt.setExchange(s_x);

    std::string err;
    fs::File f = LittleFS.open(kCfgFile, "r");
    if (f && f.size() > 0 && f.size() <= CommConfig::kMaxJson) {
        s_doc.resize(f.size());
        f.read(reinterpret_cast<uint8_t*>(&s_doc[0]), s_doc.size());
    }
    if (f) f.close();
    if (!s_doc.empty() && !apply(s_doc.data(), s_doc.size(), err)) {
        board::logf("stored config invalid: %s; using defaults", err.c_str());
        apply(nullptr, 0, err);
    } else if (s_doc.empty()) {
        apply(nullptr, 0, err);
    }

    if (xTaskCreatePinnedToCore(rs485Task, "splc-485", 4096, nullptr, 6, nullptr, 0) != pdPASS) board::logf("task %s: no memory", "splc-485");
    if (xTaskCreatePinnedToCore(tcpServerTask, "splc-mbs", 4096, nullptr, 4, nullptr, 0) != pdPASS) board::logf("task %s: no memory", "splc-mbs");
    if (xTaskCreatePinnedToCore(tcpMasterTask, "splc-mbm", 4096, nullptr, 4, nullptr, 0) != pdPASS) board::logf("task %s: no memory", "splc-mbm");
    if (xTaskCreatePinnedToCore(canTask, "splc-can", 4096, nullptr, 6, nullptr, 0) != pdPASS) board::logf("task %s: no memory", "splc-can");
    if (xTaskCreatePinnedToCore(watchTask, "splc-cfgw", 4096, nullptr, 2, nullptr, 0) != pdPASS) board::logf("task %s: no memory", "splc-cfgw");
    if (xTaskCreatePinnedToCore(mqttTask, "splc-mqtt", 6144, nullptr, 3, nullptr, 0) != pdPASS) board::logf("task %s: no memory", "splc-mqtt");
}

void fillDiag(DiagInfo& d) {
    d.rtuRx = s_rtuRx; d.rtuTx = s_rtuTx; d.rtuErr = s_rtuErr;
    d.tcpClients = s_tcpClients; d.tcpReq = s_tcpReq; d.tcpErr = s_tcpErr;
    d.canState = s_canState; d.canRx = s_canRx; d.canTx = s_canTx; d.canErr = s_canErr;
    CfgLock l;
    d.pollCount = static_cast<uint8_t>(s_cfg->pollCount);
    for (size_t i = 0; i < s_cfg->pollCount; i++) {
        d.polls[i].ok = s_poll[i].ok;
        d.polls[i].err = s_poll[i].err;
        d.polls[i].lastExc = s_poll[i].lastExc;
    }
}

Summary summary() {
    Summary s{};
    CfgLock l;
    const CommConfig& c = *s_cfg;
    s.fromJson = c.fromJson; s.listsActive = c.listsActive;
    s.rsMode = s_rs.mode; s.unit = s_rs.unit; s.baud = s_rs.baud; s.parity = s_rs.parity; s.stopBits = s_rs.stop;
    s.unitFromProject = s_rs.unitFromProject; s.baudFromProject = s_rs.baudFromProject;
    s.tcpServer = c.tcpServer; s.tcpPort = c.tcpPort; s.tcpUnit = c.tcpUnitId; s.tcpClients = s_tcpClients;
    s.canEnabled = c.canEnabled; s.canBitrate = c.canBitrate; s.canState = s_canState;
    s.mapCount = c.mapCount; s.pollCount = c.pollCount;
    for (size_t i = 0; i < c.pollCount; i++) if (s_poll[i].lastExc) s.pollErrors++;
    for (size_t i = 0; i < c.canCount; i++) { if (c.can[i].tx) s.canTx++; else s.canRx++; }
    s.rtuRx = s_rtuRx; s.rtuTx = s_rtuTx; s.rtuErr = s_rtuErr; s.tcpReq = s_tcpReq; s.tcpErr = s_tcpErr;
    s.canRxFrames = s_canRx; s.canTxFrames = s_canTx; s.canErr = s_canErr;
    return s;
}

}  // namespace fieldbus
