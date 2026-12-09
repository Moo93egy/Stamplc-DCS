# Process objects (v0.3)

Status: owned by the IDE (`src/core/objects.ts`), copied into the operator tool (`src/plc/objects.ts`).
No firmware support is needed: object types are ordinary ST function blocks compiled with the project.

## 1. What an object is

A process object is a global instance of one of the library function blocks below, declared in the
IDE's **Objects** list (name, type, area, description, unit, retain, Modbus block). For each object the
IDE generates:

- the declaration `NAME : TYPE;` in a generated `VAR_GLOBAL` (or `VAR_GLOBAL RETAIN`) source "Objects",
- the library source of the type (only types that are used),
- a block of Modbus holding registers with every interface member (section 3),
- metadata the operator tool uses for symbols, faceplates, alarms and trends.

The program calls the object like any FB and wires its process inputs, for example
`P101(AUTO_RUN := LT101.PV > 25.0, ILK := IS101.TRIP); PumpRelay := P101.OUT;`.
Operator commands and parameters arrive over Modbus; the program should not overwrite them every cycle
(set engineering defaults once, on the first cycle).

## 2. Types

| Type | Faceplate | Purpose |
|---|---|---|
| `DCS_MOTOR` | motor | Motor or pump: AUTO/MAN, start/stop, interlock, permissive, feedback supervision, run hours, starts |
| `DCS_VALVE` | valve | On/off valve: AUTO/MAN, open/close, interlock to safe position, limit switch and travel time supervision |
| `DCS_AI` | analog | Measurement: scaling, filter, HH/H/L/LL limits with hysteresis, bad quality, simulation |
| `DCS_PID` | pid | PID controller: AUTO/MAN, bumpless, tracking, anti-windup, set point limits, deviation alarm |
| `DCS_ILOCK` | interlock | 8 trip conditions, bypass per condition, first-out, latching with reset |
| `DCS_TOTAL` | totalizer | Totalizer of a flow per hour, preset, hold, low-flow cut-off |
| `DCS_COMMWD` | commwd | Operator station watchdog: the station writes a changing counter to `HB`; `OK` drops when it stops for `TMO` |

The ST source of every type is in `objects.ts` (`OBJECT_TYPES[].source`) and is shown in the IDE.

## 3. Modbus block

- Each object gets a block of **holding registers** starting at `hr` (default: next free of 1000, 1050,
  1100 … — stride 50). The members are laid out in the order of `OBJECT_TYPES[].members`.
- Widths: BOOL, INT, WORD 1 register (BOOL as 0/1); REAL, DINT, TIME 2 registers (TIME in ms).
  Multi-register values follow `comms.swapWords` like any tag.
- Member access: `r` read-only; `w` writable parameter; `cmd` writable command. Commands are pulses:
  the client writes TRUE and the FB resets the member to FALSE in the same cycle after acting on it.
- Member level: `op` operator value (needs the operator role), `eng` engineering parameter (shift lead
  or engineer in the operator tool).
- The map entries are produced by `objectMapRows()` and go into the device configuration with the
  tags' entries; above 128 entries the IDE writes the compact form `mapc` (protocol.md 4.9.1a), which
  needs firmware 0.3.

## 4. Operator tool import

`tagsFromProject()` adds one HMI tag per member, named `OBJECT.MEMBER`, with `obj`, `member`, `level`
and `cmd` set. `objectAlarms()` creates one alarm per entry of the type's `alarms` list:
id `obj:OBJECT.MEMBER`, condition TRUE, the type's priority, text "OBJECT text", area = object area.
On re-import, generated alarms of objects that still exist keep the engineer's changes (priority, text,
delays, suppression); alarms of removed objects are dropped.

Object symbols (Objects group of the symbol library) are bound to an object by name and draw from its
members; their faceplate has the tabs Operation, Parameters, Alarms, Trend and Info.

## 5. Station watchdog

The operator tool writes `heartbeatTag` (Station settings, e.g. `WD1.HB`) every `heartbeatS` seconds
with a counter 1…32767. In the PLC `WD1.OK` is TRUE while the counter changes within `WD1.TMO`;
`WD1.FAIL` raises a priority 2 alarm and the program can use it to go to a safe state when no station
supervises the plant.
