#include "plc/commcfg.h"

#include <ArduinoJson.h>
#include <cstdio>
#include <cstring>
#include <new>

namespace plc {

uint8_t mbTypeRegs(MbType t) {
    switch (t) {
        case MbType::I32: case MbType::U32: case MbType::F32: return 2;
        case MbType::I64: case MbType::U64: case MbType::F64: return 4;
        default: return 1;
    }
}

uint8_t mbTypeBytes(MbType t) {
    switch (t) {
        case MbType::Bool: case MbType::I8: case MbType::U8: return 1;
        case MbType::I16: case MbType::U16: return 2;
        case MbType::I32: case MbType::U32: case MbType::F32: return 4;
        default: return 8;
    }
}

uint32_t MapEntry::span() const { return count; }  // registers, or bits for coil/di (protocol.md 4.9.1)

void commDefaults(CommConfig& c) {
    new (&c) CommConfig();  // reset in place (no 20 KiB temporary on the stack)
    // coils 0..31 -> %QX0.0.., di 0..31 -> %IX0.0.., hr 0..63 -> %MW0.., ir 0..31 -> %IW0..
    c.map[0] = MapEntry{MbTable::Coil, MbType::Bool, 0, 32, 0x40, 0, true, false};
    c.map[1] = MapEntry{MbTable::Di, MbType::Bool, 0, 32, 0x00, 0, false, false};
    c.map[2] = MapEntry{MbTable::Hr, MbType::U16, 0, 64, 0x80, -1, true, false};  // %MW0..%MW126
    c.map[3] = MapEntry{MbTable::Ir, MbType::U16, 0, 32, 0x00, -1, false, false};
    c.mapCount = 4;
}

static bool parseType(const char* s, MbType& t) {
    if (!s) return false;
    struct { const char* n; MbType t; } tab[] = {
        {"BOOL", MbType::Bool}, {"SINT", MbType::I8}, {"USINT", MbType::U8}, {"BYTE", MbType::U8},
        {"INT", MbType::I16}, {"UINT", MbType::U16}, {"WORD", MbType::U16},
        {"DINT", MbType::I32}, {"UDINT", MbType::U32}, {"DWORD", MbType::U32}, {"REAL", MbType::F32},
        {"TIME", MbType::I32},
        {"LINT", MbType::I64}, {"ULINT", MbType::U64}, {"LWORD", MbType::U64}, {"LREAL", MbType::F64},
    };
    for (auto& e : tab) if (!std::strcmp(e.n, s)) { t = e.t; return true; }
    return false;
}

static bool parseIp(const char* s, uint8_t out[4]) {
    if (!s) return false;
    unsigned a, b, c, d;
    char extra;
    if (std::sscanf(s, "%u.%u.%u.%u%c", &a, &b, &c, &d, &extra) != 4 || a > 255 || b > 255 || c > 255 || d > 255) return false;
    out[0] = (uint8_t)a; out[1] = (uint8_t)b; out[2] = (uint8_t)c; out[3] = (uint8_t)d;
    return true;
}

static bool parseTable(const char* s, MbTable& t) {
    if (!s) return false;
    if (!std::strcmp(s, "coil")) t = MbTable::Coil;
    else if (!std::strcmp(s, "di")) t = MbTable::Di;
    else if (!std::strcmp(s, "ir")) t = MbTable::Ir;
    else if (!std::strcmp(s, "hr")) t = MbTable::Hr;
    else return false;
    return true;
}

static uint32_t parseBitrate(JsonVariantConst v) {
    if (v.is<uint32_t>()) return v.as<uint32_t>();
    const char* s = v.as<const char*>();
    if (!s) return 0;
    char* end = nullptr;
    double n = std::strtod(s, &end);
    if (end && (*end == 'k' || *end == 'K')) n *= 1000;
    else if (end && (*end == 'M' || *end == 'm')) n *= 1000000;
    return (uint32_t)n;
}

bool commParse(const char* json, size_t len, uint32_t runningBuildHash, CommConfig& c, std::string& err) {
    char buf[96];
    auto fail = [&](const char* m) { err = m; return false; };
    if (len > CommConfig::kMaxJson) return fail("config larger than 32 KiB");
    JsonDocument doc;
    DeserializationError e = deserializeJson(doc, json, len);
    if (e) { err = std::string("JSON: ") + e.c_str(); return false; }
    if (doc["version"].as<int>() != 1) return fail("config version must be 1");

    commDefaults(c);
    c.fromJson = true;
    c.buildHash = doc["build_hash"].is<const char*>()
                      ? (uint32_t)std::strtoul(doc["build_hash"].as<const char*>(), nullptr, 16)
                      : doc["build_hash"].as<uint32_t>();
    c.listsActive = c.buildHash == 0 || c.buildHash == runningBuildHash;

    // net
    JsonObjectConst net = doc["net"];
    if (!net.isNull()) {
        c.dhcp = net["dhcp"] | true;
        if (!c.dhcp) {
            if (!parseIp(net["ip"], c.ip) || !parseIp(net["mask"], c.mask)) return fail("net: ip/mask required when dhcp is false");
            if (net["gw"].is<const char*>() && !parseIp(net["gw"], c.gw)) return fail("net: bad gw");
        }
        const char* hn = net["hostname"] | "";
        std::snprintf(c.hostname, sizeof c.hostname, "%s", hn);
    }
    // rs485
    JsonObjectConst rs = doc["rs485"];
    if (!rs.isNull()) {
        const char* m = rs["mode"] | "modbus_rtu_slave";
        if (!std::strcmp(m, "off")) c.rsMode = Rs485Mode::Off;
        else if (!std::strcmp(m, "modbus_rtu_slave")) c.rsMode = Rs485Mode::RtuSlave;
        else if (!std::strcmp(m, "modbus_rtu_master")) c.rsMode = Rs485Mode::RtuMaster;
        else return fail("rs485.mode must be off, modbus_rtu_slave or modbus_rtu_master");
        c.baud = rs["baud"] | 0u;
        if (c.baud && (c.baud < 1200 || c.baud > 921600)) return fail("rs485.baud out of range");
        const char* p = rs["parity"] | "N";
        if (!std::strchr("NEO", p[0]) || !p[0]) return fail("rs485.parity must be N, E or O");
        c.parity = p[0];
        c.stopBits = rs["stop"] | 1;
        if (c.stopBits != 1 && c.stopBits != 2) return fail("rs485.stop must be 1 or 2");
        c.unitId = rs["unit_id"] | 0;
        if (c.unitId > 247) return fail("rs485.unit_id must be 1..247");
        c.timeoutMs = rs["timeout_ms"] | 200;
    }
    // modbus tcp
    JsonObjectConst tcp = doc["modbus_tcp"];
    if (!tcp.isNull()) {
        c.tcpServer = tcp["server"] | true;
        c.tcpPort = tcp["port"] | 502;
        c.tcpUnitId = tcp["unit_id"] | 1;
    }
    // can
    JsonObjectConst can = doc["can"];
    c.canCount = 0;
    if (!can.isNull()) {
        c.canEnabled = can["enabled"] | false;
        if (!can["bitrate"].isNull()) c.canBitrate = parseBitrate(can["bitrate"]);
        static const uint32_t ok[] = {25000, 50000, 100000, 125000, 250000, 500000, 800000, 1000000};
        bool valid = false;
        for (uint32_t r : ok) valid |= r == c.canBitrate;
        if (!valid) return fail("can.bitrate must be 25k..1M (25k 50k 100k 125k 250k 500k 800k 1M)");
        for (int dir = 0; dir < 2; dir++) {
            size_t n = 0;
            for (JsonObjectConst f : can[dir ? "tx" : "rx"].as<JsonArrayConst>()) {
                if (++n > CommConfig::kMaxCanPerDir) return fail("too many CAN entries (max 32 rx and 32 tx)");
                CanEntry& ce = c.can[c.canCount++];
                ce.tx = dir == 1;
                ce.ext = f["ext"] | false;
                ce.id = f["id"] | 0u;
                if (ce.id > (ce.ext ? 0x1FFFFFFFu : 0x7FFu)) return fail("can: id out of range");
                ce.addr = f["addr"] | 0;
                ce.len = f["len"] | 8;
                if (ce.len > 8) return fail("can: len max 8");
                ce.periodMs = f["period_ms"] | 100;
                ce.statusAddr = f["status_addr"] | 0xFFFF;
                ce.timeoutMs = f["timeout_ms"] | 0;
            }
        }
    }
    // map (slave/server)
    JsonArrayConst map = doc["map"];
    if (!map.isNull() && c.listsActive) {  // build_hash mismatch: keep the default map
        c.mapCount = 0;
        for (JsonObjectConst m : map) {
            if (c.mapCount >= CommConfig::kMaxMap) return fail("too many map entries (max 512)");
            MapEntry& me = c.map[c.mapCount];
            if (!parseTable(m["table"], me.table)) return fail("map: table must be coil, di, ir or hr");
            if (!parseType(m["type"] | "BOOL", me.type)) {
                std::snprintf(buf, sizeof buf, "map[%u]: unknown type", (unsigned)c.mapCount);
                err = buf; return false;
            }
            me.start = m["start"] | 0;
            me.count = m["count"] | 1;
            me.addr = m["addr"] | 0;
            me.bit = m["bit"].isNull() ? -1 : (int8_t)(m["bit"].as<int>() & 7);
            me.swap = m["swap"] | false;
            const char* acc = m["access"] | "r";
            me.writable = !std::strcmp(acc, "rw") && (me.table == MbTable::Coil || me.table == MbTable::Hr);
            bool bitTable = me.table == MbTable::Coil || me.table == MbTable::Di;
            if (bitTable && me.type != MbType::Bool) return fail("map: coil/di entries must be BOOL");
            if (me.count == 0 || me.start + me.span() > 65536) return fail("map: start/count out of range");
            if (!bitTable && !(me.type == MbType::Bool && me.bit >= 0) && me.count % mbTypeRegs(me.type))
                return fail("map: count must be a multiple of the type's register count");
            c.mapCount++;
        }
    }
    // v1.2: sntp, fail-safe outputs, Modbus write allow list
    if (net.isNull() == false) {
        const char* ntp = net["ntp"] | "";
        std::strncpy(c.ntp, ntp, sizeof c.ntp - 1);
    }
    JsonObjectConst fsafe = doc["failsafe"];
    if (!fsafe.isNull()) {
        JsonArrayConst q = fsafe["q"];  // [{"byte":0,"bit":2,"mode":"on"|"hold"|"off"}]
        for (JsonObjectConst e : q) {
            int b = e["byte"] | -1, bit = e["bit"] | -1;
            const char* mode = e["mode"] | "off";
            if (b < 0 || b > 1 || bit < 0 || bit > 7) return fail("failsafe: byte 0..1, bit 0..7");
            uint8_t m = static_cast<uint8_t>(1u << bit);
            if (!std::strcmp(mode, "on")) c.fsOn[b] |= m;
            else if (!std::strcmp(mode, "hold")) c.fsHold[b] |= m;
            else if (std::strcmp(mode, "off")) return fail("failsafe: mode must be off, on or hold");
        }
    }
    // v1.3: MQTT publisher with store-and-forward
    JsonObjectConst mq = doc["mqtt"];
    if (!mq.isNull()) {
        MqttConfig& m = c.mqtt;
        m.enabled = mq["enabled"] | true;
        const char* host = mq["host"] | "";
        if (!*host && m.enabled) return fail("mqtt: host missing");
        std::strncpy(m.host, host, sizeof m.host - 1);
        m.port = mq["port"] | 1883;
        std::strncpy(m.clientId, mq["client_id"] | "", sizeof m.clientId - 1);
        std::strncpy(m.user, mq["user"] | "", sizeof m.user - 1);
        std::strncpy(m.pass, mq["password"] | "", sizeof m.pass - 1);
        std::strncpy(m.base, mq["base_topic"] | "", sizeof m.base - 1);
        m.keepAliveS = mq["keepalive_s"] | 30;
        m.scanMs = mq["scan_ms"] | 500;
        if (m.scanMs < 50) m.scanMs = 50;
        m.publishMs = mq["publish_ms"] | 60000;
        m.soe = mq["soe"] | true;
        m.retain = mq["retain"] | true;
        int kb = mq["buffer_kb"] | 256;
        if (kb < 0 || kb > 1024) return fail("mqtt: buffer_kb 0..1024");
        m.bufferKb = static_cast<uint16_t>(kb);
        for (JsonObjectConst it : mq["items"].as<JsonArrayConst>()) {
            if (m.itemCount >= MqttConfig::kMaxItems) return fail("mqtt: at most 128 items");
            MqttItem& e = m.items[m.itemCount];
            const char* t = it["topic"] | "";
            if (!*t || std::strlen(t) >= sizeof e.topic) return fail("mqtt: item topic missing or longer than 47");
            std::strncpy(e.topic, t, sizeof e.topic - 1);
            e.topic[sizeof e.topic - 1] = 0;
            int a = it["addr"] | -1;
            if (a < 0 || a > 0xFFFF) return fail("mqtt: item addr");
            e.addr = static_cast<uint16_t>(a);
            if (!parseType(it["type"] | "REAL", e.type)) return fail("mqtt: unknown item type");
            e.bit = static_cast<int8_t>(it["bit"] | -1);
            if (e.type == MbType::Bool && (e.bit < 0 || e.bit > 7)) return fail("mqtt: BOOL item needs bit 0..7");
            e.deadband = it["deadband"] | 0.0f;
            if (c.listsActive) m.itemCount++;
        }
    }
    JsonArrayConst allow = doc["modbus_tcp"]["allow_write"];
    for (JsonVariantConst a : allow) {
        if (c.allowCount >= CommConfig::kMaxAllow) return fail("modbus_tcp.allow_write: at most 4 addresses");
        if (!parseIp(a.as<const char*>(), c.allow[c.allowCount])) return fail("modbus_tcp.allow_write: IPv4 literals only");
        c.allowCount++;
    }
    // compact map (protocol.md 4.9.1a): "table:start:count:addr:bit:type:flags" entries separated by ','
    const char* mapc = doc["mapc"] | (const char*)nullptr;
    if (mapc && c.listsActive) {
        c.mapCount = 0;
        const char* p = mapc;
        while (*p) {
            if (c.mapCount >= CommConfig::kMaxMap) return fail("too many map entries (max 512)");
            MapEntry& me = c.map[c.mapCount];
            char* end = nullptr;
            long f[5];
            for (int k = 0; k < 5; k++) {
                f[k] = std::strtol(p, &end, 10);
                if (end == p || *end != ':') return fail("mapc: malformed entry");
                p = end + 1;
            }
            char tname[8] = {0};
            size_t tl = 0;
            while (*p && *p != ':' && tl < sizeof tname - 1) tname[tl++] = *p++;
            if (*p != ':') return fail("mapc: malformed entry");
            p++;
            long flags = std::strtol(p, &end, 10);
            if (end == p) return fail("mapc: malformed entry");
            p = end;
            if (*p == ',') p++;
            else if (*p) return fail("mapc: malformed entry");
            if (f[0] < 0 || f[0] > 3) return fail("mapc: table must be 0..3");
            me.table = static_cast<MbTable>(f[0]);
            if (!parseType(tname, me.type)) return fail("mapc: unknown type");
            if (f[1] < 0 || f[1] > 65535 || f[2] < 1 || f[2] > 65535 || f[3] < 0 || f[3] > 65535) return fail("mapc: value out of range");
            me.start = (uint16_t)f[1];
            me.count = (uint16_t)f[2];
            me.addr = (uint16_t)f[3];
            me.bit = f[4] < 0 ? -1 : (int8_t)(f[4] & 7);
            me.writable = (flags & 1) && (me.table == MbTable::Coil || me.table == MbTable::Hr);
            me.swap = (flags & 2) != 0;
            bool bitTable = me.table == MbTable::Coil || me.table == MbTable::Di;
            if (bitTable && me.type != MbType::Bool) return fail("mapc: coil/di entries must be BOOL");
            if (me.start + me.span() > 65536) return fail("mapc: start/count out of range");
            if (!bitTable && !(me.type == MbType::Bool && me.bit >= 0) && me.count % mbTypeRegs(me.type))
                return fail("mapc: count must be a multiple of the type's register count");
            c.mapCount++;
        }
    }
    // poll (master)
    c.pollCount = 0;
    size_t hosts = 0;
    uint8_t hostList[CommConfig::kMaxTcpHosts][4] = {};
    for (JsonObjectConst p : doc["poll"].as<JsonArrayConst>()) {
        if (c.pollCount >= CommConfig::kMaxPoll) return fail("too many poll entries (max 64)");
        PollEntry pe{};
        const char* via = p["via"] | "rs485";
        pe.via = !std::strcmp(via, "tcp") ? PollVia::Tcp : PollVia::Rs485;
        if (pe.via == PollVia::Tcp) {
            if (!parseIp(p["host"], pe.host)) return fail("poll: tcp host must be an IPv4 address");
            pe.port = p["port"] | 502;
            bool known = false;
            for (size_t i = 0; i < hosts; i++) known |= !std::memcmp(hostList[i], pe.host, 4);
            if (!known) {
                if (hosts >= CommConfig::kMaxTcpHosts) return fail("poll: max 4 remote TCP hosts");
                std::memcpy(hostList[hosts++], pe.host, 4);
            }
        } else if (c.rsMode != Rs485Mode::RtuMaster) {
            return fail("poll via rs485 needs rs485.mode = modbus_rtu_master");
        }
        pe.unit = p["unit"] | 1;
        pe.fc = p["fc"] | 3;
        if (!(pe.fc >= 1 && pe.fc <= 6) && pe.fc != 15 && pe.fc != 16) return fail("poll: fc must be 1-6, 15 or 16");
        pe.start = p["start"] | 0;
        pe.count = p["count"] | 1;
        pe.addr = p["addr"] | 0;
        pe.bit = p["bit"].isNull() ? -1 : (int8_t)(p["bit"].as<int>() & 7);
        if (!parseType(p["type"] | (pe.fc <= 2 || pe.fc == 5 || pe.fc == 15 ? "BOOL" : "WORD"), pe.type)) return fail("poll: unknown type");
        pe.swap = p["swap"] | false;
        pe.periodMs = p["period_ms"] | 100;
        pe.statusAddr = p["status_addr"] | 0xFFFF;
        bool bitFc = pe.fc == 1 || pe.fc == 2 || pe.fc == 5 || pe.fc == 15;
        uint32_t qty = pe.count;  // registers, or bits for fc 1/2/5/15
        if (pe.count == 0 || (bitFc && qty > 1968) || (!bitFc && qty > 123)) return fail("poll: count too large for one request");
        if (!bitFc && !(pe.type == MbType::Bool && pe.bit >= 0) && qty % mbTypeRegs(pe.type)) return fail("poll: count must be a multiple of the type's register count");
        if (pe.periodMs < 10) pe.periodMs = 10;
        if ((pe.fc == 5 || pe.fc == 6) && qty != 1) return fail("poll: fc 5/6 write a single bit/register");
        if (!c.listsActive) continue;
        c.poll[c.pollCount++] = pe;
    }
    if (!c.listsActive) c.canCount = 0;
    return true;
}

}  // namespace plc
