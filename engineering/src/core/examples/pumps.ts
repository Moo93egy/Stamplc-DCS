// Example (v0.5): pump station built from a typical. Three pumps P101..P103 are instances of the
// "Pump" typical (tags, DCS_MOTOR object and control program each). The sequence program starts
// the pumps by level, keeps a STRING status text, logs sequence-of-events entries with SOE_LOG, and
// the level and pump states are published over MQTT. The tank is simulated, so it runs on a bare board.
import type { Project } from '../project';
import { defaultComms, defaultMqtt } from '../devconfig';
import { assignObjectRegisters } from '../objects';
import { applyTypicals, examplePumpTypical } from '../typicals';

export function pumpStationProject(): Project {
  const typ = examplePumpTypical('typ-pump');
  typ.params = typ.params.map((p) => (p.name === 'LEVEL' ? { ...p, default: 'Level' } : p.name === 'AREA' ? { ...p, default: 'PumpStation' } : p));
  const base: Project = {
    format: 'splc-project', version: 1,
    id: '7d3c1e52-91aa-4b8e-a6f1-3c2b0e9d5a10',
    name: 'Pump station (typicals demo)',
    description: 'Three pumps from one typical, level-controlled sequence with a STRING status text, sequence of events and MQTT publishing. The tank is simulated in the PLC.',
    device: { model: 'StamPLC' },
    types: '',
    globals: '',
    tags: [
      { name: 'Level', type: 'REAL', init: '40.0', comment: 'Tank level % (simulated)', modbus: 'IR 0', mqtt: true, mqttDeadband: 1 },
      { name: 'StartLevel', type: 'REAL', init: '70.0', comment: 'Start the next pump above this level', modbus: 'HR 0', modbusWrite: true },
      { name: 'StopLevel', type: 'REAL', init: '30.0', comment: 'Stop all pumps below this level', modbus: 'HR 2', modbusWrite: true },
      { name: 'Inflow', type: 'REAL', init: '2.0', comment: 'Simulated inflow %/s', modbus: 'HR 4', modbusWrite: true },
      { name: 'Running', type: 'INT', comment: 'Pumps running', modbus: 'IR 2', mqtt: true },
      { name: 'StatusText', type: 'STRING[40]', comment: 'Station state as text (shown on the PLC, logged)' },
      { name: 'Alarm', type: 'BOOL', io: '%QX1.0', comment: 'red LED: a pump is tripped' },
    ],
    objects: [{ name: 'WD1', type: 'DCS_COMMWD', area: 'System', comment: 'Operator station watchdog' }],
    pous: [
      {
        id: 'seq', name: 'Sequence', kind: 'PROGRAM', lang: 'ST',
        vars: `VAR
  wasRunning : INT;
  tripped : INT;
  i : INT;
END_VAR`,
        st: `(* level-controlled duty: one more pump above StartLevel, all stop below StopLevel *)
IF Level > StartLevel THEN
  IF NOT P101_AutoRun THEN P101_AutoRun := TRUE;
  ELSIF NOT P102_AutoRun AND Level > StartLevel + 10.0 THEN P102_AutoRun := TRUE;
  ELSIF NOT P103_AutoRun AND Level > StartLevel + 20.0 THEN P103_AutoRun := TRUE;
  END_IF;
ELSIF Level < StopLevel THEN
  P101_AutoRun := FALSE; P102_AutoRun := FALSE; P103_AutoRun := FALSE;
END_IF;

Running := BOOL_TO_INT(P101.RUN) + BOOL_TO_INT(P102.RUN) + BOOL_TO_INT(P103.RUN);
tripped := BOOL_TO_INT(P101_DryRun) + BOOL_TO_INT(P102_DryRun) + BOOL_TO_INT(P103_DryRun);
Alarm := tripped > 0;

(* sequence of events: id 1 = number of pumps running changed *)
IF Running <> wasRunning THEN
  SOE_LOG(1, Running);
  wasRunning := Running;
END_IF;

(* status text *)
IF tripped > 0 THEN
  StatusText := CONCAT('TRIP: ', INT_TO_STRING(tripped), ' pump(s) dry');
ELSIF Running = 0 THEN
  StatusText := 'Idle';
ELSE
  StatusText := CONCAT(INT_TO_STRING(Running), ' running, level ', REAL_TO_STRING(TRUNC(Level)), '%');
END_IF;

(* simulated tank, 100 ms task: each running pump drains 1.5 %/s *)
Level := LIMIT(0.0, Level + (Inflow - 1.5 * INT_TO_REAL(Running)) * 0.1, 100.0);
WD1();
`,
      },
    ],
    tasks: [{ name: 'Main', intervalMs: 100, priority: 0, programs: ['Sequence'] }],
    comms: { ...defaultComms(), mqtt: { ...defaultMqtt(), enabled: true, host: '192.168.1.10', baseTopic: 'plant/pumps' } },
    typicals: [typ],
    typicalInstances: [
      { id: 'ti-p101', typical: typ.id, name: 'P101', values: { RUN_OUT: '%QX0.0', FB_IN: '%IX0.0' } },
      { id: 'ti-p102', typical: typ.id, name: 'P102', values: { RUN_OUT: '%QX0.1', FB_IN: '%IX0.1' } },
      { id: 'ti-p103', typical: typ.id, name: 'P103', values: { RUN_OUT: '%QX0.2', FB_IN: '%IX0.2', MIN_LEVEL: '10.0' } },
    ],
  };
  const r = applyTypicals(base).project;
  return { ...r, objects: assignObjectRegisters(r.objects ?? []) };
}
