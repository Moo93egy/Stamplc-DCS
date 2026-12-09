# SPLC download and online protocol, version 1

Status: v1.3 (additive to v1, `proto_ver` stays 1), owned by the IDE. v1.3 (firmware 0.5) adds the MQTT
publisher with store-and-forward (4.9.8), the sequence-of-events register block (4.11), STRING functions,
program code executed from flash, and larger limits (code 252 KiB, data 65280 bytes, configuration 32 KiB). v1.2 (firmware 0.3) adds the download
password (4.1a), download history and firmware update (download kinds 3 and 4), device capabilities in
HELLO, the compact Modbus map (4.9.1a), SNTP, fail-safe outputs and the Modbus write allow-list. Reference implementation: `src/core/protocol.ts`.

## 1. Transports

| Transport | Details |
|---|---|
| USB | Native USB CDC-ACM of the ESP32-S3 (baud rate ignored). The firmware must keep its log output off this port while a session is active, or prefix log lines so they never contain `A5 5A`. |
| TCP | Port **5020** on the device's Wi-Fi address. One client at a time; a new connection replaces the old one. |
| Discovery | UDP port **5021**. The IDE broadcasts the 4 bytes `SPLC`; each device answers to the sender with a HELLO response payload (section 4.1), unframed. |

The same framing is used on USB and TCP.

## 2. Framing

```
A5 5A | len u16 | seq u8 | cmd u8 | payload[len] | crc16 u16
```

- `len` is the payload length, at most **1024**.
- `seq` is chosen by the IDE and echoed in the response.
- `crc16` is CRC-16/CCITT-FALSE (poly 0x1021, init 0xFFFF, no reflection, no xorout) over
  `len, seq, cmd, payload`.
- A response has `cmd | 0x80`, and its payload starts with a status byte.
- Receiver resynchronises by scanning for `A5 5A`; a frame with a bad CRC is dropped silently
  (the IDE times out after 1 s and retries up to 3 times with the same `seq`; the device must
  treat a repeated `seq`+`cmd` of a DL_DATA as idempotent).

### Status codes

| Code | Name |
|---|---|
| 0 | OK |
| 1 | UNKNOWN_CMD |
| 2 | BAD_ARG |
| 3 | BAD_STATE (e.g. download while not stopped when the command requires it) |
| 4 | CRC_MISMATCH |
| 5 | TOO_BIG |
| 6 | FLASH_ERROR |
| 7 | BUSY |
| 8 | BAD_IMAGE (magic, version, size limits, CRC) |
| 9 | NOT_AUTHORIZED (v1.2: a protected command without a successful AUTH_RESPONSE, section 4.1a) |

Strings are `u8 length` + UTF-8 bytes.

## 3. Device states

`0 NO_PROGRAM`, `1 STOPPED`, `2 RUNNING`, `3 FAULTED`.

## 4. Commands

### 4.1 `0x01 HELLO`
Request: empty. Response (the firmware reports fw_version like `0.1.0` and device_name `StamPLC-XXXX` from the last two MAC bytes): `status, proto_ver u16 (=1), max_payload u16, max_code u32, max_data u32,
max_retain u32, max_archive u32, fw_version str, device_name str, mac u8[6]`, and from v1.2 `caps u32`
(absent on older firmware: read it only when 4 bytes are left). Capability bits: `1` AUTH (4.1a),
`2` HISTORY (kind 3), `4` OTA (kind 4), `8` MAPC (4.9.1a), `16` SNTP (`net.ntp`), `32` FAILSAFE
(`failsafe`), `64` MB_ALLOW (`modbus_tcp.allow_write`); v1.3: `128` MQTT (4.9.8), `256` SOE (4.11),
`512` STRING (SYS 0x40–0x4E), `1024` CODE_FLASH (program code runs from the `plccode` flash partition;
max_code is then 252 KiB and does not use RAM). The IDE warns when the project needs a capability
the device does not report.

### 4.1a Download password (v1.2)

A device can hold a password. It stores only `key = SHA-256(UTF-8 password)` (32 bytes, NVS key `auth`,
erased by a factory reset). With a key set, these commands answer `9 NOT_AUTHORIZED` until the session
has authenticated: STOP, START, RESET_FAULT, REBOOT, DL_BEGIN/DL_DATA/DL_END, WRITE_MEM, FORCE_SET,
FORCE_CLEAR, WIFI_SET, RTC_SET, PASSWORD_SET. Reading (HELLO, STATUS, DIAG, READ_MEM, uploads, LOG_READ)
stays open, so monitoring and the operator tool work without the password.

Sessions: USB is trusted (physical access) and never needs the password. TCP port 5020 is one session
that is reset (not authenticated) on every new connection.

| Cmd | Name | Request | Response |
|---|---|---|---|
| 0x04 | AUTH_CHALLENGE | empty | `status, required u8 (1 = a key is set and this session is not trusted), authorized u8, nonce u8[16]` |
| 0x05 | AUTH_RESPONSE | `mac u8[32] = HMAC-SHA256(key, nonce ‖ "SPLC-AUTH")` | `status` (0 OK or 9 NOT_AUTHORIZED) |
| 0x42 | PASSWORD_SET | `len u8 (0 or 32), key u8[len]` (0 removes the password) | `status` |

The nonce is random (`esp_fill_random`) and single use: each AUTH_CHALLENGE makes a new one and an
AUTH_RESPONSE consumes it. Without a key, AUTH_RESPONSE answers OK. PASSWORD_SET is itself protected,
so changing the password needs the old one (or USB). The password never crosses the link.

### 4.2 `0x02 STATUS`
Response: `status, state u8, fault_code u8, fault_task u8, fault_pc u32, project_id u8[16],
build_hash u32, layout_hash u32, uptime_ms u32, task_count u8`, then per task
`cycles u32, last_us u32, max_us u32, overruns u16`.

### 4.2a `0x03 DIAG` (v1.1)
Hardware and communication diagnostics for the IDE's Diagnostics page. Firmware without it answers UNKNOWN_CMD and the IDE hides the page's device sections.

Response, in order:

| Field | Type | Meaning |
|---|---|---|
| status | u8 | |
| free_heap | u32 | bytes |
| min_free_heap | u32 | bytes since boot |
| cpu_load | u8 | percent, PLC task core, averaged over ~1 s |
| chip_temp | i16 | ESP32-S3 internal sensor, 0.1 °C |
| reset_reason | u8 | `esp_reset_reason()` value (0 unknown, 1 power-on, 2 ext, 3 sw, 4 panic, 5 int wdt, 6 task wdt, 7 wdt, 8 deep sleep, 9 brownout, 10 SDIO) |
| uptime_ms | u32 | |
| hw_ok | u8 | bit set = chip answers: b0 AW9523, b1 PI4IOE5V6408, b2 INA226, b3 LM75B, b4 RX8130CE, b5 LCD, b6 microSD card present |
| wifi_rssi | i8 | dBm, 0 when not connected |
| rtu_rx, rtu_tx, rtu_err | u32 ×3 | RS485 Modbus frames (either mode); err = CRC, framing, timeout |
| tcp_clients | u8 | Modbus TCP server connections now |
| tcp_req, tcp_err | u32 ×2 | requests served, exception responses sent |
| can_state | u8 | 0 off, 1 error active, 2 error passive, 3 bus off |
| can_rx, can_tx, can_err | u32 ×3 | frames; err = TWAI error counter events |
| poll_count | u8 | number of entries of `poll` in the active configuration |
| per poll entry | `ok u32, err u32, last_exc u8` | last_exc: 0 ok, Modbus exception code, or 0xFF timeout |

### 4.3 Run control
| Cmd | Name | Request | Notes |
|---|---|---|---|
| 0x10 | STOP | — | outputs off |
| 0x11 | START | `mode u8` (0 warm, 1 cold) | BAD_STATE if no program or faulted |
| 0x12 | RESET_FAULT | — | FAULTED → STOPPED |
| 0x13 | REBOOT | — | response sent before reboot |

### 4.4 Download (IDE → device)
| Cmd | Name | Request |
|---|---|---|
| 0x20 | DL_BEGIN | `kind u8` (0 program image, 1 project archive, 2 device configuration, v1.1, 3 download history record, 4 firmware image, v1.2), `size u32`, `crc32 u32` |
| 0x21 | DL_DATA | `offset u32`, `bytes` (≤ 1020) |
| 0x22 | DL_END | `activate u8` |

`activate` for kind 0: `0` store only, `1` store and online change (keep data if `layout_hash`
matches, else cold start; keep the previous run state), `2` store and cold start in RUN. For kind 1
it is ignored. DL_END response: `status, result u8` (0 stored, 1 online change done, 2 cold
started). The device validates the image (section 3 of bytecode.md) before activating and keeps the
previous program if validation fails. Program kind is limited by max_code/max_data; archive kind
(≤ 1 MiB, an opaque zip of the IDE project) is stored in its own flash partition. Kind 2 (≤ 16 KiB,
section 4.9) ignores `activate`; it is validated and applied at DL_END. If it is invalid the device
answers BAD_IMAGE, writes the reason to the log (LOG_READ) and keeps the previous configuration.
From v1.2 kind 2 may be up to **24 KiB**, from v1.3 **32 KiB**.

Kind 3 (v1.2, cap HISTORY): one JSON object of at most 1 KiB describing a download, sent by the IDE
after each successful download: `{"time": ISO 8601, "user", "station", "comment", "build_hash",
"layout_hash", "mode": "online"|"cold", "project"}`. The device appends it to `/plc/history.json`
and keeps the last 20. Uploading kind 3 returns the whole list as a JSON array.

Kind 4 (v1.2, cap OTA): an ESP32 application image (first byte `0xE9`, the `-app.bin` of a firmware
build). DL_DATA must be sequential (offset = bytes received so far). DL_END checks the CRC and the
image (esp_ota_end) and sets the new boot partition; with `activate = 1` the device answers result
`3` (reboot pending) and restarts after the response. Program, data, retain and NVS are kept.

### 4.5 Upload (device → IDE)
| Cmd | Name | Request | Response |
|---|---|---|---|
| 0x23 | UL_BEGIN | `kind u8` | `status, size u32, crc32 u32` (size 0 if none) |
| 0x24 | UL_DATA | `offset u32, len u16` | `status, bytes` |

Upload kinds: 0 program, 1 project archive, 2 configuration document, 3 download history (v1.2).

### 4.6 Online monitoring
| Cmd | Name | Request | Response |
|---|---|---|---|
| 0x30 | READ_MEM | `addr u16, len u16` (≤ 1000) | `status, bytes` |
| 0x31 | WRITE_MEM | `addr u16, bytes` | `status` — applied at the next cycle boundary |
| 0x32 | READ_MULTI | `count u8`, then `count × (addr u16, len u8)` | `status`, concatenated bytes |

### 4.7 Forcing
A force table of up to 64 entries `(addr u16, mask u8, value u8)`. After the input image is read
and again before the output image is written: `RAM[addr] = (RAM[addr] & ~mask) | (value & mask)`.
Multi-byte forces use several entries. Forces survive STOP/START but not reboot. Forces on `%Q` stay applied while STOPPED (all other outputs are off).

| Cmd | Name | Request | Response |
|---|---|---|---|
| 0x38 | FORCE_SET | `count u8`, entries | `status` (TOO_BIG if table full). Same addr replaces; an entry with mask 0 removes that addr. |
| 0x39 | FORCE_CLEAR | `count u8`, `count × addr u16` (count 0 = clear all) | `status` |
| 0x3A | FORCE_LIST | — | `status, count u8, entries` |

### 4.8 Device settings
| Cmd | Name | Request | Response |
|---|---|---|---|
| 0x40 | WIFI_SET | `ssid str, password str` (empty ssid disables Wi-Fi) | `status` |
| 0x41 | WIFI_STATUS | — | `status, state u8 (0 off, 1 connecting, 2 connected), ip u8[4], rssi i8, ssid str` |
| 0x48 | RTC_GET | — | `status, unix i64` |
| 0x49 | RTC_SET | `unix i64` | `status` |
| 0x50 | LOG_READ | — | `status, text` (drains the TRACE/log ring buffer, ≤ 1000 bytes) |

### 4.9 Device configuration document (download kind 2, v1.1)

UTF-8 JSON, at most 16 KiB (24 KiB from v1.2, 32 KiB from v1.3), stored in flash and applied at DL_END and at boot. The IDE sends it
right after every program download (it is rebuilt with each build because it holds RAM addresses).
Unknown keys are ignored. A missing top-level key means "keep the device default" (4.9.6).

```json
{
  "version": 1,
  "build_hash": 2873311042,
  "net": { "dhcp": false, "ip": "192.168.1.50", "mask": "255.255.255.0", "gw": "192.168.1.1", "hostname": "line3-plc" },
  "rs485": { "mode": "modbus_rtu_slave", "baud": 19200, "parity": "E", "stop": 1, "unit_id": 5, "timeout_ms": 200 },
  "modbus_tcp": { "server": true, "port": 502, "unit_id": 1 },
  "map": [
    { "table": "coil", "start": 0, "count": 1, "addr": 64, "bit": 0, "type": "BOOL", "access": "rw" },
    { "table": "hr", "start": 0, "count": 2, "addr": 296, "type": "REAL", "access": "rw" },
    { "table": "ir", "start": 0, "count": 2, "addr": 4, "type": "REAL", "access": "r" }
  ],
  "poll": [
    { "via": "rs485", "unit": 2, "fc": 3, "start": 100, "count": 2, "addr": 304, "type": "REAL", "period_ms": 500, "status_addr": 312 },
    { "via": "tcp", "host": "192.168.1.60", "port": 502, "unit": 1, "fc": 16, "start": 0, "count": 1, "addr": 314, "type": "INT", "period_ms": 1000 }
  ],
  "can": { "enabled": true, "bitrate": 250000,
    "rx": [ { "id": 384, "ext": false, "addr": 320, "len": 8, "status_addr": 328, "timeout_ms": 1000 } ],
    "tx": [ { "id": 512, "ext": false, "addr": 330, "len": 2, "period_ms": 100 } ] }
}
```

#### 4.9.1 Common rules
- `addr` is a byte address in PLC RAM (the IDE resolves variable names with the debug info). `bit`
  (0–7) is present for packed bits such as `%QX0.2`; a BOOL without `bit` is one byte, 0 or 1.
- `type` is the element type: BOOL; SINT/USINT/BYTE and INT/UINT/WORD take 1 register; DINT/UDINT/DWORD/REAL/TIME take 2; LINT/ULINT/LWORD/LREAL take 4.
  `count` is the number of registers (or bits for coil/di, fc 1/2/5/15). If `count` is larger than one
  element, the next elements follow in RAM at `addr + n × element size` (arrays).
- Registers are big-endian; multi-register values are high word first unless `"swap": true`.
  REAL/LREAL are IEEE 754.
- If `build_hash` differs from the running program's, the device ignores `map`, `poll` and `can.rx/tx`
  (they point into another layout), uses the defaults of 4.9.6 for the map, and logs a warning.
- Data exchange happens only at the cycle boundary of task 0: values received from the network
  (server writes, poll reads, CAN rx) are copied into RAM together with the input image; values to
  send (server reads, poll writes, CAN tx) are taken from a snapshot made after the output image is
  written. Forces apply after the copy-in, so a forced variable keeps its forced value.
- Limits: `map` ≤ 128 entries (≤ 512 in the compact form, v1.2), `poll` ≤ 64, `can.rx` ≤ 32, `can.tx` ≤ 32, at most 4 different TCP hosts.

#### 4.9.1a Compact map `mapc` (v1.2, cap MAPC)
Process objects need many map entries (one per interface member). When there are more than 128, the
IDE writes them as one string instead of `map`, and adds `"min_fw": "0.3.0"`:

```json
"mapc": "3:1000:1:256:-1:INT:0,3:1001:1:258:0:BOOL:0,3:1011:1:264:0:BOOL:1,3:1016:2:272:-1:REAL:1"
```

Each entry is `table:start:count:addr:bit:type:flags`, entries separated by `,`. `table` 0 coil,
1 di, 2 ir, 3 hr; `bit` −1 = none; `flags` bit 0 = `rw`, bit 1 = `swap`. Same meaning and rules as `map`
entries; at most 512. A document has either `map` or `mapc`.

#### 4.9.1b Fail-safe outputs (v1.2, cap FAILSAFE)
```json
"failsafe": { "q": [ { "byte": 0, "bit": 2, "mode": "hold" }, { "byte": 0, "bit": 3, "mode": "on" } ] }
```
Applies when the program stops (STOP command) or faults. `byte` 0–1, `bit` 0–7 address `%QXbyte.bit`
(relays, RGB, buzzer). `mode`: `off` (default for every output not listed), `on`, `hold` (keep the
last value the program wrote). At power-up all outputs are off until the program writes them.

#### 4.9.2 `net`
`dhcp` true or false; with false `ip`, `mask`, `gw` are IPv4 literals. `hostname` optional.
`ntp` (v1.2, cap SNTP): SNTP server name or IPv4; when set and Wi-Fi is up the device syncs its clock and
writes it to the RTC every 10 minutes, so PLC and operator station timestamps agree. Wi-Fi
SSID/password stay in WIFI_SET (never in the document, so they are not in the project archive).

#### 4.9.3 `rs485` and `modbus_tcp`
`rs485.mode`: `off`, `modbus_rtu_slave`, `modbus_rtu_master`. `baud` 1200–115200, `parity` `N`/`E`/`O`,
`stop` 1 or 2, `unit_id` 1–247 (slave address), `timeout_ms` (master: response timeout).
`modbus_tcp.server`: Modbus TCP server on `port` (502), answering for `unit_id` (and 0/255).
The RTU slave and the TCP server share the same `map`.
`modbus_tcp.allow_write` (v1.2, cap MB_ALLOW): up to 4 IPv4 addresses. When present, Modbus TCP writes
(fc 5, 6, 15, 16) from any other address answer exception 01 ILLEGAL FUNCTION; reads stay open. Use it to
let only the operator stations write.

#### 4.9.4 `map` (server side)
`table`: `coil` (fc 1/5/15), `di` (fc 2), `hr` (fc 3/6/16), `ir` (fc 4). `start` is the 0-based
register number. `access` `r` or `rw` (only coil/hr can be `rw`; a write to an `r` entry or to an
unmapped register answers exception 02 ILLEGAL DATA ADDRESS). A request may span several entries;
gaps answer exception 02. When `map` is present it replaces the default map completely.

#### 4.9.5 `poll` (master side)
`via`: `rs485` (needs `rs485.mode = modbus_rtu_master`) or `tcp` (Modbus TCP client; `host` IPv4
literal, `port` default 502). `unit` slave id, `fc` 1, 2, 3, 4 (read into RAM) or 5, 6, 15, 16
(write from RAM), `start`, `count`, `period_ms` ≥ 10. Entries on the same port run one at a time in
list order. Optional `status_addr`: a WORD in RAM, low byte = 0 ok / exception code / 0xFF timeout,
high byte = consecutive errors (saturates at 255).
Firmware 0.4+: when a configuration is applied, every status word is set to `16#00FF` ("no answer yet")
so that a program reading `(status AND 16#FF) = 0` as signal quality starts with bad quality. Modbus TCP
client entries are used by the IDE's remote I/O modules and peer links (see `plant.md`).

#### 4.9.6 `can`
`bitrate` 125000, 250000, 500000 or 1000000 (TWAI on G42 TX / G43 RX). `rx` entries copy the data
bytes of a received frame with that `id` (`ext` = 29-bit) into `addr`, `len` 1–8 bytes, little-endian
as in RAM. Optional `status_addr` WORD: frame counter (bits 0–14, wraps) and bit 15 set when no
frame arrived within `timeout_ms`. `tx` entries send `len` bytes from `addr` every `period_ms`.

#### 4.9.7 Defaults (no document, or key missing)
- `rs485`: Modbus RTU slave, unit id and baud as set on the device screen (factory: 1, 115200 8N1).
- `modbus_tcp`: server on, port 502, unit id 1.
- `map`: coils 0–31 → `%QX0.0…%QX3.7`, discrete inputs 0–31 → `%IX0.0…%IX3.7`,
  holding registers 0–63 → `%MW0…%MW126` (RAM 0x80–0xFF), input registers 0–31 → `%IW0…%IW62`.
- `can`: off. `net`: DHCP.

#### 4.9.8 `mqtt` (v1.3, cap MQTT)
```json
"mqtt": { "enabled": true, "host": "192.168.1.10", "port": 1883, "client_id": "plc1", "user": "u", "password": "p",
  "base_topic": "plant/plc1", "keepalive_s": 30, "scan_ms": 500, "publish_ms": 60000, "soe": true, "retain": true,
  "buffer_kb": 256,
  "items": [ { "topic": "TT101", "addr": 256, "type": "REAL", "deadband": 0.1 },
             { "topic": "P101_RUN", "addr": 300, "type": "BOOL", "bit": 3 } ] }
```
- MQTT 3.1.1 over plain TCP. `client_id` defaults to the device name, `base_topic` to `stamplc/<device name>`.
  `host` may be an IPv4 literal or a DNS name.
- The device connects with a last will `<base>/status` = `offline` (retained) and publishes `online` after connect.
- Every `scan_ms` (min 50) each item is read from the task 0 output snapshot; when it changed by more than
  `deadband` (BOOL/integers: any change), it is published to `<base>/<topic>` at QoS 0 with payload
  `{"v":<value>,"ts":<unix ms>}` (`ts` omitted while the clock is not set). Every `publish_ms` all items are
  republished (0 = only on change). `retain` sets the retain flag on value messages.
- `soe`: each sequence-of-events record (4.11) is published to `<base>/soe` as
  `{"seq":n,"ts":ms,"src":source,"v":value}`.
- Store-and-forward: while the broker is unreachable, value changes and SOE records go to a ring file of
  `buffer_kb` KiB in the device file system (0 = off; the oldest records are dropped when full, and a
  drop counter is shown on the device Comms page). After reconnect the backlog is sent oldest first at QoS 1, one at a
  time, waiting for PUBACK, then live publishing resumes.
- Items: at most 128, `topic` 1–47 characters; BOOL needs `bit` (0–7; a byte BOOL uses bit 0). Items
  are ignored when `build_hash` does not match (4.9.1). The IDE generates them from the tags ticked
  "MQTT" in the variable list, with the tag name as topic.

## 4.11 Sequence of events (v1.3, cap SOE)
The device time-stamps changes of the digital inputs and relays (checked every task 0 cycle and while
stopped), PLC state changes, faults, power-up and downloads, plus program events from
`SOE_LOG(id, value)` (SYS 0x50), in a RAM ring of 512 records. Clients read it as Modbus **input
registers** (FC 4) where the map has no entry:

| Register | Content |
|---|---|
| 0x7000–0x7001 | last sequence number (u32, high word first), 0 = none yet |
| 0x7002 | number of records held (≤ ring size) |
| 0x7003 | ring size (512) |
| 0x7004 | layout version (1) |
| 0x7010 + 8·k | slot k = (seq − 1) % 512: seq (2 regs), unix ms (4 regs, high first; 0 = clock not set), source, value |

Sources: `0x0001+n` digital input n (0–7), `0x0010+n` relay n (0–3), `0x0100` PLC state (value = state
code of section 3), `0x0101` fault (value = fault code), `0x0102` power-up, `0x0103` program download
(value = activate mode), `0x1000+id` program event from SOE_LOG. A reader keeps the last sequence it
saw, reads the header, and fetches the slots of the newer records; when the last sequence went down the
device restarted, and when more than 512 records are new the gap is reported as lost events.

## 5. Typical download sequence

1. HELLO, STATUS (compare project_id / build_hash to decide "online change" vs "full download").
   v1.2: AUTH_CHALLENGE; when `required` is 1, ask the user for the password and send AUTH_RESPONSE.
2. STOP (only for a cold download).
3. DL_BEGIN(kind 0) → DL_DATA… → DL_END(activate 1 or 2).
4. DL_BEGIN(kind 2) … DL_END to apply the device configuration (v1.1).
5. Optionally DL_BEGIN(kind 1) … to store the project archive.
6. STATUS to confirm RUNNING and the new build_hash; DIAG for communication health.
7. v1.2: DL_BEGIN(kind 3) with the download history record.
