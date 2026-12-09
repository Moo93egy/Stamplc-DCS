// Host simulator of a StamPLC: the real firmware core (VM, runtime, protocol) behind TCP port 5020
// and UDP discovery 5021, with simulated I/O. Lets the IDE and tools be tested without hardware.
//   ./stamplc_sim [--port 5020] [--dir ./simstate] [--mbport 1502]
// Also serves Modbus TCP (the downloaded map, or the default map) on --mbport.
// Inputs can be driven with WRITE_MEM/FORCE_SET on %I (0x00..0x3F); outputs are printed on change.
#include <arpa/inet.h>
#include <netinet/in.h>
#include <netinet/tcp.h>
#include <poll.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <unistd.h>

#include <chrono>
#include <cstdio>
#include <cstring>
#include <ctime>
#include <fstream>
#include <mutex>
#include <string>
#include <thread>
#include <vector>

#include "plc/commcfg.h"
#include "plc/crc.h"
#include "plc/exchange.h"
#include "plc/modbus.h"
#include "plc/protocol.h"
#include "plc/runtime.h"
#include "plc/vm.h"

using namespace plc;

static uint64_t monoUs() {
    return (uint64_t)std::chrono::duration_cast<std::chrono::microseconds>(
               std::chrono::steady_clock::now().time_since_epoch()).count();
}
static std::string g_dir = "simstate";
static std::string path(const char* f) { return g_dir + "/" + f; }
static std::vector<uint8_t> slurp(const std::string& p) {
    std::ifstream f(p, std::ios::binary);
    return std::vector<uint8_t>((std::istreambuf_iterator<char>(f)), {});
}
static void spit(const std::string& p, const std::vector<uint8_t>& d) {
    std::ofstream f(p, std::ios::binary | std::ios::trunc);
    f.write((const char*)d.data(), (std::streamsize)d.size());
}

static std::mutex g_logMu;
static std::string g_log;
static void logLine(const std::string& s) {
    std::lock_guard<std::mutex> l(g_logMu);
    g_log += s + "\n";
    if (g_log.size() > 4000) g_log.erase(0, g_log.size() - 4000);
    std::printf("%s\n", s.c_str());
}

struct SimHal : IHal {
    uint8_t lastQ[2] = {0xFF, 0xFF};
    float t = 25.0f;
    uint64_t nowUs() override { return monoUs(); }
    void readInputs(uint8_t* I) override {
        // DI and buttons stay as written by WRITE_MEM/forces; analog values are simulated
        putReal(I + io::kTempOffset, t);
        putReal(I + io::kVinOffset, 24.0f);
        putReal(I + io::kCurrentOffset, 0.05f);
    }
    void writeOutputs(const uint8_t* Q) override {
        if (Q[0] != lastQ[0] || Q[1] != lastQ[1]) {
            char b[96];
            std::snprintf(b, sizeof b, "OUT relays %d%d%d%d  rgb %d%d%d  buzzer %d", Q[0] & 1, Q[0] >> 1 & 1, Q[0] >> 2 & 1,
                          Q[0] >> 3 & 1, Q[1] & 1, Q[1] >> 1 & 1, Q[1] >> 2 & 1, Q[1] >> 3 & 1);
            logLine(b);
            lastQ[0] = Q[0]; lastQ[1] = Q[1];
        }
    }
    void safeState() override { uint8_t z[64] = {}; writeOutputs(z); }
};

struct FileReader : ImageReader {
    std::vector<uint8_t> d;
    size_t size() const override { return d.size(); }
    bool read(uint32_t off, void* buf, size_t len) override {
        if (off > d.size() || len > d.size() - off) return false;
        std::memcpy(buf, d.data() + off, len); return true;
    }
};

struct SimStore : IProgramStore {
    std::vector<uint8_t> stg; bool hasStg = false;
    FileReader rs, ra; bool hasAct = false;
    SimStore() { ra.d = slurp(path("active.splc")); hasAct = !ra.d.empty(); }
    bool stagingBegin(uint32_t size) override { stg.assign(size, 0); hasStg = true; return true; }
    bool stagingWrite(uint32_t off, const uint8_t* d, size_t n) override {
        if (off + n > stg.size()) return false;
        std::memcpy(stg.data() + off, d, n);
        return true;
    }
    ImageReader* staging() override { if (!hasStg) return nullptr; rs.d = stg; return &rs; }
    bool promoteStaging() override { spit(path("active.splc"), stg); ra.d = stg; hasAct = true; hasStg = false; return true; }
    ImageReader* active() override { return hasAct ? &ra : nullptr; }
    void eraseActive() override { std::remove(path("active.splc").c_str()); hasAct = false; }
    void saveRunFlag(bool r) override { spit(path("run.flag"), {(uint8_t)r}); }
    bool loadRunFlag() override { auto d = slurp(path("run.flag")); return !d.empty() && d[0]; }
};

struct SimRetain : IRetainStore {
    bool load(uint32_t h, uint8_t* buf, size_t len) override {
        auto d = slurp(path("retain.bin"));
        if (d.size() != len + 4) return false;
        uint32_t hh; std::memcpy(&hh, d.data(), 4);
        if (hh != h) return false;
        std::memcpy(buf, d.data() + 4, len); return true;
    }
    bool save(uint32_t h, const uint8_t* buf, size_t len) override {
        std::vector<uint8_t> d(4 + len); std::memcpy(d.data(), &h, 4); std::memcpy(d.data() + 4, buf, len);
        spit(path("retain.bin"), d); return true;
    }
    void erase() override { std::remove(path("retain.bin").c_str()); }
};

static plc::Soe g_soe;
static int64_t soeClock(void*) { return std::chrono::duration_cast<std::chrono::milliseconds>(std::chrono::system_clock::now().time_since_epoch()).count(); }
static std::mutex g_cfgMu;
static CommConfig g_cfg;
static Runtime* g_rt;
static uint32_t g_tcpReq, g_tcpErr;
static uint8_t g_tcpClients;
static CommExchange* g_exch;
static uint32_t g_cfgGen;
struct SimPollStat { uint32_t ok, err; uint8_t consecutive, lastExc; uint64_t dueMs; };
static SimPollStat g_poll[CommConfig::kMaxPoll];

static bool applyConfig(const std::vector<uint8_t>& doc, std::string& err) {
    CommConfig c;
    if (doc.empty()) commDefaults(c);
    else if (!commParse((const char*)doc.data(), doc.size(), g_rt->status().buildHash, c, err)) return false;
    if (c.fromJson && !c.listsActive) logLine("config: build_hash differs from the running program; map/poll/can ignored");
    std::lock_guard<std::mutex> l(g_cfgMu);
    g_cfg = c;
    g_cfgGen++;
    std::memset(g_poll, 0, sizeof g_poll);
    // v0.4: every poll status reads "no answer yet" (16#00FF) until the first answer, so quality starts bad
    if (g_exch) for (size_t i = 0; i < g_cfg.pollCount; i++) { g_poll[i].lastExc = mb::kTimeout; mbWriteStatus(g_cfg.poll[i], mb::kTimeout, 0, *g_exch); }
    return true;
}

struct SimDevice : IDevice {
    std::vector<uint8_t> archStg, cfgStg;
    bool configBegin(uint32_t s) override { if (s > CommConfig::kMaxJson) return false; cfgStg.assign(s, 0); return true; }
    bool configWrite(uint32_t o, const uint8_t* d, size_t n) override { if (o + n > cfgStg.size()) return false; std::memcpy(cfgStg.data() + o, d, n); return true; }
    bool configCommit(uint32_t, uint32_t crc) override {
        if (crc32(cfgStg.data(), cfgStg.size()) != crc) return false;
        std::string err;
        if (!applyConfig(cfgStg, err)) { logLine("config rejected: " + err); return false; }
        spit(path("config.json"), cfgStg);
        logLine("config applied (" + std::to_string(cfgStg.size()) + " bytes)");
        return true;
    }
    uint32_t configSize() override { return (uint32_t)slurp(path("config.json")).size(); }
    bool configRead(uint32_t o, uint8_t* d, size_t n) override { auto a = slurp(path("config.json")); if (o + n > a.size()) return false; std::memcpy(d, a.data() + o, n); return true; }
    void diag(DiagInfo& d) override {
        d.freeHeap = 150000; d.minFreeHeap = 140000; d.cpuLoad = 3; d.chipTempDeci = 400; d.resetReason = 1;
        d.uptimeMs = uptimeMs(); d.hwOk = 0x3F; d.wifiRssi = ssid.empty() ? 0 : -40;
        d.tcpClients = g_tcpClients; d.tcpReq = g_tcpReq; d.tcpErr = g_tcpErr;
        std::lock_guard<std::mutex> l(g_cfgMu);
        d.pollCount = (uint8_t)g_cfg.pollCount;
        for (size_t i = 0; i < g_cfg.pollCount; i++) { d.polls[i].ok = g_poll[i].ok; d.polls[i].err = g_poll[i].err; d.polls[i].lastExc = g_poll[i].lastExc; }
    }
    std::string ssid;
    int64_t rtcOffset = 0;
    uint64_t boot = monoUs();
    bool reboot = false;
    const char* firmwareVersion() override { return "0.5.0-sim"; }
    // v1.2: password (key in <dir>/auth.key), download history (<dir>/history.json, last 20)
    uint32_t caps() override { return proto::CAP_AUTH | proto::CAP_HISTORY | proto::CAP_MAPC | proto::CAP_FAILSAFE | proto::CAP_SOE | proto::CAP_STRING; }
    bool authKey(uint8_t key[32]) override { auto k = slurp(path("auth.key")); if (k.size() != 32) return false; std::memcpy(key, k.data(), 32); return true; }
    bool setAuthKey(const uint8_t* k) override {
        if (!k) { std::remove(path("auth.key").c_str()); return true; }
        spit(path("auth.key"), std::vector<uint8_t>(k, k + 32)); return true;
    }
    std::vector<std::string> hist;
    std::string histJson() { std::string o = "["; for (size_t i = 0; i < hist.size(); i++) { if (i) o += ','; o += hist[i]; } return o + "]"; }
    bool historyAppend(const char* json, size_t n) override {
        hist.emplace_back(json, n);
        while (hist.size() > 20) hist.erase(hist.begin());
        auto j = histJson(); spit(path("history.json"), std::vector<uint8_t>(j.begin(), j.end()));
        return true;
    }
    uint32_t historySize() override { return (uint32_t)histJson().size(); }
    bool historyRead(uint32_t off, uint8_t* d, size_t n) override { auto j = histJson(); if (off + n > j.size()) return false; std::memcpy(d, j.data() + off, n); return true; }
    const char* deviceName() override { return "StamPLC-SIM"; }
    void mac(uint8_t o[6]) override { const uint8_t m[6] = {0x02, 0, 0, 0x53, 0x49, 0x4D}; std::memcpy(o, m, 6); }
    uint32_t uptimeMs() override { return (uint32_t)((monoUs() - boot) / 1000); }
    void requestReboot() override { reboot = true; }
    uint32_t maxArchive() override { return 1024 * 1024; }
    bool archiveBegin(uint32_t s) override { archStg.assign(s, 0); return true; }
    bool archiveWrite(uint32_t o, const uint8_t* d, size_t n) override { if (o + n > archStg.size()) return false; std::memcpy(archStg.data() + o, d, n); return true; }
    bool archiveCommit(uint32_t, uint32_t crc) override { if (crc32(archStg.data(), archStg.size()) != crc) return false; spit(path("archive.zip"), archStg); return true; }
    uint32_t archiveSize() override { return (uint32_t)slurp(path("archive.zip")).size(); }
    bool archiveRead(uint32_t o, uint8_t* d, size_t n) override { auto a = slurp(path("archive.zip")); if (o + n > a.size()) return false; std::memcpy(d, a.data() + o, n); return true; }
    bool wifiSet(const char* s, const char*) override { ssid = s; return true; }
    void wifiStatus(uint8_t& st, uint8_t ip[4], int8_t& rssi, char* s, size_t cap) override {
        st = ssid.empty() ? 0 : 2; ip[0] = 127; ip[1] = 0; ip[2] = 0; ip[3] = 1; rssi = -40;
        std::snprintf(s, cap, "%s", ssid.c_str());
    }
    int64_t rtcGet() override { return (int64_t)std::time(nullptr) + rtcOffset; }
    bool rtcSet(int64_t t) override { rtcOffset = t - (int64_t)std::time(nullptr); return true; }
    size_t logDrain(char* out, size_t cap) override {
        std::lock_guard<std::mutex> l(g_logMu);
        size_t n = g_log.size() < cap ? g_log.size() : cap;
        std::memcpy(out, g_log.data(), n); g_log.erase(0, n); return n;
    }
};

static uint64_t envNow(void*) { return monoUs(); }
static int64_t envRtc(void*) { return (int64_t)std::time(nullptr); }
static void envTrace(void*, const char* t) { logLine(std::string("TRACE ") + t); }

int main(int argc, char** argv) {
    int port = 5020, mbport = 1502;
    for (int i = 1; i + 1 < argc; i++) {
        if (!std::strcmp(argv[i], "--port")) port = std::atoi(argv[++i]);
        else if (!std::strcmp(argv[i], "--mbport")) mbport = std::atoi(argv[++i]);
        else if (!std::strcmp(argv[i], "--dir")) g_dir = argv[++i];
    }
    mkdir(g_dir.c_str(), 0755);
    SimHal hal; SimStore store; SimRetain retain; SimDevice dev;
    VmEnv env; env.nowUs = envNow; env.rtcUnix = envRtc; env.trace = envTrace;
    env.event = [](void*, uint16_t id, uint16_t v) { g_soe.log(static_cast<uint16_t>(soe::kUser + (id < 0xF000 ? id : 0xEFFF)), v); };
    g_soe.setClock(soeClock, nullptr);
    g_soe.log(soe::kPowerUp, 0);
    static Vm vm(env);
    Runtime rt(hal, vm, retain, store);
    rt.setSoe(&g_soe);
    rt.boot();
    g_rt = &rt;
    static CommExchange exch(kRamSize);
    rt.setExchange(&exch);
    g_exch = &exch;
    { std::string err; if (!applyConfig(slurp(path("config.json")), err)) { logLine("stored config invalid: " + err); applyConfig({}, err); } }
    ProtocolHandler proto(rt, store, dev);
    std::mutex protoMu;
    logLine(std::string("StamPLC simulator on TCP ") + std::to_string(port) + ", state " + stateName(rt.state()));

    std::thread plc([&] {
        for (;;) {
            uint32_t s = rt.step();
            if (s) std::this_thread::sleep_for(std::chrono::microseconds(s > 5000 ? 5000 : s));
        }
    });
    plc.detach();

    // UDP discovery on port+1
    std::thread disc([&] {
        int u = socket(AF_INET, SOCK_DGRAM, 0);
        int one = 1; setsockopt(u, SOL_SOCKET, SO_REUSEADDR, &one, sizeof one);
        sockaddr_in a{}; a.sin_family = AF_INET; a.sin_port = htons((uint16_t)(port + 1)); a.sin_addr.s_addr = INADDR_ANY;
        if (bind(u, (sockaddr*)&a, sizeof a) < 0) return;
        for (;;) {
            uint8_t b[16]; sockaddr_in from{}; socklen_t fl = sizeof from;
            ssize_t n = recvfrom(u, b, sizeof b, 0, (sockaddr*)&from, &fl);
            if (n == 4 && !std::memcmp(b, "SPLC", 4)) {
                uint8_t resp[256];
                size_t m;
                { std::lock_guard<std::mutex> l(protoMu); m = proto.helloPayload(resp); }
                sendto(u, resp, m, 0, (sockaddr*)&from, fl);
            }
        }
    });
    disc.detach();

    // Modbus TCP server (one client at a time is enough for testing)
    std::thread mbs([&] {
        int ms = socket(AF_INET, SOCK_STREAM, 0);
        int on = 1; setsockopt(ms, SOL_SOCKET, SO_REUSEADDR, &on, sizeof on);
        sockaddr_in ma{}; ma.sin_family = AF_INET; ma.sin_port = htons((uint16_t)mbport); ma.sin_addr.s_addr = INADDR_ANY;
        if (bind(ms, (sockaddr*)&ma, sizeof ma) < 0 || listen(ms, 4) < 0) { logLine("modbus tcp: bind failed"); return; }
        logLine("Modbus TCP server on " + std::to_string(mbport));
        uint32_t lastBuild = rt.status().buildHash;
        for (;;) {
            int c = accept(ms, nullptr, nullptr);
            if (c < 0) continue;
            std::thread([&, c] {
                g_tcpClients++;
                std::vector<uint8_t> buf;
                for (;;) {
                    uint8_t tmp[512];
                    ssize_t n = recv(c, tmp, sizeof tmp, 0);
                    if (n <= 0) break;
                    buf.insert(buf.end(), tmp, tmp + n);
                    uint32_t bh = rt.status().buildHash;
                    if (bh != lastBuild) { lastBuild = bh; std::string err; applyConfig(slurp(path("config.json")), err); }
                    while (buf.size() >= 7) {
                        uint16_t plen = (uint16_t)((buf[4] << 8) | buf[5]);
                        if (buf.size() < 6u + plen) break;
                        uint8_t pdu[256], out[264];
                        size_t rl;
                        {
                            std::lock_guard<std::mutex> l(g_cfgMu);
                            ModbusSlave sl(g_cfg, exch);
                            sl.setSoe(&g_soe);
                            rl = sl.handle(buf.data() + 7, plen - 1, pdu);
                            if (sl.counters.errors) g_tcpErr++;
                        }
                        g_tcpReq++;
                        size_t ol = mb::tcpEncode((uint16_t)((buf[0] << 8) | buf[1]), buf[6], pdu, rl, out);
                        send(c, out, ol, MSG_NOSIGNAL);
                        buf.erase(buf.begin(), buf.begin() + 6 + plen);
                    }
                }
                close(c);
                g_tcpClients--;
            }).detach();
        }
    });
    mbs.detach();

    // Poll master (v0.4): Modbus TCP client entries are really polled; RS485 entries time out (no bus here).
    std::thread pm([&] {
        struct Host { uint32_t ip = 0; uint16_t port = 0; int fd = -1; uint64_t retry = 0; };
        Host hosts[CommConfig::kMaxTcpHosts];
        uint32_t gen = ~0u;
        CommConfig cfg;
        uint16_t tid = 0;
        auto drop = [](Host& h) { if (h.fd >= 0) close(h.fd); h.fd = -1; };
        auto result = [&](size_t i, const PollEntry& p, uint8_t res) {
            SimPollStat& st = g_poll[i];
            if (res == 0) { st.ok++; st.consecutive = 0; } else { st.err++; if (st.consecutive < 255) st.consecutive++; }
            st.lastExc = res == mb::kFrameError ? mb::kTimeout : res;
            mbWriteStatus(p, st.lastExc, st.consecutive, exch);
        };
        for (;;) {
            { std::lock_guard<std::mutex> l(g_cfgMu); if (gen != g_cfgGen) { gen = g_cfgGen; cfg = g_cfg; for (auto& h : hosts) { drop(h); h = Host(); } } }
            uint64_t now = (monoUs() / 1000);
            for (size_t i = 0; i < cfg.pollCount; i++) {
                const PollEntry& p = cfg.poll[i];
                if (now < g_poll[i].dueMs) continue;
                g_poll[i].dueMs = now + p.periodMs;
                if (p.via != PollVia::Tcp) { result(i, p, mb::kTimeout); continue; }
                uint32_t ip = (uint32_t)p.host[0] | (p.host[1] << 8) | (p.host[2] << 16) | ((uint32_t)p.host[3] << 24);
                Host* h = nullptr;
                for (auto& k : hosts) if (k.ip == ip && k.port == p.port) { h = &k; break; }
                if (!h) for (auto& k : hosts) if (!k.ip) { h = &k; h->ip = ip; h->port = p.port; break; }
                if (!h) { result(i, p, mb::kTimeout); continue; }
                if (h->fd < 0) {
                    if (now < h->retry) { result(i, p, mb::kTimeout); continue; }
                    int fd = socket(AF_INET, SOCK_STREAM, 0);
                    sockaddr_in a{}; a.sin_family = AF_INET; a.sin_port = htons(p.port); a.sin_addr.s_addr = ip;
                    timeval tv{1, 0}; setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &tv, sizeof tv);
                    if (connect(fd, (sockaddr*)&a, sizeof a) < 0) { close(fd); h->retry = now + 2000; result(i, p, mb::kTimeout); continue; }
                    int one = 1; setsockopt(fd, IPPROTO_TCP, TCP_NODELAY, &one, sizeof one);
                    h->fd = fd;
                }
                uint8_t pdu[256], frame[264], resp[264];
                size_t ql = mbBuildRequest(p, exch, pdu);
                tid++;
                size_t fl = mb::tcpEncode(tid, p.unit, pdu, ql, frame);
                if (send(h->fd, frame, fl, MSG_NOSIGNAL) != (ssize_t)fl) { drop(*h); result(i, p, mb::kTimeout); continue; }
                size_t got = 0, need = 7;
                uint64_t t0 = (monoUs() / 1000);
                while (got < need && (monoUs() / 1000) - t0 < 1000) {
                    pollfd pf{h->fd, POLLIN, 0};
                    if (::poll(&pf, 1, 50) <= 0) continue;
                    ssize_t n = recv(h->fd, resp + got, need - got, 0);
                    if (n <= 0) break;
                    got += (size_t)n;
                    if (got >= 7 && need == 7) { uint16_t plen = (uint16_t)((resp[4] << 8) | resp[5]); need = 6u + (plen > 254 ? 254 : plen); }
                }
                uint8_t res;
                if (got < need || need <= 7) { res = mb::kTimeout; drop(*h); }
                else if (((resp[0] << 8) | resp[1]) != tid) res = mb::kFrameError;
                else res = mbApplyResponse(p, resp + 7, need - 7, exch);
                result(i, p, res);
            }
            std::this_thread::sleep_for(std::chrono::milliseconds(2));
        }
    });
    pm.detach();

    int srv = socket(AF_INET, SOCK_STREAM, 0);
    int one = 1; setsockopt(srv, SOL_SOCKET, SO_REUSEADDR, &one, sizeof one);
    sockaddr_in a{}; a.sin_family = AF_INET; a.sin_port = htons((uint16_t)port); a.sin_addr.s_addr = INADDR_ANY;
    if (bind(srv, (sockaddr*)&a, sizeof a) < 0 || listen(srv, 2) < 0) { std::perror("bind"); return 1; }
    int cli = -1;
    FrameDecoder dec;
    for (;;) {
        pollfd fds[2] = {{srv, POLLIN, 0}, {cli, POLLIN, 0}};
        poll(fds, cli >= 0 ? 2 : 1, 500);
        if (fds[0].revents & POLLIN) {  // a new connection replaces the old one
            int c = accept(srv, nullptr, nullptr);
            if (c >= 0) {
                if (cli >= 0) close(cli);
                cli = c; dec = FrameDecoder();
                { std::lock_guard<std::mutex> l(protoMu); proto.openSession(1, false); }   // TCP = untrusted session, like the board
                setsockopt(cli, IPPROTO_TCP, TCP_NODELAY, &one, sizeof one);
                logLine("client connected");
            }
        }
        if (cli >= 0 && (fds[1].revents & (POLLIN | POLLHUP))) {
            uint8_t buf[2048];
            ssize_t n = recv(cli, buf, sizeof buf, 0);
            if (n <= 0) { close(cli); cli = -1; logLine("client disconnected"); continue; }
            for (ssize_t i = 0; i < n; i++) {
                if (dec.feed(buf[i])) {
                    uint8_t out[proto::kMaxPayload + 8];
                    size_t m;
                    { std::lock_guard<std::mutex> l(protoMu); proto.select(1); m = proto.handleFrame(dec, out); }
                    send(cli, out, m, 0);
                    if (dev.reboot) { logLine("reboot requested (ignored by simulator)"); dev.reboot = false; }
                }
            }
        }
    }
}
