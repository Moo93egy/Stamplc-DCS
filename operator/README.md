# StamPLC Operator

The operator station for the **M5Stack StamPLC**, companion to StamPLC Engineering. You draw process graphics bound to
the PLC's variables (edit mode), then run them as an operator workplace with live values, operator commands, alarms,
an event log and trends (runtime mode). It is a separate desktop tool; it reads the tags from the engineering project
and talks to the running PLC directly.

## Quick start

```bash
npm install
npm start              # build the UI and open the desktop app
npm test               # codec, import, simulator, engine, alarms, multi-PLC, navigation
node scripts/opcua-test.cjs   # OPC UA server against an OPC UA client
node scripts/sync-test.cjs    # partner-station sync
npm run dist:win       # portable Windows build in release/
```

The app opens with the **tank unit demo**. Press **▶ Runtime** (F5): the built-in simulator compiles the demo PLC
program with the engineering tool's compiler and runs it, so the display is live without hardware. Press START, change
the fill set point, drag the simulator's temperature slider above 45 °C to trip an alarm.

To run the demo on the board: open `demo-plc.splcproj` in StamPLC Engineering, download it, then in the operator tool
set **PLC and project › PLC address** to the board's IP, choose **PLC** next to Connect, and go to Runtime.

## Workflow

1. **PLC and project › Import .splcproj** (or **Read project from PLC**, which uploads the project archive the
   engineering tool stores on the board with every download). Tags come from the variable list.
2. Draw displays: drag symbols from the library, or drag a tag from the **Tags** tab onto the display (BOOL gives a lamp
   or switch, numbers give a value or set point entry). Bind properties in the property panel; the panel warns when a
   tag is missing, has no register, or is read-only.
3. **Alarms**: per tag with the alarm dialog (Tags › Alarms column, right-click › Configure alarms, or the property
   panel's Alarms section): HH/H/L/LL limits with priority and message for numbers, alarm-when-TRUE/FALSE for BOOL,
   plus deadband, delay, area and enable. The **Alarms** list shows all of them with filter, area, On/Off and type.
4. **Runtime**: operate. Click equipment for its faceplate (pump/motor START/STOP, valve OPEN/CLOSE, set point entry with
   range check, binary ON/OFF), push buttons, display links. The alarm banner shows the most urgent alarm; acknowledge
   there or in the alarm list. **Shelve** an alarm for 15 min, 1 h or 8 h (it leaves the list and the banner and comes
   back on its own; shelved alarms are listed below the alarm list). Every operator action is in the event log (CSV export).
5. When the PLC program changes: **Re-import**. Operator data (units, decimals, ranges) and manual tags are kept; the
   message lists new, changed and removed tags, and **Binding check** lists what broke.

Operator stations: `"StamPLC Operator.exe" --runtime --kiosk plant.splchmi` starts full screen in runtime, connected to
the PLC. Set a password under **Operator lock** so leaving runtime (F2) asks for it.

## DCS features (0.3)

- **Process objects.** Import a project with process objects (StamPLC Engineering 0.3) and every object arrives with
  its members as tags (`P101.RUN`, `TIC101.SP` …), its alarms (motor failure, AI limits, interlock trip …) and a
  matching symbol in the **Objects** group (or drag it from the **Objects** tab). Clicking it opens the object
  faceplate: **Operation** (start/stop, open/close, auto/manual, set point and manual output, interlock bypass and
  first-out, totalizer preset/reset), **Parameters** (limits, tuning; engineering parameters need a shift lead or
  engineer), **Alarms** (state, acknowledge, shelve, out of service), **Trend** and **Info**. Demo: Demo › Heater unit.
- **Alarm life cycle (ISA-18.2).** States normal, unacknowledged, acknowledged, returned-unacknowledged, shelved,
  suppressed by design (alarm option "suppressed while tag is TRUE", e.g. low level while the unit is shut down) and
  out of service, with user and reason. Shelving and out-of-service survive a restart. Return-to-normal delay against
  chattering. **ALARM FLOOD** shows in the banner above 10 alarms in 10 minutes.
- **Alarm KPIs.** Alarms per 10 minutes (average and peak), time in flood, top 10, chattering, standing alarms,
  priority distribution against the 5/15/80 guide, for 8 h to 30 days, CSV export.
- **Historian.** Every reachable tag is recorded on change (deadband per tag, default 0.2 % of range) and at least
  every 60 s into one CSV file per day, kept 30 days (Station settings). The trend viewer shows up to 8 pens from
  memory or from the historian (1 min to 7 days), drag to zoom, saved trend groups, min/max/average per pen over the
  window (a shift report) and CSV export.
- **Users, roles, audit trail.** Station › users with roles viewer, operator, shift lead, engineer, administrator; a
  default account can be logged in at start, with automatic log-off. Commands and set points need operator,
  shelving/out of service/parameters/bypass need shift lead, editing needs engineer. Every write (old and new value),
  command, acknowledge, shelve, log-in and configuration change goes to the append-only audit trail (CSV export).
- **Station watchdog.** The station writes a counter to a heartbeat tag (e.g. `WD1.HB` of a DCS_COMMWD object), so
  the PLC knows when no operator station supervises the plant.

## Plant features (0.4)

- **Several controllers.** PLC and project › *Add controller from .splcproj…* adds a further StamPLC (PLC2, PLC3 …).
  Its tags and objects get the id as prefix (`PLC2:Level`, `PLC2:P201.RUN`), so names never clash. Every controller
  has its own Modbus TCP link and communication alarm; a lost controller marks only its own tags bad. The
  **Network** page shows the station and every controller with state, poll time, errors, tag quality and alarms.
  Demo › *Plant: two controllers, display hierarchy* (runs both PLCs in the simulator).
- **Display hierarchy and navigation.** Each display can have a parent (overview › area › unit › detail). Runtime
  shows a navigation bar with back/forward (Alt+←/→), up, the path, the child displays and the station's favourites
  (☆). The alarm list has a **Display** button that opens the most specific display showing that alarm.
- **Pop-up and group displays.** Display kind *pop-up* opens in a movable window over the current display; kind
  *group* shows up to 8 object faceplates side by side.
- **Shift log.** Notes per shift (shift times in Station settings), optional tag/object, and a *shift handover*
  note that records the plant state (standing, shelved, out-of-service alarms, alarms and actions this shift).
- **OPC UA server.** Station settings › OPC UA: while the runtime runs, every tag is published at
  `opc.tcp://<PC>:4840/StamPLC` (StamPLC › controller › tag or object › member), with the link quality as status.
  Writes (optional) go through the station, so they need the "write" tick and land in the audit trail.
- **Redundant stations.** Station settings › Redundant operator stations: partner stations share acknowledge,
  shelving, out of service and shift log over UDP 5030, signed with a shared key. Each station polls the PLCs itself.

## Sequence of events (0.5)

- **SOE page.** With firmware 0.5 the controller time-stamps every change of DI1-8 and the relays (checked each
  task 0 cycle), PLC state changes, faults, power-up and downloads, plus events the program logs with
  `SOE_LOG(id, value)`. The station reads them once a second from Modbus input registers 0x7000+ and shows them on
  the **SOE** page with the PLC's own millisecond time stamp (filters by source and controller, CSV export,
  history of 1, 7 or 30 days). Inputs and relays are named after their tag. **Event texts…** gives each program
  event id a text (`{v}` = value), e.g. 3 = "Batch {v} started". Events the PLC overwrote before the station could
  read them (more than 512 between two reads, or while the station was off) show as "lost".
- The built-in simulator records the same events, so the page works without hardware. Older firmware simply has
  no SOE (the page says so).
- SOE records are stored in `soe/YYYY-MM-DD.jsonl` in the station data folder.

Station data (historian, events, audit, alarm state) lives in `Documents/StamPLC Operator/<project name>/`, or in
the folder given with `--data <folder>`.

## Right-click menus

- **Edit mode**, on a symbol: cut/copy/paste/duplicate/delete, bring to front/send to back, align and size (several
  selected), configure alarms of a bound tag, go to tag, object info. On the background: paste here, select all, add a
  symbol at that spot, set as start display, display properties.
- **Runtime**, on a symbol: open faceplate, open the linked display, trend its tags, its alarms (filtered alarm list),
  acknowledge, shelve/unshelve, object info (every bound tag with register, access, live value, quality and alarms),
  configure alarms (asks for the engineer password if one is set), copy tag name. Symbols with an alarm show a
  priority triangle that flashes while unacknowledged.

## PLC diagnostics

**PLC diagnostics** (edit and runtime) shows the operator link (Modbus requests, errors, answer time, poll cycle), a
picture of the board with live DI1–8, relays, RGB, buzzer, buttons and the LCD state, controller state, uptime, last
reset, forced values, CPU/heap/temperatures/supply, the task table (cycles, last/max time, overruns), hardware modules
(I/O expanders, power monitor, temperature sensor, RTC, LCD, SD), Wi-Fi, Modbus TCP server, RS485 and CAN counters,
and the device log. With the simulator it works at once. With the board it opens the engineering link (TCP 5020) only
when you press Connect and only while the page is shown: the firmware serves one engineering client, so StamPLC
Engineering is disconnected while it is open (the tool warns first). Live operation over Modbus is not affected.

## Communication: why Modbus TCP

The tool reads and writes the PLC over **Modbus TCP** (port 502), not the engineering protocol (port 5020):

| | Modbus TCP (chosen) | Engineering protocol |
|---|---|---|
| Clients at once | 4 (firmware `tcpServerTask`) | 1, a new connection replaces the old |
| Runs next to StamPLC Engineering online | yes | no, each would kick the other off |
| What is reachable | tags with a Modbus register (variable list column) | any variable, by RAM address |
| Survives a program change | yes, registers are stable names | no, RAM addresses move with every build |
| Third-party SCADA compatible | yes | no |

The register list is the deliberate, engineered interface between control and operation, as in a DCS. Tags without a
register are listed greyed out; use **Auto-assign Modbus** in the engineering tool's variable list, tick *write* for
anything operators may change, download, and re-import. A project without any register falls back to the firmware's
default map (inputs as DI, outputs as coils, `%MW` as holding registers). No firmware or protocol change was needed.

The engineering protocol is used only for one thing: **Read project from PLC** (upload of the project archive, download
kind 1). That briefly takes the engineering link.

Values follow the firmware's rules (protocol.md 4.9.1): registers big-endian, 32/64-bit values high word first unless
the project sets word swap. Reads are grouped into contiguous blocks (the firmware answers exception 02 for a gap, so a
block never spans one); a block that fails is split into single-tag reads and only the failing tag turns bad.

## Command pattern

Operator commands are coils the PLC resets: the HMI writes `CmdStart := TRUE`, the program acts on it and clears it in
the same cycle. Maintained values (modes, set points) are plain writable coils and holding registers. See the demo's
`Unit` program.

## What the screens show

- Bad or missing values: `###` and a dashed magenta frame. Communication loss raises the priority 1 system alarm
  "PLC communication failure" and the tool reconnects every 3 s.
- Running/open: green. Stopped/closed: light grey. Fault: flashing red.
- Trend history: the last 20 000 samples of every tag (about 1.6 h at 300 ms poll), kept in memory while the tool runs.

## Symbol library (39)

Process: tank, horizontal vessel, silo, heater, heat exchanger, filter, pipe, flow arrow. Equipment: pump, motor,
fan, compressor, agitator, conveyor, cylinder. Valves: on/off valve, control valve (position + output), 3-way valve,
check valve, damper. Indicators: value, lamp, bar, gauge, instrument bubble (ISA style with limits), multi-state
indicator, clock. Controls: push button, switch, set point entry, slider, display link. Data: trend, alarm list.
Shapes: text, panel, rectangle, ellipse, line.

## Not yet

Printing of displays, MQTT subscription in the station (the PLC publishes directly from 0.5), STRING tags over
Modbus (strings stay inside the PLC), symbol templates.

![About StamPLC Operator](docs/screenshots/about.png)

The **ⓘ About** button in the top bar shows the version, the tool family and the author.

## The StamPLC tool family

This folder is one part of the StamPLC repository. See the [top-level README](../README.md) for the
other parts: [engineering](../engineering), [operator](../operator) and [runtime](../runtime).

## Third-party software

The Windows build bundles Electron (MIT), React (MIT) and node-opcua (MIT); their license files ship
inside the release zip. Development tools (Vite, TypeScript, Vitest, electron-builder) are MIT or Apache-2.0.

## Trademarks

M5Stack, StamPLC and ESP32 are names of their respective owners. They are used here only to identify
the supported hardware and libraries; this project is not affiliated with or endorsed by them.
IEC 61131-3, Modbus, CAN, MQTT and OPC UA are open standards and protocols referred to by name only.

## Author and license

Author: **MOO**. Released under the MIT License, see [LICENSE](../LICENSE).
