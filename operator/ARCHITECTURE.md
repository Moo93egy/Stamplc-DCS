# Architecture

```
 ┌──────────── StamPLC Operator (Electron + React + TypeScript) ─────────────┐
 │ Edit mode: displays · symbol library · property panel · tags · alarms     │
 │ Runtime:   live displays · faceplates · alarm banner/list · events · trends│
 │                     │ HmiProject (.splchmi JSON)                           │
 │  src/core/model.ts      project model (tags, displays, elements, alarms)   │
 │  src/core/importer.ts   .splcproj variable list -> HMI tags (Modbus refs)  │
 │  src/core/modbus.ts     Modbus TCP client, block planner, value codec      │
 │  src/core/engine.ts     poll loop, quality, writes, alarms, events, history│
 │  src/core/simplc.ts     simulator: IDE compiler + VM + firmware-equal map  │
 │  src/plc/*              copy of StamPLC Engineering's src/core (compiler,  │
 │                         VM, project, tags, protocol) – keep in sync         │
 │  src/core/diag.ts       diagnostics snapshot from simulator or device      │
 │  src/renderer/symbols   39 SVG symbols, their properties and faceplates    │
 │  src/renderer/ctxmenu   context menus, object info window                  │
 │  src/renderer/alarmcfg  per-tag alarm dialog (HH/H/L/LL, deadband)         │
 │  src/renderer/diag      PLC diagnostics page                               │
 └────────────┬───────────────────────────────────────────────────────────────┘
              │ Modbus TCP :502 (live data)   engineering protocol :5020 (project upload, diagnostics on demand)
 ┌────────────▼──────────── StamPLC firmware 0.2 ────────────────────────────┐
 │ Modbus TCP server, up to 4 clients, map from the device configuration     │
 └───────────────────────────────────────────────────────────────────────────┘
```

- **One data path for simulator and PLC.** The simulator exposes a Modbus byte stream (MBAP frames) from
  `SimPlc.transport()`, and its server code follows the firmware's `ModbusSlave` (same map lookup, element/register
  conversion, exception 02 for unmapped or read-only). The engine cannot tell the difference, so a display tested in
  simulation behaves the same on the board.
- **Engine outside React.** `Engine` is a plain class with `subscribe/getVersion` for `useSyncExternalStore`. Writes go
  into a queue that is flushed before the next poll, so they never interleave with a block read.
- **Elements are data.** An element is `{type, x, y, w, h, points?, p}`; `p` holds properties including tag bindings.
  The symbol definition (`SYMBOLS`) gives the property fields (which drive the property panel and the binding check)
  and the faceplate kind.
- `scripts/fw-sim-test.ts` runs the whole chain against the firmware's host simulator (`test/sim/stamplc_sim`):
  download, archive upload, poll, REAL/DINT/TIME decode, writes, pulse commands, exception 02.
- **Alarm model.** `AlarmDef {id, tag, cond gt|lt|true|false, limit, deadband, delayMs, priority 1-4, area, text,
  enabled, kind HH|H|L|LL|D}`. The engine keeps `AlarmState {active, acked, since, cleared, value}` per alarm and a
  `shelved` map (alarm id -> until time). Deadband applies only while active (gt clears below limit - deadband).
  Shelved alarms stay evaluated but are left out of `alarmList()` and `unackedCount()`.
- **Diagnostics.** `DiagSource.read()` returns one `DiagSnapshot`. `simDiagSource` builds it from the simulator VM;
  `deviceDiagSource` uses the engineering protocol client (HELLO, STATUS, DIAG 0x03, READ_MEM of %I/%Q, WIFI_STATUS,
  FORCE_LIST, LOG_READ). `scripts/fw-sim-diag.ts` checks it against the firmware host simulator.

## v0.3 (DCS features)

- `src/core/importer.ts`: process objects → tags `OBJ.MEMBER` (hr block from `plc/objects.ts`), `objectAlarms`,
  `mergeObjectAlarms` (keeps engineer edits of generated alarms).
- `src/core/engine.ts`: ISA-18.2 states (`isaState`), suppression by design (`suppressBy`), off-delay,
  out of service, shelving with user/reason, persisted via `onAlarmState`; permission check (`can`) on
  writes/ack/shelve; audit hook (`onAudit`) with old/new values; heartbeat write; sample hook for the historian.
- `src/core/historian.ts`: `DataStore` (Electron main `data:*` IPC, in-memory in the browser), `Historian`
  (deadband + heartbeat recording, day files, query with the value before the window, retention), `Journal`
  (events per day, audit per month), `stats` (time-weighted min/max/avg).
- `src/core/kpi.ts`: alarm KPIs from the event journal.
- `src/renderer/objsym.tsx`, `objfp.tsx`: object symbols and the tabbed object faceplate.
- `src/renderer/station.tsx`: log-in, station settings (users, historian, heartbeat), audit page, KPI page.
- `src/core/simplc.ts` parses the compact map (`mapc`).
- Tests: `tests/v03.test.ts`; end to end against the firmware simulator: `scripts/fw-sim-v3.ts`.

## v0.4: several controllers, navigation, OPC UA, redundant stations

- `core/engine.ts`: one `Link` per controller (connect, poll, heartbeat, writes); the engine keeps the shared value
  table, alarms and events. `Engine.start(connectorFor)` takes a connector per `PlcNode`. Tags carry `plc`; alarms
  of a lost link: `sys-comm:<id>`. `applyRemote` / `onAlarmAction` carry alarm actions between stations.
- `core/importer.ts`: `importController` imports one controller's project (prefix `<id>:`), keeping the others.
- `core/nav.ts`: back/forward history, child displays, alarm-to-display lookup, loop check of the parent chain.
- `core/demo-plant.ts`: two-controller demo with hierarchy, group and pop-up displays.
- `renderer/network.tsx`: controllers section, network page, navigation bar, group display, pop-up window, shift log,
  station services settings. `renderer/services.ts`: starts OPC UA and partner sync next to the runtime.
- `electron/opcua.cjs` (node-opcua server in the main process; values pushed from the renderer, writes sent back
  through the runtime), `electron/sync.cjs` (UDP partner sync with HMAC). Tests: `tests/v04.test.ts`,
  `scripts/opcua-test.cjs`, `scripts/sync-test.cjs`, `scripts/fw-sim-v4.ts` (two firmware simulators).
