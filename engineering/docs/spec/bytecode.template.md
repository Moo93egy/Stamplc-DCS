# SPLC program image and bytecode, version 1

Status: draft v1, owned by the IDE. The firmware VM must match this document. The IDE's reference
VM (`src/core/vm.ts`) is the executable definition; when this text and the reference VM disagree,
raise it and we fix one of them. Opcode, SYS and native-FB tables below are generated from
`src/core/opcodes.ts`.

All multi-byte values are little-endian. Unaligned access must be supported (the VM should use
memcpy-style loads).

## 1. Memory model

The VM has one flat byte-addressed RAM, addressed with 16-bit addresses.

| Range | Size | Use |
|---|---|---|
| 0x0000–0x003F | 64 | Input image `%I` (written by the runtime before each task) |
| 0x0040–0x007F | 64 | Output image `%Q` (read by the runtime after each task) |
| 0x0080–0x00FF | 128 | Marker memory `%M` (zeroed at cold start, kept on warm start) |
| 0x0100–… | `data_size` | Program data: globals, program and FB instances, function frames |

`%IXn.b` is bit b of byte `0x00+n`; `%IBn`, `%IWn`, `%IDn`, `%ILn` are 1/2/4/8 bytes at `0x00+n`
(byte offsets, not word numbers). `%Q…` is the same from `0x40`, `%M…` from `0x80`.

### 1.1 StamPLC I/O image

| Address | Type | Meaning |
|---|---|---|
| `%IX0.0`–`%IX0.7` | BOOL | Opto-isolated inputs DI1–DI8 (AW9523B P0_4–P0_7, P1_4–P1_7) |
| `%IX1.0`–`%IX1.2` | BOOL | User buttons A, B, C (PI4IOE5V6408 P2, P1, P0), 1 = pressed |
| `%ID4` | REAL | Board temperature, °C (LM75B) |
| `%ID8` | REAL | Supply voltage VIN, volts (INA226) |
| `%ID12` | REAL | Supply current, amps (INA226) |
| `%QX0.0`–`%QX0.3` | BOOL | Relays 1–4 (AW9523B P0_0–P0_3) |
| `%QX1.0`–`%QX1.2` | BOOL | RGB LED red, green, blue (on/off only) |
| `%QX1.3` | BOOL | Buzzer on |

Bytes not listed are reserved for expansion modules and read as 0.

## 2. Value representation

The evaluation stack holds 64-bit cells, each either an int64 or a float64 (double); the opcode
decides which. Loads widen a memory value to a cell (sign- or zero-extend; binary32 to double);
stores narrow it (low bits; double rounded to binary32).

| IEC type | Bytes | Load | Store |
|---|---|---|---|
| BOOL | 1 (0 or 1) | U8 | 8 |
| SINT / USINT, BYTE | 1 | S8 / U8 | 8 |
| INT / UINT, WORD | 2 | S16 / U16 | 16 |
| DINT / UDINT, DWORD | 4 | S32 / U32 | 32 |
| LINT / ULINT, LWORD | 8 | 64 | 64 |
| REAL | 4 | F32 | F32 |
| LREAL | 8 | 64 | 64 |
| TIME | 4, signed ms | S32 | 32 |

BOOL variables occupy one byte. Only located BOOLs (`AT %IX…`, `%QX…`, `%MX…`) are single bits,
accessed with `LD_BIT`/`ST_BIT`. Variables are naturally aligned (1/2/4/8); structs and FB
instances are aligned to 8 and padded to a multiple of 8.

Integer arithmetic is 64-bit and wraps. For narrower types the compiler inserts `SEXTn`/`ZEXTn`
after operations that can overflow, so a cell always holds the value the IEC type would hold.
REAL arithmetic is done in double precision and rounded to binary32 on store.

## 3. Program image layout

```
+--------------------+  0
| header (96 bytes)  |
+--------------------+  task_offset
| task table         |  task_count * 16 bytes
+--------------------+  code_offset
| code               |  code_size bytes
+--------------------+  init_offset
| init data          |  init_size bytes
+--------------------+  debug_offset
| debug blob (JSON)  |  debug_size bytes, optional, the VM ignores it
+--------------------+  total_size
```

### 3.1 Header

| Offset | Type | Field | Notes |
|---|---|---|---|
| 0 | char[4] | magic | `"SPLC"` |
| 4 | u16 | version | 1 |
| 6 | u16 | header_size | 96 |
| 8 | u32 | total_size | whole image |
| 12 | u32 | crc32 | CRC-32 (IEEE 802.3, as zlib) of the whole image with this field set to 0 |
| 16 | u8[16] | project_id | UUID of the IDE project |
| 32 | u32 | build_hash | CRC-32 of code + init data |
| 36 | u32 | layout_hash | Hash of the data layout (every variable's path, type, address). Equal hash means the data area can be kept on download (online change) |
| 40 | u32 | code_offset | |
| 44 | u32 | code_size | max 252 KiB (firmware 0.5+, executed from flash; 96 KiB before) — check HELLO max_code |
| 48 | u32 | init_offset | |
| 52 | u32 | init_size | ≤ data_size |
| 56 | u16 | data_base | always 0x0100 in v1 |
| 58 | u16 | data_size | max 65280 (0xFF00, so data_base + data_size <= 0x10000; 32 KiB before firmware 0.5) — check HELLO max_data |
| 60 | u16 | retain_start | absolute RAM address of the retain block |
| 62 | u16 | retain_size | max 4 KiB, 0 if none |
| 64 | u32 | task_offset | |
| 68 | u16 | task_count | 1–8 |
| 70 | u16 | reserved | 0 |
| 72 | u32 | debug_offset | 0 if none |
| 76 | u32 | debug_size | |
| 80 | u32 | flags | 0 in v1 |
| 84 | u8[12] | reserved | 0 |

### 3.2 Task table entry (16 bytes)

| Offset | Type | Field |
|---|---|---|
| 0 | u32 | entry (code offset of the task body) |
| 4 | u32 | interval_ms (≥ 1) |
| 8 | u8 | priority (0 = highest) |
| 9 | u8 | flags (0) |
| 10 | u16 | reserved |
| 12 | u32 | watchdog_ms (0 = 2 × interval) |

A task body is a sequence of `CALLFB` to program instances ending with `HALT`.

### 3.3 Start-up and retain (IEC 61131-3 warm/cold restart)

| Event | %M and data | RETAIN block |
|---|---|---|
| Cold start: `START mode 1`, `DL_END activate 2` | zero 0x0080…end, copy init data | reset to initial values (from init data) |
| Warm start: `START mode 0` after STOP | kept as is | kept |
| Power-up / reboot, `DL_END activate 0/1` when the layout changed | zero, copy init data | restored from flash if its saved layout_hash matches, else initial values |
| Online change (`DL_END activate 1`, same layout_hash) | kept, code and task table swapped at a cycle boundary | kept |

- The firmware flushes the retain block to flash when it changes (at most every 2 s) and on
  STOP, fault and download.
- The device remembers RUN across power cycles and warm-starts after power-up.
- `SYS FIRST_SCAN` returns 1 on the first cycle of each task after any start.

### 3.4 Scheduling (firmware contract)

Non-preemptive. Each loop, run the highest-priority task that is due. For each task run: read
inputs into `%I`, apply forces, execute from `entry` until `HALT`, apply forces, write `%Q` to
outputs. The watchdog is measured from input read to output write (I/O included); default
2 × interval. If a task runs past its watchdog, fault `WATCHDOG`, stop, outputs off.

### 3.5 Execution

Registers: `pc`, `THIS` (u16 instance base), eval stack (256 cells), call stack (32 frames of
return pc + saved THIS). A task starts with an empty stack and THIS = 0. Function locals are
statically allocated in data (IEC functions are not re-entrant here; the compiler rejects
recursion).

### 3.6 Clarifications

- `RET` with an empty call stack ends the task exactly like `HALT`.
- `F_TRIG` compares with the previous `CLK` value (hidden `_m`), so it does not pulse on the first scan.
- The compiler emits `FROUND32` after every REAL arithmetic operation, so results equal binary32 arithmetic.
- `SYS TIME_MS` is `TIME_US / 1000` (truncating). Timers read `TIME_US` once per NFB execution.
- Conformance vectors with expected RAM CRC per cycle are in `vectors/` next to this file.

### 3.7 Faults

On a fault the VM stops all tasks, sets outputs off, and reports the code and pc in STATUS.

| Code | Name | Cause |
|---|---|---|
| 1 | DIV0 | integer divide/modulo by zero |
| 2 | BOUNDS | `INDEX` out of range |
| 3 | STACK_OVERFLOW | eval stack > 256 cells |
| 4 | STACK_UNDERFLOW | pop from empty stack |
| 5 | BAD_OPCODE | unknown opcode |
| 6 | BAD_ADDRESS | RAM access outside 0 … data_base+data_size, or pc outside code |
| 7 | WATCHDOG | task overran its watchdog |
| 8 | CALL_DEPTH | call stack > 32 frames |
| 9 | BAD_SYS | unknown SYS or NFB id |

## 4. Debug blob

UTF-8 JSON, ignored by the VM. The IDE uses it for online monitoring and to check that a device
runs the program it has open:

```json
{ "project": "name", "build": "2026-12-06T20:00:00Z",
  "vars": [ { "path": "Main.Count", "type": "INT", "addr": 300, "bit": null } ] }
```

## 5. Instruction set

Instructions are a one-byte opcode followed by operands in the order listed. Code offsets in
jump/call operands are absolute offsets from the start of the code section.

{{OPCODES}}

## 6. SYS services

{{SYS}}

## 7. Native function blocks (`NFB id`)

The instance address is popped from the stack. Fields are laid out in the order given with natural
alignment, instance size rounded up to 8. Behaviour follows IEC 61131-3 (timers use
`TIME_US`; `ET` saturates at `PT`; counters saturate at the INT range). The reference VM
implements each one and is the tie-breaker.

{{NFB}}
