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

| Code | Name | Operands | Stack | Description |
|---|---|---|---|---|
| 0x00 | `NOP` | — | `--` | No operation. |
| 0x01 | `HALT` | — | `--` | End of task body. The VM ends this task for the current cycle. |
| 0x02 | `PUSH_I8` | i8 | `-- v` | Push sign-extended 8-bit immediate. |
| 0x03 | `PUSH_I16` | i16 | `-- v` | Push sign-extended 16-bit immediate. |
| 0x04 | `PUSH_I32` | i32 | `-- v` | Push sign-extended 32-bit immediate (also used for addresses). |
| 0x05 | `PUSH_I64` | i64 | `-- v` | Push 64-bit immediate. |
| 0x06 | `PUSH_F32` | f32 | `-- f` | Push binary32 immediate, widened to double. |
| 0x07 | `PUSH_F64` | f64 | `-- f` | Push binary64 immediate. |
| 0x08 | `DROP` | — | `a --` | Discard top of stack. |
| 0x09 | `DUP` | — | `a -- a a` | Duplicate top. |
| 0x0A | `SWAP` | — | `a b -- b a` | Swap top two. |
| 0x0B | `OVER` | — | `a b -- a b a` | Copy second to top. |
| 0x0C | `LD_BIT` | u16, u8 | `-- b` | Push bit n (0..7) of the byte at RAM address as 0/1. |
| 0x0D | `ST_BIT` | u16, u8 | `b --` | Set (b != 0) or clear bit n of the byte at RAM address. |
| 0x0E | `ADDR_T` | u16 | `-- addr` | Push THIS+off (address of a member). |
| 0x0F | `INDEX` | u16, i32, u32 | `base idx -- addr` | Array element address. Operands: element size, lower bound, element count. Faults BOUNDS if idx < lo or idx >= lo+count. Pushes base + (idx-lo)*size. |
| 0x10 | `LD_U8` | u16 | `-- v` | Load U8 from RAM[addr], widen to cell. |
| 0x11 | `LD_S8` | u16 | `-- v` | Load S8 from RAM[addr], widen to cell. |
| 0x12 | `LD_U16` | u16 | `-- v` | Load U16 from RAM[addr], widen to cell. |
| 0x13 | `LD_S16` | u16 | `-- v` | Load S16 from RAM[addr], widen to cell. |
| 0x14 | `LD_U32` | u16 | `-- v` | Load U32 from RAM[addr], widen to cell. |
| 0x15 | `LD_S32` | u16 | `-- v` | Load S32 from RAM[addr], widen to cell. |
| 0x16 | `LD_64` | u16 | `-- v` | Load 64 from RAM[addr], widen to cell. |
| 0x17 | `LD_F32` | u16 | `-- v` | Load F32 from RAM[addr], widen to cell. |
| 0x18 | `ST_8` | u16 | `v --` | Store 8 to RAM[addr]. |
| 0x19 | `ST_16` | u16 | `v --` | Store 16 to RAM[addr]. |
| 0x1A | `ST_32` | u16 | `v --` | Store 32 to RAM[addr]. |
| 0x1B | `ST_64` | u16 | `v --` | Store 64 to RAM[addr]. |
| 0x1C | `ST_F32` | u16 | `v --` | Store F32 to RAM[addr]. |
| 0x1D | `MEMCPY` | u16 | `dst src --` | Copy n bytes from src to dst (struct/array assignment). |
| 0x1E | `LDI_BIT` | — | `addr bit -- b` | Indirect bit read. |
| 0x1F | `STI_BIT` | — | `addr bit b --` | Indirect bit write. |
| 0x20 | `LDT_U8` | u16 | `-- v` | Load U8 from RAM[THIS+off], widen to cell. |
| 0x21 | `LDT_S8` | u16 | `-- v` | Load S8 from RAM[THIS+off], widen to cell. |
| 0x22 | `LDT_U16` | u16 | `-- v` | Load U16 from RAM[THIS+off], widen to cell. |
| 0x23 | `LDT_S16` | u16 | `-- v` | Load S16 from RAM[THIS+off], widen to cell. |
| 0x24 | `LDT_U32` | u16 | `-- v` | Load U32 from RAM[THIS+off], widen to cell. |
| 0x25 | `LDT_S32` | u16 | `-- v` | Load S32 from RAM[THIS+off], widen to cell. |
| 0x26 | `LDT_64` | u16 | `-- v` | Load 64 from RAM[THIS+off], widen to cell. |
| 0x27 | `LDT_F32` | u16 | `-- v` | Load F32 from RAM[THIS+off], widen to cell. |
| 0x28 | `STT_8` | u16 | `v --` | Store 8 to RAM[THIS+off]. |
| 0x29 | `STT_16` | u16 | `v --` | Store 16 to RAM[THIS+off]. |
| 0x2A | `STT_32` | u16 | `v --` | Store 32 to RAM[THIS+off]. |
| 0x2B | `STT_64` | u16 | `v --` | Store 64 to RAM[THIS+off]. |
| 0x2C | `STT_F32` | u16 | `v --` | Store F32 to RAM[THIS+off]. |
| 0x30 | `LDI_U8` | — | `addr -- v` | Load U8 from RAM[popped addr], widen to cell. |
| 0x31 | `LDI_S8` | — | `addr -- v` | Load S8 from RAM[popped addr], widen to cell. |
| 0x32 | `LDI_U16` | — | `addr -- v` | Load U16 from RAM[popped addr], widen to cell. |
| 0x33 | `LDI_S16` | — | `addr -- v` | Load S16 from RAM[popped addr], widen to cell. |
| 0x34 | `LDI_U32` | — | `addr -- v` | Load U32 from RAM[popped addr], widen to cell. |
| 0x35 | `LDI_S32` | — | `addr -- v` | Load S32 from RAM[popped addr], widen to cell. |
| 0x36 | `LDI_64` | — | `addr -- v` | Load 64 from RAM[popped addr], widen to cell. |
| 0x37 | `LDI_F32` | — | `addr -- v` | Load F32 from RAM[popped addr], widen to cell. |
| 0x38 | `STI_8` | — | `addr v --` | Store 8 to RAM[popped addr]. |
| 0x39 | `STI_16` | — | `addr v --` | Store 16 to RAM[popped addr]. |
| 0x3A | `STI_32` | — | `addr v --` | Store 32 to RAM[popped addr]. |
| 0x3B | `STI_64` | — | `addr v --` | Store 64 to RAM[popped addr]. |
| 0x3C | `STI_F32` | — | `addr v --` | Store F32 to RAM[popped addr]. |
| 0x40 | `ADD` | — | `a b -- a+b` |  |
| 0x41 | `SUB` | — | `a b -- a-b` |  |
| 0x42 | `MUL` | — | `a b -- a*b` | Low 64 bits of product. |
| 0x43 | `DIV` | — | `a b -- a/b` | Signed, truncates toward zero. b=0 faults DIV0. |
| 0x44 | `MOD` | — | `a b -- a%b` | Signed remainder (sign of a). b=0 faults DIV0. |
| 0x45 | `NEG` | — | `a -- -a` |  |
| 0x46 | `DIVU` | — | `a b -- a/b` | Unsigned 64-bit divide. b=0 faults DIV0. |
| 0x47 | `MODU` | — | `a b -- a%b` | Unsigned 64-bit remainder. b=0 faults DIV0. |
| 0x48 | `ABS` | — | `a -- \|a\|` | Signed absolute value. |
| 0x49 | `MIN` | — | `a b -- min` | Signed. |
| 0x4A | `MAX` | — | `a b -- max` | Signed. |
| 0x50 | `EQ` | — | `a b -- a=b` |  |
| 0x51 | `NE` | — | `a b -- a<>b` |  |
| 0x52 | `LT` | — | `a b -- a<b` | Signed. |
| 0x53 | `LE` | — | `a b -- a<=b` | Signed. |
| 0x54 | `GT` | — | `a b -- a>b` | Signed. |
| 0x55 | `GE` | — | `a b -- a>=b` | Signed. |
| 0x56 | `LTU` | — | `a b -- a<b` | Unsigned 64-bit (only ULINT/LWORD need these; narrower unsigned values are zero-extended). |
| 0x57 | `LEU` | — | `a b -- a<=b` | Unsigned 64-bit. |
| 0x58 | `GTU` | — | `a b -- a>b` | Unsigned 64-bit. |
| 0x59 | `GEU` | — | `a b -- a>=b` | Unsigned 64-bit. |
| 0x60 | `AND` | — | `a b -- a&b` | Bitwise (also logical AND of 0/1 BOOLs). |
| 0x61 | `OR` | — | `a b -- a\|b` |  |
| 0x62 | `XOR` | — | `a b -- a^b` |  |
| 0x63 | `NOT` | — | `a -- ~a` | Bitwise complement (the compiler masks to the type width). |
| 0x64 | `LNOT` | — | `a -- a==0` | Logical not, result 0/1 (BOOL NOT). |
| 0x65 | `SHL` | — | `a n -- a<<n` | n >= 64 gives 0. |
| 0x66 | `SHR` | — | `a n -- a>>>n` | Logical shift right of the 64-bit cell. n >= 64 gives 0. |
| 0x67 | `SAR` | — | `a n -- a>>n` | Arithmetic shift right. n >= 64 gives 0 or -1. |
| 0x68 | `ROL` | u8 | `a n -- r` | Rotate left within width w (8, 16, 32 or 64); a is zero-extended, n taken mod w. |
| 0x69 | `ROR` | u8 | `a n -- r` | Rotate right within width w. |
| 0x6A | `TOBOOL` | — | `a -- a!=0` | Normalise int to 0/1. |
| 0x70 | `SEXT8` | — | `a -- a` | Sign-extend low 8 bits. |
| 0x71 | `SEXT16` | — | `a -- a` | Sign-extend low 16 bits. |
| 0x72 | `SEXT32` | — | `a -- a` | Sign-extend low 32 bits. |
| 0x73 | `ZEXT8` | — | `a -- a` | a & 0xFF. |
| 0x74 | `ZEXT16` | — | `a -- a` | a & 0xFFFF. |
| 0x75 | `ZEXT32` | — | `a -- a` | a & 0xFFFFFFFF. |
| 0x80 | `FADD` | — | `a b -- a+b` |  |
| 0x81 | `FSUB` | — | `a b -- a-b` |  |
| 0x82 | `FMUL` | — | `a b -- a*b` |  |
| 0x83 | `FDIV` | — | `a b -- a/b` | IEEE semantics (division by 0 gives inf/NaN, no fault). |
| 0x84 | `FNEG` | — | `a -- -a` |  |
| 0x85 | `FABS` | — | `a -- \|a\|` |  |
| 0x86 | `FEQ` | — | `a b -- a=b` |  |
| 0x87 | `FNE` | — | `a b -- a<>b` |  |
| 0x88 | `FLT` | — | `a b -- a<b` |  |
| 0x89 | `FLE` | — | `a b -- a<=b` |  |
| 0x8A | `FGT` | — | `a b -- a>b` |  |
| 0x8B | `FGE` | — | `a b -- a>=b` |  |
| 0x8C | `I2F` | — | `i -- f` | Signed int64 to double. |
| 0x8D | `U2F` | — | `u -- f` | Unsigned int64 to double. |
| 0x8E | `F2I` | — | `f -- i` | Double to int64, round half away from zero, saturating. NaN gives 0. |
| 0x8F | `FTRUNC` | — | `f -- i` | Double to int64 toward zero, saturating. NaN gives 0. |
| 0x90 | `FMIN` | — | `a b -- min` |  |
| 0x91 | `FMAX` | — | `a b -- max` |  |
| 0x92 | `FROUND32` | — | `f -- f` | Round double to the nearest binary32 value (LREAL_TO_REAL). |
| 0xA0 | `JMP` | u32 | `--` | Jump. |
| 0xA1 | `JZ` | u32 | `c --` | Jump if c == 0. |
| 0xA2 | `JNZ` | u32 | `c --` | Jump if c != 0. |
| 0xA3 | `CALL` | u32 | `--` | Call function. Pushes (return pc, THIS) on the call stack; THIS unchanged. |
| 0xA4 | `CALLFB` | u32, u16 | `--` | Call FB/program body with THIS = absolute instance address. |
| 0xA5 | `CALLFB_T` | u32, u16 | `--` | Call FB body with THIS = THIS + off (nested instance). |
| 0xA6 | `RET` | — | `--` | Return; restores pc and THIS. |
| 0xA7 | `CALLFB_I` | u32 | `inst --` | Call FB body with THIS = popped address (arrays of FBs). |
| 0xB0 | `SYS` | u8 | `varies` | System service / native function, see SYS table. |
| 0xB1 | `NFB` | u8 | `inst --` | Execute native function block id on the instance at the popped address (layouts in the NFB table). |

## 6. SYS services

| Id | Name | Stack | Description |
|---|---|---|---|
| 0x00 | `TIME_MS` | `-- ms` | Monotonic milliseconds since boot, int64. |
| 0x01 | `CYCLE_US` | `-- us` | Duration of the previous cycle of this task in microseconds. |
| 0x02 | `RTC_UNIX` | `-- s` | RTC time as Unix seconds (int64), 0 if the RTC is not set. |
| 0x03 | `FIRST_SCAN` | `-- b` | 1 during the first cycle of this task after a start, else 0. |
| 0x04 | `TIME_US` | `-- us` | Monotonic microseconds since boot, int64. |
| 0x05 | `TASK_INDEX` | `-- n` | Index of the running task. |
| 0x10 | `SQRT` | `f -- f` |  |
| 0x11 | `SIN` | `f -- f` |  |
| 0x12 | `COS` | `f -- f` |  |
| 0x13 | `TAN` | `f -- f` |  |
| 0x14 | `ASIN` | `f -- f` |  |
| 0x15 | `ACOS` | `f -- f` |  |
| 0x16 | `ATAN` | `f -- f` |  |
| 0x17 | `EXP` | `f -- f` |  |
| 0x18 | `LN` | `f -- f` |  |
| 0x19 | `LOG` | `f -- f` | Base 10. |
| 0x1A | `EXPT` | `a b -- a^b` | Double power. |
| 0x30 | `TRACE_I` | `v --` | Debug: print signed int to the log/console. |
| 0x31 | `TRACE_F` | `v --` | Debug: print a double to the log/console. |
| 0x40 | `STR_ASSIGN` | `dst src --` | Copy a string. |
| 0x41 | `STR_CONCAT` | `dst a b --` | dst := a followed by b. |
| 0x42 | `STR_LEN` | `s -- n` | Length. |
| 0x43 | `STR_CMP` | `a b -- c` | Byte-wise compare: -1, 0 or 1 (a shorter prefix is smaller). |
| 0x44 | `STR_LEFT` | `dst s n --` | First n characters. |
| 0x45 | `STR_RIGHT` | `dst s n --` | Last n characters. |
| 0x46 | `STR_MID` | `dst s n p --` | n characters from position p. |
| 0x47 | `STR_FIND` | `a b -- p` | Position of the first b in a, 0 if none (or b empty). |
| 0x48 | `STR_INSERT` | `dst a b p --` | b inserted after the p-th character of a. |
| 0x49 | `STR_DELETE` | `dst s n p --` | n characters deleted from position p. |
| 0x4A | `STR_REPLACE` | `dst a b n p --` | n characters of a from position p replaced by b. |
| 0x4B | `STR_FROM_INT` | `dst v --` | Signed decimal. |
| 0x4C | `STR_FROM_REAL` | `dst f digits --` | Like C %.{digits}g but ties round away from zero on the exact value; NaN, INF, -INF. |
| 0x4D | `STR_TO_INT` | `s -- v` | Leading spaces, optional sign, decimal digits up to the first other character (none: 0); wraps at 64 bits. |
| 0x4E | `STR_TO_REAL` | `s -- f` | Leading spaces, [sign] digits [. digits] [e [sign] digits]; anything else: 0. |
| 0x50 | `SOE_LOG` | `id v --` | Program event into the controller event log (SOE), source 16#1000 + id. |

## 7. Native function blocks (`NFB id`)

The instance address is popped from the stack. Fields are laid out in the order given with natural
alignment, instance size rounded up to 8. Behaviour follows IEC 61131-3 (timers use
`TIME_US`; `ET` saturates at `PT`; counters saturate at the INT range). The reference VM
implements each one and is the tie-breaker.

### 0x01 TON — On-delay timer. (size 32)

| Offset | Field | Type | Dir |
|---|---|---|---|
| 0 | IN | BOOL | in |
| 4 | PT | TIME | in |
| 8 | Q | BOOL | out |
| 12 | ET | TIME | out |
| 16 | _start | LINT | hidden |
| 24 | _run | BOOL | hidden |

### 0x02 TOF — Off-delay timer. (size 32)

| Offset | Field | Type | Dir |
|---|---|---|---|
| 0 | IN | BOOL | in |
| 4 | PT | TIME | in |
| 8 | Q | BOOL | out |
| 12 | ET | TIME | out |
| 16 | _start | LINT | hidden |
| 24 | _run | BOOL | hidden |

### 0x03 TP — Pulse timer. (size 32)

| Offset | Field | Type | Dir |
|---|---|---|---|
| 0 | IN | BOOL | in |
| 4 | PT | TIME | in |
| 8 | Q | BOOL | out |
| 12 | ET | TIME | out |
| 16 | _start | LINT | hidden |
| 24 | _run | BOOL | hidden |
| 25 | _prev | BOOL | hidden |

### 0x04 R_TRIG — Rising edge detector. (size 8)

| Offset | Field | Type | Dir |
|---|---|---|---|
| 0 | CLK | BOOL | in |
| 1 | Q | BOOL | out |
| 2 | _m | BOOL | hidden |

### 0x05 F_TRIG — Falling edge detector. (size 8)

| Offset | Field | Type | Dir |
|---|---|---|---|
| 0 | CLK | BOOL | in |
| 1 | Q | BOOL | out |
| 2 | _m | BOOL | hidden |

### 0x06 SR — Set-dominant bistable. (size 8)

| Offset | Field | Type | Dir |
|---|---|---|---|
| 0 | S1 | BOOL | in |
| 1 | R | BOOL | in |
| 2 | Q1 | BOOL | out |

### 0x07 RS — Reset-dominant bistable. (size 8)

| Offset | Field | Type | Dir |
|---|---|---|---|
| 0 | S | BOOL | in |
| 1 | R1 | BOOL | in |
| 2 | Q1 | BOOL | out |

### 0x08 CTU — Up counter. (size 16)

| Offset | Field | Type | Dir |
|---|---|---|---|
| 0 | CU | BOOL | in |
| 1 | R | BOOL | in |
| 2 | PV | INT | in |
| 4 | Q | BOOL | out |
| 6 | CV | INT | out |
| 8 | _m | BOOL | hidden |

### 0x09 CTD — Down counter. (size 16)

| Offset | Field | Type | Dir |
|---|---|---|---|
| 0 | CD | BOOL | in |
| 1 | LD | BOOL | in |
| 2 | PV | INT | in |
| 4 | Q | BOOL | out |
| 6 | CV | INT | out |
| 8 | _m | BOOL | hidden |

### 0x0A CTUD — Up/down counter. (size 16)

| Offset | Field | Type | Dir |
|---|---|---|---|
| 0 | CU | BOOL | in |
| 1 | CD | BOOL | in |
| 2 | R | BOOL | in |
| 3 | LD | BOOL | in |
| 4 | PV | INT | in |
| 6 | QU | BOOL | out |
| 7 | QD | BOOL | out |
| 8 | CV | INT | out |
| 10 | _mu | BOOL | hidden |
| 11 | _md | BOOL | hidden |
