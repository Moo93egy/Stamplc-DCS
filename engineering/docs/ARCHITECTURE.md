# Architecture

```
 ┌──────────── Desktop app (Electron + React) ───────────────────────────────┐
 │ Project tree · ST/FBD/LD/SFC editors · I/O panel · watch/force · messages │
 │            │ project (JSON .splcproj)                                     │
 │            ▼                                                              │
 │  src/core/project.ts   FBD, LD, SFC  ──lowered to──▶  Structured Text     │
 │  src/core/parser.ts    ST  ──▶ AST                                        │
 │  src/core/compiler.ts  AST ──▶ SPLC bytecode + data layout + init image   │
 │  src/core/image.ts     .splc program image (header, tasks, code, init)    │
 │  src/core/vm.ts        reference VM = simulator = executable spec         │
 │  src/core/protocol.ts  framed protocol client (+ simulated device)        │
 └────────────┬───────────────────────────────────────────────────────────────┘
              │ USB CDC (Web Serial)  or  TCP 5020 over Wi-Fi
 ┌────────────▼──────────── StamPLC firmware (separate project) ─────────────┐
 │ protocol server · flash storage (program, retain, archive) · scheduler    │
 │ VM (same opcodes) · native TON/CTU/... · I/O: AW9523B, PI4IOE5V6408,      │
 │ LM75B, INA226, RX8130CE                                                   │
 └───────────────────────────────────────────────────────────────────────────┘
```

## Key decisions

- **Bytecode VM instead of generating C.** Some open-source toolchains compile ST to C
  and need a cross-compiler and a reflash per change. A compact VM lets the engineering tool
  download in a second over USB or Wi-Fi, do online changes while running, and keep forcing and
  monitoring generic, which is how DCS engineering tools behave. The cost is speed: a typical
  rung or block is a few microseconds on the ESP32-S3, far below 1 ms task intervals.
- **One compiler, graphical languages lowered to ST.** FBD, LD and SFC are stored as graphical
  models in the project and translated to ST before compilation ("Generated ST" tab), so all
  languages share type checking, code generation and diagnostics.
- **Electron + React + TypeScript.** Runs on Windows, Linux and macOS, SVG editors for the
  graphical languages, Web Serial for USB without native modules, Node `net`/`dgram` for TCP and
  discovery.
- **Reference VM in TypeScript.** The simulator and the conformance vectors use the same VM, so
  the firmware is checked byte-for-byte against it (RAM CRC after every cycle).

## Program model

- Flat 16-bit RAM: `%I` 0x00–0x3F, `%Q` 0x40–0x7F, `%M` 0x80–0xFF, data from 0x100.
- Static allocation: globals (retain first), program instances, FB instances nested inline,
  function frames. No heap, no recursion.
- 64-bit stack cells (int64 / double); loads widen, stores narrow.
- Tasks: up to 8 cyclic tasks, each a list of program instances.

Full details: [`spec/bytecode.md`](spec/bytecode.md), [`spec/protocol.md`](spec/protocol.md).
Conformance vectors: [`spec/vectors`](spec/vectors).

## Engineering data (v0.2)

- `src/core/tags.ts`: the variable list (`Project.tags`). Each tag becomes one line of a generated
  `VAR_GLOBAL` / `VAR_GLOBAL RETAIN` / `VAR_GLOBAL CONSTANT` source named `Tags`; diagnostics in it are
  mapped back to table rows. `Project.globals` stays as free text for declarations a table cannot hold.
  v0.1 projects are migrated on open (`migrateGlobals`). Also holds the StamPLC I/O channel catalogue,
  Modbus register notation, overlap checks and auto-assignment.
- `src/core/xref.ts`: cross reference over the project model (ST tokens, FBD/LD element fields, SFC
  conditions and actions), and `renameGlobal` for rename-everywhere.
- `src/core/devconfig.ts`: communication settings (`Project.comms`) and `buildDeviceConfig`, which turns
  them plus the tags' Modbus registers into the JSON device configuration (download kind 2) with RAM
  addresses from the build's debug info. `buildProject` returns it as `config`.
- Protocol v1.1 adds `DIAG` (0x03) and download/upload kind 2; see `docs/spec/protocol.md` 4.2a and 4.9.

## DCS features (v0.3)

- `src/core/objects.ts`: process object types (`OBJECT_TYPES`: ST source, interface members with access
  r/w/cmd and level op/eng, alarms, faceplate kind), `Project.objects`, register blocks (HR 1000 + 50·n),
  generated declarations and map rows. Spec: `docs/spec/objects.md`. Objects need no firmware support.
- `src/core/devconfig.ts`: compact map `mapc` above 128 entries (adds `min_fw`), `net.ntp`, `failsafe`,
  `modbus_tcp.allow_write`; configuration limit 24 KiB (protocol.md v1.2).
- `src/core/users.ts` + `sha256.ts`: roles, permissions, salted iterated password hashes, audit entries.
  Shared with the operator tool. The IDE keeps users and audit in local storage (`splc.users`, `splc.audit`).
- `src/core/protocol.ts`: v1.2 client: AUTH_CHALLENGE/AUTH_RESPONSE (HMAC-SHA256 over the device nonce
  with key = SHA-256(password)), PASSWORD_SET, download kinds 3 (history record) and 4 (firmware), HELLO caps.
- `src/core/compare.ts`: project vs controller archive comparison (generated ST per POU, LCS line diff).
- `src/core/csv.ts`: CSV import/export of tags and objects.

## Plant engineering (v0.4)

- `src/core/remoteio.ts`: module catalogue, checks, generated globals (`M_IO`, `M_ST`, `M_OK`), poll entries and the
  `RIO_IN` / `RIO_OUT` programs; `loopCheckRows` for the commissioning page and the documentation.
- `src/core/peers.ts`: peer links (lateral communication) as Modbus TCP poll entries with a status word per item;
  `peerOffer` lists what another project serves; program `PEERS` computes `L_OK`.
- `project.ts`: `generateSources` adds the generated globals and programs; `tasksWithRio` puts `PEERS`/`RIO_IN` first
  and `RIO_OUT` last in the fastest task; `buildProject` appends the poll entries to the device configuration.
- `src/core/docgen.ts`: printable HTML document; Electron prints it to PDF (`doc:pdf`, hidden window, `printToPDF`).
- Pages: `panels/PlantViews.tsx` (Remote I/O, Peer links, Commissioning, Documentation).
- Spec: `docs/spec/plant.md`. Tests: `tests/v4.test.ts` (VM-level checks of quality, scaling, fail states).

## Language, typicals and MQTT (v0.5)

- STRING: `types.ts` `StringType` (`STRING[n]`, 1 ≤ n ≤ 254, default 80) laid out as `[cap][len][n chars]`. The
  compiler passes strings by address: `genStrAddr` gives the address of a string expression (variable, literal as a
  read-only data constant, or a per-statement temporary for function results), string functions are SYS 0x40–0x4E,
  comparisons go through `STR_CMP`. `X_TO_STRING` formats REAL with 7 and LREAL with 15 significant digits (`fmtReal`,
  identical in `vm.ts` and the firmware).
- VAR_IN_OUT: stored as a UDINT address (BOOL: `addr*8+bit`, `Loc` mode `indbit`); `refOf` builds it at the call,
  `deref` follows it. Every VAR_IN_OUT must be connected.
- `SOE_LOG(id, value)` is SYS 0x50; the reference VM calls `onEvent`.
- `src/core/typicals.ts`: `expandInstance` substitutes `{PLACEHOLDER}`s; `applyTypicals` materializes all instances
  (generated tags, objects and POUs carry `typical: <instance id>`), keeps hand-set Modbus registers and object
  register blocks, refuses names that clash with hand-made items, and fixes task assignments.
  `outOfDateInstances` drives the build warning. Page: `panels/TypicalsView.tsx`.
- MQTT: `devconfig.ts` `MqttSettings` and the `mqtt` section (items from tags with `mqtt: true`); spec
  `docs/spec/protocol.md` 4.9.8, SOE registers 4.11, HELLO caps bits 7–10.
- Limits: code 252 KiB, data 0xFF00 (firmware 0.5 runs code from flash). `target.ts` checks the image against the
  device's HELLO limits before a download.
- Tests: `tests/v5.test.ts`, `tests/typicals.test.ts`; vectors `strings` and `inout` in `scripts/gen-vectors.ts`.
