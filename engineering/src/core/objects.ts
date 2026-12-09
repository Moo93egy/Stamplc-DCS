// Process object library: DCS-style function blocks (motor, valve, analog input, PID, interlock, totalizer)
// with the metadata the operator tool needs (Modbus block layout, faceplate, alarms).
// The blocks are plain ST, compiled with the project, so no firmware support is needed.
// Spec: spec/objects.md. The operator tool keeps a copy of this file (src/plc/objects.ts).

export type MemberAccess = 'r' | 'w' | 'cmd';
/** Who may write a 'w' member in the operator tool: operator, or engineer/shift lead (tuning, limits). */
export type MemberLevel = 'op' | 'eng';
export interface ObjMember { name: string; type: 'BOOL' | 'INT' | 'DINT' | 'REAL' | 'TIME' | 'WORD'; access: MemberAccess; level?: MemberLevel; text: string; unit?: string }
export interface ObjAlarm { member: string; priority: 1 | 2 | 3 | 4; text: string }
export interface ObjectType {
  name: string;            // FB type name, e.g. DCS_MOTOR
  title: string;           // Motor
  faceplate: 'motor' | 'valve' | 'analog' | 'pid' | 'interlock' | 'totalizer' | 'commwd';
  doc: string;
  members: ObjMember[];    // Modbus block order (holding registers from the object's base)
  alarms: ObjAlarm[];
  /** Typical inputs wired by the program; shown in the object dialog. */
  wiring: string[];
  source: string;          // FUNCTION_BLOCK text
}

const m = (name: string, type: ObjMember['type'], access: MemberAccess, text: string, level?: MemberLevel, unit?: string): ObjMember =>
  ({ name, type, access, text, ...(level ? { level } : {}), ...(unit ? { unit } : {}) });

export const REG_WIDTH: Record<ObjMember['type'], number> = { BOOL: 1, INT: 1, WORD: 1, DINT: 2, REAL: 2, TIME: 2 };

// ------------------------------------------------------------------------------------------ MOTOR
const MOTOR_SRC = `FUNCTION_BLOCK DCS_MOTOR
(* Motor/pump object. AUTO: runs on AUTO_RUN. MAN: operator START/STOP. ILK stops and blocks it,
   PERM must be TRUE to start. Feedback supervision: FAIL when FB_RUN differs from OUT longer than FB_TIME. *)
VAR_INPUT
  FB_RUN : BOOL;            (* running feedback *)
  USE_FB : BOOL := FALSE;   (* supervise feedback *)
  ILK : BOOL;               (* interlock: TRUE stops the motor *)
  PERM : BOOL := TRUE;      (* start permissive *)
  AUTO_RUN : BOOL;          (* run request in AUTO *)
  FB_TIME : TIME := T#5s;
  CMD_START : BOOL; CMD_STOP : BOOL; CMD_AUTO : BOOL; CMD_MAN : BOOL; CMD_RESET : BOOL;
END_VAR
VAR_OUTPUT
  OUT : BOOL; RUN : BOOL; MAN : BOOL; FAIL : BOOL; ILK_ACT : BOOL; PERM_OK : BOOL;
  RUN_HRS : REAL; STARTS : DINT; STATE : INT;  (* 0 stopped, 1 running, 2 failed, 3 interlocked *)
END_VAR
VAR
  tFb : TON; manReq : BOOL; prevOut : BOOL; lastMs : LINT; nowMs : LINT; accMs : LINT;
END_VAR
IF CMD_AUTO THEN MAN := FALSE; END_IF;
IF CMD_MAN AND NOT MAN THEN MAN := TRUE; manReq := OUT; END_IF;
IF CMD_RESET THEN FAIL := FALSE; END_IF;
IF MAN THEN
  IF CMD_START THEN manReq := TRUE; END_IF;
  IF CMD_STOP THEN manReq := FALSE; END_IF;
ELSIF CMD_STOP THEN
  MAN := TRUE; manReq := FALSE;  (* STOP in AUTO switches to MAN, as on a DCS faceplate *)
END_IF;
CMD_START := FALSE; CMD_STOP := FALSE; CMD_AUTO := FALSE; CMD_MAN := FALSE; CMD_RESET := FALSE;
ILK_ACT := ILK;
PERM_OK := PERM;
IF MAN THEN OUT := manReq; ELSE OUT := AUTO_RUN; END_IF;
IF OUT AND NOT prevOut AND NOT PERM THEN OUT := FALSE; manReq := FALSE; END_IF;
IF ILK OR FAIL THEN OUT := FALSE; manReq := FALSE; END_IF;
tFb(IN := USE_FB AND (OUT <> FB_RUN), PT := FB_TIME);
IF tFb.Q THEN FAIL := TRUE; OUT := FALSE; manReq := FALSE; END_IF;
IF USE_FB THEN RUN := FB_RUN; ELSE RUN := OUT; END_IF;
IF OUT AND NOT prevOut THEN STARTS := STARTS + 1; END_IF;
prevOut := OUT;
nowMs := TIME_MS();
IF RUN AND lastMs > 0 THEN accMs := accMs + (nowMs - lastMs); END_IF;
lastMs := nowMs;
IF accMs >= 36000 THEN RUN_HRS := RUN_HRS + LINT_TO_REAL(accMs) / 3600000.0; accMs := 0; END_IF;
IF FAIL THEN STATE := 2; ELSIF ILK THEN STATE := 3; ELSIF RUN THEN STATE := 1; ELSE STATE := 0; END_IF;
END_FUNCTION_BLOCK`;

// ------------------------------------------------------------------------------------------ VALVE
const VALVE_SRC = `FUNCTION_BLOCK DCS_VALVE
(* On/off valve object. OUT = open command. Limit switches ZSO/ZSC supervise travel (FAIL after TRAVEL).
   ILK drives the valve to its safe position SAFE_OPEN. *)
VAR_INPUT
  ZSO : BOOL; ZSC : BOOL;   (* open / closed limit switch *)
  USE_LS : BOOL := FALSE;   (* supervise limit switches *)
  ILK : BOOL;
  SAFE_OPEN : BOOL := FALSE;
  AUTO_OPEN : BOOL;
  TRAVEL : TIME := T#10s;
  CMD_OPEN : BOOL; CMD_CLOSE : BOOL; CMD_AUTO : BOOL; CMD_MAN : BOOL; CMD_RESET : BOOL;
END_VAR
VAR_OUTPUT
  OUT : BOOL; OPENED : BOOL; CLOSED : BOOL; MOVING : BOOL; MAN : BOOL; FAIL : BOOL; ILK_ACT : BOOL;
  CYCLES : DINT; STATE : INT;  (* 0 closed, 1 open, 2 failed, 3 interlocked, 4 moving *)
END_VAR
VAR
  tTravel : TON; manReq : BOOL; prevOut : BOOL;
END_VAR
IF CMD_AUTO THEN MAN := FALSE; END_IF;
IF CMD_MAN AND NOT MAN THEN MAN := TRUE; manReq := OUT; END_IF;
IF CMD_RESET THEN FAIL := FALSE; END_IF;
IF MAN THEN
  IF CMD_OPEN THEN manReq := TRUE; END_IF;
  IF CMD_CLOSE THEN manReq := FALSE; END_IF;
END_IF;
CMD_OPEN := FALSE; CMD_CLOSE := FALSE; CMD_AUTO := FALSE; CMD_MAN := FALSE; CMD_RESET := FALSE;
ILK_ACT := ILK;
IF MAN THEN OUT := manReq; ELSE OUT := AUTO_OPEN; END_IF;
IF ILK THEN OUT := SAFE_OPEN; manReq := SAFE_OPEN; END_IF;
IF USE_LS THEN
  OPENED := ZSO AND NOT ZSC; CLOSED := ZSC AND NOT ZSO;
ELSE
  OPENED := OUT; CLOSED := NOT OUT;
END_IF;
MOVING := (OUT AND NOT OPENED) OR (NOT OUT AND NOT CLOSED);
tTravel(IN := USE_LS AND MOVING, PT := TRAVEL);
IF tTravel.Q THEN FAIL := TRUE; END_IF;
IF OUT AND NOT prevOut THEN CYCLES := CYCLES + 1; END_IF;
prevOut := OUT;
IF FAIL THEN STATE := 2; ELSIF ILK THEN STATE := 3; ELSIF MOVING THEN STATE := 4; ELSIF OPENED THEN STATE := 1; ELSE STATE := 0; END_IF;
END_FUNCTION_BLOCK`;

// ------------------------------------------------------------------------------------------ ANALOG INPUT
const AI_SRC = `FUNCTION_BLOCK DCS_AI
(* Analog input object: scaling RAW_LO..RAW_HI -> EU_LO..EU_HI, first-order filter, limits with hysteresis,
   bad quality (BAD_IN from communication, or raw value more than 5 % outside its range), simulation. *)
VAR_INPUT
  RAW : REAL;
  BAD_IN : BOOL;
  RAW_LO : REAL := 0.0; RAW_HI : REAL := 100.0;
  EU_LO : REAL := 0.0; EU_HI : REAL := 100.0;
  FILT_S : REAL := 0.0;     (* filter time constant, seconds *)
  LIM_HH : REAL := 95.0; LIM_H : REAL := 85.0; LIM_L : REAL := 15.0; LIM_LL : REAL := 5.0;
  EN_HH : BOOL; EN_H : BOOL; EN_L : BOOL; EN_LL : BOOL;
  HYST : REAL := 0.5;
  SIM : BOOL; SIM_VAL : REAL;
END_VAR
VAR_OUTPUT
  PV : REAL; PCT : REAL;
  HH : BOOL; H : BOOL; L : BOOL; LL : BOOL; BAD : BOOL;
END_VAR
VAR
  span : REAL; x : REAL; lastMs : LINT; nowMs : LINT; dt : REAL; init : BOOL;
END_VAR
nowMs := TIME_MS();
IF init THEN dt := LINT_TO_REAL(nowMs - lastMs) / 1000.0; ELSE dt := 0.0; END_IF;
lastMs := nowMs;
span := RAW_HI - RAW_LO;
IF SIM THEN
  BAD := FALSE; x := SIM_VAL;
ELSE
  BAD := BAD_IN OR (span <> 0.0 AND (RAW < RAW_LO - ABS(span) * 0.05 OR RAW > RAW_HI + ABS(span) * 0.05));
  IF span <> 0.0 THEN x := EU_LO + (RAW - RAW_LO) * (EU_HI - EU_LO) / span; ELSE x := RAW; END_IF;
END_IF;
IF NOT BAD THEN
  IF NOT init OR FILT_S <= 0.0 OR SIM THEN PV := x; ELSE PV := PV + (x - PV) * MIN(1.0, dt / FILT_S); END_IF;
  init := TRUE;
END_IF;
IF EU_HI <> EU_LO THEN PCT := (PV - EU_LO) * 100.0 / (EU_HI - EU_LO); END_IF;
HH := EN_HH AND NOT BAD AND (PV >= LIM_HH OR (HH AND PV > LIM_HH - HYST));
H := EN_H AND NOT BAD AND (PV >= LIM_H OR (H AND PV > LIM_H - HYST));
L := EN_L AND NOT BAD AND (PV <= LIM_L OR (L AND PV < LIM_L + HYST));
LL := EN_LL AND NOT BAD AND (PV <= LIM_LL OR (LL AND PV < LIM_LL + HYST));
END_FUNCTION_BLOCK`;

// ------------------------------------------------------------------------------------------ PID
const PID_SRC = `FUNCTION_BLOCK DCS_PID
(* PID controller, ideal form: OUT = KP * (e + 1/TI * integral(e) + TD * de/dt), derivative on PV.
   Reverse acting by default (heating: e = SP - PV); DIRECT = TRUE for e = PV - SP.
   Bumpless AUTO/MAN and tracking, anti-windup by clamping, set point limits, deviation alarm. *)
VAR_INPUT
  PV : REAL;
  SP : REAL;
  MAN : BOOL;
  OUT_MAN : REAL;
  KP : REAL := 1.0; TI : REAL := 10.0; TD : REAL := 0.0;   (* TI, TD in seconds; TI = 0 turns I off *)
  DIRECT : BOOL;
  OUT_LO : REAL := 0.0; OUT_HI : REAL := 100.0;
  SP_LO : REAL := 0.0; SP_HI : REAL := 100.0;
  TRACK : BOOL; TRACK_VAL : REAL;
  DEV_LIM : REAL := 10.0; EN_DEV : BOOL;
  PV_BAD : BOOL;            (* bad PV: holds the output (goes to MAN behaviour) *)
END_VAR
VAR_OUTPUT
  OUT : REAL; ERR : REAL; DEV : BOOL; SAT_HI : BOOL; SAT_LO : BOOL; AUTO_ACT : BOOL;
END_VAR
VAR
  i : REAL; d : REAL; u : REAL; pvPrev : REAL; lastMs : LINT; nowMs : LINT; dt : REAL; init : BOOL;
END_VAR
nowMs := TIME_MS();
IF init THEN dt := LINT_TO_REAL(nowMs - lastMs) / 1000.0; ELSE dt := 0.0; pvPrev := PV; END_IF;
lastMs := nowMs;
IF SP_HI > SP_LO THEN SP := LIMIT(SP_LO, SP, SP_HI); END_IF;
IF DIRECT THEN ERR := PV - SP; ELSE ERR := SP - PV; END_IF;
AUTO_ACT := NOT MAN AND NOT TRACK AND NOT PV_BAD;
IF TRACK THEN
  OUT := TRACK_VAL;
ELSIF MAN THEN
  OUT := OUT_MAN;
ELSIF PV_BAD THEN
  OUT := OUT;
ELSE
  IF TI > 0.0 AND dt > 0.0 THEN i := i + KP * ERR * dt / TI; END_IF;
  IF TD > 0.0 AND dt > 0.0 THEN
    IF DIRECT THEN d := KP * TD * (PV - pvPrev) / dt; ELSE d := -KP * TD * (PV - pvPrev) / dt; END_IF;
  ELSE
    d := 0.0;
  END_IF;
  u := KP * ERR + i + d;
  IF u > OUT_HI THEN i := i - (u - OUT_HI); u := OUT_HI; END_IF;
  IF u < OUT_LO THEN i := i + (OUT_LO - u); u := OUT_LO; END_IF;
  OUT := u;
END_IF;
OUT := LIMIT(OUT_LO, OUT, OUT_HI);
IF NOT AUTO_ACT THEN
  i := OUT - KP * ERR;      (* bumpless return to AUTO *)
  OUT_MAN := OUT;
ELSE
  OUT_MAN := OUT;           (* bumpless switch to MAN *)
END_IF;
SAT_HI := OUT >= OUT_HI; SAT_LO := OUT <= OUT_LO;
DEV := EN_DEV AND AUTO_ACT AND ABS(ERR) > DEV_LIM;
pvPrev := PV;
init := TRUE;
END_FUNCTION_BLOCK`;

// ------------------------------------------------------------------------------------------ INTERLOCK
const ILOCK_SRC = `FUNCTION_BLOCK DCS_ILOCK
(* Interlock with 8 trip conditions (TRUE = trip), bypass per condition (BYP bit 0 = C1 ...),
   first-out indication and latching with operator reset. *)
VAR_INPUT
  C1 : BOOL; C2 : BOOL; C3 : BOOL; C4 : BOOL; C5 : BOOL; C6 : BOOL; C7 : BOOL; C8 : BOOL;
  BYP : WORD;
  LATCH : BOOL := TRUE;
  CMD_RESET : BOOL;
END_VAR
VAR_OUTPUT
  TRIP : BOOL; FIRST_OUT : INT; ACTIVE : WORD; BYP_ACT : BOOL;
END_VAR
VAR
  a : WORD; k : INT;
END_VAR
a := 0;
IF C1 THEN a := a OR 16#01; END_IF; IF C2 THEN a := a OR 16#02; END_IF;
IF C3 THEN a := a OR 16#04; END_IF; IF C4 THEN a := a OR 16#08; END_IF;
IF C5 THEN a := a OR 16#10; END_IF; IF C6 THEN a := a OR 16#20; END_IF;
IF C7 THEN a := a OR 16#40; END_IF; IF C8 THEN a := a OR 16#80; END_IF;
ACTIVE := a AND NOT BYP AND 16#FF;
BYP_ACT := (BYP AND 16#FF) <> 0;
IF ACTIVE <> 0 THEN
  IF NOT TRIP THEN
    FOR k := 1 TO 8 DO
      IF FIRST_OUT = 0 AND (SHR(ACTIVE, k - 1) AND 1) <> 0 THEN FIRST_OUT := k; END_IF;
    END_FOR;
  END_IF;
  TRIP := TRUE;
ELSIF NOT LATCH OR CMD_RESET THEN
  TRIP := FALSE; FIRST_OUT := 0;
END_IF;
CMD_RESET := FALSE;
END_FUNCTION_BLOCK`;

// ------------------------------------------------------------------------------------------ TOTALIZER
const TOTAL_SRC = `FUNCTION_BLOCK DCS_TOTAL
(* Totalizer: integrates FLOW (units per hour) into TOTAL; DONE when TOTAL reaches PRESET (> 0). *)
VAR_INPUT
  FLOW : REAL;
  HOLD : BOOL;
  PRESET : REAL;
  LOW_CUT : REAL := 0.0;    (* flows below this count as zero *)
  CMD_RESET : BOOL;
END_VAR
VAR_OUTPUT
  TOTAL : REAL; DONE : BOOL;
END_VAR
VAR
  lastMs : LINT; nowMs : LINT; dt : REAL;
END_VAR
nowMs := TIME_MS();
IF lastMs > 0 THEN dt := LINT_TO_REAL(nowMs - lastMs) / 3600000.0; ELSE dt := 0.0; END_IF;
lastMs := nowMs;
IF CMD_RESET THEN TOTAL := 0.0; END_IF;
CMD_RESET := FALSE;
IF NOT HOLD AND FLOW > LOW_CUT THEN TOTAL := TOTAL + FLOW * dt; END_IF;
DONE := PRESET > 0.0 AND TOTAL >= PRESET;
END_FUNCTION_BLOCK`;

const COMMWD_SRC = `FUNCTION_BLOCK DCS_COMMWD
(* Operator station watchdog: the operator tool writes a changing counter to HB. OK is FALSE when HB has
   not changed for TMO, so the program can bring the plant to a safe state when no station watches it. *)
VAR_INPUT
  HB : INT;
  TMO : TIME := T#10s;
END_VAR
VAR_OUTPUT
  OK : BOOL; FAIL : BOOL;
END_VAR
VAR
  lastHb : INT; seen : BOOL; changed : BOOL; tWd : TON;
END_VAR
changed := HB <> lastHb;
IF changed THEN lastHb := HB; seen := TRUE; END_IF;
tWd(IN := seen AND NOT changed, PT := TMO);
OK := seen AND NOT tWd.Q;
FAIL := tWd.Q;
END_FUNCTION_BLOCK`;

export const OBJECT_TYPES: ObjectType[] = [
  {
    name: 'DCS_MOTOR', title: 'Motor / pump', faceplate: 'motor', source: MOTOR_SRC,
    doc: 'Motor or pump with AUTO/MAN, start/stop, interlock, permissive, feedback supervision, run hours and start counter.',
    wiring: ['FB_RUN', 'AUTO_RUN', 'ILK', 'PERM', 'OUT'],
    members: [
      m('STATE', 'INT', 'r', 'State (0 stopped, 1 running, 2 failed, 3 interlocked)'),
      m('OUT', 'BOOL', 'r', 'Run command'), m('RUN', 'BOOL', 'r', 'Running'), m('MAN', 'BOOL', 'r', 'Manual mode'),
      m('FAIL', 'BOOL', 'r', 'Feedback failure'), m('ILK_ACT', 'BOOL', 'r', 'Interlock active'), m('PERM_OK', 'BOOL', 'r', 'Start permissive'),
      m('FB_RUN', 'BOOL', 'r', 'Running feedback'), m('AUTO_RUN', 'BOOL', 'r', 'Auto run request'),
      m('RUN_HRS', 'REAL', 'r', 'Running hours', undefined, 'h'), m('STARTS', 'DINT', 'r', 'Starts'),
      m('CMD_START', 'BOOL', 'cmd', 'Start'), m('CMD_STOP', 'BOOL', 'cmd', 'Stop'),
      m('CMD_AUTO', 'BOOL', 'cmd', 'Auto'), m('CMD_MAN', 'BOOL', 'cmd', 'Manual'), m('CMD_RESET', 'BOOL', 'cmd', 'Reset failure'),
      m('USE_FB', 'BOOL', 'w', 'Supervise feedback', 'eng'), m('FB_TIME', 'TIME', 'w', 'Feedback time', 'eng', 'ms'),
    ],
    alarms: [{ member: 'FAIL', priority: 2, text: 'feedback failure' }, { member: 'ILK_ACT', priority: 3, text: 'interlocked' }],
  },
  {
    name: 'DCS_VALVE', title: 'On/off valve', faceplate: 'valve', source: VALVE_SRC,
    doc: 'On/off valve with AUTO/MAN, open/close, interlock to safe position, limit switch and travel time supervision.',
    wiring: ['ZSO', 'ZSC', 'AUTO_OPEN', 'ILK', 'OUT'],
    members: [
      m('STATE', 'INT', 'r', 'State (0 closed, 1 open, 2 failed, 3 interlocked, 4 moving)'),
      m('OUT', 'BOOL', 'r', 'Open command'), m('OPENED', 'BOOL', 'r', 'Open'), m('CLOSED', 'BOOL', 'r', 'Closed'), m('MOVING', 'BOOL', 'r', 'Moving'),
      m('MAN', 'BOOL', 'r', 'Manual mode'), m('FAIL', 'BOOL', 'r', 'Travel failure'), m('ILK_ACT', 'BOOL', 'r', 'Interlock active'),
      m('AUTO_OPEN', 'BOOL', 'r', 'Auto open request'), m('CYCLES', 'DINT', 'r', 'Operations'),
      m('CMD_OPEN', 'BOOL', 'cmd', 'Open'), m('CMD_CLOSE', 'BOOL', 'cmd', 'Close'),
      m('CMD_AUTO', 'BOOL', 'cmd', 'Auto'), m('CMD_MAN', 'BOOL', 'cmd', 'Manual'), m('CMD_RESET', 'BOOL', 'cmd', 'Reset failure'),
      m('USE_LS', 'BOOL', 'w', 'Supervise limit switches', 'eng'), m('TRAVEL', 'TIME', 'w', 'Travel time', 'eng', 'ms'),
    ],
    alarms: [{ member: 'FAIL', priority: 2, text: 'travel failure' }, { member: 'ILK_ACT', priority: 3, text: 'interlocked' }],
  },
  {
    name: 'DCS_AI', title: 'Analog input', faceplate: 'analog', source: AI_SRC,
    doc: 'Analog measurement: scaling, filter, HH/H/L/LL limits with hysteresis, bad quality, simulation.',
    wiring: ['RAW', 'BAD_IN', 'PV'],
    members: [
      m('PV', 'REAL', 'r', 'Value'), m('PCT', 'REAL', 'r', 'Value in % of range', undefined, '%'),
      m('HH', 'BOOL', 'r', 'High high'), m('H', 'BOOL', 'r', 'High'), m('L', 'BOOL', 'r', 'Low'), m('LL', 'BOOL', 'r', 'Low low'), m('BAD', 'BOOL', 'r', 'Bad quality'),
      m('RAW', 'REAL', 'r', 'Raw value'),
      m('EU_LO', 'REAL', 'w', 'Range low', 'eng'), m('EU_HI', 'REAL', 'w', 'Range high', 'eng'),
      m('LIM_HH', 'REAL', 'w', 'Limit high high', 'eng'), m('LIM_H', 'REAL', 'w', 'Limit high', 'eng'),
      m('LIM_L', 'REAL', 'w', 'Limit low', 'eng'), m('LIM_LL', 'REAL', 'w', 'Limit low low', 'eng'),
      m('EN_HH', 'BOOL', 'w', 'High high enabled', 'eng'), m('EN_H', 'BOOL', 'w', 'High enabled', 'eng'),
      m('EN_L', 'BOOL', 'w', 'Low enabled', 'eng'), m('EN_LL', 'BOOL', 'w', 'Low low enabled', 'eng'),
      m('HYST', 'REAL', 'w', 'Hysteresis', 'eng'), m('FILT_S', 'REAL', 'w', 'Filter time', 'eng', 's'),
      m('SIM', 'BOOL', 'w', 'Simulation', 'eng'), m('SIM_VAL', 'REAL', 'w', 'Simulation value', 'eng'),
    ],
    alarms: [
      { member: 'HH', priority: 1, text: 'high high' }, { member: 'H', priority: 3, text: 'high' },
      { member: 'L', priority: 3, text: 'low' }, { member: 'LL', priority: 1, text: 'low low' }, { member: 'BAD', priority: 2, text: 'bad quality' },
    ],
  },
  {
    name: 'DCS_PID', title: 'PID controller', faceplate: 'pid', source: PID_SRC,
    doc: 'PID controller with AUTO/MAN, tracking, anti-windup, set point limits, deviation alarm.',
    wiring: ['PV', 'SP', 'OUT', 'PV_BAD'],
    members: [
      m('PV', 'REAL', 'r', 'Process value'), m('SP', 'REAL', 'w', 'Set point', 'op'), m('OUT', 'REAL', 'r', 'Output', undefined, '%'),
      m('MAN', 'BOOL', 'w', 'Manual mode', 'op'), m('OUT_MAN', 'REAL', 'w', 'Manual output', 'op', '%'),
      m('ERR', 'REAL', 'r', 'Control error'), m('DEV', 'BOOL', 'r', 'Deviation alarm'), m('AUTO_ACT', 'BOOL', 'r', 'In automatic'),
      m('SAT_HI', 'BOOL', 'r', 'Output at high limit'), m('SAT_LO', 'BOOL', 'r', 'Output at low limit'),
      m('KP', 'REAL', 'w', 'Gain', 'eng'), m('TI', 'REAL', 'w', 'Integral time', 'eng', 's'), m('TD', 'REAL', 'w', 'Derivative time', 'eng', 's'),
      m('DIRECT', 'BOOL', 'w', 'Direct acting', 'eng'),
      m('OUT_LO', 'REAL', 'w', 'Output low limit', 'eng'), m('OUT_HI', 'REAL', 'w', 'Output high limit', 'eng'),
      m('SP_LO', 'REAL', 'w', 'Set point low limit', 'eng'), m('SP_HI', 'REAL', 'w', 'Set point high limit', 'eng'),
      m('DEV_LIM', 'REAL', 'w', 'Deviation limit', 'eng'), m('EN_DEV', 'BOOL', 'w', 'Deviation alarm enabled', 'eng'),
    ],
    alarms: [{ member: 'DEV', priority: 3, text: 'control deviation' }],
  },
  {
    name: 'DCS_ILOCK', title: 'Interlock', faceplate: 'interlock', source: ILOCK_SRC,
    doc: 'Interlock with 8 trip conditions, bypass per condition, first-out and latching reset.',
    wiring: ['C1', 'C2', 'C3', 'TRIP'],
    members: [
      m('TRIP', 'BOOL', 'r', 'Tripped'), m('FIRST_OUT', 'INT', 'r', 'First-out condition'), m('ACTIVE', 'WORD', 'r', 'Active conditions'),
      m('BYP_ACT', 'BOOL', 'r', 'Bypass active'), m('BYP', 'WORD', 'w', 'Bypass mask', 'eng'), m('LATCH', 'BOOL', 'w', 'Latching', 'eng'),
      m('CMD_RESET', 'BOOL', 'cmd', 'Reset'),
    ],
    alarms: [{ member: 'TRIP', priority: 1, text: 'interlock trip' }, { member: 'BYP_ACT', priority: 4, text: 'bypass active' }],
  },
  {
    name: 'DCS_TOTAL', title: 'Totalizer', faceplate: 'totalizer', source: TOTAL_SRC,
    doc: 'Totalizer of a flow (units per hour) with preset, hold and low-flow cut-off.',
    wiring: ['FLOW', 'HOLD', 'DONE'],
    members: [
      m('TOTAL', 'REAL', 'r', 'Total'), m('DONE', 'BOOL', 'r', 'Preset reached'), m('FLOW', 'REAL', 'r', 'Flow'),
      m('PRESET', 'REAL', 'w', 'Preset', 'op'), m('HOLD', 'BOOL', 'w', 'Hold', 'op'), m('LOW_CUT', 'REAL', 'w', 'Low flow cut-off', 'eng'),
      m('CMD_RESET', 'BOOL', 'cmd', 'Reset total'),
    ],
    alarms: [],
  },
  {
    name: 'DCS_COMMWD', title: 'Station watchdog', faceplate: 'commwd', source: COMMWD_SRC,
    doc: 'Supervises the operator station: StamPLC Operator writes a heartbeat counter to HB; OK goes FALSE when it stops for TMO.',
    wiring: ['OK'],
    members: [
      m('OK', 'BOOL', 'r', 'Station alive'), m('FAIL', 'BOOL', 'r', 'Station lost'),
      m('HB', 'INT', 'w', 'Heartbeat (written by the station)', 'eng'), m('TMO', 'TIME', 'w', 'Timeout', 'eng', 'ms'),
    ],
    alarms: [{ member: 'FAIL', priority: 2, text: 'operator station heartbeat lost' }],
  },
];

export const objectType = (name: string) => OBJECT_TYPES.find((t) => t.name === name.trim().toUpperCase());
export const blockWidth = (t: ObjectType) => t.members.reduce((s, x) => s + REG_WIDTH[x.type], 0);

/** One process object instance in the project (a global FB instance with an engineered interface). */
export interface ProcessObject {
  name: string;
  type: string;          // DCS_MOTOR ...
  area?: string;         // plant area, groups alarms and displays
  comment?: string;
  unit?: string;         // engineering unit (AI, PID, TOTAL)
  retain?: boolean;
  hr?: number;           // first holding register of the object's block (auto when empty)
  typical?: string;      // generated by this typical instance (v0.5)
}

export const OBJECT_HR_BASE = 1000;
export const OBJECT_HR_STRIDE = 50;

/** Register offset of every member inside the block. */
export function memberOffsets(t: ObjectType): { member: ObjMember; offset: number }[] {
  let o = 0;
  return t.members.map((member) => { const r = { member, offset: o }; o += REG_WIDTH[member.type]; return r; });
}

/** Give objects without a register block the next free block (HR 1000, 1050, ...). */
export function assignObjectRegisters(objs: ProcessObject[]): ProcessObject[] {
  const used = new Set(objs.filter((o) => o.hr !== undefined).map((o) => o.hr!));
  let next = OBJECT_HR_BASE;
  return objs.map((o) => {
    if (o.hr !== undefined) return o;
    while (used.has(next)) next += OBJECT_HR_STRIDE;
    used.add(next);
    return { ...o, hr: next };
  });
}

/** VAR_GLOBAL text for the objects. */
export function objectsToSource(objs: ProcessObject[]): { text: string; lineOfObject: number[] } {
  const lines: string[] = [];
  const lineOf: number[] = new Array(objs.length).fill(0);
  for (const [head, pick] of [['VAR_GLOBAL', (o: ProcessObject) => !o.retain], ['VAR_GLOBAL RETAIN', (o: ProcessObject) => !!o.retain]] as const) {
    const idx = objs.map((o, i) => [o, i] as const).filter(([o]) => pick(o));
    if (!idx.length) continue;
    lines.push(head);
    for (const [o, i] of idx) {
      const cmt = o.comment?.trim() ? ` (* ${o.comment.replace(/\*\)/g, '* )').trim()} *)` : '';
      lines.push(`  ${o.name} : ${o.type.trim().toUpperCase()};${cmt}`);
      lineOf[i] = lines.length;
    }
    lines.push('END_VAR');
  }
  return { text: lines.join('\n'), lineOfObject: lineOf };
}

/** Library sources the project needs: every object type used by objects or referenced in POU text. */
export function librarySources(objs: ProcessObject[], texts: string[]): { name: string; text: string }[] {
  const all = texts.join('\n').toUpperCase();
  return OBJECT_TYPES.filter((t) => objs.some((o) => o.type.trim().toUpperCase() === t.name) || new RegExp(`\\b${t.name}\\b`).test(all))
    .map((t) => ({ name: `Library ${t.name}`, text: t.source }));
}

/** Modbus map entries (as tag-like rows) for the objects' register blocks. */
export function objectMapRows(objs: ProcessObject[]): { name: string; type: string; modbus: string; modbusWrite: boolean }[] {
  const rows: { name: string; type: string; modbus: string; modbusWrite: boolean }[] = [];
  for (const o of objs) {
    const t = objectType(o.type);
    if (!t || o.hr === undefined) continue;
    for (const { member, offset } of memberOffsets(t)) {
      rows.push({ name: `${o.name}.${member.name}`, type: member.type, modbus: `HR ${o.hr + offset}`, modbusWrite: member.access !== 'r' });
    }
  }
  return rows;
}

export function checkObjects(objs: ProcessObject[], tagNames: Set<string>, tagRegs: Map<number, string>): { index: number; message: string; severity: 'error' | 'warning' }[] {
  const out: { index: number; message: string; severity: 'error' | 'warning' }[] = [];
  const seen = new Map<string, number>();
  const regs = new Map<number, string>(tagRegs);
  objs.forEach((o, i) => {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(o.name)) out.push({ index: i, message: `"${o.name}" is not a valid name`, severity: 'error' });
    const n = o.name.toUpperCase();
    if (seen.has(n)) out.push({ index: i, message: `${o.name} is declared twice`, severity: 'error' }); else seen.set(n, i);
    if (tagNames.has(n)) out.push({ index: i, message: `${o.name} is also a tag in the variable list`, severity: 'error' });
    const t = objectType(o.type);
    if (!t) { out.push({ index: i, message: `${o.name}: unknown object type ${o.type}`, severity: 'error' }); return; }
    if (o.hr === undefined) return;
    const w = blockWidth(t);
    if (o.hr < 0 || o.hr + w > 65536) { out.push({ index: i, message: `${o.name}: register block HR ${o.hr} is out of range`, severity: 'error' }); return; }
    for (let k = 0; k < w; k++) {
      const other = regs.get(o.hr + k);
      if (other) { out.push({ index: i, message: `${o.name}: HR ${o.hr + k} overlaps ${other}`, severity: 'error' }); break; }
      regs.set(o.hr + k, o.name);
    }
  });
  return out;
}
