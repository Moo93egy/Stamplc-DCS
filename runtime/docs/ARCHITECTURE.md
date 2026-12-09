# Runtime architecture

## Decision: custom bytecode VM (not IEC-to-C code generation)

| Option | How a program gets to the PLC | Verdict |
|---|---|---|
| Open-source IEC-to-C compiler + generic runtime | IEC source → C code → full ESP32 toolchain on the PC → reflash the whole firmware | Needs a ~1 GB cross toolchain inside the IDE, every change is a firmware flash + reboot, no online change, outputs drop during flashing. |
| **Custom SPLC VM (chosen)** | IDE compiles ST/FBD/LD/SFC to one compact bytecode → download over USB or Wi-Fi in a second | Classic process-control engineering workflow: download without reflashing, online change while running, forcing and live values, small and fully testable on a PC. Cost: interpreted (roughly 5–20 M simple instructions/s on the S3), plenty for 8 DI / 4 relays. |

The bytecode and protocol are specified by the IDE in `spec/bytecode.md` and `spec/protocol.md`
(in `engineering/docs/spec` of this repository). The firmware VM reproduces the IDE reference VM byte-for-byte on all
conformance vectors (`make -C test/host conformance`).

## Layers

```
 lib/plcvm/  (portable C++17, no Arduino; unit-tested on the PC)
   vm.*         SPLC v1 interpreter: image validation, 64-bit cell stack machine, SYS, native FBs
   scheduler.*  cyclic tasks, priority, overrun/jitter statistics, watchdog budget
   runtime.*    NO_PROGRAM/STOP/RUN/FAULT, cold/warm start, download + online change, forcing, retain
   protocol.*   framing (A5 5A, CRC16), all protocol v1 commands
   force.*, retain.*, crc.*
 src/        (ESP32 / Arduino)
   board.*      StamPLC HAL: AW9523 I/O, PI4IO buttons/LED, buzzer, INA226/LM75B, RX8130 RTC, log ring
   storage.*    LittleFS program/archive files, NVS retain partition, settings
   comms.*      USB CDC + TCP 5020 + UDP 5021 discovery, Wi-Fi station
   display.*    status screen
   main.cpp     tasks: PLC engine on core 1, comms/display on core 0
```

## Scan cycle

For each due task (highest priority first, non-preemptive):

1. read DI into `%I`, apply forces
2. run the task body (`CALLFB` to program instances … `HALT`)
3. apply forces, write `%Q` to relays/LED/buzzer
4. update statistics; flush RETAIN to flash if it changed (rate-limited)

Between tasks the engine reads buttons and sensors and sleeps (FreeRTOS delay, busy-wait for
gaps under 1 ms). A protocol request (monitor, write, force, download) is executed between two
task runs, so it always sees consistent data.

Watchdogs: per task (default 2 × interval, from input read to output write) → FAULT, outputs off.
The ESP32 task watchdog (5 s) reboots the board if the engine itself hangs.

## States and starts

| Event | Data | RETAIN |
|---|---|---|
| Power-up / reboot | initial values | restored from flash if layout hash matches; autostart if it was running |
| START warm | kept | kept |
| START cold | initial values, `%M` zeroed | reset to initial values |
| Download, same layout (activate 1) | kept (online change at a cycle boundary) | kept |
| Download, layout changed (activate 0/1) | initial values | restored if layout hash matches |
| Download activate 2 (cold start + RUN) | initial values | reset |
| FAULT | outputs off, state FAULTED until RESET_FAULT | flushed |

RETAIN lives in a dedicated 128 KB NVS partition (`plcret`), written only when the block changed,
at most every 2 s and always on STOP, fault and download. ESP32 has no battery-backed RAM, so a
power cut can lose the last ≤ 2 s of RETAIN changes.

## Memory budget

| | Size |
|---|---|
| Code (0.5: executed from the `plccode` flash partition, memory-mapped; no heap) | ≤ 252 KB |
| VM RAM image (`%I %Q %M` + data) | 64 KB static |
| RETAIN | ≤ 4 KB |
| SOE ring (512 × 16 B) | 8 KB |
| Firmware static RAM | 81 KB of 320 KB |

Before 0.5 the code lived on the heap (≤ 96 KB, two copies during an online change). Without the
`plccode` partition (old partition table) 0.5 still falls back to the heap.

## Flash layout (`partitions.csv`)

| Partition | Size | Use |
|---|---|---|
| nvs | 20 KB | settings (Wi-Fi, run flag) |
| app0 / app1 | 1.75 MB each | firmware (OTA-ready; image ≈ 1.25 MB) |
| plccode | 512 KB | two 256 KB PLC code slots (4 KB header `SLCC`, size, CRC, sequence), executed in place |
| plcret | 128 KB | RETAIN data (NVS) |
| littlefs | 3.75 MB | `/plc/active.splc`, staging, `/plc/archive.zip`, `/plc/config.json`, `/plc/mqtt.sf` (MQTT store-and-forward) |
| coredump | 64 KB | crash dumps |

## Communication exchange (0.2)

`fieldbus.cpp` runs four tasks on core 0: RS485 (Modbus RTU slave or master), Modbus TCP server,
Modbus TCP client and CAN. They never touch PLC RAM directly. `plc::CommExchange` keeps a snapshot
of RAM taken right after task 0 wrote its outputs; drivers read that snapshot and log their writes
(address, bit mask, value). At the start of the next task 0 cycle, after the input image is read and
before forces are applied, the log is copied into RAM. A coil write therefore changes only its own
bit even if the program changed other bits of the same byte in the meantime. While the PLC is
stopped the exchange runs every 10 ms so Modbus keeps working.

The configuration document (`/plc/config.json` on LittleFS) is parsed against the build hash of the
running program; when another program is activated it is parsed again, and with a different build
hash the map/poll/CAN lists are ignored (default map) and a warning goes to the log.

## Code in flash, SOE and MQTT (0.5)

- `src/codestore.cpp`: `VmEnv::codePlace` copies a staged program into the inactive slot of the
  `plccode` partition (erase/write per 4 KB sector, verify CRC, header last) and maps it with
  `esp_partition_mmap`; identical code already in a slot is reused. Time spent in flash writes is
  reported through `VmEnv::stallUs` and subtracted in the watchdog check. Activation is serialized by
  `activateMu_` and staging runs outside the runtime mutex, so the scan keeps running during a download.
- `lib/plcvm/src/soe.cpp`: ring of 512 events `{seq, unix ms, source, value}`; `Runtime` logs state,
  fault and download events and scans DI/relay bytes each task 0 cycle (and while stopped). The Modbus
  server answers input registers 0x7000+ from it where the map has no entry (protocol.md 4.11).
- `lib/plcvm/src/mqtt.cpp`: MQTT 3.1.1 codec, value payloads and `SfQueue` (ring file with a header
  rewritten every 16 pops). `fieldbus.cpp` task `splc-mqtt` connects, publishes changes from the
  exchange snapshot, SOE records, and replays the queue at QoS 1 after an outage (protocol.md 4.9.8).
