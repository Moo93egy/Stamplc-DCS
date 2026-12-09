import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Project, ProjectPou, Lang, PouKind } from '../core/project';
import { buildProject, BuildResult, userBlocks } from '../core/project';
import { demoProject } from '../core/examples/demo';
import { heaterObjectsProject } from '../core/examples/heater';
import { plantExampleProject } from '../core/examples/plant';
import { pumpStationProject } from '../core/examples/pumps';
import { disassemble } from '../core/emitter';
import type { DebugVar } from '../core/compiler';
import { migrateGlobals } from '../core/tags';
import { crossReference } from '../core/xref';
import { StEditor } from './editors/StEditor';
import { FbdEditor } from './editors/FbdEditor';
import { LdEditor } from './editors/LdEditor';
import { SfcEditor } from './editors/SfcEditor';
import { SimTarget, DeviceTarget, Target, TargetStatus, decodeVar, formatValue, parseValue } from './target';
import { host, openProjectFile, saveProjectFile, exportBinary, openSerialLink, openTcpLink, serialSupported, setSerialPortChooser } from './host';
import { IoPanel } from './panels/IoPanel';
import { TagTable } from './panels/TagTable';
import { XrefView } from './panels/XrefView';
import { HardwareView } from './panels/HardwareView';
import { CommsView } from './panels/CommsView';
import { DiagView } from './panels/DiagView';
import { ObjectsView } from './panels/ObjectsView';
import { TypicalsView } from './panels/TypicalsView';
import { CommissioningView, DocumentationView, PeersView, RemoteIoView } from './panels/PlantViews';
import { CompareView, HistoryView } from './panels/Lifecycle';
import { AboutDialog } from './About';
import { AuditView, LoginDialog, Modal, useAsk, useSecurity, UsersDialog } from './security';
import { ROLE_LABEL } from '../core/users';
import { CAP } from '../core/protocol';
import { pickBinaryFile } from './host';
import type { PanelCtx, SpecialTab } from './panels/ctx';

type Tab = { kind: 'pou'; id: string } | { kind: SpecialTab };
const tabKey = (t: Tab) => (t.kind === 'pou' ? `pou:${t.id}` : t.kind);
const uuid = () => (crypto.randomUUID ? crypto.randomUUID() : 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => ((Math.random() * 16) | 0 & (c === 'x' ? 15 : 3 | 8)).toString(16)));
const LANG_LABEL: Record<Lang, string> = { ST: 'Structured Text', FBD: 'Function Block Diagram', LD: 'Ladder Diagram', SFC: 'Sequential Function Chart' };
const TAB_LABEL: Record<SpecialTab, string> = { tags: 'Variable list', xref: 'Cross references', types: 'Data types', tasks: 'Task list', hardware: 'Hardware', comms: 'Communication', diag: 'Diagnostics', objects: 'Process objects', compare: 'Compare with PLC', history: 'Download history', audit: 'Audit trail', remoteio: 'Remote I/O', peers: 'Peer links', commissioning: 'Commissioning', docs: 'Documentation', typicals: 'Typicals' };

function emptyProject(): Project {
  return {
    format: 'splc-project', version: 1, id: uuid(), name: 'New project', device: { model: 'StamPLC' }, types: '', globals: '',
    tags: [{ name: 'DI1', type: 'BOOL', io: '%IX0.0', comment: 'DI1, opto-isolated 5–36 V DC' }, { name: 'Relay1', type: 'BOOL', io: '%QX0.0', comment: 'Relay 1' }],
    pous: [{ id: uuid(), name: 'Main', kind: 'PROGRAM', lang: 'ST', vars: 'VAR\nEND_VAR', st: 'Relay1 := DI1;' }],
    tasks: [{ name: 'Cyclic', intervalMs: 10, priority: 0, programs: ['Main'] }],
  };
}

/** Projects saved by v0.1 keep globals as text; lift simple declarations into the variable list. */
export function normalizeProject(p: Project): Project {
  if (p.tags) return p;
  const { tags, rest } = migrateGlobals(p.globals ?? '');
  return { ...p, tags, globals: rest };
}

function loadInitial(): Project {
  try { const s = localStorage.getItem('splc.autosave'); if (s) return normalizeProject(JSON.parse(s)); } catch { /* ignore */ }
  return demoProject();
}

interface Msg { level: 'error' | 'warning' | 'info'; text: string; pou?: string; line?: number }
type MenuItem = { label: string; key?: string; fn?: () => void; disabled?: boolean } | 'sep';

export function App() {
  const sec = useSecurity();
  const secRef = useRef(sec);
  secRef.current = sec;
  const { ask, node: askNode } = useAsk();
  const [dlg, setDlg] = useState<null | 'login' | 'users' | 'confirmDl'>(null);
  const [dlConfirm, setDlConfirm] = useState<{ text: string; resolve: (ok: boolean) => void } | null>(null);
  const confirmBox = (text: string) => new Promise<boolean>((resolve) => setDlConfirm({ text, resolve }));
  const [project, setProject] = useState<Project>(loadInitial);
  const [filePath, setFilePath] = useState<string | null>(null);
  const [dirty, setDirty] = useState(false);
  const [tabs, setTabs] = useState<Tab[]>(() => [{ kind: 'hardware' }, { kind: 'tags' }]);
  const [active, setActive] = useState<string>('tags');
  const [build, setBuild] = useState<BuildResult | null>(null);
  const [msgs, setMsgs] = useState<Msg[]>([{ level: 'info', text: 'Ready. Build (F7), then run it in the simulator or download it to a StamPLC.' }]);
  const [bottom, setBottom] = useState<'messages' | 'st' | 'asm'>('messages');
  const [target, setTarget] = useState<Target | null>(null);
  const [status, setStatus] = useState<TargetStatus | null>(null);
  const [ram, setRam] = useState<Uint8Array | null>(null);
  const [monitor, setMonitor] = useState(true);
  const [watch, setWatch] = useState<string[]>(() => { try { return JSON.parse(localStorage.getItem('splc.watch') ?? '[]'); } catch { return []; } });
  const [forced, setForced] = useState<Set<number>>(new Set());
  const [tcpAddr, setTcpAddr] = useState(project.device.connection?.kind === 'tcp' ? project.device.connection.address : '192.168.4.1');
  const [busy, setBusy] = useState<string | null>(null);
  const [ports, setPorts] = useState<{ list: { portId: string; displayName?: string; portName: string }[]; resolve: (id: string) => void } | null>(null);
  const [newPou, setNewPou] = useState<PouKind | null>(null);
  const [showVars, setShowVars] = useState(true);
  const [showRight, setShowRight] = useState(true);
  const [menu, setMenu] = useState<string | null>(null);
  const [about, setAbout] = useState(false);
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [xrefSel, setXrefSel] = useState<string | null>(null);
  const [goto, setGoto] = useState<{ pou: string; line: number; seq: number } | null>(null);
  const [, setTick] = useState(0);
  const lastBuildProject = useRef<string>('');

  const log = useCallback((level: Msg['level'], text: string, extra: Partial<Msg> = {}) => setMsgs((m) => [...m.slice(-300), { level, text, ...extra }]), []);

  // ---------------- project editing
  const update = useCallback((fn: (p: Project) => Project) => { setProject((p) => fn(p)); setDirty(true); }, []);
  const patchPou = (id: string, patch: Partial<ProjectPou>) => update((p) => ({ ...p, pous: p.pous.map((x) => (x.id === id ? { ...x, ...patch } : x)) }));
  useEffect(() => { const t = setTimeout(() => localStorage.setItem('splc.autosave', JSON.stringify(project)), 500); return () => clearTimeout(t); }, [project]);
  useEffect(() => { localStorage.setItem('splc.watch', JSON.stringify(watch)); }, [watch]);
  useEffect(() => { setSerialPortChooser((list) => new Promise((resolve) => setPorts({ list, resolve }))); }, []);

  const openTab = (t: Tab) => { const k = tabKey(t); setTabs((ts) => (ts.some((x) => tabKey(x) === k) ? ts : [...ts, t])); setActive(k); };
  const closeTab = (k: string) => { setTabs((ts) => { const n = ts.filter((x) => tabKey(x) !== k); if (active === k) setActive(n.length ? tabKey(n[n.length - 1]) : ''); return n; }); };
  const resetTabs = () => { setTabs([{ kind: 'hardware' }, { kind: 'tags' }]); setActive('tags'); };
  const loadProject = (p: Project, path: string | null, isDirty: boolean) => { setProject(normalizeProject(p)); setFilePath(path); setDirty(isDirty); resetTabs(); setBuild(null); };

  // ---------------- build
  const doBuild = useCallback((quiet = false): BuildResult => {
    const r = buildProject(project);
    setBuild(r);
    lastBuildProject.current = JSON.stringify(project);
    const out: Msg[] = [];
    for (const d of r.diagnostics) {
      const src = r.sources.find((s) => s.name === d.file);
      if (d.file === 'Tags') {
        const row = r.tagOfLine?.[d.line - 1];
        out.push({ level: d.severity, text: `Variable list${row !== undefined ? ` (row ${row + 1}, ${project.tags?.[row]?.name})` : ''}: ${d.message}`, pou: 'Tags' });
        continue;
      }
      out.push({ level: d.severity, text: `${d.file}${d.line ? ` (line ${d.line - (src?.bodyLine ? src.bodyLine - 1 : 0)})` : ''}: ${d.message}`, pou: d.file, line: d.line });
    }
    if (r.ok) out.push({ level: 'info', text: `Build OK: code ${r.stats!.codeSize} B, data ${r.stats!.dataSize} B, retain ${r.stats!.retainSize} B, ${project.tasks.length} task(s), ${project.tags?.length ?? 0} tags, configuration ${r.config?.length ?? 0} B.` });
    if (!quiet || !r.ok) { setMsgs((m) => [...m.slice(-300), ...out]); setBottom('messages'); }
    return r;
  }, [project]);

  const ensureBuilt = () => {
    if (build?.ok && lastBuildProject.current === JSON.stringify(project)) return build;
    const r = doBuild();
    return r.ok ? r : null;
  };

  // ---------------- targets
  const attach = async (t: Target) => {
    if (target) await target.dispose().catch(() => undefined);
    // permission check and audit trail around every change made online
    const guard = <A extends unknown[]>(fn: (...a: A) => Promise<void>, perm: 'force' | 'download', action: string, describe: (...a: A) => { target?: string; newValue?: string }) =>
      async (...a: A) => {
        if (!secRef.current.can(perm)) throw new Error(`your role (${ROLE_LABEL[secRef.current.role]}) may not ${action}`);
        await fn(...a);
        if (t.kind === 'device') secRef.current.audit({ action, ...describe(...a) });
      };
    t.write = guard(t.write.bind(t), 'force', 'write', (v, val) => ({ target: v.path, newValue: String(val) }));
    t.force = guard(t.force.bind(t), 'force', 'force', (v, val) => ({ target: v.path, newValue: String(val) }));
    t.unforce = guard(t.unforce.bind(t), 'force', 'unforce', (v) => ({ target: v ? v.path : 'all forces' }));
    t.start = guard(t.start.bind(t), 'download', 'start', (cold) => ({ newValue: cold ? 'cold' : 'warm' }));
    t.stop = guard(t.stop.bind(t), 'download', 'stop', () => ({}));
    t.resetFault = guard(t.resetFault.bind(t), 'download', 'reset fault', () => ({}));
    setTarget(t);
    setStatus(await t.status().catch(() => null));
  };

  const startSim = async () => {
    const r = ensureBuilt();
    if (!r) return;
    const sim = target?.kind === 'sim' ? target : new SimTarget();
    if (target !== sim) await attach(sim);
    const msg = await sim.download(r.image!, { online: false, config: r.config });
    log('info', `Simulator: ${msg}`);
  };

  const connectUsb = async () => {
    try {
      setBusy('Connecting over USB…');
      const link = await openSerialLink();
      const dev = new DeviceTarget(link);
      const info = await dev.connect();
      await attach(dev);
      log('info', `Connected to ${info.deviceName} (firmware ${info.fwVersion}, protocol ${info.protoVer}) over ${link.name}.`);
      await afterConnect(dev);
    } catch (e) { log('error', `USB connection failed: ${(e as Error).message ?? e}`); }
    finally { setBusy(null); }
  };
  const connectTcp = async (addr = tcpAddr) => {
    try {
      setBusy(`Connecting to ${addr}…`);
      const link = await openTcpLink(addr);
      const dev = new DeviceTarget(link);
      const info = await dev.connect();
      await attach(dev);
      update((p) => ({ ...p, device: { ...p.device, connection: { kind: 'tcp', address: addr } } }));
      log('info', `Connected to ${info.deviceName} (firmware ${info.fwVersion}) at ${addr}.`);
      await afterConnect(dev);
    } catch (e) { log('error', `Wi-Fi connection failed: ${(e as Error).message ?? e}`); }
    finally { setBusy(null); }
  };
  /** Log in to a password-protected controller and check that its firmware can take this project. */
  const afterConnect = async (dev: DeviceTarget) => {
    const info = dev.info!;
    if (info.caps & CAP.AUTH) {
      setBusy(null);
      try {
        const r = await dev.client.authenticate(() => ask('Controller password', `${info.deviceName} is password protected. Enter the download password (Cancel = monitoring only):`, { password: true, ok: 'Log in' }));
        if (r === 'ok') { log('info', 'Logged in to the controller.'); sec.audit({ action: 'controller login', target: info.deviceName }); }
        if (r === 'cancelled') log('warning', 'Monitoring only: downloads, writes and forces need the controller password.');
      } catch (e) { log('error', `Controller login failed: ${(e as Error).message}. Monitoring only.`); sec.audit({ action: 'controller login failed', target: info.deviceName }); }
    }
    const major = info.fwVersion.split('.').map((x) => parseInt(x) || 0);
    const fw = major[0] * 10000 + (major[1] ?? 0) * 100 + (major[2] ?? 0);
    const r = build ?? null;
    if (r?.configDoc && (r.configDoc as Record<string, unknown>).mqtt && !(info.caps & CAP.MQTT)) log('warning', `MQTT is set up, but firmware ${info.fwVersion} has no MQTT publisher. Update the firmware to 0.5.`);
    if (r?.vars?.some((v) => v.type === 'STRING') && !(info.caps & CAP.STRING)) log('warning', `The program uses STRING; firmware ${info.fwVersion} cannot run string functions and will fault. Update the firmware to 0.5.`);
    if (r?.configDoc && (r.configDoc as Record<string, unknown>).mapc && !(info.caps & CAP.MAPC)) log('warning', `This project maps more than 128 Modbus values (process objects); firmware ${info.fwVersion} takes 128. Update the firmware to 0.3 (Online > Update firmware).`);
    if (fw < 300 && ((project.objects?.length ?? 0) > 0 || project.comms?.ntp || project.comms?.failsafe || project.comms?.allowWrite?.length)) log('warning', `Firmware ${info.fwVersion}: SNTP, fail-safe outputs, write allow list and download history need firmware 0.3.`);
  };

  const discover = async () => {
    if (!host) { log('warning', 'Device discovery needs the desktop app.'); return; }
    setBusy('Searching the network…');
    const found = await host.discover();
    setBusy(null);
    if (!found.length) log('warning', 'No StamPLC answered on the local network (UDP 5021).');
    for (const f of found) log('info', `Found ${f.name} (fw ${f.fw}) at ${f.address}.`);
    if (found[0]) setTcpAddr(found[0].address);
  };
  const disconnect = async () => { if (target) await target.dispose().catch(() => undefined); setTarget(null); setStatus(null); setRam(null); log('info', 'Disconnected.'); };

  const download = async (online: boolean) => {
    if (!target) { log('warning', 'Connect to a device or start the simulator first.'); return; }
    if (!sec.can('download')) { log('error', `Your role (${ROLE_LABEL[sec.role]}) may not download. Log in as an engineer.`); return; }
    const r = ensureBuilt();
    if (!r) return;
    const dv = new DataView(r.image!.buffer, r.image!.byteOffset);
    const newBuild = dv.getUint32(32, true), newLayout = dv.getUint32(36, true);
    if (target instanceof DeviceTarget) {
      // online change preview: what happens to the running plant
      const st = await target.status().catch(() => null);
      const running = st?.state === 'RUNNING';
      const lines: string[] = [];
      if (online) {
        if (st?.layoutHash === newLayout) lines.push('Data layout unchanged: the code is replaced at a cycle boundary and every variable keeps its value. Outputs stay as they are.');
        else lines.push('The data layout changed (variables added, removed or retyped): the controller makes a COLD START. All non-retain values go back to their initial values' + (running ? ' and outputs may switch.' : '.'));
      } else lines.push(`Download stops the controller${running ? ' (it is RUNNING now: all outputs go to their fail-safe state)' : ''}, loads the program and cold starts it.`);
      if (st?.buildHash === newBuild) lines.push('The controller already runs this exact build.');
      if (forced.size) lines.push(`${forced.size} forced byte(s) stay forced.`);
      if (!(await confirmBox(lines.join('\n\n')))) return;
    }
    const comment = target instanceof DeviceTarget ? await ask(online ? 'Online change' : 'Download', 'Comment for the download history (optional):', { ok: online ? 'Online change' : 'Download' }) : '';
    if (comment === null) return;
    try {
      setBusy(online ? 'Online change…' : 'Downloading…');
      if (target instanceof DeviceTarget) target.expectedBuild = newBuild;
      const archive = new TextEncoder().encode(JSON.stringify(project));
      const msg = await target.download(r.image!, { online, archive, config: r.config, progress: (p) => setBusy(`Downloading… ${Math.round(p * 100)}%`) });
      log('info', msg);
      if (target instanceof DeviceTarget) {
        sec.audit({ action: online ? 'online change' : 'download', target: target.info?.deviceName, newValue: newBuild.toString(16).toUpperCase().padStart(8, '0'), detail: comment || undefined });
        if ((target.info?.caps ?? 0) & CAP.HISTORY) {
          const prev = await target.client.history().catch(() => []);
          const version = (prev.length ? Math.max(...prev.map((h) => h.version || 0)) : 0) + 1;
          await target.client.addHistory({ version, time: new Date().toISOString(), user: sec.who, comment: comment || undefined, build_hash: newBuild, project: project.name, mode: online ? 'online' : 'cold' })
            .then(() => log('info', `Recorded as version ${version} in the controller's download history.`))
            .catch((e) => log('warning', `Download history not updated: ${(e as Error).message}`));
        }
      }
    } catch (e) { log('error', `Download failed: ${(e as Error).message}`); }
    finally { setBusy(null); }
  };

  const updateFirmware = async () => {
    if (!(target instanceof DeviceTarget)) return;
    if (!sec.can('download')) { log('error', 'Only engineers may update the firmware.'); return; }
    if (!((target.info?.caps ?? 0) & CAP.OTA)) { log('error', `Firmware ${target.info?.fwVersion} cannot be updated over the link; flash 0.3 once over USB with esptool (see the firmware README).`); return; }
    const f = await pickBinaryFile('.bin');
    if (!f) return;
    if (f.data[0] !== 0xe9) { log('error', `${f.name} is not an ESP32 application image (use stamplc-runtime-x.y.z-app.bin, not the -full.bin).`); return; }
    if (!(await confirmBox(`Write ${f.name} (${Math.round(f.data.length / 1024)} KB) into the controller's spare firmware slot and restart it?\n\nThe PLC stops during the restart (outputs to their fail-safe state). The program, settings and Wi-Fi are kept. If the new firmware does not start, the controller keeps the old one.`))) return;
    try {
      setBusy('Updating firmware…');
      await target.client.updateFirmware(f.data, true, (d, t) => setBusy(`Updating firmware… ${Math.round((d / t) * 100)}%`));
      sec.audit({ action: 'firmware update', target: target.info?.deviceName, oldValue: target.info?.fwVersion, newValue: f.name });
      log('info', 'Firmware written; the controller restarts now. Connect again in about 10 seconds.');
      await disconnect();
    } catch (e) { log('error', `Firmware update failed: ${(e as Error).message}`); }
    finally { setBusy(null); }
  };

  const devicePassword = async () => {
    if (!(target instanceof DeviceTarget)) return;
    if (!sec.can('admin')) { log('error', 'Only administrators may change the controller password.'); return; }
    if (!((target.info?.caps ?? 0) & CAP.AUTH)) { log('error', `Firmware ${target.info?.fwVersion} has no download password; update to 0.3.`); return; }
    const pw = await ask('Controller password', 'New download password for this controller (leave empty to remove it). USB always works without it; a factory reset on the device screen removes it.', { password: true, ok: 'Next' });
    if (pw === null) return;
    if (pw) {
      const again = await ask('Controller password', 'Repeat the new password:', { password: true, ok: 'Set password' });
      if (again !== pw) { log('error', 'The passwords do not match; nothing changed.'); return; }
    }
    try {
      await target.client.setPassword(pw || null);
      sec.audit({ action: pw ? 'controller password set' : 'controller password removed', target: target.info?.deviceName });
      log('info', pw ? 'Controller password set. Network connections now need it for downloads, writes and forces.' : 'Controller password removed.');
    } catch (e) { log('error', `Setting the password failed: ${(e as Error).message}`); }
  };

  const uploadFromDevice = async () => {
    if (!(target instanceof DeviceTarget)) return;
    try {
      setBusy('Reading project from the device…');
      const data = await target.client.upload(1);
      if (!data) { log('warning', 'The device holds no project archive.'); return; }
      const p = JSON.parse(new TextDecoder().decode(data)) as Project;
      loadProject(p, null, true);
      log('info', `Loaded project "${p.name}" from the device.`);
    } catch (e) { log('error', `Upload failed: ${(e as Error).message}`); }
    finally { setBusy(null); }
  };

  const runCmd = async (fn: () => Promise<void>, what: string) => { try { await fn(); log('info', what); } catch (e) { log('error', `${what} failed: ${(e as Error).message}`); } };

  // ---------------- monitoring loop
  const vars = build?.vars ?? [];
  const varByPath = useMemo(() => new Map(vars.map((v) => [v.path, v])), [vars]);
  const activeTab = tabs.find((t) => tabKey(t) === active);
  const activePou = activeTab?.kind === 'pou' ? project.pous.find((p) => p.id === activeTab.id) : undefined;
  const monitoredVars = useMemo(() => {
    const out: DebugVar[] = [];
    for (const w of watch) { const v = varByPath.get(w.toUpperCase()); if (v) out.push(v); }
    if (activePou) { const pre = activePou.name.toUpperCase() + '.'; for (const v of vars) if (v.path.startsWith(pre)) out.push(v); }
    for (const v of vars) if (!v.path.includes('.')) out.push(v);
    return out.slice(0, 800);
  }, [watch, varByPath, activePou, vars]);

  useEffect(() => {
    if (!target) return;
    let stop = false;
    const loop = async () => {
      while (!stop) {
        try {
          const st = await target.status();
          if (stop) break;
          setStatus(st);
          if (monitor) {
            const snap = await target.snapshot(monitoredVars);
            setRam(snap.slice());
            setForced(await target.forcedAddrs());
          }
        } catch (e) {
          if (!stop) { log('error', `Lost connection: ${(e as Error).message}`); setTarget(null); setStatus(null); }
          break;
        }
        await new Promise((r) => setTimeout(r, target.kind === 'sim' ? 120 : 300));
      }
    };
    loop();
    return () => { stop = true; };
  }, [target, monitor, monitoredVars, log]);

  const liveFor = useCallback((pouName?: string) => {
    if (!ram || !monitor || !target) return undefined;
    return (name: string) => {
      const n = name.trim().toUpperCase();
      const v = (pouName && varByPath.get(`${pouName.toUpperCase()}.${n}`)) || varByPath.get(n);
      return v ? formatValue(v.type, decodeVar(ram, v)) : undefined;
    };
  }, [ram, monitor, target, varByPath]);

  // ---------------- files
  const save = async (as = false) => {
    const p = await saveProjectFile(as ? null : filePath, JSON.stringify(project, null, 1), `${project.name.replace(/[^A-Za-z0-9_-]+/g, '_')}.splcproj`);
    if (p) { setFilePath(p); setDirty(false); log('info', `Saved ${p}`); } else if (!host) { setDirty(false); log('info', 'Project downloaded as a file.'); }
  };
  const open = async () => {
    const f = await openProjectFile();
    if (!f) return;
    try {
      const p = JSON.parse(f.text) as Project;
      if (p.format !== 'splc-project') throw new Error('not a StamPLC project file');
      loadProject(p, f.path, false);
      log('info', `Opened ${f.path ?? p.name}`);
    } catch (e) { log('error', `Cannot open file: ${(e as Error).message}`); }
  };
  const newProject = () => { if (!dirty || confirm('Discard unsaved changes?')) loadProject(emptyProject(), null, false); };
  const loadDemo = () => { if (!dirty || confirm('Replace the project with the demo?')) loadProject(demoProject(), null, true); };
  const loadPlant = () => { if (!dirty || confirm('Replace the project with the remote I/O example?')) loadProject(plantExampleProject(), null, true); };
  const loadPumps = () => { if (!dirty || confirm('Replace the project with the typicals example?')) loadProject(pumpStationProject(), null, true); };
  const loadHeater = () => { if (!dirty || confirm('Replace the project with the process objects example?')) loadProject(heaterObjectsProject(), null, true); };
  const exportSplc = () => { const r = ensureBuilt(); if (r) exportBinary(r.image!, `${project.name.replace(/\W+/g, '_')}.splc`, 'splc'); };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'F7') { e.preventDefault(); doBuild(); }
      if ((e.ctrlKey || e.metaKey) && e.key === 's') { e.preventDefault(); save(); }
      if (e.key === 'Escape') setMenu(null);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  // ---------------- diagnostics per POU
  const diagLines = (pou: ProjectPou, part: 'vars' | 'body') => {
    if (!build) return [];
    const src = build.sources.find((s) => s.pouId === pou.id);
    return build.diagnostics.filter((d) => d.file === pou.name && d.line).map((d) => {
      if (!src?.bodyLine) return -1;
      return part === 'body' ? d.line - src.bodyLine + 1 : d.line - 1;
    }).filter((l) => l > 0);
  };
  const completions = useMemo(() => [...new Set([...vars.map((v) => v.path.split('.').pop()!.replace(/\[.*$/, '')), ...(project.tags ?? []).map((t) => t.name)])], [vars, project.tags]);
  const user = useMemo(() => userBlocks(project), [project]);
  const xref = useMemo(() => crossReference(project, (project.tags ?? []).map((t) => t.name)), [project]);

  const ctx: PanelCtx = {
    project, update, build, xref, ram: monitor ? ram : null, target, status, forced, varByPath, log: (l, t) => log(l, t),
    openXref: (k) => { setXrefSel(k); openTab({ kind: 'xref' }); },
    openPou: (id, line) => { openTab({ kind: 'pou', id }); if (line) setGoto({ pou: id, line, seq: Date.now() }); },
    openTab: (t) => openTab({ kind: t }),
  };

  // ---------------- render helpers
  const renderEditor = () => {
    if (!activeTab) return <div className="empty">Open an item from the project tree.</div>;
    switch (activeTab.kind) {
      case 'tags': return <TagTable {...ctx} />;
      case 'objects': return <ObjectsView {...ctx} />;
      case 'typicals': return <TypicalsView {...ctx} />;
      case 'compare': return <CompareView {...ctx} loadProject={(p) => { loadProject(p, null, true); log('info', `Loaded "${p.name}" from the PLC.`); }} />;
      case 'history': return <HistoryView {...ctx} />;
      case 'audit': return <AuditView sec={sec} />;
      case 'xref': return <XrefView {...ctx} selected={xrefSel} setSelected={setXrefSel} />;
      case 'hardware': return <HardwareView {...ctx} />;
      case 'comms': return <CommsView {...ctx} />;
      case 'remoteio': return <RemoteIoView {...ctx} />;
      case 'peers': return <PeersView {...ctx} />;
      case 'commissioning': return <CommissioningView {...ctx} user={sec.user?.name ?? 'engineer'} />;
      case 'docs': return <DocumentationView {...ctx} user={sec.user?.fullName || sec.user?.name || ''} />;
      case 'diag': return <DiagView {...ctx} />;
      case 'tasks': return <TasksEditor project={project} update={update} status={status} />;
      case 'types': return (
        <div className="editor-pane"><div className="pane-title">Data types <small>TYPE … END_TYPE: STRUCT, enumerations, aliases</small></div>
          <StEditor value={project.types} onChange={(v) => update((p) => ({ ...p, types: v }))} errorLines={build?.diagnostics.filter((d) => d.file === 'Types').map((d) => d.line)} /></div>
      );
    }
    const pou = project.pous.find((p) => p.id === activeTab.id);
    if (!pou) return <div className="empty">This POU was deleted.</div>;
    const live = pou.kind === 'PROGRAM' ? liveFor(pou.name) : undefined;
    const g = goto?.pou === pou.id ? { line: goto.line, seq: goto.seq } : undefined;
    return (
      <div className="editor-pane pou">
        <div className="pane-title">
          <span className={`lang-badge ${pou.lang}`}>{pou.lang}</span> {pou.kind.replace('_', ' ')} <b>{pou.name}</b>
          {pou.kind === 'FUNCTION' && <> : <input className="rettype" value={pou.returnType ?? 'BOOL'} onChange={(e) => patchPou(pou.id, { returnType: e.target.value })} /></>}
          <small>{LANG_LABEL[pou.lang]}{live ? ' · live values on' : ''}{pou.kind === 'PROGRAM' ? ` · task ${project.tasks.find((t) => t.programs.includes(pou.name))?.name ?? '(none)'}` : ''}</small>
          <button className="tiny right-btn" onClick={() => setShowVars(!showVars)}>{showVars ? '◂ Hide declarations' : '▸ Show declarations'}</button>
        </div>
        <div className={`pou-split ${showVars ? '' : 'novars'}`}>
          <div className="vars-pane" style={showVars ? undefined : { display: 'none' }}>
            <div className="sub-title">Declarations</div>
            <StEditor value={pou.vars} onChange={(v) => patchPou(pou.id, { vars: v })} errorLines={diagLines(pou, 'vars')} completions={completions} minHeight={60} />
            {live && <VarValues pou={pou} vars={vars} ram={ram!} />}
          </div>
          <div className="body-pane">
            {pou.lang === 'ST' && <StEditor value={pou.st ?? ''} onChange={(v) => patchPou(pou.id, { st: v })} errorLines={diagLines(pou, 'body')} completions={completions} goto={g} />}
            {pou.lang === 'FBD' && <FbdEditor body={pou.fbd ?? { blocks: [], wires: [] }} onChange={(b) => patchPou(pou.id, { fbd: b })} user={user} live={live} errorElement={elementError(build, pou)} />}
            {pou.lang === 'LD' && <LdEditor body={pou.ld ?? { rungs: [] }} onChange={(b) => patchPou(pou.id, { ld: b })} user={user} live={live} />}
            {pou.lang === 'SFC' && <SfcEditor body={pou.sfc ?? { steps: [], transitions: [], actions: [] }} onChange={(b) => patchPou(pou.id, { sfc: b })} live={live} completions={completions} />}
          </div>
        </div>
      </div>
    );
  };

  const online = !!target;
  const stateClass = status ? status.state.toLowerCase() : 'offline';
  const toggle = (k: string) => setCollapsed((c) => { const n = new Set(c); if (n.has(k)) n.delete(k); else n.add(k); return n; });
  const pouMenu = (p: ProjectPou) => [
    { label: 'Rename', fn: () => { const n = prompt('New name', p.name); if (n && /^[A-Za-z_][A-Za-z0-9_]*$/.test(n)) update((pr) => ({ ...pr, pous: pr.pous.map((x) => (x.id === p.id ? { ...x, name: n } : x)), tasks: pr.tasks.map((t) => ({ ...t, programs: t.programs.map((x) => (x === p.name ? n : x)) })) })); } },
    { label: 'Duplicate', fn: () => update((pr) => ({ ...pr, pous: [...pr.pous, { ...JSON.parse(JSON.stringify(p)), id: uuid(), name: p.name + '_copy' }] })) },
    { label: 'Delete', fn: () => { if (confirm(`Delete ${p.name}?`)) { update((pr) => ({ ...pr, pous: pr.pous.filter((x) => x.id !== p.id), tasks: pr.tasks.map((t) => ({ ...t, programs: t.programs.filter((x) => x !== p.name) })) })); closeTab(`pou:${p.id}`); } } },
  ];
  const pouErr = (p: ProjectPou) => !!build?.diagnostics.some((d) => d.file === p.name && d.severity === 'error');
  const tagErr = !!build?.diagnostics.some((d) => d.file === 'Tags' && d.severity === 'error');
  const commErr = !!build?.diagnostics.some((d) => d.file === 'Communication' && d.severity === 'error');
  const unassigned = project.pous.filter((p) => p.kind === 'PROGRAM' && !project.tasks.some((t) => t.programs.includes(p.name)));

  const menus: Record<string, MenuItem[]> = {
    File: [{ label: 'New project', fn: newProject }, { label: 'Open…', fn: open }, { label: 'Save', key: 'Ctrl+S', fn: () => save(false) }, { label: 'Save as…', fn: () => save(true) }, 'sep', { label: 'Load demo project', fn: loadDemo }, { label: 'Load process objects example', fn: loadHeater }, { label: 'Load remote I/O and peers example', fn: loadPlant }, { label: 'Load typicals, MQTT and strings example', fn: loadPumps }, { label: 'Export program (.splc)', fn: exportSplc }],
    Build: [{ label: 'Build project', key: 'F7', fn: () => doBuild() }, { label: 'Show generated ST', fn: () => setBottom('st') }, { label: 'Show bytecode', fn: () => setBottom('asm') }],
    Online: [
      { label: 'Start simulator', fn: startSim }, ...(serialSupported ? [{ label: 'Connect over USB…', fn: connectUsb }] : []), { label: `Connect over Wi-Fi (${tcpAddr})`, fn: () => connectTcp() }, { label: 'Find devices on the network', fn: discover }, { label: 'Disconnect', fn: disconnect, disabled: !target }, 'sep',
      { label: 'Download (cold start)', fn: () => download(false), disabled: !target }, { label: 'Online change', fn: () => download(true), disabled: !target },
      { label: 'Run (warm start)', fn: () => target && runCmd(() => target.start(false), 'Warm start'), disabled: !target }, { label: 'Cold start', fn: () => target && runCmd(() => target.start(true), 'Cold start'), disabled: !target },
      { label: 'Stop', fn: () => target && runCmd(() => target.stop(), 'Stop'), disabled: !target }, { label: 'Reset fault', fn: () => target && runCmd(() => target.resetFault(), 'Fault reset'), disabled: status?.state !== 'FAULTED' }, 'sep',
      { label: 'Remove all forces', fn: () => target && runCmd(() => target.unforce(null), 'All forces removed'), disabled: !target || !forced.size },
      { label: 'Upload project from device', fn: uploadFromDevice, disabled: !(target instanceof DeviceTarget) },
      { label: 'Compare with PLC', fn: () => openTab({ kind: 'compare' }) }, { label: 'Download history', fn: () => openTab({ kind: 'history' }) }, 'sep',
      { label: 'Controller password…', fn: devicePassword, disabled: !(target instanceof DeviceTarget) },
      { label: 'Update firmware…', fn: updateFirmware, disabled: !(target instanceof DeviceTarget) },
    ],
    User: [
      ...(sec.user ? [{ label: `Log out ${sec.user.name}`, fn: () => sec.logout() }] : [{ label: 'Log in…', fn: () => setDlg('login'), disabled: sec.open }]),
      { label: 'User accounts…', fn: () => (sec.can('admin') ? setDlg('users') : log('error', 'Only administrators manage user accounts.')) },
      { label: 'Audit trail', fn: () => openTab({ kind: 'audit' }) },
    ],
    View: [
      ...(['hardware', 'remoteio', 'tags', 'objects', 'typicals', 'xref', 'comms', 'peers', 'diag', 'commissioning', 'tasks', 'types', 'compare', 'history', 'audit', 'docs'] as SpecialTab[]).map((k) => ({ label: TAB_LABEL[k], fn: () => openTab({ kind: k }) })), 'sep',
      { label: `${showRight ? 'Hide' : 'Show'} I/O and watch panel`, fn: () => setShowRight(!showRight) },
    ],
    Help: [{ label: 'About StamPLC Engineering…', fn: () => setAbout(true) }],
  };

  return (
    <div className={`app ${online ? 'commissioning' : 'engineering'}`} onClick={() => menu && setMenu(null)}>
      <nav className="menubar">
        <span className="brand">StamPLC Engineering</span>
        {Object.entries(menus).map(([name, items]) => (
          <div key={name} className={`menu ${menu === name ? 'open' : ''}`} onClick={(e) => { e.stopPropagation(); setMenu(menu === name ? null : name); }} onMouseEnter={() => menu && setMenu(name)}>
            {name}
            {menu === name && (
              <div className="menu-drop">
                {items.map((it, i) => it === 'sep' ? <div key={i} className="msep" /> : (
                  <div key={i} className={`mitem ${it.disabled ? 'disabled' : ''}`} onClick={(e) => { e.stopPropagation(); if (!it.disabled) { setMenu(null); it.fn?.(); } }}>{it.label}{it.key && <kbd>{it.key}</kbd>}</div>
                ))}
              </div>
            )}
          </div>
        ))}
        <span className="user-pill" onClick={() => (sec.user ? sec.logout() : !sec.open && setDlg('login'))} title={sec.open ? 'No user accounts: open mode. User > User accounts to secure the tool.' : sec.user ? 'Click to log out' : 'Click to log in'}>
          👤 {sec.open ? 'open mode' : sec.user ? `${sec.user.name} · ${ROLE_LABEL[sec.role]}` : 'not logged in (view only)'}
        </span>
        <span className="mode-pill">{online ? 'COMMISSIONING' : 'ENGINEERING'}</span>
      </nav>
      <header className="toolbar">
        <button className="ib" onClick={newProject} title="New project"><i>🗋</i>New</button>
        <button className="ib" onClick={open} title="Open"><i>📂</i>Open</button>
        <button className="ib" onClick={() => save(false)} title="Save (Ctrl+S)"><i>💾</i>Save{dirty ? '*' : ''}</button>
        <span className="sep" />
        <button className="ib primary" onClick={() => doBuild()} title="Build (F7)"><i>⚙</i>Build</button>
        <span className="sep" />
        <button className={`ib ${target?.kind === 'sim' ? 'on' : ''}`} onClick={startSim} title="Build and run in the simulator"><i>▶</i>Simulate</button>
        {serialSupported && <button className="ib" onClick={connectUsb} title="Connect over USB-C"><i>🔌</i>USB</button>}
        <input className="addr" value={tcpAddr} onChange={(e) => setTcpAddr(e.target.value)} title="Device IP address (Wi-Fi)" />
        <button className="ib" onClick={() => connectTcp()} title="Connect over Wi-Fi"><i>📶</i>Wi-Fi</button>
        <button className="ib" onClick={discover} title="Find StamPLCs on the local network"><i>🔍</i>Find</button>
        {target && <button className="ib" onClick={disconnect}><i>⏏</i>Disconnect</button>}
        <span className="sep" />
        <button className="ib" disabled={!target} onClick={() => download(false)} title="Stop, download program and communication settings, cold start"><i>⬇</i>Download</button>
        <button className="ib" disabled={!target} onClick={() => download(true)} title="Replace code while running; keeps values if the data layout is unchanged"><i>⟳</i>Online change</button>
        <button className="ib" disabled={!target} onClick={() => target && runCmd(() => target.start(false), 'Warm start')}><i className="g">▶</i>Run</button>
        <button className="ib" disabled={!target} onClick={() => target && runCmd(() => target.stop(), 'Stop')}><i className="r">■</i>Stop</button>
        {status?.state === 'FAULTED' && <button className="ib" onClick={() => target && runCmd(() => target.resetFault(), 'Fault reset')}><i>⚠</i>Reset fault</button>}
        <label className="inline mon"><input type="checkbox" checked={monitor} onChange={(e) => setMonitor(e.target.checked)} /> Live values</label>
      </header>

      <div className={`main ${showRight ? '' : 'noright'}`}>
        <aside className="tree">
          <div className="tree-title">Project tree</div>
          <TreeNode depth={0} icon="▤" label={`${project.name}${dirty ? ' *' : ''}`} open={!collapsed.has('root')} onToggle={() => toggle('root')} active={active === 'hardware'} onClick={() => openTab({ kind: 'hardware' })} />
          {!collapsed.has('root') && <>
            <TreeNode depth={1} icon="⌂" label="Configuration" open={!collapsed.has('conf')} onToggle={() => toggle('conf')} />
            {!collapsed.has('conf') && <>
              <TreeNode depth={2} icon="▣" label="Resource StamPLC" open={!collapsed.has('res')} onToggle={() => toggle('res')} active={active === 'hardware'} onClick={() => openTab({ kind: 'hardware' })} badge={online ? stateClass : undefined} />
              {!collapsed.has('res') && <>
                <TreeNode depth={3} icon="⇵" label="Hardware and I/O" active={active === 'hardware'} onClick={() => openTab({ kind: 'hardware' })} />
                <TreeNode depth={3} icon="⊞" label="Remote I/O" hint={`${project.remoteIo?.length ?? 0}`} active={active === 'remoteio'} onClick={() => openTab({ kind: 'remoteio' })} error={build?.diagnostics.some((d) => d.file === 'Remote I/O' && d.severity === 'error')} />
                <TreeNode depth={3} icon="⇄" label="Communication" active={active === 'comms'} onClick={() => openTab({ kind: 'comms' })} error={commErr} />
                <TreeNode depth={3} icon="⇆" label="Peer links" hint={`${project.peers?.length ?? 0}`} active={active === 'peers'} onClick={() => openTab({ kind: 'peers' })} error={build?.diagnostics.some((d) => d.file === 'Peers' && d.severity === 'error')} />
                <TreeNode depth={3} icon="✚" label="Diagnostics" active={active === 'diag'} onClick={() => openTab({ kind: 'diag' })} />
                <TreeNode depth={3} icon="☑" label="Commissioning" active={active === 'commissioning'} onClick={() => openTab({ kind: 'commissioning' })} />
                <TreeNode depth={3} icon="⏱" label="Task list" open={!collapsed.has('tasks')} onToggle={() => toggle('tasks')} active={active === 'tasks'} onClick={() => openTab({ kind: 'tasks' })} />
                {!collapsed.has('tasks') && project.tasks.map((t, ti) => (
                  <div key={ti}>
                    <TreeNode depth={4} icon="⏲" label={`${t.name}`} hint={`${t.intervalMs} ms`} onClick={() => openTab({ kind: 'tasks' })} />
                    {t.programs.map((name) => { const p = project.pous.find((x) => x.name === name); return p && <TreeNode key={name} depth={5} icon={p.lang} lang={p.lang} label={p.name} active={active === `pou:${p.id}`} onClick={() => openTab({ kind: 'pou', id: p.id })} error={pouErr(p)} menu={pouMenu(p)} />; })}
                  </div>
                ))}
                {!collapsed.has('tasks') && unassigned.length > 0 && <TreeNode depth={4} icon="?" label="Not in a task" hint={`${unassigned.length}`} onClick={() => openTab({ kind: 'tasks' })} />}
              </>}
            </>}
            <TreeNode depth={1} icon="◈" label="Variable list" hint={`${project.tags?.length ?? 0}`} active={active === 'tags'} onClick={() => openTab({ kind: 'tags' })} error={tagErr} />
            <TreeNode depth={1} icon="⚙" label="Process objects" hint={`${project.objects?.length ?? 0}`} active={active === 'objects'} onClick={() => openTab({ kind: 'objects' })} error={build?.diagnostics.some((d) => d.file === 'Objects' && d.severity === 'error')} />
            <TreeNode depth={1} icon="⧉" label="Typicals" hint={`${project.typicalInstances?.length ?? 0}`} active={active === 'typicals'} onClick={() => openTab({ kind: 'typicals' })} error={build?.diagnostics.some((d) => d.file === 'Typicals')} />
            <TreeNode depth={1} icon="⇋" label="Cross references" active={active === 'xref'} onClick={() => openTab({ kind: 'xref' })} />
            <TreeNode depth={1} icon="T" label="Data types" active={active === 'types'} onClick={() => openTab({ kind: 'types' })} />
            <TreeNode depth={1} icon="▧" label="Documentation" active={active === 'docs'} onClick={() => openTab({ kind: 'docs' })} />
            <TreeNode depth={1} icon="▦" label="Program library" open={!collapsed.has('lib')} onToggle={() => toggle('lib')} />
            {!collapsed.has('lib') && (['PROGRAM', 'FUNCTION_BLOCK', 'FUNCTION'] as PouKind[]).map((k) => (
              <div key={k}>
                <TreeNode depth={2} icon="▸" label={k === 'PROGRAM' ? 'Programs' : k === 'FUNCTION_BLOCK' ? 'Function blocks' : 'Functions'} open={!collapsed.has(k)} onToggle={() => toggle(k)} action={{ label: '+', title: 'New', fn: () => setNewPou(k) }} />
                {!collapsed.has(k) && project.pous.filter((p) => p.kind === k).map((p) => (
                  <TreeNode key={p.id} depth={3} label={p.name} icon={p.lang} lang={p.lang} active={active === `pou:${p.id}`} onClick={() => openTab({ kind: 'pou', id: p.id })} error={pouErr(p)} menu={pouMenu(p)} />
                ))}
              </div>
            ))}
          </>}
        </aside>

        <section className="center">
          <div className="tabs">
            {tabs.map((t) => {
              const k = tabKey(t);
              const p = t.kind === 'pou' ? project.pous.find((x) => x.id === t.id) : undefined;
              const label = t.kind === 'pou' ? p?.name ?? '?' : TAB_LABEL[t.kind];
              return <div key={k} className={`tab ${k === active ? 'active' : ''}`} onClick={() => setActive(k)}>{p && <span className={`lang-badge ${p.lang}`}>{p.lang}</span>}{label}<span className="x" onClick={(e) => { e.stopPropagation(); closeTab(k); }}>×</span></div>;
            })}
          </div>
          <div className="editor-host">{renderEditor()}</div>
          <div className="bottom">
            <div className="tabs small">
              <div className={`tab ${bottom === 'messages' ? 'active' : ''}`} onClick={() => setBottom('messages')}>Messages {build && !build.ok ? `(${build.diagnostics.filter((d) => d.severity === 'error').length})` : ''}</div>
              <div className={`tab ${bottom === 'st' ? 'active' : ''}`} onClick={() => setBottom('st')}>Generated ST</div>
              <div className={`tab ${bottom === 'asm' ? 'active' : ''}`} onClick={() => setBottom('asm')}>Bytecode</div>
              <div className="spacer" />
              <button className="tiny" onClick={() => setMsgs([])}>Clear</button>
            </div>
            <div className="bottom-body">
              {bottom === 'messages' && msgs.map((m, i) => (
                <div key={i} className={`msg ${m.level}`} onClick={() => {
                  const p = project.pous.find((x) => x.name === m.pou);
                  if (p) openTab({ kind: 'pou', id: p.id });
                  else if (m.pou === 'Tags' || m.pou === 'Globals') openTab({ kind: 'tags' });
                  else if (m.pou === 'Objects') openTab({ kind: 'objects' });
                  else if (m.pou === 'Communication') openTab({ kind: 'comms' });
                  else if (m.pou === 'Types') openTab({ kind: 'types' });
                  else if (m.pou === 'tasks') openTab({ kind: 'tasks' });
                }}>{m.text}</div>
              ))}
              {bottom === 'st' && <pre className="code">{build ? build.sources.filter((s) => !activePou || s.pouId === activePou.id).map((s) => `(* ===== ${s.name} ===== *)\n${s.text}`).join('\n') : 'Build first.'}</pre>}
              {bottom === 'asm' && <pre className="code">{build?.code ? disassemble(build.code, build.labels) : 'Build first.'}</pre>}
            </div>
          </div>
        </section>

        {showRight && (
          <aside className="right">
            <div className={`status ${stateClass}`}>
              <div><b>{status ? status.state : 'OFFLINE'}</b> <span>{status?.info ?? 'not connected'}</span></div>
              {status?.fault && <div className="fault">Fault: {status.fault}</div>}
              {status?.sameProgram === false && <div className="warn">The device runs a different build than this project.</div>}
              {status?.tasks.map((t, i) => <div key={i} className="taskstat">{project.tasks[i]?.name ?? `Task ${i}`}: {t.cycles} cycles, {t.lastUs} µs (max {t.maxUs} µs)</div>)}
            </div>
            <IoPanel target={target} ram={ram} varsReady={!!build?.ok} onChange={() => setTick((x) => x + 1)} forced={forced} />
            <WatchList watch={watch} setWatch={setWatch} vars={vars} varByPath={varByPath} ram={ram} target={target} forced={forced} log={log} />
          </aside>
        )}
      </div>

      <footer className="statusbar">
        <span className={`sb-mode ${online ? 'on' : ''}`}>{online ? 'Commissioning' : 'Engineering'}</span>
        <span className={`sb-state ${stateClass}`}>{status ? status.state : 'Offline'}</span>
        <span>{status?.info ?? (filePath ?? 'unsaved project')}</span>
        {build && <span className={build.ok ? 'ok' : 'bad'}>{build.ok ? `Build OK · ${build.stats!.codeSize} B code` : `${build.diagnostics.filter((d) => d.severity === 'error').length} build error(s)`}</span>}
        {status?.sameProgram === false && <span className="bad">Device program differs</span>}
        {forced.size > 0 && <span className="forces">FORCED ({forced.size})</span>}
        <span className="grow" />
        {status?.tasks[0] && <span>{project.tasks[0]?.name}: {status.tasks[0].lastUs} µs</span>}
        <span>{project.tags?.length ?? 0} tags · {project.pous.length} POUs</span>
      </footer>

      {busy && <div className="busy">{busy}</div>}
      {askNode}
      {about && <AboutDialog tool="engineering" onClose={() => setAbout(false)} />}
      {dlg === 'login' && <LoginDialog sec={sec} onClose={() => setDlg(null)} />}
      {dlg === 'users' && <UsersDialog sec={sec} onClose={() => setDlg(null)} />}
      {dlConfirm && (
        <Modal title="Please confirm" onClose={() => { dlConfirm.resolve(false); setDlConfirm(null); }}>
          <div className="confirm-text">{dlConfirm.text}</div>
          <div className="modal-buttons"><button onClick={() => { dlConfirm.resolve(false); setDlConfirm(null); }}>Cancel</button><button className="primary" autoFocus onClick={() => { dlConfirm.resolve(true); setDlConfirm(null); }}>Continue</button></div>
        </Modal>
      )}
      {ports && (
        <div className="modal-bg"><div className="modal">
          <div className="form-title">Choose the StamPLC serial port</div>
          {ports.list.length === 0 && <div className="hint">No serial ports found. Check the USB-C cable (data, not charge-only).</div>}
          {ports.list.map((p) => <button key={p.portId} className="wide" onClick={() => { ports.resolve(p.portId); setPorts(null); }}>{p.displayName || p.portName} <small>{p.portName}</small></button>)}
          <button onClick={() => { ports.resolve(''); setPorts(null); }}>Cancel</button>
        </div></div>
      )}
      {newPou && <NewPouDialog initialKind={newPou} onClose={() => setNewPou(null)} existing={project.pous.map((p) => p.name.toUpperCase())} onCreate={(p) => { update((pr) => ({ ...pr, pous: [...pr.pous, p] })); openTab({ kind: 'pou', id: p.id }); setNewPou(null); }} />}
    </div>
  );
}

function TreeNode({ depth, label, icon, lang, active, onClick, menu, error, open, onToggle, hint, badge, action }: {
  depth: number; label: string; icon?: string; lang?: string; active?: boolean; onClick?: () => void; menu?: { label: string; fn: () => void }[]; error?: boolean;
  open?: boolean; onToggle?: () => void; hint?: string; badge?: string; action?: { label: string; title: string; fn: () => void };
}) {
  const [m, setM] = useState(false);
  return (
    <div className={`tree-item ${active ? 'active' : ''} ${error ? 'error' : ''}`} style={{ paddingLeft: 6 + depth * 14 }}
      onClick={onClick ?? onToggle} onContextMenu={(e) => { if (menu) { e.preventDefault(); setM(true); } }}>
      <span className="twisty" onClick={(e) => { if (onToggle) { e.stopPropagation(); onToggle(); } }}>{onToggle ? (open ? '▾' : '▸') : ''}</span>
      {icon && <span className={`icon ${lang ? `lang-badge ${lang}` : ''}`}>{icon}</span>}
      <span className="lbl">{label}</span>
      {hint && <span className="hint-r">{hint}</span>}
      {badge && <span className={`tb ${badge}`}>{badge}</span>}
      {action && <span className="menu-btn act" title={action.title} onClick={(e) => { e.stopPropagation(); action.fn(); }}>{action.label}</span>}
      {menu && <span className="menu-btn" onClick={(e) => { e.stopPropagation(); setM(!m); }}>⋯</span>}
      {m && menu && <div className="ctx" onMouseLeave={() => setM(false)}>{menu.map((x) => <div key={x.label} onClick={(e) => { e.stopPropagation(); setM(false); x.fn(); }}>{x.label}</div>)}</div>}
    </div>
  );
}

function elementError(build: BuildResult | null, pou: ProjectPou) {
  const d = build?.diagnostics.find((x) => x.file === pou.name && /\[element (.+)\]/.test(x.message));
  return d ? /\[element (.+)\]/.exec(d.message)![1] : undefined;
}

function NewPouDialog({ onClose, onCreate, existing, initialKind }: { onClose: () => void; onCreate: (p: ProjectPou) => void; existing: string[]; initialKind: PouKind }) {
  const [name, setName] = useState('');
  const [kind, setKind] = useState<PouKind>(initialKind);
  const [lang, setLang] = useState<Lang>('ST');
  const valid = /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) && !existing.includes(name.toUpperCase());
  const create = () => {
    const id = uuid();
    const base: ProjectPou = { id, name, kind, lang, vars: kind === 'PROGRAM' ? 'VAR\nEND_VAR' : 'VAR_INPUT\nEND_VAR\nVAR_OUTPUT\nEND_VAR\nVAR\nEND_VAR', returnType: kind === 'FUNCTION' ? 'BOOL' : undefined };
    if (lang === 'ST') base.st = kind === 'FUNCTION' ? `${name} := FALSE;` : '';
    if (lang === 'FBD') base.fbd = { blocks: [], wires: [] };
    if (lang === 'LD') base.ld = { rungs: [{ id: 'r1', elements: [{ id: 'c1', type: 'contact', var: '', mode: 'NO' }], coils: [{ id: 'k1', var: '', mode: 'normal' }] }] };
    if (lang === 'SFC') base.sfc = { steps: [{ id: 's0', name: 'Init', initial: true, x: 200, y: 40, actions: [] }], transitions: [], actions: [] };
    onCreate(base);
  };
  return (
    <div className="modal-bg" onMouseDown={onClose}><div className="modal" onMouseDown={(e) => e.stopPropagation()}>
      <div className="form-title">New program organisation unit</div>
      <label>Name<input autoFocus value={name} onChange={(e) => setName(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && valid && create()} /></label>
      <label>Kind<select value={kind} onChange={(e) => setKind(e.target.value as PouKind)}><option value="PROGRAM">Program</option><option value="FUNCTION_BLOCK">Function block</option><option value="FUNCTION">Function</option></select></label>
      <label>Language<select value={lang} onChange={(e) => setLang(e.target.value as Lang)}>{(Object.keys(LANG_LABEL) as Lang[]).filter((l) => !(kind === 'FUNCTION' && l === 'SFC')).map((l) => <option key={l} value={l}>{LANG_LABEL[l]}</option>)}</select></label>
      <div className="row"><button className="primary" disabled={!valid} onClick={create}>Create</button><button onClick={onClose}>Cancel</button></div>
      {kind === 'PROGRAM' && <div className="hint">Add the new program to a task to run it.</div>}
    </div></div>
  );
}

function TasksEditor({ project, update, status }: { project: Project; update: (fn: (p: Project) => Project) => void; status: TargetStatus | null }) {
  const programs = project.pous.filter((p) => p.kind === 'PROGRAM');
  const patch = (i: number, p: Partial<Project['tasks'][number]>) => update((pr) => ({ ...pr, tasks: pr.tasks.map((t, j) => (j === i ? { ...t, ...p } : t)) }));
  return (
    <div className="editor-pane scroll">
      <div className="pane-title">Tasks <small>Cyclic tasks, highest priority (0) runs first. Programs in a task run in the listed order.</small></div>
      <table className="grid">
        <thead><tr><th>Task</th><th>Interval (ms)</th><th>Priority</th><th>Watchdog (ms)</th><th>Programs (in order)</th><th>Cycle time</th><th /></tr></thead>
        <tbody>
          {project.tasks.map((t, i) => (
            <tr key={i}>
              <td><input value={t.name} onChange={(e) => patch(i, { name: e.target.value })} /></td>
              <td><input type="number" min={1} value={t.intervalMs} onChange={(e) => patch(i, { intervalMs: Math.max(1, parseInt(e.target.value) || 1) })} /></td>
              <td><input type="number" min={0} max={7} value={t.priority} onChange={(e) => patch(i, { priority: parseInt(e.target.value) || 0 })} /></td>
              <td><input type="number" min={0} value={t.watchdogMs ?? 0} onChange={(e) => patch(i, { watchdogMs: parseInt(e.target.value) || 0 })} title="0 = twice the interval" /></td>
              <td>
                {t.programs.map((p, k) => (
                  <span key={p} className="chip">{p}
                    {k > 0 && <span onClick={() => { const a = [...t.programs]; [a[k - 1], a[k]] = [a[k], a[k - 1]]; patch(i, { programs: a }); }}>↑</span>}
                    <span onClick={() => patch(i, { programs: t.programs.filter((x) => x !== p) })}>×</span>
                  </span>
                ))}
                <select value="" onChange={(e) => e.target.value && patch(i, { programs: [...t.programs, e.target.value] })}>
                  <option value="">+ add program</option>
                  {programs.filter((p) => !project.tasks.some((tt) => tt.programs.includes(p.name))).map((p) => <option key={p.id}>{p.name}</option>)}
                </select>
              </td>
              <td>{status?.tasks[i] ? `${status.tasks[i].lastUs} µs / max ${status.tasks[i].maxUs} µs` : ''}</td>
              <td><button onClick={() => update((pr) => ({ ...pr, tasks: pr.tasks.filter((_, j) => j !== i) }))} disabled={project.tasks.length <= 1}>Delete</button></td>
            </tr>
          ))}
        </tbody>
      </table>
      <button onClick={() => update((pr) => ({ ...pr, tasks: [...pr.tasks, { name: `Task${pr.tasks.length + 1}`, intervalMs: 100, priority: pr.tasks.length, programs: [] }] }))} disabled={project.tasks.length >= 8}>+ Add task</button>
    </div>
  );
}

function VarValues({ pou, vars, ram }: { pou: ProjectPou; vars: DebugVar[]; ram: Uint8Array }) {
  const pre = pou.name.toUpperCase() + '.';
  const list = vars.filter((v) => v.path.startsWith(pre) && !v.path.slice(pre.length).split('.').some((seg) => seg.startsWith('_'))).slice(0, 80);
  return (
    <div className="var-values">
      <div className="sub-title">Live values</div>
      {list.map((v) => <div key={v.path} className="vv"><span>{v.path.slice(pre.length)}</span><b className={formatValue(v.type, decodeVar(ram, v)) === 'TRUE' ? 'true' : ''}>{formatValue(v.type, decodeVar(ram, v))}</b></div>)}
    </div>
  );
}

function WatchList({ watch, setWatch, vars, varByPath, ram, target, forced, log }: {
  watch: string[]; setWatch: (w: string[]) => void; vars: DebugVar[]; varByPath: Map<string, DebugVar>; ram: Uint8Array | null; target: Target | null; forced: Set<number>; log: (l: Msg['level'], t: string) => void;
}) {
  const [input, setInput] = useState('');
  const [edit, setEdit] = useState<{ path: string; text: string } | null>(null);
  const add = () => { const p = input.trim().toUpperCase(); if (p && !watch.includes(p)) setWatch([...watch, p]); setInput(''); };
  const act = async (fn: () => Promise<void>, what: string) => { try { await fn(); } catch (e) { log('error', `${what}: ${(e as Error).message}`); } };
  return (
    <div className="watch">
      <div className="panel-title">Watch &amp; force</div>
      <div className="row">
        <input list="varlist" value={input} placeholder="variable, e.g. Motor or Main.Count" onChange={(e) => setInput(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && add()} />
        <datalist id="varlist">{vars.slice(0, 2000).map((v) => <option key={v.path} value={v.path} />)}</datalist>
        <button onClick={add}>Add</button>
      </div>
      <table className="grid compact">
        <tbody>
          {watch.map((w) => {
            const v = varByPath.get(w);
            const val = v && ram ? decodeVar(ram, v) : undefined;
            const isForced = v ? forced.has(v.addr) : false;
            return (
              <tr key={w} className={isForced ? 'forced' : ''}>
                <td title={v ? `${v.type} @ ${v.addr}${v.bit !== null ? '.' + v.bit : ''}` : 'not in the current build'}>{w}</td>
                <td className="val" onDoubleClick={() => v && setEdit({ path: w, text: formatValue(v.type, val) })}>
                  {edit?.path === w && v ? (
                    <input autoFocus value={edit.text} onChange={(e) => setEdit({ ...edit, text: e.target.value })} onBlur={() => setEdit(null)}
                      onKeyDown={(e) => { if (e.key === 'Enter' && target) { act(() => target.write(v, parseValue(v.type, edit.text)), 'Write'); setEdit(null); } if (e.key === 'Escape') setEdit(null); }} />
                  ) : v ? (
                    v.type === 'BOOL' ? <span className={`bool ${val ? 'true' : ''}`} onClick={() => target && act(() => target.write(v, !val), 'Write')}>{formatValue(v.type, val)}</span> : formatValue(v.type, val)
                  ) : '—'}
                </td>
                <td className="actions">
                  {v && target && <button className="tiny" title="Force to the current value (or toggled for BOOL)" onClick={() => act(() => target.force(v, v.type === 'BOOL' ? !val : (val ?? 0)), 'Force')}>F</button>}
                  {v && target && isForced && <button className="tiny" title="Remove force" onClick={() => act(() => target.unforce(v), 'Unforce')}>U</button>}
                  <button className="tiny" onClick={() => setWatch(watch.filter((x) => x !== w))}>×</button>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      {target && forced.size > 0 && <button onClick={() => act(() => target.unforce(null), 'Unforce all')}>Remove all forces</button>}
      <div className="hint">Double-click a value to write it. Click a BOOL to toggle. F forces (applied every cycle), U removes the force.</div>
    </div>
  );
}
