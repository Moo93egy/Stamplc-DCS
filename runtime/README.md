# StamPLC IEC 61131-3 runtime

Firmware that turns an **M5Stack StamPLC** (Stamp-S3A / ESP32-S3) into a PLC programmed from the
desktop IEC 61131-3 IDE (ST, FBD, LD, SFC). The IDE compiles every language to one compact
bytecode (SPLC v1); this firmware downloads it over USB or Wi-Fi and executes it in a cyclic
scan, with no reflashing, in the style of classic process control engineering tools: online values, forcing, online change, RUN/STOP.

Status: 0.5.1. 0.1.0, 0.2.0 and 0.5.1 run on real hardware (0.5.1 fixes 0.5.0 starting with a blank
screen when RAM ran out). 0.2.0 added the landscape screen with a
factory-style settings menu and industrial communication (Modbus RTU/TCP, CAN). 0.3.0 added the DCS
features of protocol v1.2 (download password, download history, firmware update, compact Modbus map,
SNTP, fail-safe outputs, write allow-list); 0.4.0 the poll status for remote I/O and peer links.
0.5.0 (protocol v1.3) frees room for PLC programs (code runs from flash), adds STRING functions,
sequence of events, and an MQTT publisher with store-and-forward. It is unit-tested on the PC
(495 checks), passes every IDE conformance vector and was tested against the IDE and the operator tool
in the simulator. RS485/CAN and the 0.3.0-0.5.0 features **have not run on real hardware yet**.

### Room for PLC programs (0.5.0)

| | 0.4.0 | 0.5.0 |
|---|---|---|
| Program code | 96 KiB, in RAM | 252 KiB, executed from flash (`plccode` partition, 2 slots); no RAM used |
| Program data (variables) | 32 KiB | 32 KiB (0.5.0 had 63.75 KiB, too much RAM for this board; 0.5.1 went back to 32 KiB) |
| Device configuration | 24 KiB | 32 KiB |
| Free heap while running | code size less | code no longer on the heap; an online change no longer needs a second copy in RAM |

Code is written to the inactive flash slot during a download (sector by sector, CRC-checked) and
switched at the cycle boundary; the time spent writing flash is not counted against the watchdog.
A slot that already holds the same code is reused without writing. The app slots shrank from 2 MiB
to 1.75 MiB each (the image is about 1.25 MB) to make room; log level lowered to errors only.

## Features

- SPLC bytecode v1 VM: 64-bit stack machine, all opcodes, SYS services, native TON/TOF/TP,
  R_TRIG/F_TRIG, SR/RS, CTU/CTD/CTUD
- Up to 8 cyclic tasks (≥ 1 ms, priorities, per-task watchdog, cycle/overrun statistics)
- I/O image: 8 DI, 4 relays, 3 buttons, RGB LED, buzzer, temperature, supply V/A
- Download/upload of the program and of the IDE project archive (≤ 1 MB), CRC-checked
- Online change (code swapped at a cycle boundary, data kept) when the data layout is unchanged
- Forcing of any byte/bit (inputs, outputs, variables), live values (READ_MULTI), WRITE_MEM
- RETAIN variables in flash, warm/cold start, autostart after power-up
- USB-C (CDC), Wi-Fi TCP port 5020, UDP 5021 discovery, RTC set/get, device log
- Landscape screen with pages Status, I/O, Log, Wi-Fi, Comms, System and Settings (below)
- Industrial communication, configured from the IDE (protocol.md 4.9, download kind 2):
  - RS485 Modbus RTU slave or master (G0/G39, DE G46), 1200-115200 baud, 8N1/8E1/8O1/8N2
  - Modbus TCP server on port 502 (up to 4 clients) and Modbus TCP client polls (up to 4 hosts)
  - CAN 2.0A/B (TWAI on G42/G43), 125k-1M, receive/transmit tables with status words
  - Data exchanged with the program at the task 0 cycle boundary; forces win
  - Without a configuration: RTU slave at the screen's address/baud (factory 1, 115200 8N1),
    TCP server, default map coils = %QX, discrete inputs = %IX, holding = %MW0..126, input = %IW
- DIAG command: heap, PLC load, chip temperature, reset reason, on-board chip check, comm counters
- Static IP / hostname from the configuration, Wi-Fi setup access point from the screen
- 0.3.0 (protocol v1.2): download password with HMAC-SHA256 challenge/response (USB stays trusted,
  monitoring stays open), last 20 downloads with user and comment, firmware update over Wi-Fi/USB
  into the second OTA slot, compact Modbus map (`mapc`, 512 entries), SNTP to RTC, fail-safe value
  per output on STOP/FAULT (off/on/hold), Modbus TCP writes only from listed operator stations
- 0.5.0 (protocol v1.3): PLC code executed from flash, larger data and configuration limits;
  STRING (SYS 0x40-0x4E: CONCAT, LEFT, RIGHT, MID, FIND, INSERT, DELETE, REPLACE, LEN, conversions);
  sequence of events: DI/relay edges checked every task 0 cycle, PLC state, faults, power-up,
  downloads and `SOE_LOG(id, value)` from the program, 512-record ring with ms time stamps, read as
  Modbus input registers 0x7000+ (protocol.md 4.11); MQTT 3.1.1 publisher (`mqtt` in the device
  configuration): values on change with deadband and periodic republish, SOE records, last will,
  store-and-forward ring in flash (up to 1 MiB) replayed at QoS 1 after a broker outage

## Screen and buttons

Buttons A (left), B (middle), C (right). A and C switch pages, B does the action in the footer.

| Page | Shows | B |
|---|---|---|
| Status | state, program, cycle time, IP, analog values, DI/relay LEDs | |
| I/O | DI 1-8, relays 1-4, RGB LED, buzzer, buttons, analog values, forced count | |
| Log | newest device log lines | older / hold: newest |
| Wi-Fi | state, SSID, IP, mask, gateway, signal, MAC, ports | hold: start/stop setup AP |
| Comms | RS485 mode/address/baud and counters, Modbus TCP, CAN, project config | |
| System | name, firmware, uptime, heap, PLC load, chip temp, reset reason, chip check, clock | |
| Settings | Modbus address, RS485 baud and format, Wi-Fi on/off, setup AP, key beep, time zone, screen off, restart, factory reset | open menu |

In the menu A/C move, B changes or runs the item, hold B leaves. While editing a value A/C step
(hold to repeat) and B saves. Restart and factory reset ask for a long press of B. A `*` on the
Comms page marks a value set by the downloaded project, which wins over the screen setting.

Setup access point: hold B on the Wi-Fi page. Join `StamPLC-XXXX-setup` with the key shown on the
screen, open http://192.168.4.1, pick the network and enter the password.

## Layout

| Path | What |
|---|---|
| `lib/plcvm/` | Portable runtime core (VM, scheduler, runtime, protocol). No Arduino dependencies. |
| `src/` | StamPLC board layer: I/O, storage, USB/Wi-Fi, display, `main.cpp` |
| `test/host/` | PC unit tests (`make run`) and IDE conformance vectors (`make conformance`) |
| `test/sim/` | `stamplc_sim`: the real core behind TCP 5020, a virtual StamPLC for IDE testing |
| `tools/splc_tool.py` | Command-line client: discover, download, config, diag, start/stop, monitor, force, Wi-Fi |
| `docs/` | `HARDWARE.md` (pin map, I/O map), `ARCHITECTURE.md` (design, states, memory) |

The program format and protocol are specified by the IDE: `spec/bytecode.md` and
`spec/protocol.md`, in [`../engineering/docs/spec`](../engineering/docs/spec).

## Build

PlatformIO (VS Code extension or `pip install platformio`):

```bash
pio run -e stamplc                 # build
pio run -e stamplc -t upload       # flash over USB-C
```

Without internet access to the PlatformIO library registry, clone M5StamPLC, M5Unified and M5GFX
into one folder and use `M5LIBS=/that/folder pio run -e stamplc_offline`.

## Update to 0.5.x (partition table changed)

0.5.0 has a new partition table (the code partition). Flash it once over USB with three files, which
keeps Wi-Fi credentials, screen settings, RETAIN data and the stored program (their partitions did not
move); `boot_app0.bin` makes the board boot the first app slot:
```bash
esptool.py --chip esp32s3 --port COM7 write_flash 0x8000 stamplc-runtime-0.5.1-partitions.bin 0xe000 stamplc-runtime-0.5.1-boot_app0.bin 0x10000 stamplc-runtime-0.5.1-app.bin
```
Then press RESET (after esptool the board can stay in download mode). The System page shows
`Code flash slot A, max 252 KiB` once a program is loaded (`in RAM (old partitions)` means the
partition table was not flashed). Do **not** use the IDE's Online > Update
firmware for this step: over the air only the application changes, so the program would keep running
from RAM with the 0.4 limits. From 0.5.0 on, updates from the IDE work again.

The `-full.bin` (offset 0x0) also works but erases the settings, Wi-Fi credentials and RETAIN values.

## Flash a prebuilt image

Prebuilt images are attached to the GitHub releases (binaries are not kept in the source tree).

1. Connect the StamPLC by USB-C. Hold **RESET/BOOT** until the red LED lights, then release
   (download mode).
2. Flash the merged image to offset 0:
   ```bash
   pip install esptool
   esptool.py --chip esp32s3 --port COM5 write_flash 0x0 stamplc-runtime-0.5.1-full.bin
   ```
   (or use the browser flasher at https://espressif.github.io/esptool-js/ with offset 0x0)
3. Press RESET. The screen shows `NO PROGRAM` and the device name `StamPLC-XXXX`.

This replaces the M5Stack factory firmware (EZData/Modbus demo). M5Stack documents how to restore
it: https://docs.m5stack.com/en/guide/stamplc/restore_factory

## First use

```bash
python tools/splc_tool.py --serial COM5 wifi MyNetwork MyPassword   # once, over USB
python tools/splc_tool.py discover                                  # find it on the LAN
python tools/splc_tool.py --tcp 192.168.1.50 info
python tools/splc_tool.py --tcp 192.168.1.50 download program.splc --activate 2
python tools/splc_tool.py --tcp 192.168.1.50 monitor 0x00:u8 0x40:u8
```

Normally the IDE does all of this.

## Test without hardware

```bash
make -C test/host run            # 495 unit checks (VM, runtime, protocol, Modbus, exchange), ASan/UBSan
make -C test/host conformance    # IDE vectors, byte-exact RAM CRC per cycle
make -C test/sim && test/sim/stamplc_sim --port 5020 --mbport 1502   # virtual StamPLC + Modbus TCP
python tools/splc_tool.py --tcp 127.0.0.1 config-put device.json && python tools/splc_tool.py --tcp 127.0.0.1 diag
```

## Safety

The relays switch mains loads. On STOP, FAULT, watchdog, download and power-up all outputs go
off. The exception is forced outputs, which stay forced until you clear them, as on any PLC.
This firmware is not certified for safety functions: emergency stops must be hard-wired.

## Roadmap

- microSD data logging, controller-side alarm limits
- Modbus RTU over the Grove ports, CANopen/J1939 helpers
- MQTT over TLS, OPC UA on the controller

## The StamPLC tool family

This folder is one part of the StamPLC repository. See the [top-level README](../README.md) for the
other parts: [engineering](../engineering), [operator](../operator) and [runtime](../runtime).

## Third-party software

- `lib/ArduinoJson`: ArduinoJson by Benoit Blanchon, MIT License (`lib/ArduinoJson/LICENSE.txt`), vendored.
- Fetched at build time, not stored here: M5StamPLC, M5Unified and M5GFX (MIT), the Arduino core for
  ESP32 (LGPL-2.1) and ESP-IDF (Apache-2.0). Prebuilt firmware images contain these components under
  their own licenses.

## Trademarks

M5Stack, StamPLC and ESP32 are names of their respective owners. They are used here only to identify
the supported hardware and libraries; this project is not affiliated with or endorsed by them.
IEC 61131-3, Modbus, CAN, MQTT and OPC UA are open standards and protocols referred to by name only.

## Author and license

Author: **MOO**. Released under the MIT License, see [LICENSE](../LICENSE).
