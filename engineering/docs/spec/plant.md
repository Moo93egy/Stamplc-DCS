# Remote I/O, peer links and commissioning data (v0.4)

Owned by the IDE. Nothing here needs a new protocol command: everything is expanded at build time into
the existing device configuration (protocol.md 4.9) and generated ST. Reference code: `reference/remoteio.ts`,
`reference/peers.ts`.

## Remote I/O modules (`Project.remoteIo`)
A module is a Modbus RTU (RS485, port in master mode) or Modbus TCP I/O module engineered under the controller.
Catalogue (`RIO_TYPES`): DI8, DI16 (FC 02), DO4, DO8 (FC 15), AI4-420 (FC 04, µA 4000..20000), AI8-010 (FC 04, mV),
AI4-12B (FC 03, 0..4095), RTD4 (FC 04, 0.1 °C), AO4-010 and AO2-420 (FC 16). The first register can be changed per module.

For module `M` the build generates:

| Name | Type | Meaning |
|---|---|---|
| `M_IO` | `ARRAY[0..n-1] OF BOOL` (DI/DO) or `OF INT` (AI/AO) | the channels; one poll entry reads or writes the whole array |
| `M_ST` | `WORD` | poll status (protocol.md 4.9.5) |
| `M_OK` | `BOOL` | signal quality: `(M_ST AND 16#FF) = 0` |
| program `RIO_IN` | first program of the fastest task | quality, input channels → tags / DCS_AI objects |
| program `RIO_OUT` | last program of the fastest task | tags → output channels |

Channel binding: a global tag (BOOL for digital; INT/DINT raw or REAL scaled raw range → EU range), or for AI a
`DCS_AI` object: `RAW_LO/RAW_HI` get the module range, `RAW` the value while good, `BAD_IN := NOT M_OK`.
Inputs on bad quality: digital default go to FALSE, analog default hold the last value (per module `failInputs`).

## Peer links (`Project.peers`), lateral communication
Link `L` to another StamPLC (IPv4, port, unit). Items read a value the peer serves on its Modbus map into a local
tag (FC 1/2/3/4) or write a local tag to a writable coil/holding register of the peer (FC 15/16). Items can be picked
from the peer's .splcproj (`peerOffer`: its tags with a Modbus register and its process object members).
Generated: `L_ST : ARRAY[0..k-1] OF WORD` (status per item), `L_OK : BOOL` (all items good, program `PEERS`, first in
the fastest task). The device talks to at most 4 TCP hosts in total.

## Commissioning data (`Project.loopChecks`)
`{ "<module>:<channel>": { by, at (ISO time), result: "ok" | "fail", note? } }`, module `StamPLC` with the direct
address for on-board I/O (`StamPLC:%IX0.0`), module name and 1-based channel for remote I/O (`RIO1:3`).

## Operator tool (v0.4)
Multi-controller HMI projects: `HmiProject.controllers[]` (id PLC2, PLC3 ...); tags and objects of a further
controller are named `<id>:<name>` and carry `plc`. Each controller has its own Modbus TCP link and communication
alarm `sys-comm:<id>`. The station's OPC UA server publishes `StamPLC/<controller>/<tag>` and
`StamPLC/<controller>/<object>/<member>` (node ids `ns=1;s=<tag name>`). Redundant stations exchange alarm actions
over UDP (default port 5030), signed with HMAC-SHA256 of a shared key.
