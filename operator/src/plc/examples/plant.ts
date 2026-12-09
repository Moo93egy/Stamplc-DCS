// Example (v0.4): the heater unit with remote I/O and a peer link.
//   RIO1: 4 Pt100 inputs on RS485 (unit 2): channel 1 feeds the new DCS_AI object TT102 (return temperature)
//   RIO2: 8 digital inputs over Modbus TCP: channel 1 = high level switch of the buffer tank
//   RIO3: 2 analog outputs 4-20 mA on RS485 (unit 3): channel 1 = heater power (TIC101 output)
//   Peer link TANK: reads the batch counter and board temperature of the tank unit PLC (demo project)
import type { Project } from '../project';
import { assignObjectRegisters } from '../objects';
import { heaterObjectsProject } from './heater';

export function plantExampleProject(): Project {
  const p = heaterObjectsProject();
  const objects = assignObjectRegisters([...(p.objects ?? []), { name: 'TT102', type: 'DCS_AI', area: 'Heater', unit: '°C', comment: 'Heater return temperature (RIO1 channel 1)' }]);
  const pou = p.pous[0];
  return {
    ...p,
    id: '0c9e2f6a-6a1e-4f0e-9d7b-2e3a4b5c6d70',
    name: 'Heater unit with remote I/O',
    description: 'Heater unit (process objects) extended with Modbus remote I/O (Pt100 inputs, digital inputs, 4-20 mA output) and a peer link to the tank unit PLC.',
    objects,
    tags: [
      ...(p.tags ?? []),
      { name: 'LevelSwitchHigh', type: 'BOOL', comment: 'LSH-101 buffer tank high level switch (RIO2 ch 1)' },
      { name: 'HeaterPower', type: 'REAL', comment: 'heater power 0..100 % to the thyristor controller (RIO3 ch 1, 4-20 mA)' },
      { name: 'TankBatches', type: 'DINT', comment: 'batch counter of the tank unit (peer TANK)' },
      { name: 'TankBoardTemp', type: 'REAL', comment: 'board temperature of the tank unit PLC (peer TANK)' },
    ],
    pous: [{ ...pou, st: `${pou.st}\n\n(* v0.4: remote I/O *)\nTT102(LIM_H := 90.0, EN_H := TRUE);\nHeaterPower := TIC101.OUT;\nIF LevelSwitchHigh THEN fillReq := FALSE; END_IF;` }],
    comms: { ...p.comms!, rs485: { ...p.comms!.rs485, mode: 'modbus_rtu_master', baud: 9600 } },
    remoteIo: [
      { name: 'RIO1', type: 'RTD4', via: 'rs485', unit: 2, periodMs: 500, channels: [{ obj: 'TT102', comment: 'TE-102 return line' }, { comment: 'spare' }], comment: 'Pt100 module in the heater panel' },
      { name: 'RIO2', type: 'DI8', via: 'tcp', host: '192.168.1.60', unit: 1, periodMs: 100, channels: [{ tag: 'LevelSwitchHigh', comment: 'LSH-101' }], comment: 'Field box at the buffer tank' },
      { name: 'RIO3', type: 'AO2-420', via: 'rs485', unit: 3, periodMs: 200, channels: [{ tag: 'HeaterPower', euLo: 0, euHi: 100, comment: 'thyristor controller set point' }], comment: 'Analog output module' },
    ],
    peers: [{ name: 'TANK', host: '192.168.4.2', periodMs: 1000, project: 'Demo: tank filling', items: [
      { dir: 'read', local: 'TankBatches', table: 'hr', reg: 0, remote: 'Batches' },
      { dir: 'read', local: 'TankBoardTemp', table: 'ir', reg: 0, remote: 'BoardTemp' },
    ] }],
    loopChecks: {
      'StamPLC:%IX0.0': { by: 'engineer', at: '2026-12-07T09:10:00Z', result: 'ok', note: 'E-stop wired NO, tested' },
      'StamPLC:%QX0.0': { by: 'engineer', at: '2026-12-07T09:14:00Z', result: 'ok' },
      'RIO1:1': { by: 'engineer', at: '2026-12-07T09:30:00Z', result: 'fail', note: 'reads 850 °C: sensor open circuit, check terminal 3' },
    },
  };
}
