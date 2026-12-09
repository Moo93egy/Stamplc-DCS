// SPLC bytecode v1 interpreter. Spec: /spec/bytecode.md (IDE-owned). Reference: IDE src/core/vm.ts.
#include "plc/vm.h"

#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <limits>
#include <string>

#include "plc/crc.h"
#include "plc/image.h"

namespace plc {

const char* faultName(Fault f) {
    switch (f) {
        case Fault::None: return "NONE";
        case Fault::Div0: return "DIV0";
        case Fault::Bounds: return "BOUNDS";
        case Fault::StackOverflow: return "STACK_OVERFLOW";
        case Fault::StackUnderflow: return "STACK_UNDERFLOW";
        case Fault::BadOpcode: return "BAD_OPCODE";
        case Fault::BadAddress: return "BAD_ADDRESS";
        case Fault::Watchdog: return "WATCHDOG";
        case Fault::CallDepth: return "CALL_DEPTH";
        case Fault::BadSys: return "BAD_SYS";
    }
    return "?";
}

bool MemReader::read(uint32_t off, void* buf, size_t len) {
    if (off > n_ || len > n_ - off) return false;
    std::memcpy(buf, p_ + off, len);
    return true;
}

// ---------------------------------------------------------------- helpers
namespace {
template <typename T>
T rd(const uint8_t* p) { T v; std::memcpy(&v, p, sizeof v); return v; }
template <typename T>
void wr(uint8_t* p, T v) { std::memcpy(p, &v, sizeof v); }

inline double asF(uint64_t c) { double d; std::memcpy(&d, &c, 8); return d; }
inline uint64_t fromF(double d) { uint64_t c; std::memcpy(&c, &d, 8); return c; }
inline int64_t asI(uint64_t c) { return static_cast<int64_t>(c); }
inline uint64_t fromI(int64_t i) { return static_cast<uint64_t>(i); }

int64_t satToI64(double d) {
    if (std::isnan(d)) return 0;
    if (d >= 9223372036854775807.0) return std::numeric_limits<int64_t>::max();
    if (d <= -9223372036854775808.0) return std::numeric_limits<int64_t>::min();
    return static_cast<int64_t>(d);
}
int64_t roundHalfAway(double d) {
    if (std::isnan(d)) return 0;
    return satToI64(d < 0 ? -std::floor(-d + 0.5) : std::floor(d + 0.5));
}
uint64_t rotl(uint64_t a, uint64_t n, unsigned w) {
    uint64_t mask = w == 64 ? ~0ull : ((1ull << w) - 1);
    a &= mask;
    n %= w;
    if (!n) return a;
    return ((a << n) | (a >> (w - n))) & mask;
}
uint64_t rotr(uint64_t a, uint64_t n, unsigned w) {
    n %= w;
    return rotl(a, n ? w - n : 0, w);
}
}  // namespace

// ---------------------------------------------------------------- loading
bool Vm::parseHeader(ImageReader& r, ImageHeader& h, const char** err) {
    auto fail = [&](const char* m) { if (err) *err = m; return false; };
    uint8_t b[kHeaderSize];
    if (r.size() < kHeaderSize || !r.read(0, b, kHeaderSize)) return fail("image too small");
    if (std::memcmp(b, "SPLC", 4) != 0) return fail("bad magic");
    h.version = rd<uint16_t>(b + 4);
    h.headerSize = rd<uint16_t>(b + 6);
    h.totalSize = rd<uint32_t>(b + 8);
    h.crc32 = rd<uint32_t>(b + 12);
    std::memcpy(h.projectId, b + 16, 16);
    h.buildHash = rd<uint32_t>(b + 32);
    h.layoutHash = rd<uint32_t>(b + 36);
    h.codeOffset = rd<uint32_t>(b + 40);
    h.codeSize = rd<uint32_t>(b + 44);
    h.initOffset = rd<uint32_t>(b + 48);
    h.initSize = rd<uint32_t>(b + 52);
    h.dataBase = rd<uint16_t>(b + 56);
    h.dataSize = rd<uint16_t>(b + 58);
    h.retainStart = rd<uint16_t>(b + 60);
    h.retainSize = rd<uint16_t>(b + 62);
    h.taskOffset = rd<uint32_t>(b + 64);
    h.taskCount = rd<uint16_t>(b + 68);
    h.debugOffset = rd<uint32_t>(b + 72);
    h.debugSize = rd<uint32_t>(b + 76);
    h.flags = rd<uint32_t>(b + 80);

    if (h.version != 1) return fail("unsupported version");
    if (h.headerSize != kHeaderSize) return fail("bad header_size");
    if (h.totalSize != r.size()) return fail("total_size mismatch");
    auto inside = [&](uint32_t off, uint32_t len) { return off <= h.totalSize && len <= h.totalSize - off; };
    if (h.codeSize == 0 || h.codeSize > kMaxCode || !inside(h.codeOffset, h.codeSize)) return fail("bad code section");
    if (h.dataBase != kDataBase) return fail("data_base must be 0x0100");
    if (h.dataSize > kMaxData) return fail("data_size too big");
    if (h.initSize > h.dataSize || !inside(h.initOffset, h.initSize)) return fail("bad init section");
    if (h.taskCount < 1 || h.taskCount > kMaxTasks || !inside(h.taskOffset, h.taskCount * 16u)) return fail("bad task table");
    if (h.retainSize > kMaxRetain) return fail("retain too big");
    if (h.retainSize && (h.retainStart < h.dataBase || h.retainStart + h.retainSize > h.dataBase + h.dataSize))
        return fail("retain block outside data");
    if (h.debugSize && !inside(h.debugOffset, h.debugSize)) return fail("bad debug section");

    // CRC over whole image with the crc field zeroed
    uint8_t chunk[256];
    uint32_t crc = 0;
    for (uint32_t off = 0; off < h.totalSize;) {
        size_t n = std::min<size_t>(sizeof chunk, h.totalSize - off);
        if (!r.read(off, chunk, n)) return fail("read error");
        for (size_t i = 0; i < n; i++) if (off + i >= 12 && off + i < 16) chunk[i] = 0;
        crc = crc32(chunk, n, crc);
        off += static_cast<uint32_t>(n);
    }
    if (crc != h.crc32) return fail("image CRC mismatch");
    return true;
}

void Vm::freeProgram(LoadedProgram& p) {
    if (p.code) {
        if (env_.codeRelease) env_.codeRelease(env_.ctx, p.code);
        else std::free(const_cast<uint8_t*>(p.code));
    }
    p = LoadedProgram{};
}

Vm::~Vm() {
    freeProgram(active_);
    freeProgram(staged_);
}

void Vm::discardStaged() { freeProgram(staged_); }

bool Vm::stage(ImageReader& r, const char** err) {
    discardStaged();
    LoadedProgram p{};
    if (!parseHeader(r, p.hdr, err)) return false;
    for (uint16_t i = 0; i < p.hdr.taskCount; i++) {
        uint8_t t[16];
        if (!r.read(p.hdr.taskOffset + i * 16u, t, 16)) { if (err) *err = "read error"; return false; }
        TaskDef& d = p.tasks[i];
        d.entry = rd<uint32_t>(t);
        d.intervalMs = rd<uint32_t>(t + 4);
        d.priority = t[8];
        d.watchdogMs = rd<uint32_t>(t + 12);
        if (d.intervalMs < 1) { if (err) *err = "task interval < 1 ms"; return false; }
        if (d.entry >= p.hdr.codeSize) { if (err) *err = "task entry outside code"; return false; }
        if (!d.watchdogMs) d.watchdogMs = 2 * d.intervalMs;
    }
    if (env_.codePlace) {
        p.code = env_.codePlace(env_.ctx, r, p.hdr.codeOffset, p.hdr.codeSize, active_.code, err);
        if (!p.code) { if (err && !*err) *err = "code store failed"; return false; }
    } else {
        uint8_t* c = static_cast<uint8_t*>(std::malloc(p.hdr.codeSize));
        if (!c) { if (err) *err = "out of memory for code"; return false; }
        if (!r.read(p.hdr.codeOffset, c, p.hdr.codeSize)) {
            std::free(c);
            if (err) *err = "read error";
            return false;
        }
        p.code = c;
    }
    staged_ = p;
    return true;
}

void Vm::activate() {
    if (!staged_.code) return;
    freeProgram(active_);
    active_ = staged_;
    staged_ = LoadedProgram{};
}

void Vm::unload() {
    freeProgram(active_);
    freeProgram(staged_);
}

bool Vm::coldInit(ImageReader& img) {
    if (!loaded()) return false;
    const auto& h = active_.hdr;
    std::memset(ram_ + kAddrM, 0, kMarkerSize + h.dataSize);
    if (h.initSize && !img.read(h.initOffset, ram_ + h.dataBase, h.initSize)) return false;
    markFirstScan();
    return true;
}

void Vm::markFirstScan() { firstScan_ = 0xFF; }


// ---------------------------------------------------------------- STRING services (SYS 0x40..0x4E)
// A STRING[n] variable is [cap u8][len u8][n chars]; cap = n (1..254), len <= cap.
namespace {
struct Str { uint8_t b[512]; size_t n = 0; };

bool fmtReal(double v, int prec, char* out, size_t cap) {
    // %g-like with "round half away from zero" on the exact value (matches the reference VM).
    if (std::isnan(v)) { std::snprintf(out, cap, "NaN"); return true; }
    if (std::isinf(v)) { std::snprintf(out, cap, v < 0 ? "-INF" : "INF"); return true; }
    if (v == 0) { std::snprintf(out, cap, "0"); return true; }
    char dig[64];
    std::snprintf(dig, sizeof dig, "%.40e", std::fabs(v));  // d.ddd...e+XX, 41 significant digits
    char d[48]; int nd = 0;
    const char* q = dig;
    for (; *q && *q != 'e'; q++) if (*q >= '0' && *q <= '9') d[nd++] = *q;
    int ex = std::atoi(q + 1);
    // round to prec digits, half away from zero
    bool up = d[prec] >= '5';
    int k = prec;
    char m[48];
    std::memcpy(m, d, prec);
    if (up) {
        int i = prec - 1;
        for (; i >= 0; i--) { if (m[i] == '9') m[i] = '0'; else { m[i]++; break; } }
        if (i < 0) { std::memmove(m + 1, m, prec - 1); m[0] = '1'; ex++; }
    }
    while (k > 1 && m[k - 1] == '0') k--;  // strip trailing zeros
    std::string s = v < 0 ? "-" : "";
    if (ex < -4 || ex >= prec) {
        s += m[0];
        if (k > 1) { s += '.'; s.append(m + 1, k - 1); }
        char e[8];
        std::snprintf(e, sizeof e, "e%c%02d", ex < 0 ? '-' : '+', ex < 0 ? -ex : ex);
        s += e;
    } else if (ex >= 0) {
        for (int i = 0; i <= ex; i++) s += i < k ? m[i] : '0';
        if (k > ex + 1) { s += '.'; s.append(m + ex + 1, k - ex - 1); }
    } else {
        s += "0.";
        for (int i = 0; i < -ex - 1; i++) s += '0';
        s.append(m, k);
    }
    std::snprintf(out, cap, "%s", s.c_str());
    return true;
}
}  // namespace

bool Vm::strSys(uint8_t id) {
    const uint32_t lim = static_cast<uint32_t>(ramUsed());
    auto pop = [&](uint64_t& v) { if (!sp_) { fault_ = Fault::StackUnderflow; return false; } v = stack_[--sp_]; return true; };
    auto push = [&](uint64_t v) { if (sp_ >= kEvalStack) { fault_ = Fault::StackOverflow; return false; } stack_[sp_++] = v; return true; };
    // source string -> (ptr, len)
    auto src = [&](uint64_t a, const uint8_t*& p, size_t& n) {
        if (a + 2 > lim) { fault_ = Fault::BadAddress; return false; }
        size_t cap = ram_[a], len = ram_[a + 1];
        if (len > cap) len = cap;
        if (a + 2 + len > lim) { fault_ = Fault::BadAddress; return false; }
        p = ram_ + a + 2; n = len;
        return true;
    };
    auto put = [&](uint64_t a, const Str& s) {
        if (a + 2 > lim) { fault_ = Fault::BadAddress; return false; }
        size_t cap = ram_[a];
        if (a + 2 + cap > lim) { fault_ = Fault::BadAddress; return false; }
        size_t n = s.n < cap ? s.n : cap;
        std::memmove(ram_ + a + 2, s.b, n);
        ram_[a + 1] = static_cast<uint8_t>(n);
        return true;
    };
    auto app = [](Str& s, const uint8_t* p, size_t n) { if (s.n + n > sizeof s.b) n = sizeof s.b - s.n; std::memcpy(s.b + s.n, p, n); s.n += n; };
    auto clampI = [](uint64_t v, int64_t lo, int64_t hi) { int64_t x = asI(v); return x < lo ? lo : x > hi ? hi : x; };
    uint64_t a, b, c, d, e;
    const uint8_t *pa, *pb;
    size_t na, nb;
    Str r;
    switch (id) {
        case 0x40:  // STR_ASSIGN dst src --
            if (!pop(b) || !pop(a) || !src(b, pa, na)) return false;
            app(r, pa, na); return put(a, r);
        case 0x41:  // STR_CONCAT dst a b --
            if (!pop(c) || !pop(b) || !pop(a) || !src(b, pa, na) || !src(c, pb, nb)) return false;
            app(r, pa, na); app(r, pb, nb); return put(a, r);
        case 0x42:  // STR_LEN s -- n
            if (!pop(a) || !src(a, pa, na)) return false;
            return push(na);
        case 0x43: {  // STR_CMP a b -- c
            if (!pop(b) || !pop(a) || !src(a, pa, na) || !src(b, pb, nb)) return false;
            int k = std::memcmp(pa, pb, na < nb ? na : nb);
            if (!k) k = na < nb ? -1 : na > nb ? 1 : 0;
            return push(fromI(k < 0 ? -1 : k > 0 ? 1 : 0));
        }
        case 0x44: case 0x45: {  // STR_LEFT / STR_RIGHT dst s n --
            if (!pop(c) || !pop(b) || !pop(a) || !src(b, pa, na)) return false;
            size_t n = static_cast<size_t>(clampI(c, 0, 255));
            if (n > na) n = na;
            app(r, id == 0x44 ? pa : pa + na - n, n); return put(a, r);
        }
        case 0x46: {  // STR_MID dst s n p --
            if (!pop(d) || !pop(c) || !pop(b) || !pop(a) || !src(b, pa, na)) return false;
            size_t st = static_cast<size_t>(clampI(d, 1, 256) - 1), n = static_cast<size_t>(clampI(c, 0, 255));
            if (st < na) app(r, pa + st, n < na - st ? n : na - st);
            return put(a, r);
        }
        case 0x47: {  // STR_FIND a b -- p
            if (!pop(b) || !pop(a) || !src(a, pa, na) || !src(b, pb, nb)) return false;
            int64_t pos = 0;
            if (nb && nb <= na)
                for (size_t i = 0; i + nb <= na; i++) if (!std::memcmp(pa + i, pb, nb)) { pos = static_cast<int64_t>(i) + 1; break; }
            return push(fromI(pos));
        }
        case 0x48: {  // STR_INSERT dst a b p --  (b inserted after the p-th character of a)
            if (!pop(d) || !pop(c) || !pop(b) || !pop(a) || !src(b, pa, na) || !src(c, pb, nb)) return false;
            size_t p = static_cast<size_t>(clampI(d, 0, 255));
            if (p > na) p = na;
            app(r, pa, p); app(r, pb, nb); app(r, pa + p, na - p); return put(a, r);
        }
        case 0x49: {  // STR_DELETE dst s n p --  (n characters from position p)
            if (!pop(d) || !pop(c) || !pop(b) || !pop(a) || !src(b, pa, na)) return false;
            size_t st = static_cast<size_t>(clampI(d, 1, 256) - 1), n = static_cast<size_t>(clampI(c, 0, 255));
            if (st > na) st = na;
            size_t en = st + n > na ? na : st + n;
            app(r, pa, st); app(r, pa + en, na - en); return put(a, r);
        }
        case 0x4A: {  // STR_REPLACE dst a b n p --
            if (!pop(e) || !pop(d) || !pop(c) || !pop(b) || !pop(a) || !src(b, pa, na) || !src(c, pb, nb)) return false;
            size_t st = static_cast<size_t>(clampI(e, 1, 256) - 1), n = static_cast<size_t>(clampI(d, 0, 255));
            if (st > na) st = na;
            size_t en = st + n > na ? na : st + n;
            app(r, pa, st); app(r, pb, nb); app(r, pa + en, na - en); return put(a, r);
        }
        case 0x4B: {  // STR_FROM_INT dst v --
            if (!pop(b) || !pop(a)) return false;
            char t[24];
            std::snprintf(t, sizeof t, "%lld", static_cast<long long>(asI(b)));
            app(r, reinterpret_cast<const uint8_t*>(t), std::strlen(t)); return put(a, r);
        }
        case 0x4C: {  // STR_FROM_REAL dst f digits --
            if (!pop(c) || !pop(b) || !pop(a)) return false;
            char t[64];
            fmtReal(asF(b), static_cast<int>(clampI(c, 1, 17)), t, sizeof t);
            app(r, reinterpret_cast<const uint8_t*>(t), std::strlen(t)); return put(a, r);
        }
        case 0x4D: {  // STR_TO_INT s -- v
            if (!pop(a) || !src(a, pa, na)) return false;
            size_t i = 0;
            while (i < na && pa[i] == ' ') i++;
            bool neg = false;
            if (i < na && (pa[i] == '+' || pa[i] == '-')) neg = pa[i++] == '-';
            uint64_t v = 0;
            while (i < na && pa[i] >= '0' && pa[i] <= '9') v = v * 10 + (pa[i++] - '0');
            return push(neg ? 0 - v : v);
        }
        case 0x4E: {  // STR_TO_REAL s -- f
            if (!pop(a) || !src(a, pa, na)) return false;
            size_t i = 0;
            while (i < na && pa[i] == ' ') i++;
            size_t st = i;
            if (i < na && (pa[i] == '+' || pa[i] == '-')) i++;
            size_t d0 = i;
            while (i < na && pa[i] >= '0' && pa[i] <= '9') i++;
            size_t nInt = i - d0, nFrac = 0;
            if (i < na && pa[i] == '.') { size_t f0 = ++i; while (i < na && pa[i] >= '0' && pa[i] <= '9') i++; nFrac = i - f0; if (!nInt && !nFrac) i = f0 - 1; }
            if (!nInt && !nFrac) return push(fromF(0.0));
            if (i < na && (pa[i] == 'e' || pa[i] == 'E')) {
                size_t j = i + 1;
                if (j < na && (pa[j] == '+' || pa[j] == '-')) j++;
                size_t e0 = j;
                while (j < na && pa[j] >= '0' && pa[j] <= '9') j++;
                if (j > e0) i = j;
            }
            char t[300];
            size_t n = i - st < sizeof t - 1 ? i - st : sizeof t - 1;
            std::memcpy(t, pa + st, n); t[n] = 0;
            return push(fromF(std::strtod(t, nullptr)));
        }
    }
    fault_ = Fault::BadSys;
    return false;
}

// ---------------------------------------------------------------- native services
bool Vm::doSys(uint8_t id) {
    if (id >= 0x40 && id <= 0x4E) return strSys(id);
    auto push = [&](uint64_t v) {
        if (sp_ >= kEvalStack) { fault_ = Fault::StackOverflow; return false; }
        stack_[sp_++] = v;
        return true;
    };
    auto need = [&](size_t n) {
        if (sp_ < n) { fault_ = Fault::StackUnderflow; return false; }
        return true;
    };
    auto f1 = [&](double (*fn)(double)) {
        if (!need(1)) return false;
        stack_[sp_ - 1] = fromF(fn(asF(stack_[sp_ - 1])));
        return true;
    };
    switch (id) {
        case 0x00: return push(fromI(static_cast<int64_t>(now() / 1000)));
        case 0x01: return push(cycleUs_[curTask_]);
        case 0x02: return push(fromI(env_.rtcUnix ? env_.rtcUnix(env_.ctx) : 0));
        case 0x03: return push((firstScan_ >> curTask_) & 1u);
        case 0x04: return push(fromI(static_cast<int64_t>(now())));
        case 0x05: return push(curTask_);
        case 0x10: return f1(static_cast<double (*)(double)>(std::sqrt));
        case 0x11: return f1(static_cast<double (*)(double)>(std::sin));
        case 0x12: return f1(static_cast<double (*)(double)>(std::cos));
        case 0x13: return f1(static_cast<double (*)(double)>(std::tan));
        case 0x14: return f1(static_cast<double (*)(double)>(std::asin));
        case 0x15: return f1(static_cast<double (*)(double)>(std::acos));
        case 0x16: return f1(static_cast<double (*)(double)>(std::atan));
        case 0x17: return f1(static_cast<double (*)(double)>(std::exp));
        case 0x18: return f1(static_cast<double (*)(double)>(std::log));
        case 0x19: return f1(static_cast<double (*)(double)>(std::log10));
        case 0x1A: {
            if (!need(2)) return false;
            double b = asF(stack_[--sp_]);
            stack_[sp_ - 1] = fromF(std::pow(asF(stack_[sp_ - 1]), b));
            return true;
        }
        case 0x30:
        case 0x31: {
            if (!need(1)) return false;
            uint64_t v = stack_[--sp_];
            if (env_.trace) {
                char buf[40];
                if (id == 0x30) std::snprintf(buf, sizeof buf, "%lld", static_cast<long long>(asI(v)));
                else std::snprintf(buf, sizeof buf, "%.9g", asF(v));
                env_.trace(env_.ctx, buf);
            }
            return true;
        }
        case 0x50: {  // SOE_LOG id value --
            if (!need(2)) return false;
            uint64_t v = stack_[--sp_];
            uint64_t ev = stack_[--sp_];
            if (env_.event) env_.event(env_.ctx, static_cast<uint16_t>(ev), static_cast<uint16_t>(v));
            return true;
        }
        default: fault_ = Fault::BadSys; return false;
    }
}

bool Vm::doNfb(uint8_t id, uint32_t inst) {
    static const uint8_t sizes[] = {0, 32, 32, 32, 8, 8, 8, 8, 16, 16, 16};
    if (id == 0 || id > 0x0A) { fault_ = Fault::BadSys; return false; }
    if (inst + sizes[id] > ramUsed()) { fault_ = Fault::BadAddress; return false; }
    uint8_t* p = ram_ + inst;
    auto b = [&](size_t off) { return p[off] != 0; };
    auto setb = [&](size_t off, bool v) { p[off] = v ? 1 : 0; };
    switch (id) {
        case 0x01: case 0x02: case 0x03: {  // TON, TOF, TP
            bool in = b(0);
            int32_t pt = rd<int32_t>(p + 4);
            bool q = b(8);
            int32_t et = rd<int32_t>(p + 12);
            int64_t start = rd<int64_t>(p + 16);
            bool run = b(24);
            int64_t nowUs = static_cast<int64_t>(now());
            auto elapsed = [&]() -> int32_t {
                int64_t ms = (nowUs - start) / 1000;
                if (ms < 0) ms = 0;
                return ms >= pt ? pt : static_cast<int32_t>(ms);
            };
            if (id == 0x01) {  // TON
                if (!in) { q = false; et = 0; run = false; }
                else {
                    if (!run) { run = true; start = nowUs; }
                    et = elapsed();
                    q = et >= pt;
                }
            } else if (id == 0x02) {  // TOF
                if (in) { q = true; et = 0; run = false; }
                else if (q) {
                    if (!run) { run = true; start = nowUs; }
                    et = elapsed();
                    if (et >= pt) { q = false; run = false; }
                }
            } else {  // TP (matches reference vm.ts: _run clears when the pulse ends)
                bool prev = b(25);
                if (!run) {
                    if (in && !prev) { run = true; start = nowUs; q = true; et = 0; }
                    else if (!in) et = 0;
                }
                if (run) {
                    et = elapsed();
                    if (et >= pt) { q = false; run = false; }
                }
                setb(25, in);
            }
            setb(8, q);
            wr<int32_t>(p + 12, et);
            wr<int64_t>(p + 16, start);
            setb(24, run);
            return true;
        }
        case 0x04: {  // R_TRIG
            bool clk = b(0);
            setb(1, clk && !b(2));
            setb(2, clk);
            return true;
        }
        case 0x05: {  // F_TRIG (no pulse on the first scan: _m holds the previous CLK)
            bool clk = b(0);
            setb(1, !clk && b(2));
            setb(2, clk);
            return true;
        }
        case 0x06: setb(2, b(0) || (!b(1) && b(2))); return true;   // SR: Q1 := S1 OR (NOT R AND Q1)
        case 0x07: setb(2, !b(1) && (b(0) || b(2))); return true;   // RS: Q1 := NOT R1 AND (S OR Q1)
        case 0x08: {  // CTU
            int16_t pv = rd<int16_t>(p + 2), cv = rd<int16_t>(p + 6);
            bool cu = b(0);
            if (b(1)) cv = 0;
            else if (cu && !b(8) && cv < 32767) cv++;
            setb(4, cv >= pv);
            wr<int16_t>(p + 6, cv);
            setb(8, cu);
            return true;
        }
        case 0x09: {  // CTD
            int16_t pv = rd<int16_t>(p + 2), cv = rd<int16_t>(p + 6);
            bool cd = b(0);
            if (b(1)) cv = pv;
            else if (cd && !b(8) && cv > -32768) cv--;
            setb(4, cv <= 0);
            wr<int16_t>(p + 6, cv);
            setb(8, cd);
            return true;
        }
        case 0x0A: {  // CTUD
            int16_t pv = rd<int16_t>(p + 4), cv = rd<int16_t>(p + 8);
            bool cu = b(0), cd = b(1);
            bool upEdge = cu && !b(10), downEdge = cd && !b(11);
            if (b(2)) cv = 0;
            else if (b(3)) cv = pv;
            else if (!(upEdge && downEdge)) {
                if (upEdge && cv < 32767) cv++;
                else if (downEdge && cv > -32768) cv--;
            }
            setb(6, cv >= pv);
            setb(7, cv <= 0);
            wr<int16_t>(p + 8, cv);
            setb(10, cu);
            setb(11, cd);
            return true;
        }
    }
    fault_ = Fault::BadSys;
    return false;
}

// ---------------------------------------------------------------- interpreter
RunResult Vm::runTask(size_t idx, uint64_t deadlineUs) {
    fault_ = Fault::None;
    if (!loaded() || idx >= active_.hdr.taskCount) { fault_ = Fault::BadAddress; faultPc_ = 0; return RunResult::Fault; }
    curTask_ = idx;
    const uint8_t* code = active_.code;
    const uint32_t codeSize = active_.hdr.codeSize;
    const uint32_t ramLimit = static_cast<uint32_t>(ramUsed());
    uint8_t* ram = ram_;
    uint32_t pc = active_.tasks[idx].entry;
    uint32_t self = 0;
    size_t csp = 0;
    sp_ = 0;
    uint64_t* st = stack_;
    uint32_t opPc = pc;
    uint32_t budget = 0;
    const uint64_t stall0 = stallUs();

#define FAULT(f) do { fault_ = (f); goto fault; } while (0)
#define NEED_OPS(n) do { if (pc + (n) > codeSize) FAULT(Fault::BadAddress); } while (0)
#define POP(v) do { if (sp_ == 0) FAULT(Fault::StackUnderflow); (v) = st[--sp_]; } while (0)
#define PUSH(v) do { if (sp_ >= kEvalStack) FAULT(Fault::StackOverflow); st[sp_++] = (v); } while (0)
#define NEED(n) do { if (sp_ < (n)) FAULT(Fault::StackUnderflow); } while (0)
#define CHK(a, n) do { if (static_cast<uint32_t>(a) + (n) > ramLimit) FAULT(Fault::BadAddress); } while (0)
#define U16() (pc += 2, rd<uint16_t>(code + pc - 2))
#define U32() (pc += 4, rd<uint32_t>(code + pc - 4))
#define TOP st[sp_ - 1]
#define BIN_I(expr) do { NEED(2); int64_t b_ = asI(st[--sp_]); int64_t a_ = asI(TOP); (void)a_; (void)b_; TOP = fromI(expr); } while (0)
#define BIN_U(expr) do { NEED(2); uint64_t b_ = st[--sp_]; uint64_t a_ = TOP; (void)a_; (void)b_; TOP = (expr); } while (0)
#define BIN_F(expr) do { NEED(2); double b_ = asF(st[--sp_]); double a_ = asF(TOP); TOP = fromF(expr); } while (0)
#define CMP_F(expr) do { NEED(2); double b_ = asF(st[--sp_]); double a_ = asF(TOP); TOP = (expr) ? 1u : 0u; } while (0)

    for (;;) {
        if (++budget >= 1024) {  // watchdog check every 1024 instructions
            budget = 0;
            if (now() > deadlineUs + (stallUs() - stall0)) { opPc = pc; FAULT(Fault::Watchdog); }
        }
        opPc = pc;
        if (pc >= codeSize) FAULT(Fault::BadAddress);
        uint8_t op = code[pc++];
        switch (op) {
            case 0x00: break;
            case 0x01:  // HALT
                firstScan_ &= static_cast<uint8_t>(~(1u << idx));
                return RunResult::Ok;
            case 0x02: { NEED_OPS(1); int8_t v = static_cast<int8_t>(code[pc++]); PUSH(fromI(v)); break; }
            case 0x03: { NEED_OPS(2); int16_t v = static_cast<int16_t>(U16()); PUSH(fromI(v)); break; }
            case 0x04: { NEED_OPS(4); int32_t v = static_cast<int32_t>(U32()); PUSH(fromI(v)); break; }
            case 0x05: { NEED_OPS(8); uint64_t v = rd<uint64_t>(code + pc); pc += 8; PUSH(v); break; }
            case 0x06: { NEED_OPS(4); float f = rd<float>(code + pc); pc += 4; PUSH(fromF(f)); break; }
            case 0x07: { NEED_OPS(8); double d = rd<double>(code + pc); pc += 8; PUSH(fromF(d)); break; }
            case 0x08: { uint64_t v; POP(v); (void)v; break; }
            case 0x09: { NEED(1); uint64_t v = TOP; PUSH(v); break; }
            case 0x0A: { NEED(2); uint64_t t = st[sp_ - 1]; st[sp_ - 1] = st[sp_ - 2]; st[sp_ - 2] = t; break; }
            case 0x0B: { NEED(2); uint64_t v = st[sp_ - 2]; PUSH(v); break; }
            case 0x0C: {  // LD_BIT addr, bit
                NEED_OPS(3); uint16_t a = U16(); uint8_t bit = code[pc++] & 7; CHK(a, 1);
                PUSH((ram[a] >> bit) & 1u); break;
            }
            case 0x0D: {  // ST_BIT
                NEED_OPS(3); uint16_t a = U16(); uint8_t bit = code[pc++] & 7; CHK(a, 1);
                uint64_t v; POP(v);
                if (v) ram[a] |= static_cast<uint8_t>(1u << bit); else ram[a] &= static_cast<uint8_t>(~(1u << bit));
                break;
            }
            case 0x0E: { NEED_OPS(2); uint16_t off = U16(); PUSH(static_cast<uint64_t>((self + off) & 0xFFFF)); break; }
            case 0x0F: {  // INDEX size, lo, count : base idx -- addr
                NEED_OPS(10); uint16_t esz = U16(); int32_t lo = static_cast<int32_t>(U32()); uint32_t cnt = U32();
                NEED(2);
                int64_t i = asI(st[--sp_]);
                int64_t base = asI(TOP);
                if (i < lo || i >= static_cast<int64_t>(lo) + cnt) FAULT(Fault::Bounds);
                TOP = fromI(base + (i - lo) * static_cast<int64_t>(esz));
                break;
            }
            // ---- direct loads/stores (absolute u16 address)
            case 0x10: case 0x11: case 0x12: case 0x13: case 0x14: case 0x15: case 0x16: case 0x17:
            case 0x20: case 0x21: case 0x22: case 0x23: case 0x24: case 0x25: case 0x26: case 0x27:
            case 0x30: case 0x31: case 0x32: case 0x33: case 0x34: case 0x35: case 0x36: case 0x37: {
                uint32_t a;
                if (op < 0x20) { NEED_OPS(2); a = U16(); }
                else if (op < 0x30) { NEED_OPS(2); a = self + U16(); }
                else { uint64_t v; POP(v); a = static_cast<uint32_t>(v); if (v > 0xFFFFFFFFull) FAULT(Fault::BadAddress); }
                uint64_t v;
                switch (op & 0x07) {
                    case 0: CHK(a, 1); v = ram[a]; break;
                    case 1: CHK(a, 1); v = fromI(static_cast<int8_t>(ram[a])); break;
                    case 2: CHK(a, 2); v = rd<uint16_t>(ram + a); break;
                    case 3: CHK(a, 2); v = fromI(rd<int16_t>(ram + a)); break;
                    case 4: CHK(a, 4); v = rd<uint32_t>(ram + a); break;
                    case 5: CHK(a, 4); v = fromI(rd<int32_t>(ram + a)); break;
                    case 6: CHK(a, 8); v = rd<uint64_t>(ram + a); break;
                    default: CHK(a, 4); v = fromF(static_cast<double>(rd<float>(ram + a))); break;
                }
                PUSH(v);
                break;
            }
            case 0x18: case 0x19: case 0x1A: case 0x1B: case 0x1C:
            case 0x28: case 0x29: case 0x2A: case 0x2B: case 0x2C:
            case 0x38: case 0x39: case 0x3A: case 0x3B: case 0x3C: {
                uint32_t a;
                uint64_t v;
                if (op < 0x20) { NEED_OPS(2); a = U16(); POP(v); }
                else if (op < 0x30) { NEED_OPS(2); a = self + U16(); POP(v); }
                else { NEED(2); v = st[--sp_]; uint64_t av = st[--sp_]; if (av > 0xFFFFFFFFull) FAULT(Fault::BadAddress); a = static_cast<uint32_t>(av); }
                switch (op & 0x07) {
                    case 0: CHK(a, 1); ram[a] = static_cast<uint8_t>(v); break;
                    case 1: CHK(a, 2); wr<uint16_t>(ram + a, static_cast<uint16_t>(v)); break;
                    case 2: CHK(a, 4); wr<uint32_t>(ram + a, static_cast<uint32_t>(v)); break;
                    case 3: CHK(a, 8); wr<uint64_t>(ram + a, v); break;
                    default: CHK(a, 4); wr<float>(ram + a, static_cast<float>(asF(v))); break;
                }
                break;
            }
            case 0x1D: {  // MEMCPY n : dst src --
                NEED_OPS(2); uint16_t n = U16(); NEED(2);
                uint64_t src = st[--sp_], dst = st[--sp_];
                if (src > 0xFFFF || dst > 0xFFFF) FAULT(Fault::BadAddress);
                CHK(src, n); CHK(dst, n);
                std::memmove(ram + dst, ram + src, n);
                break;
            }
            case 0x1E: {  // LDI_BIT : addr bit -- b
                NEED(2); uint64_t bit = st[--sp_]; uint64_t a = TOP;
                if (a > 0xFFFF) FAULT(Fault::BadAddress);
                CHK(a, 1);
                TOP = (ram[a] >> (bit & 7)) & 1u;
                break;
            }
            case 0x1F: {  // STI_BIT : addr bit b --
                NEED(3); uint64_t v = st[--sp_]; uint64_t bit = st[--sp_] & 7; uint64_t a = st[--sp_];
                if (a > 0xFFFF) FAULT(Fault::BadAddress);
                CHK(a, 1);
                if (v) ram[a] |= static_cast<uint8_t>(1u << bit); else ram[a] &= static_cast<uint8_t>(~(1u << bit));
                break;
            }
            // ---- integer arithmetic (wrapping)
            case 0x40: BIN_U(a_ + b_); break;
            case 0x41: BIN_U(a_ - b_); break;
            case 0x42: BIN_U(a_ * b_); break;
            case 0x43: {
                NEED(2); int64_t b = asI(st[sp_ - 1]); if (!b) FAULT(Fault::Div0);
                int64_t a = asI(st[sp_ - 2]); sp_--;
                TOP = (a == std::numeric_limits<int64_t>::min() && b == -1) ? fromI(a) : fromI(a / b);
                break;
            }
            case 0x44: {
                NEED(2); int64_t b = asI(st[sp_ - 1]); if (!b) FAULT(Fault::Div0);
                int64_t a = asI(st[sp_ - 2]); sp_--;
                TOP = (b == -1) ? 0 : fromI(a % b);
                break;
            }
            case 0x45: { NEED(1); TOP = 0 - TOP; break; }
            case 0x46: { NEED(2); uint64_t b = st[sp_ - 1]; if (!b) FAULT(Fault::Div0); sp_--; TOP = TOP / b; break; }
            case 0x47: { NEED(2); uint64_t b = st[sp_ - 1]; if (!b) FAULT(Fault::Div0); sp_--; TOP = TOP % b; break; }
            case 0x48: { NEED(1); int64_t a = asI(TOP); TOP = a < 0 ? 0 - TOP : TOP; break; }
            case 0x49: BIN_I(a_ < b_ ? a_ : b_); break;
            case 0x4A: BIN_I(a_ > b_ ? a_ : b_); break;
            case 0x50: BIN_U(a_ == b_ ? 1u : 0u); break;
            case 0x51: BIN_U(a_ != b_ ? 1u : 0u); break;
            case 0x52: BIN_I(a_ < b_ ? 1 : 0); break;
            case 0x53: BIN_I(a_ <= b_ ? 1 : 0); break;
            case 0x54: BIN_I(a_ > b_ ? 1 : 0); break;
            case 0x55: BIN_I(a_ >= b_ ? 1 : 0); break;
            case 0x56: BIN_U(a_ < b_ ? 1u : 0u); break;
            case 0x57: BIN_U(a_ <= b_ ? 1u : 0u); break;
            case 0x58: BIN_U(a_ > b_ ? 1u : 0u); break;
            case 0x59: BIN_U(a_ >= b_ ? 1u : 0u); break;
            case 0x60: BIN_U(a_ & b_); break;
            case 0x61: BIN_U(a_ | b_); break;
            case 0x62: BIN_U(a_ ^ b_); break;
            case 0x63: { NEED(1); TOP = ~TOP; break; }
            case 0x64: { NEED(1); TOP = TOP == 0 ? 1u : 0u; break; }
            case 0x65: BIN_U(b_ >= 64 ? 0 : a_ << b_); break;
            case 0x66: BIN_U(b_ >= 64 ? 0 : a_ >> b_); break;
            case 0x67: { NEED(2); uint64_t n = st[--sp_]; int64_t a = asI(TOP); TOP = fromI(n >= 64 ? (a < 0 ? -1 : 0) : (a >> n)); break; }
            case 0x68: case 0x69: {
                NEED_OPS(1); unsigned w = code[pc++];
                if (w != 8 && w != 16 && w != 32 && w != 64) FAULT(Fault::BadOpcode);
                NEED(2); uint64_t n = st[--sp_];
                TOP = op == 0x68 ? rotl(TOP, n, w) : rotr(TOP, n, w);
                break;
            }
            case 0x6A: { NEED(1); TOP = TOP != 0 ? 1u : 0u; break; }
            case 0x70: { NEED(1); TOP = fromI(static_cast<int8_t>(TOP)); break; }
            case 0x71: { NEED(1); TOP = fromI(static_cast<int16_t>(TOP)); break; }
            case 0x72: { NEED(1); TOP = fromI(static_cast<int32_t>(TOP)); break; }
            case 0x73: { NEED(1); TOP &= 0xFFu; break; }
            case 0x74: { NEED(1); TOP &= 0xFFFFu; break; }
            case 0x75: { NEED(1); TOP &= 0xFFFFFFFFu; break; }
            // ---- floating point
            case 0x80: BIN_F(a_ + b_); break;
            case 0x81: BIN_F(a_ - b_); break;
            case 0x82: BIN_F(a_ * b_); break;
            case 0x83: BIN_F(a_ / b_); break;
            case 0x84: { NEED(1); TOP = fromF(-asF(TOP)); break; }
            case 0x85: { NEED(1); TOP = fromF(std::fabs(asF(TOP))); break; }
            case 0x86: CMP_F(a_ == b_); break;
            case 0x87: CMP_F(a_ != b_); break;
            case 0x88: CMP_F(a_ < b_); break;
            case 0x89: CMP_F(a_ <= b_); break;
            case 0x8A: CMP_F(a_ > b_); break;
            case 0x8B: CMP_F(a_ >= b_); break;
            case 0x8C: { NEED(1); TOP = fromF(static_cast<double>(asI(TOP))); break; }
            case 0x8D: { NEED(1); TOP = fromF(static_cast<double>(TOP)); break; }
            case 0x8E: { NEED(1); TOP = fromI(roundHalfAway(asF(TOP))); break; }
            case 0x8F: { NEED(1); TOP = fromI(satToI64(std::trunc(asF(TOP)))); break; }
            case 0x90: BIN_F(std::fmin(a_, b_)); break;
            case 0x91: BIN_F(std::fmax(a_, b_)); break;
            case 0x92: { NEED(1); TOP = fromF(static_cast<double>(static_cast<float>(asF(TOP)))); break; }
            // ---- control flow
            case 0xA0: { NEED_OPS(4); uint32_t t = U32(); if (t >= codeSize) FAULT(Fault::BadAddress); pc = t; break; }
            case 0xA1: case 0xA2: {
                NEED_OPS(4); uint32_t t = U32(); uint64_t c; POP(c);
                if ((op == 0xA1) == (c == 0)) { if (t >= codeSize) FAULT(Fault::BadAddress); pc = t; }
                break;
            }
            case 0xA3: case 0xA4: case 0xA5: case 0xA7: {
                uint32_t t; uint32_t ns = self;
                if (op == 0xA3) { NEED_OPS(4); t = U32(); }
                else if (op == 0xA4) { NEED_OPS(6); t = U32(); ns = U16(); }
                else if (op == 0xA5) { NEED_OPS(6); t = U32(); ns = (self + U16()) & 0xFFFF; }
                else { NEED_OPS(4); t = U32(); uint64_t v; POP(v); if (v > 0xFFFF) FAULT(Fault::BadAddress); ns = static_cast<uint32_t>(v); }
                if (t >= codeSize) FAULT(Fault::BadAddress);
                if (csp >= kCallStack) FAULT(Fault::CallDepth);
                calls_[csp++] = Frame{pc, static_cast<uint16_t>(self)};
                self = ns;
                pc = t;
                break;
            }
            case 0xA6: {
                if (csp == 0) {  // RET at task level ends the task like HALT
                    firstScan_ &= static_cast<uint8_t>(~(1u << idx));
                    return RunResult::Ok;
                }
                Frame f = calls_[--csp];
                pc = f.pc; self = f.self;
                break;
            }
            case 0xB0: { NEED_OPS(1); uint8_t id = code[pc++]; if (!doSys(id)) goto fault; break; }
            case 0xB1: {
                NEED_OPS(1); uint8_t id = code[pc++]; uint64_t inst; POP(inst);
                if (inst > 0xFFFF) FAULT(Fault::BadAddress);
                if (!doNfb(id, static_cast<uint32_t>(inst))) goto fault;
                break;
            }
            default: FAULT(Fault::BadOpcode);
        }
    }
fault:
    faultPc_ = opPc;
    return RunResult::Fault;
#undef FAULT
#undef NEED_OPS
#undef POP
#undef PUSH
#undef NEED
#undef CHK
#undef U16
#undef U32
#undef TOP
#undef BIN_I
#undef BIN_U
#undef BIN_F
#undef CMP_F
}

}  // namespace plc
