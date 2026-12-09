// Runs the IDE's SPLC conformance vectors against the firmware VM and compares RAM CRCs per cycle.
// Usage: runner <vectors_dir_with_.splc> <txt_dir> <case>...
#include <cstdio>
#include <cstring>
#include <fstream>
#include <sstream>
#include <string>
#include <vector>
#include "plc/crc.h"
#include "plc/vm.h"

using namespace plc;
static uint64_t g_now = 0;
static uint64_t nowFn(void*) { return g_now; }

static std::vector<uint8_t> slurp(const std::string& p) {
    std::ifstream f(p, std::ios::binary);
    return std::vector<uint8_t>((std::istreambuf_iterator<char>(f)), {});
}

static bool runCase(const std::string& vecDir, const std::string& txtDir, const std::string& name) {
    auto img = slurp(vecDir + "/" + name + ".splc");
    std::ifstream t(txtDir + "/" + name + ".txt");
    if (img.empty() || !t) { std::printf("%-14s missing files\n", name.c_str()); return false; }
    VmEnv env; env.nowUs = nowFn;
    Vm vm(env);
    MemReader r(img.data(), img.size());
    const char* err = nullptr;
    if (!vm.stage(r, &err)) { std::printf("%-14s load failed: %s\n", name.c_str(), err); return false; }
    vm.activate();
    g_now = 0;
    vm.coldInit(r);
    const auto& p = vm.program();
    std::vector<uint64_t> nextDue(p.hdr.taskCount, 0);
    std::string line, finalState; int fcode = -1, fpc = -1;
    int cycles = 0, mismatches = 0;
    bool faulted = false;
    while (std::getline(t, line)) {
        std::istringstream ss(line);
        std::string kw; ss >> kw;
        if (kw == "final") ss >> finalState;
        else if (kw == "fault") ss >> fcode >> fpc;
        else if (kw == "cycle") {
            uint64_t tu; std::string ins, tasks, crc, outs;
            ss >> tu >> ins >> tasks >> crc >> outs;
            g_now = tu;
            if (ins != "-") {
                std::stringstream is(ins); std::string kv;
                while (std::getline(is, kv, ',')) {
                    auto eq = kv.find('=');
                    vm.ram()[std::stoi(kv.substr(0, eq))] = (uint8_t)std::stoi(kv.substr(eq + 1));
                }
            }
            // run every due task, highest priority first (ties: lower index)
            std::string ran;
            if (!faulted) {
                for (;;) {
                    int best = -1;
                    for (size_t i = 0; i < nextDue.size(); i++)
                        if (nextDue[i] <= tu && (best < 0 || p.tasks[i].priority < p.tasks[best].priority)) best = (int)i;
                    if (best < 0) break;
                    nextDue[best] += p.tasks[best].intervalMs * 1000ull;
                    if (!ran.empty()) ran += ",";
                    ran += std::to_string(best);
                    if (vm.runTask(best, UINT64_MAX) != RunResult::Ok) {
                        faulted = true;
                        std::memset(vm.ram() + 0x40, 0, 64);
                        break;
                    }
                }
            }
            if (ran.empty()) ran = "-";
            char got[9]; std::snprintf(got, sizeof got, "%08x", crc32(vm.ram(), vm.ramUsed()));
            char out[17]; for (int i = 0; i < 8; i++) std::snprintf(out + 2 * i, 3, "%02x", vm.ram()[0x40 + i]);
            bool ok = crc == got && outs == out && tasks == ran;
            if (!ok && mismatches++ < 3)
                std::printf("  %s cycle %d t=%llu: tasks %s/%s crc %s/%s out %s/%s\n", name.c_str(), cycles,
                            (unsigned long long)tu, ran.c_str(), tasks.c_str(), got, crc.c_str(), out, outs.c_str());
            cycles++;
        }
    }
    bool stateOk = (finalState == "FAULTED") == faulted;
    bool faultOk = !faulted || ((int)vm.fault() == fcode && (int)vm.faultPc() == fpc);
    if (faulted && !faultOk) std::printf("  fault %d pc %u, expected %d pc %d\n", (int)vm.fault(), vm.faultPc(), fcode, fpc);
    bool pass = mismatches == 0 && stateOk && faultOk;
    std::printf("%-14s %s  (%d cycles, %d mismatches)\n", name.c_str(), pass ? "PASS" : "FAIL", cycles, mismatches);
    return pass;
}

int main(int argc, char** argv) {
    if (argc < 4) { std::printf("usage: runner <vec_dir> <txt_dir> <case>...\n"); return 2; }
    int fails = 0;
    for (int i = 3; i < argc; i++) fails += !runCase(argv[1], argv[2], argv[i]);
    std::printf("%s\n", fails ? "CONFORMANCE FAILED" : "ALL CONFORMANCE VECTORS PASS");
    return fails ? 1 : 0;
}
