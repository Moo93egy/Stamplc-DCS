# StamPLC Engineering

A desktop engineering tool for the **M5Stack StamPLC** (Stamp-S3A, ESP32-S3) that programs it in the
IEC 61131-3 languages: **Structured Text, Function Block Diagram, Ladder Diagram and Sequential
Function Chart**. The workflow follows classic DCS/PLC engineering tools: a project tree
(configuration, resource, hardware, task list, variable list, cross references, program library),
an engineering mode and a commissioning mode, build, simulate, download, online change, live
monitoring, writing and forcing of variables, hardware diagnostics and industrial communication.

The matching device runtime lives in the firmware project; both sides share the program format and
protocol in [`docs/spec`](docs/spec).

## Quick start

```bash
npm install
npm start            # builds the UI and opens the desktop app
npm test             # compiler, VM, graphical languages and protocol tests
npm run dist:win     # portable Windows build in release/
```

In the app: open the **Demo** project (File > Load demo project) (one POU per language), press **Build** (F7), then
**▶ Simulate**. Click the DI inputs in the I/O panel; LD, FBD and SFC editors show power flow,
values and active steps live. With a StamPLC running the firmware, use **USB connect** (or the IP
address and **Wi-Fi connect**, or **Find**), then **Download**.

## Features

| Area | What works |
|---|---|
| Structured Text | Full statement set (IF, CASE, FOR, WHILE, REPEAT, EXIT, CONTINUE, RETURN), functions, function blocks, arrays (multi-dim), structs, enums, constants, typed literals, TIME literals, bit access (`w.3`), located variables (`AT %IX0.0`) |
| FBD | Drag-and-drop blocks, wires from output to input pins, negated inputs, n-ary blocks, auto instance names, execution order by data flow then position, live wire values |
| LD | Rungs with contacts (NO/NC/P/N), parallel branches, coils (normal, negated, set, reset, P/N), timer/counter/user FB boxes in the rung, rung comments, live power flow |
| SFC | Steps, transitions with ST conditions, alternative and parallel branches, jumps, actions with N/S/R/P1/P0 qualifiers, ST action bodies or BOOL actions, `Step.X` / `Step.T`, live active steps |
| Standard library | TON, TOF, TP, R_TRIG, F_TRIG, SR, RS, CTU, CTD, CTUD (native on the device), ABS, SQRT, LN, LOG, EXP, trig, EXPT, MIN, MAX, LIMIT, SEL, MUX, SHL/SHR/ROL/ROR, all `X_TO_Y` conversions, TRUNC, ROUND; strings (0.5): LEN, CONCAT, LEFT, RIGHT, MID, FIND, INSERT, DELETE, REPLACE, `X_TO_STRING`, `STRING_TO_X`, comparisons; `SOE_LOG(id, value)` |
| Data types | BOOL, SINT…ULINT, BYTE…LWORD, REAL, LREAL, TIME, STRING / STRING[n] (0.5) |
| Runtime | Up to 8 cyclic tasks with priority and watchdog, retain variables (`VAR_GLOBAL RETAIN`), online change keeping values when the data layout is unchanged |
| Variable list | Table of global tags: type, I/O channel (pick list of every StamPLC channel), initial value, retain, constant, Modbus register and write permission, usage count, live value with write/force, filters (I/O, Modbus, unused, problems), auto-assign Modbus, declare all unassigned I/O |
| Cross references | Reads, writes and calls of every global and local variable in ST, FBD, LD and SFC; flags unused variables and variables written in more than one program; jump to the use; rename a global everywhere |
| Hardware and I/O | Hardware structure of the StamPLC with every channel, assign or create the tag per channel, live state and forcing |
| Communication | Wi-Fi network (DHCP/static), RS485 Modbus RTU slave or master, Modbus TCP server, Modbus master poll list (RTU and TCP client) with status words, CAN receive/transmit tables; sent with every download as the device configuration (protocol.md 4.9) |
| Diagnostics | Controller state, up time, reset reason, cycle time per task, CPU load, heap, chip/board temperature, supply voltage/current, Wi-Fi, I2C chip status, microSD, I/O status board, Modbus/CAN counters and per-poll results, device log, Wi-Fi and clock settings |
| Online | USB (Web Serial) and Wi-Fi (TCP 5020), network discovery, download/upload, project archive stored on the device, status and cycle times, watch list, write, force/unforce |
| Process objects (0.3) | Library of DCS objects: motor/pump, on/off valve, analog input, PID, interlock (8 conditions, bypass, first-out), totalizer, operator-station watchdog. Declared in the **Process objects** table (name, type, area, unit, description); each gets a Modbus register block, so StamPLC Operator imports it with faceplate, alarms and trends. Example: File › Load process objects example |
| Bulk engineering (0.3) | CSV export/import of the variable list and the process objects (Excel compatible, `,` or `;`) |
| Security (0.3) | User accounts with roles (viewer, operator, shift lead, engineer, administrator); every download, online change, write, force, start/stop and firmware update is checked and written to the audit trail (View › Audit trail, CSV). Controller password: downloads and writes over Wi-Fi need it (challenge/response, the password never crosses the network), monitoring stays open, USB stays trusted |
| Version control (0.3) | Online change preview (data kept or reinitialized) and a download comment; download history stored on the controller (last 20, who/when/what); **Compare with PLC** shows changed POUs (line diff), tags, objects, tasks and communication between the project and the archive on the controller |
| Lifecycle (0.3) | Firmware update from the tool (Online › Update firmware…, the `-app.bin`), SNTP clock sync, fail-safe value per output on STOP/FAULT, Modbus TCP write allow-list for the operator stations |
| Remote I/O (0.4) | Modbus RTU/TCP I/O modules under the controller (catalogue: 8/16 DI, 4/8 relay DO, 4-20 mA, 0-10 V and 12-bit AI, Pt100, 0-10 V and 4-20 mA AO). Channels bind to tags (with scaling) or straight to an analog input object; each module gets a quality flag `NAME_OK` and the objects go BAD when the module stops answering. Generates the poll list and the copy code (`RIO_IN`/`RIO_OUT`); live raw and scaled values online |
| Peer links (0.4) | Lateral communication: read values from and write values to other StamPLCs over Modbus TCP. Open the other controller's project and pick its tags or object members; quality per item and per link (`NAME_OK`) |
| Commissioning (0.4) | Loop-check list of every on-board and remote channel (OK / failed, who, when, note, CSV), force overview with "remove all forces", simulation switch per analog input object |
| Documentation (0.4) | Handover document with title block (revision, author, build hash): hardware and I/O list, remote I/O, peers, communication, variable list, process objects, tasks, program listings (graphical languages as generated ST), cross reference, loop-check status; saved as PDF or HTML |

| Language (0.5) | STRING variables, constants, function/FB inputs and outputs and return values, strings in the variable list and online (watch, write); VAR_IN_OUT in functions and function blocks (by reference, BOOL bits included) |
| Typicals (0.5) | Engineering templates: tags, process objects and an ST control program with placeholders (`{TAG}`, `{AREA}`, …). Instances fill in the values; **Apply** writes them into the project and later updates every instance when the typical changes (hand-set Modbus registers are kept). Start from the example pump or make a typical from existing items (e.g. everything named `P101…`). The build warns when an instance is out of date |
| MQTT (0.5) | Communication page: broker, credentials, base topic, scan/republish periods, retained messages, SOE publishing and the store-and-forward buffer; tick **MQTT** per tag in the variable list. Published as `<base>/<tag>` with `{"v":…,"ts":…}` |
| Sequence of events (0.5) | The controller time-stamps DI/relay changes, state changes, faults and downloads; programs add their own events with `SOE_LOG`. StamPLC Operator shows them on its SOE page |
| Program size (0.5) | With firmware 0.5 program code may be 252 KiB (runs from flash) and data 65280 bytes; the download checks the size against what the connected controller reports |

Firmware 0.4 adds the Modbus TCP poll status "no answer yet" at start (so remote I/O and peer quality start bad), otherwise 0.3 works for remote I/O and peers. Firmware 0.3 is needed for the controller password, download history, firmware update, compact Modbus maps (more
than 128 registers entries, typical with process objects), SNTP, fail-safe outputs and the write allow-list; the tool
warns when the connected controller lacks a capability the project uses.

Firmware 0.5 is needed for STRING, SOE_LOG, MQTT and the larger program limits (flash the new partition
table once over USB, see the firmware README); the tool warns before a download when the controller
lacks them.

Not yet: pointers/references, IL, action blocks with time qualifiers (L/D/SD/DS/SL), OOP extensions,
WSTRING, string arrays in the Modbus map.

## Architecture

See [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md).

![About StamPLC Engineering](docs/screenshots/about.png)

*Help › About StamPLC Engineering* shows the version, the tool family and the author.

## The StamPLC tool family

This folder is one part of the StamPLC repository. See the [top-level README](../README.md) for the
other parts: [engineering](../engineering), [operator](../operator) and [runtime](../runtime).

## Third-party software

The Windows build bundles Electron (MIT), React (MIT) and CodeMirror (MIT); their license files ship
inside the release zip. Development tools (Vite, TypeScript, Vitest, electron-builder) are MIT or Apache-2.0.

## Trademarks

M5Stack, StamPLC and ESP32 are names of their respective owners. They are used here only to identify
the supported hardware and libraries; this project is not affiliated with or endorsed by them.
IEC 61131-3, Modbus, CAN, MQTT and OPC UA are open standards and protocols referred to by name only.

## Author and license

Author: **MOO**. Released under the MIT License, see [LICENSE](../LICENSE).
