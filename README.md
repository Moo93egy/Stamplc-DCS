# StamPLC

Turn an **M5Stack StamPLC** (ESP32-S3) into an IEC 61131-3 controller, with a desktop engineering
tool and an operator station in the style of classic process control systems.

| Folder | What it is | Built with |
|---|---|---|
| [`engineering/`](engineering) | **StamPLC Engineering**: write programs in Structured Text, Function Block Diagram, Ladder Diagram and Sequential Function Chart, build, simulate, download over USB or Wi-Fi, monitor, force and change online | Electron, React, TypeScript |
| [`operator/`](operator) | **StamPLC Operator**: operator station (HMI) with process displays, faceplates, alarms, trends, events and sequence of events, live over Modbus TCP | Electron, React, TypeScript |
| [`runtime/`](runtime) | **StamPLC runtime**: firmware that runs the downloaded bytecode in a cyclic scan, with I/O, Modbus RTU/TCP, CAN and MQTT | PlatformIO, Arduino-ESP32, C++17 |

The program format and download protocol shared by all three are specified in
[`engineering/docs/spec`](engineering/docs/spec).

![StamPLC Engineering](engineering/docs/screenshots/08-ladder-live.png)

## Quick start

```bash
# Engineering tool
cd engineering && npm install && npm start

# Operator station
cd operator && npm install && npm start

# Firmware (PlatformIO)
cd runtime && pio run -e stamplc -t upload

# Firmware unit tests and conformance vectors on the PC
make -C runtime/test/host run conformance
```

Windows builds of both tools (`npm run dist:win`) and prebuilt firmware images are published on the
Releases page. See each folder's README for details, versions and hardware notes.

## Trademarks

M5Stack, StamPLC and ESP32 are names of their respective owners. They are used here only to identify
the supported hardware and libraries; this project is not affiliated with or endorsed by them.
IEC 61131-3, Modbus, CAN, MQTT and OPC UA are open standards and protocols referred to by name only.

## Author and license

Author: **MOO**. Released under the MIT License, see [LICENSE](LICENSE). Third-party components are
listed in each folder's README.
