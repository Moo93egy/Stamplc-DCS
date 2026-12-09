#pragma once
// Portable Modbus core: slave/server PDU handling over the PLC RAM, master request/response,
// RTU and TCP (MBAP) framing. Transport code lives in the board layer.
#include <cstddef>
#include <cstdint>
#include "plc/commcfg.h"
#include "plc/soe.h"

namespace plc {

// Exclusive access to the VM RAM for one Modbus transaction (between two PLC task runs).
class IRamLock {
public:
    virtual ~IRamLock() = default;
    virtual uint8_t* lockRam(size_t& size) = 0;
    virtual void unlockRam() = 0;
    // Called (while locked) for every byte range a transaction changed; mask = bits changed.
    virtual void noteWrite(uint32_t addr, uint32_t len, uint8_t mask) { (void)addr; (void)len; (void)mask; }
};

namespace mb {
constexpr uint8_t kIllegalFunction = 1, kIllegalAddress = 2, kIllegalValue = 3, kDeviceFailure = 4;
constexpr uint8_t kTimeout = 0xFF, kFrameError = 0xFE;
constexpr size_t kMaxPdu = 253;

uint16_t crc(const uint8_t* d, size_t n);  // Modbus RTU CRC (poly 0xA001, init 0xFFFF)
// RTU: [unit][pdu...][crc lo][crc hi]
size_t rtuEncode(uint8_t unit, const uint8_t* pdu, size_t len, uint8_t* out);
bool rtuValid(const uint8_t* frame, size_t len);  // length >= 4 and CRC ok
// TCP: MBAP [tid 2][pid 2 = 0][len 2][unit][pdu]
size_t tcpEncode(uint16_t tid, uint8_t unit, const uint8_t* pdu, size_t len, uint8_t* out);

// Element <-> register conversion (registers in host order; wire is big-endian per register).
void elemToRegs(MbType t, bool swap, const uint8_t* mem, uint16_t* regs);
void regsToElem(MbType t, bool swap, const uint16_t* regs, uint8_t* mem);
}  // namespace mb

struct MbCounters {
    uint32_t rx = 0, tx = 0, errors = 0;
    uint8_t lastException = 0;
};

class ModbusSlave {
public:
    ModbusSlave(const CommConfig& cfg, IRamLock& ram) : cfg_(cfg), ram_(ram) {}
    // Handles a request PDU (function code first). Writes the response PDU into resp and returns
    // its length (an exception response is 2 bytes).
    size_t handle(const uint8_t* req, size_t len, uint8_t* resp);
    MbCounters counters;
    void setSoe(const Soe* s) { soe_ = s; }  // serves the SOE input-register block

private:
    const Soe* soe_ = nullptr;
    const MapEntry* find(MbTable t, uint16_t a) const;
    bool getBit(uint8_t* ram, size_t size, MbTable t, uint16_t a, bool& v) const;
    bool setBit(uint8_t* ram, size_t size, uint16_t a, bool v) const;
    bool getReg(uint8_t* ram, size_t size, MbTable t, uint16_t a, uint16_t& v) const;
    bool setReg(uint8_t* ram, size_t size, uint16_t a, uint16_t v) const;
    const CommConfig& cfg_;
    IRamLock& ram_;
};

// Master side, one poll entry at a time.
// Builds the request PDU (write functions take their data from RAM). Returns PDU length.
size_t mbBuildRequest(const PollEntry& p, IRamLock& ram, uint8_t* pdu);
// Applies a response PDU. Returns 0 on success, an exception code, or mb::kFrameError.
uint8_t mbApplyResponse(const PollEntry& p, const uint8_t* pdu, size_t len, IRamLock& ram);
// Updates the poll entry's status WORD (low byte result, high byte consecutive errors).
void mbWriteStatus(const PollEntry& p, uint8_t result, uint8_t errCount, IRamLock& ram);

}  // namespace plc
