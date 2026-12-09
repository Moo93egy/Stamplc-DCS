// StamPLC Operator: process graphics editor (engineering) and operator runtime in one desktop tool.
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { Display, Element, HmiProject } from '../core/model';
import { allPlcs, displayPath, MAIN_PLC, newProject, parseHmi, plcOf, uid, type PlcNode, type ShiftNote } from '../core/model';
import { childDisplays, displaysForAlarm, NavHistory } from '../core/nav';
import { startOpcUa, startSync, type ServiceStatus } from './services';
import { ServicesSection, ControllersSection, GroupDisplay, NavBar, NetworkPage, PopupWindow, ShiftLogPage, type Popup } from './network';
import { Engine } from '../core/engine';
import { SimPlc } from '../core/simplc';
import { importController, nextPlcId, parsePlcProject, removeController } from '../core/importer';
import { Historian, Journal } from '../core/historian';
import { HISTORIAN_DEFAULT } from '../core/model';
import { can, ROLE_LABEL, type Permission, type AuditEntry } from '../plc/users';
import { AuditPage, KpiPage, LoginDialog, StationPage, type Session } from './station';
import { OBJECT_TREND } from './objfp';
import { demoHmi, demoPlcProject } from '../core/demo';
import { demoObjectsHmi, demoObjectsPlcProject } from '../core/demo-objects';
import { demoPlantHmi } from '../core/demo-plant';
import { EditCanvas, Palette, PropertyPanel, bbox, newElement } from './editor';
import { AlarmBanner, AlarmPage, EventPage, SoePage, FaceplateView, RunCanvas, SimPanel, TrendPage } from './runtime';
import { AlarmDefsPage, SettingsPage, TagsPage } from './pages';
import { SYMBOL, bindings, type RenderCtx } from './symbols';
import { ContextMenu, ObjectInfo, type MenuItem, type MenuState } from './ctxmenu';
import { TagAlarmDialog } from './alarmcfg';
import { DiagnosticsPage } from './diag';
import { AboutDialog } from './About';
import { dataStore, discover, host, openDataFolder, openFile, saveFile, sha256, stationName, tcpConnector, uploadProjectFromPlc } from './host';

type Mode = 'edit' | 'run';
type EditPage = 'display' | 'tags' | 'alarms' | 'settings' | 'diag' | 'station';
type RunPage = 'display' | 'alarms' | 'events' | 'soe' | 'trends' | 'diag' | 'kpi' | 'audit' | 'network' | 'shiftlog';

const engine = new Engine();
const LS_KEY = 'stamplc-hmi-autosave';

function loadInitial(): HmiProject {
  try { const t = localStorage.getItem(LS_KEY); if (t) return parseHmi(t); } catch { /* ignore */ }
  return demoHmi();
}

export function App() {
  const [project, setProject] = useState<HmiProject>(loadInitial);
  const [path, setPath] = useState<string | null>(null);
  const [dirty, setDirty] = useState(false);
  const [about, setAbout] = useState(false);
  const [mode, setMode] = useState<Mode>('edit');
  const [editPage, setEditPage] = useState<EditPage>('display');
  const [runPage, setRunPage] = useState<RunPage>('display');
  const [displayId, setDisplayId] = useState<string>(() => project.startDisplay ?? project.displays[0].id);
  const [selection, setSelection] = useState<string[]>([]);
  const [leftTab, setLeftTab] = useState<'library' | 'tags' | 'objects'>('library');
  const [session, setSession] = useState<Session | null>(null);
  const [loginBox, setLoginBox] = useState<{ resolve(ok: boolean): void } | null>(null);
  const [station, setStation] = useState('station');
  const lastActivity = useRef(Date.now());
  const [grid, setGrid] = useState(true);
  const [zoom, setZoom] = useState(1);
  const [fitZoom, setFitZoom] = useState(true);
  const [faceplate, setFaceplate] = useState<Element | null>(null);
  const [toast, setToast] = useState<{ msg: string; err?: boolean } | null>(null);
  const [confirmBox, setConfirmBox] = useState<{ text: string; resolve(ok: boolean): void } | null>(null);
  const [pwBox, setPwBox] = useState<{ resolve(pw: string | null): void } | null>(null);
  const [sim, setSim] = useState<SimPlc | null>(null);
  const [simPanel, setSimPanel] = useState(true);
  const [target, setTarget] = useState<'plc' | 'sim'>('sim');
  const [pens, setPens] = useState<string[]>([]);
  const [span, setSpan] = useState(300);
  const [now, setNow] = useState(Date.now());
  const [kiosk, setKiosk] = useState(false);
  const [menu, setMenu] = useState<MenuState | null>(null);
  const [alarmDlg, setAlarmDlg] = useState<string | null>(null);
  const [objInfo, setObjInfo] = useState<Element | null>(null);
  const [alarmFilter, setAlarmFilter] = useState<string[] | undefined>();
  const [tagFilter, setTagFilter] = useState('');
  const navHist = useRef(new NavHistory(''));
  const [popups, setPopups] = useState<Popup[]>([]);
  const [favs, setFavs] = useState<string[]>([]);
  const undo = useRef<HmiProject[]>([]);
  const redo = useRef<HmiProject[]>([]);
  const clipboard = useRef<Element[]>([]);
  const mainRef = useRef<HTMLDivElement>(null);

  useSyncExternalStore(engine.subscribe, engine.getVersion);
  useEffect(() => { engine.setProject(project); }, [project]);

  // ---------------------------------------------------------- station data: historian, journals, alarm state
  const store = useMemo(() => dataStore(project.name), [project.name]);
  const journal = useMemo(() => new Journal(store), [store]);
  const historian = useMemo(() => new Historian(store, (k) => engine.tag(k), { ...HISTORIAN_DEFAULT, ...(project.historian ?? {}) }), [store]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { historian.settings = { ...HISTORIAN_DEFAULT, ...(project.historian ?? {}) }; }, [historian, project.historian]);
  useEffect(() => { void stationName().then(setStation); }, []);
  const stationId = project.station || station;
  const userName = session?.user ?? (project.users?.length ? 'viewer' : 'operator');
  const favKey = `stamplc-hmi-fav:${project.name}`;
  useEffect(() => { try { setFavs(JSON.parse(localStorage.getItem(favKey) ?? '[]')); } catch { setFavs([]); } }, [favKey]);
  const toggleFav = (id: string) => setFavs((f) => { const n = f.includes(id) ? f.filter((x) => x !== id) : [...f, id]; localStorage.setItem(favKey, JSON.stringify(n)); return n; });
  /** Opens a display in run mode: pop-ups in a window, the others with back/forward history. */
  const goDisplay = (id: string, opts: { noHistory?: boolean } = {}) => {
    const d = project.displays.find((x) => x.id === id);
    if (!d) return;
    if (d.kind === 'popup') {
      setPopups((ps) => ps.some((p) => p.display === id) ? [...ps.filter((p) => p.display !== id), ps.find((p) => p.display === id)!] : [...ps, { id: uid('pp'), display: id, x: 140 + ps.length * 30, y: 120 + ps.length * 30 }]);
      return;
    }
    if (!opts.noHistory) { navHist.current.current = displayId; navHist.current.go(id); }
    setDisplayId(id); setRunPage('display'); setFaceplate(null);
  };
  const audit = useCallback((a: Omit<AuditEntry, 'time' | 'user' | 'station'>) => journal.audit({ time: new Date().toISOString(), user: userName, station: stationId, ...a }), [journal, userName, stationId]);
  useEffect(() => {
    journal.start(); historian.start();
    engine.onEvent = (e) => journal.event(e);
    engine.onSample = (k, v, t) => historian.sample(k, v, t);
    engine.onSoe = (r) => void journal.soe(r);
    engine.onAlarmState = (st) => void store.write('alarmstate.json', JSON.stringify(st, null, 1));
    void store.read('alarmstate.json').then((t) => { if (t) { try { engine.loadAlarmState(JSON.parse(t)); } catch { /* ignore */ } } });
    return () => { journal.stop(); historian.stop(); };
  }, [journal, historian, store]);
  useEffect(() => { engine.onAudit = audit; }, [audit]);

  // ---------------------------------------------------------- users and roles
  const secured = !!project.users?.length;
  const allowed = useCallback((p: Permission) => !secured || can(session?.role, p), [secured, session]);
  useEffect(() => { engine.can = allowed; engine.user = userName; engine.emitNow(); }, [allowed, userName]);
  useEffect(() => {   // default user at start / project change
    const d = project.security?.defaultUser;
    const u = d ? project.users?.find((x) => x.name === d && !x.disabled) : undefined;
    setSession((s) => (s && project.users?.some((x) => x.name === s.user && !x.disabled) ? s : u ? { user: u.name, role: u.role, fullName: u.fullName } : null));
  }, [project.users, project.security?.defaultUser]);
  const login = () => new Promise<boolean>((resolve) => setLoginBox({ resolve }));
  const logout = () => {
    if (!session) return;
    audit({ action: 'logout' });
    engine.log('SYSTEM', `${session.user} logged off`);
    const d = project.security?.defaultUser;
    const u = d ? project.users?.find((x) => x.name === d && !x.disabled) : undefined;
    setSession(u && u.name !== session.user ? { user: u.name, role: u.role, fullName: u.fullName } : null);
  };
  /** Asks for a log-in when the current user lacks the permission. */
  const ensure = async (p: Permission) => allowed(p) || ((await login()) && can(engine.lastLoginRole, p));
  useEffect(() => {
    const mark = () => { lastActivity.current = Date.now(); };
    window.addEventListener('mousedown', mark); window.addEventListener('keydown', mark);
    const t = setInterval(() => {
      const m = project.security?.autoLogoffMin;
      if (m && session && session.user !== project.security?.defaultUser && Date.now() - lastActivity.current > m * 60000) { engine.log('SYSTEM', `${session.user} logged off automatically`); logout(); }
    }, 15000);
    return () => { window.removeEventListener('mousedown', mark); window.removeEventListener('keydown', mark); clearInterval(t); };
  });
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), mode === 'run' ? 100 : 500); return () => clearInterval(t); }, [mode]);
  useEffect(() => { const t = setTimeout(() => localStorage.setItem(LS_KEY, JSON.stringify(project)), 500); return () => clearTimeout(t); }, [project]);
  useEffect(() => { if (!project.displays.some((d) => d.id === displayId)) setDisplayId(project.displays[0].id); }, [project, displayId]);

  const notify = useCallback((msg: string, err = false) => { setToast({ msg, err }); setTimeout(() => setToast((t) => (t?.msg === msg ? null : t)), err ? 6000 : 3000); }, []);
  const confirm = useCallback((text: string) => new Promise<boolean>((resolve) => setConfirmBox({ text, resolve })), []);

  // ---------------------------------------------------------- project changes with undo
  const update = useCallback((fn: (p: HmiProject) => HmiProject, pushUndo = true) => {
    setProject((p) => {
      if (pushUndo) { undo.current.push(p); if (undo.current.length > 200) undo.current.shift(); redo.current = []; }
      return fn(p);
    });
    setDirty(true);
  }, []);
  const doUndo = () => { const p = undo.current.pop(); if (p) { redo.current.push(project); setProject(p); setDirty(true); } };
  const doRedo = () => { const p = redo.current.pop(); if (p) { undo.current.push(project); setProject(p); setDirty(true); } };

  const display = project.displays.find((d) => d.id === displayId) ?? project.displays[0];
  const changeDisplay = useCallback((fn: (d: Display) => Display, pushUndo = true) => update((p) => ({ ...p, displays: p.displays.map((d) => (d.id === displayId ? fn(d) : d)) }), pushUndo), [update, displayId]);

  const ctx: RenderCtx = useMemo(() => ({
    run: mode === 'run', eng: engine, blink: Math.floor(now / 500) % 2 === 0, now,
    displayName: (id: string) => project.displays.find((d) => d.id === id)?.name ?? '?',
  }), [mode, now, project.displays]);

  // ---------------------------------------------------------- fit zoom
  useEffect(() => {
    if (!fitZoom) return;
    const el = mainRef.current;
    if (!el) return;
    const fit = () => { const r = el.getBoundingClientRect(); setZoom(Math.max(0.3, Math.min(2, Math.min((r.width - 24) / display.w, (r.height - 24) / display.h)))); };
    fit();
    const ro = new ResizeObserver(fit);
    ro.observe(el);
    return () => ro.disconnect();
  }, [fitZoom, display.w, display.h, mode, editPage, runPage]);

  // ---------------------------------------------------------- files
  const loadProject = (p: HmiProject, file: string | null) => {
    setProject(p); setPath(file); setDirty(false); undo.current = []; redo.current = [];
    setDisplayId(p.startDisplay ?? p.displays[0].id); setSelection([]);
  };
  const doOpen = async () => {
    const f = await openFile('StamPLC HMI project', ['splchmi', 'json']);
    if (!f) return;
    try { loadProject(parseHmi(f.text), f.path); notify(`Opened ${f.path ?? 'project'}`); } catch (e) { notify(String(e instanceof Error ? e.message : e), true); }
  };
  const doSave = async (as = false) => {
    const p = await saveFile(as ? null : path, JSON.stringify(project, null, 1), `${project.name.replace(/[^\w-]+/g, '_')}.splchmi`, 'StamPLC HMI project', 'splchmi');
    if (p) { setPath(p); setDirty(false); notify(`Saved ${p}`); } else if (!host) setDirty(false);
  };
  const doNew = async () => {
    if (dirty && !(await confirm('Discard unsaved changes and start a new HMI project?'))) return;
    await stopRuntime();
    loadProject(newProject(), null);
    setEditPage('settings');
  };

  // ---------------------------------------------------------- import
  const applyImport = (plcText: string, from: 'file' | 'plc', file?: string | null, plcId = MAIN_PLC) => {
    const plc = parsePlcProject(plcText);
    const r = importController(project, plc, plcId, { from, path: file ?? undefined });
    update(() => r.project);
    const mine = r.project.tags.filter((t) => plcOf(t) === plcId);
    const nObj = (r.project.objects ?? []).filter((o) => plcOf(o) === plcId).length;
    audit({ action: 'import project', target: plc.name, detail: `${plcId}: ${mine.length} tags, ${nObj} objects` });
    const reach = mine.filter((t) => t.table).length;
    notify(`${plc.name}${plcId !== MAIN_PLC ? ` (${plcId})` : ''}: ${mine.length} tags${nObj ? ` (${nObj} process objects)` : ''}, ${reach} reachable over Modbus${r.usesDefaultMap ? ' (default map, the project has no Modbus registers)' : ''}. ${r.added.length} new, ${r.changed.length} changed, ${r.removed.length} gone${r.removed.length ? ': ' + r.removed.join(', ') : ''}.`);
  };
  const importFile = async () => {
    const f = await openFile('StamPLC engineering project', ['splcproj', 'json']);
    if (!f) return;
    try { applyImport(f.text, 'file', f.path); } catch (e) { notify(String(e instanceof Error ? e.message : e), true); }
  };
  const importPlc = async () => {
    if (!(await confirm(`Read the engineering project from the PLC at ${project.plc.host}? If StamPLC Engineering is online with this PLC it will be disconnected.`))) return;
    try { const r = await uploadProjectFromPlc(project.plc.host); applyImport(r.text, 'plc'); } catch (e) { notify(`Reading from the PLC failed: ${e instanceof Error ? e.message : e}`, true); }
  };
  const reimport = async () => {
    try {
      if (project.source?.path && host) { const f = await host.readFile(project.source.path); applyImport(f.text, 'file', f.path); }
      else if (project.source?.from === 'plc') await importPlc();
      else if (project.plcProject) applyImport(JSON.stringify(project.plcProject), 'file');
    } catch (e) { notify(String(e instanceof Error ? e.message : e), true); }
  };

  const addController = async () => {
    const f = await openFile('StamPLC engineering project of the further PLC', ['splcproj', 'json']);
    if (!f) return;
    try {
      const plc = parsePlcProject(f.text);
      const id = nextPlcId(project);
      const node: PlcNode = { ...project.plc, heartbeatTag: undefined, id, name: plc.name, host: '192.168.4.2' };
      const r = importController({ ...project, controllers: [...(project.controllers ?? []), node] }, plc, id, { from: 'file', path: f.path ?? undefined });
      update(() => r.project);
      audit({ action: 'add controller', target: id, detail: plc.name });
      notify(`${plc.name} added as ${id}: ${r.added.length} tags. Set its IP address in the table.`);
    } catch (e) { notify(String(e instanceof Error ? e.message : e), true); }
  };
  const reimportController = async (id: string) => {
    const c = project.controllers?.find((x) => x.id === id);
    if (!c) return;
    try {
      if (c.source?.path && host) { const f = await host.readFile(c.source.path); applyImport(f.text, 'file', f.path, id); }
      else {
        const f = await openFile(`Engineering project of ${c.name}`, ['splcproj', 'json']);
        if (f) applyImport(f.text, 'file', f.path, id);
      }
    } catch (e) { notify(String(e instanceof Error ? e.message : e), true); }
  };

  // ---------------------------------------------------------- runtime connection
  const extraSims = useRef<SimPlc[]>([]);
  const disposeSims = () => { sim?.dispose(); for (const x of extraSims.current) x.dispose(); extraSims.current = []; setSim(null); };
  const stopRuntime = async () => { await engine.stop(); disposeSims(); };
  const startRuntime = async (t = target) => {
    await engine.stop();
    disposeSims();
    engine.setProject(project);
    if (t === 'sim') {
      if (!project.plcProject) { notify('The simulator needs the engineering project: import a .splcproj first.', true); return false; }
      const sims = new Map<string, SimPlc>();
      try {
        for (const n of allPlcs(project)) if (n.plcProject) sims.set(n.id, new SimPlc(n.plcProject));
      } catch (e) { for (const x of sims.values()) x.dispose(); notify(String(e instanceof Error ? e.message : e), true); return false; }
      setSim(sims.get(MAIN_PLC) ?? null);
      extraSims.current = [...sims].filter(([k]) => k !== MAIN_PLC).map(([, v]) => v);
      await engine.start((n: PlcNode) => { const s = sims.get(n.id); return s ? async () => { const tr = s.transport(); return { ...tr, name: `simulator${n.id === MAIN_PLC ? '' : ' ' + n.id}`, onClose: () => undefined }; } : undefined; });
    } else {
      await engine.start((n: PlcNode) => tcpConnector(n.host, n.port));
    }
    return true;
  };
  const enterRun = async () => {
    setSelection([]);
    if (engine.state === 'offline') await startRuntime();
    setMode('run'); setRunPage('display');
    setDisplayId(project.startDisplay ?? displayId);
  };
  const enterEdit = async () => {
    if (secured) {
      if (!(await ensure('edit'))) { notify('Editing needs an engineer log-in', true); return; }
      audit({ action: 'edit mode' });
    } else if (project.editPasswordHash) {
      const pw = await new Promise<string | null>((resolve) => setPwBox({ resolve }));
      if (pw === null) return;
      if ((await sha256(pw)) !== project.editPasswordHash) { notify('Wrong password', true); return; }
    }
    setFaceplate(null);
    setMode('edit');
    if (kiosk) { setKiosk(false); void host?.fullscreen(false); }
  };

  // launch arguments (--runtime file.splchmi)
  useEffect(() => {
    void host?.launch().catch(() => null).then(async (l) => {
      if (!l) return;
      if (l.file) { try { const p = parseHmi(l.file.text); loadProject(p, l.file.path); engine.setProject(p); } catch (e) { notify(String(e), true); return; } }
      if (l.runtime) { setTarget('plc'); setKiosk(l.kiosk); setTimeout(() => { void (async () => { await engine.start((n: PlcNode) => tcpConnector(n.host, n.port)); setMode('run'); })(); }, 50); }
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ---------------------------------------------------------- edit operations
  const selected = display.elements.filter((e) => selection.includes(e.id));
  const delSel = () => { if (!selection.length) return; changeDisplay((d) => ({ ...d, elements: d.elements.filter((e) => !selection.includes(e.id)) })); setSelection([]); };
  const paste = (els: Element[], dx = 20, dy = 20) => {
    const copies = els.map((e) => ({ ...structuredClone(e), id: uid(), x: e.x + dx, y: e.y + dy }));
    changeDisplay((d) => ({ ...d, elements: [...d.elements, ...copies] }));
    setSelection(copies.map((c) => c.id));
  };
  const nudge = (dx: number, dy: number) => changeDisplay((d) => ({ ...d, elements: d.elements.map((e) => (selection.includes(e.id) ? { ...e, x: e.x + dx, y: e.y + dy } : e)) }));
  const zorder = (front: boolean) => changeDisplay((d) => { const s = d.elements.filter((e) => selection.includes(e.id)); const r = d.elements.filter((e) => !selection.includes(e.id)); return { ...d, elements: front ? [...r, ...s] : [...s, ...r] }; });
  const align = (how: 'left' | 'right' | 'top' | 'bottom' | 'hcenter' | 'vcenter' | 'hdist' | 'vdist') => {
    if (selected.length < 2) return;
    const bbs = selected.map((e) => ({ e, b: bbox(e) }));
    const minX = Math.min(...bbs.map((x) => x.b.x)), maxX = Math.max(...bbs.map((x) => x.b.x + x.b.w));
    const minY = Math.min(...bbs.map((x) => x.b.y)), maxY = Math.max(...bbs.map((x) => x.b.y + x.b.h));
    const pos = new Map<string, { dx: number; dy: number }>();
    if (how === 'hdist' || how === 'vdist') {
      const h = how === 'hdist';
      const sorted = [...bbs].sort((a, b) => (h ? a.b.x - b.b.x : a.b.y - b.b.y));
      const total = sorted.reduce((s, x) => s + (h ? x.b.w : x.b.h), 0);
      const gap = ((h ? maxX - minX : maxY - minY) - total) / (sorted.length - 1);
      let cur = h ? minX : minY;
      for (const x of sorted) { pos.set(x.e.id, h ? { dx: cur - x.b.x, dy: 0 } : { dx: 0, dy: cur - x.b.y }); cur += (h ? x.b.w : x.b.h) + gap; }
    } else for (const { e, b } of bbs) {
      const dx = how === 'left' ? minX - b.x : how === 'right' ? maxX - b.x - b.w : how === 'hcenter' ? (minX + maxX) / 2 - b.x - b.w / 2 : 0;
      const dy = how === 'top' ? minY - b.y : how === 'bottom' ? maxY - b.y - b.h : how === 'vcenter' ? (minY + maxY) / 2 - b.y - b.h / 2 : 0;
      pos.set(e.id, { dx: Math.round(dx), dy: Math.round(dy) });
    }
    changeDisplay((d) => ({ ...d, elements: d.elements.map((e) => { const p = pos.get(e.id); return p ? { ...e, x: e.x + p.dx, y: e.y + p.dy } : e; }) }));
  };
  const addSymbol = (type: string) => {
    const e = newElement(type, display.w / 2, display.h / 2);
    changeDisplay((d) => ({ ...d, elements: [...d.elements, e] }));
    setSelection([e.id]); setEditPage('display');
  };

  // ---------------------------------------------------------- context menus
  const requireEngineer = async () => {
    if (secured) return ensure('edit');
    if (!project.editPasswordHash) return true;
    const pw = await new Promise<string | null>((resolve) => setPwBox({ resolve }));
    if (pw === null) return false;
    if ((await sha256(pw)) !== project.editPasswordHash) { notify('Wrong password', true); return false; }
    return true;
  };
  const tagsOf = (e: Element) => [...new Set(bindings(e).map((b) => b.tag))];
  const alarmCfgItems = (tags: string[], check = false): MenuItem[] => tags.map((t) => ({ label: `Alarms of ${t}…`, onClick: async () => { if (!check || (await requireEngineer())) setAlarmDlg(t); } }));
  const titleOf = (e: Element) => String(e.p.label || e.p.title || e.p.text || SYMBOL.get(e.type)?.label || e.type);

  const editMenu = (ev: { clientX: number; clientY: number }, e: Element | null, pos: { x: number; y: number }) => {
    if (!e) {
      setMenu({ x: ev.clientX, y: ev.clientY, title: display.name, items: [
        { label: 'Paste here', key: 'Ctrl+V', disabled: !clipboard.current.length, onClick: () => { const b0 = clipboard.current.map(bbox); const mx = Math.min(...b0.map((b) => b.x)), my = Math.min(...b0.map((b) => b.y)); paste(clipboard.current, Math.round(pos.x - mx), Math.round(pos.y - my)); } },
        { label: 'Select all', key: 'Ctrl+A', onClick: () => setSelection(display.elements.map((x) => x.id)) },
        { label: 'Add symbol', sub: ['tank', 'pump', 'valve', 'cvalve', 'pipe', 'instrument', 'value', 'lamp', 'button', 'setpoint', 'trend', 'text'].map((t) => ({ label: SYMBOL.get(t)!.label, onClick: () => { const ne = newElement(t, Math.round(pos.x), Math.round(pos.y)); changeDisplay((d) => ({ ...d, elements: [...d.elements, ne] })); setSelection([ne.id]); } })) },
        { sep: true },
        { label: 'Set as start display', disabled: project.startDisplay === display.id, onClick: () => update((p) => ({ ...p, startDisplay: display.id })) },
        { label: 'Display properties', onClick: () => setSelection([]) },
      ] });
      return;
    }
    const tags = tagsOf(e);
    const many = selection.length > 1 && selection.includes(e.id);
    setMenu({ x: ev.clientX, y: ev.clientY, title: many ? `${selection.length} objects` : titleOf(e), items: [
      { label: 'Cut', key: 'Ctrl+X', onClick: () => { clipboard.current = structuredClone(display.elements.filter((x) => selection.includes(x.id) || x.id === e.id)); delSel(); } },
      { label: 'Copy', key: 'Ctrl+C', onClick: () => { clipboard.current = structuredClone(display.elements.filter((x) => selection.includes(x.id) || x.id === e.id)); } },
      { label: 'Paste', key: 'Ctrl+V', disabled: !clipboard.current.length, onClick: () => paste(clipboard.current) },
      { label: 'Duplicate', key: 'Ctrl+D', onClick: () => paste(display.elements.filter((x) => selection.includes(x.id) || x.id === e.id)) },
      { label: 'Delete', key: 'Del', danger: true, onClick: delSel },
      { sep: true },
      { label: 'Bring to front', onClick: () => zorder(true) },
      { label: 'Send to back', onClick: () => zorder(false) },
      ...(many ? [{ label: 'Align', sub: ([['left', 'Left'], ['hcenter', 'Centers'], ['right', 'Right'], ['top', 'Top'], ['vcenter', 'Middles'], ['bottom', 'Bottom'], ['hdist', 'Distribute horizontally'], ['vdist', 'Distribute vertically']] as const).map(([k, l]) => ({ label: l, onClick: () => align(k) })) }] : []),
      ...(tags.length ? [
        { sep: true },
        ...(tags.length === 1 ? alarmCfgItems(tags) : [{ label: 'Configure alarms', sub: alarmCfgItems(tags) }]),
        { label: 'Go to tag', sub: tags.map((t) => ({ label: t, onClick: () => { setTagFilter(t); setEditPage('tags'); } })) },
      ] : []),
      { sep: true },
      { label: 'Object info…', onClick: () => setObjInfo(e) },
    ] });
  };

  const runMenu = (ev: { clientX: number; clientY: number }, e: Element) => {
    const def = SYMBOL.get(e.type);
    const tags = tagsOf(e);
    const ids = project.alarms.filter((a) => tags.some((t) => t.toUpperCase() === a.tag.toUpperCase())).map((a) => a.id);
    const states = engine.alarmsOf(tags);
    const unacked = states.filter((a) => !a.acked && !engine.isShelved(a.def.id));
    const shelvedIds = ids.filter((id) => engine.isShelved(id));
    const items: MenuItem[] = [];
    if (def?.faceplate !== 'none' && def) items.push({ label: 'Open faceplate', onClick: () => setFaceplate(e) });
    if (e.type === 'navbutton' && e.p.target) items.push({ label: 'Open display', onClick: () => (mode === 'run' ? goDisplay(String(e.p.target)) : setDisplayId(String(e.p.target))) });
    if (tags.length) {
      const trendTags = def?.objType ? (OBJECT_TREND[def.objType] ?? []).map((m) => `${String(e.p.obj)}.${m}`) : tags.slice(0, 4);
      items.push({ label: 'Trend', onClick: () => { setPens(trendTags); setRunPage('trends'); } });
      items.push({ sep: true });
      items.push({ label: `Alarms of this object${states.length ? ` (${states.filter((a) => a.active).length} active)` : ''}`, onClick: () => { setAlarmFilter(tags); setRunPage('alarms'); } });
      items.push({ label: 'Acknowledge', disabled: !unacked.length, onClick: () => unacked.forEach((a) => engine.ack(a.def.id)) });
      items.push({ label: 'Shelve alarms', disabled: !ids.length, sub: [15, 60, 480].map((m) => ({ label: m < 60 ? `${m} minutes` : `${m / 60} hour${m === 60 ? "" : "s"}`, onClick: () => ids.forEach((id) => engine.shelve(id, m)) })) });
      if (shelvedIds.length) items.push({ label: 'Unshelve alarms', onClick: () => shelvedIds.forEach((id) => engine.unshelve(id)) });
      items.push({ sep: true });
      items.push({ label: 'Object info…', onClick: () => setObjInfo(e) });
      items.push(tags.length === 1 ? { label: 'Configure alarms…', onClick: async () => { if (await requireEngineer()) setAlarmDlg(tags[0]); } } : { label: 'Configure alarms', sub: alarmCfgItems(tags, true) });
      items.push({ label: 'Copy tag name', sub: tags.map((t) => ({ label: t, onClick: () => void navigator.clipboard?.writeText(t) })) });
    }
    if (!items.length) return;
    setMenu({ x: ev.clientX, y: ev.clientY, title: titleOf(e), items });
  };

  // station services next to the runtime: OPC UA server, partner-station sync
  const [svc, setSvc] = useState<ServiceStatus & { partners?: { station: string; host: string; ok: boolean }[] }>({});
  const patchSvc = useCallback((x: Partial<ServiceStatus>) => setSvc((s) => ({ ...s, ...x })), []);
  const running = engine.state !== 'offline';
  const shareNote = useRef<(n: ShiftNote) => void>(() => undefined);
  const opcKey = JSON.stringify([project.opcua, project.tags.length, project.controllers?.length]);
  useEffect(() => {
    if (!running) return;
    let stop: (() => void) | undefined, cancelled = false;
    void startOpcUa(engine, project, patchSvc).then((s) => { if (cancelled) s(); else stop = s; });
    return () => { cancelled = true; stop?.(); };
  }, [running, opcKey]); // eslint-disable-line react-hooks/exhaustive-deps
  const syncKey = JSON.stringify([project.redundancy, project.name, stationId]);
  useEffect(() => {
    if (!running) return;
    let h: { stop(): void; shareNote(n: ShiftNote): void } | undefined, cancelled = false;
    void startSync(engine, project, stationId, journal, patchSvc).then((x) => { if (cancelled) x.stop(); else { h = x; shareNote.current = x.shareNote; } });
    const t = setInterval(() => { void host?.syncStatus?.().then((ps) => setSvc((s) => ({ ...s, partners: ps ?? undefined }))); }, 5000);
    return () => { cancelled = true; clearInterval(t); h?.stop(); shareNote.current = () => undefined; };
  }, [running, syncKey]); // eslint-disable-line react-hooks/exhaustive-deps

  const runProps = { ctx, eng: engine, navigate: (id: string) => goDisplay(id), openFaceplate: setFaceplate, openTrend: (t: string[], sp: number) => { setPens(t); setSpan(Math.max(60, sp)); setRunPage('trends'); }, confirm, notify, onMenu: runMenu };

  // keyboard
  useEffect(() => {
    const onKey = (ev: KeyboardEvent) => {
      const tgt = ev.target as HTMLElement;
      const typing = tgt.tagName === 'INPUT' || tgt.tagName === 'TEXTAREA' || tgt.tagName === 'SELECT';
      if (ev.key === 'Escape') { setFaceplate(null); setSelection([]); setMenu(null); }
      if (ev.ctrlKey && ev.key.toLowerCase() === 's') { ev.preventDefault(); void doSave(ev.shiftKey); return; }
      if (mode === 'run' && ev.key === 'F2') void enterEdit();
      if (mode === 'run' && ev.altKey && (ev.key === 'ArrowLeft' || ev.key === 'ArrowRight')) {
        ev.preventDefault();
        navHist.current.current = displayId;
        const id = ev.key === 'ArrowLeft' ? navHist.current.goBack() : navHist.current.goFwd();
        if (id) goDisplay(id, { noHistory: true });
        return;
      }
      if (mode !== 'edit' || typing) return;
      if (ev.key === 'F5') { void enterRun(); return; }
      if (editPage !== 'display') return;
      const k = ev.key.toLowerCase();
      if (ev.key === 'Delete' || ev.key === 'Backspace') { ev.preventDefault(); delSel(); }
      else if (ev.ctrlKey && k === 'z') { ev.preventDefault(); if (ev.shiftKey) doRedo(); else doUndo(); }
      else if (ev.ctrlKey && k === 'y') { ev.preventDefault(); doRedo(); }
      else if (ev.ctrlKey && k === 'c') { clipboard.current = structuredClone(selected); }
      else if (ev.ctrlKey && k === 'x') { clipboard.current = structuredClone(selected); delSel(); }
      else if (ev.ctrlKey && k === 'v') { if (clipboard.current.length) paste(clipboard.current); }
      else if (ev.ctrlKey && k === 'd') { ev.preventDefault(); paste(selected); }
      else if (ev.ctrlKey && k === 'a') { ev.preventDefault(); setSelection(display.elements.map((e) => e.id)); }
      else if (ev.key.startsWith('Arrow') && selection.length) {
        ev.preventDefault();
        const st = ev.shiftKey ? 10 : 1;
        nudge(ev.key === 'ArrowLeft' ? -st : ev.key === 'ArrowRight' ? st : 0, ev.key === 'ArrowUp' ? -st : ev.key === 'ArrowDown' ? st : 0);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  // ---------------------------------------------------------- displays
  const addDisplay = () => { const d: Display = { id: uid('d'), name: `Display ${project.displays.length + 1}`, w: display.w, h: display.h, bg: display.bg, elements: [] }; update((p) => ({ ...p, displays: [...p.displays, d] })); setDisplayId(d.id); setEditPage('display'); };
  const dupDisplay = () => { const d: Display = { ...structuredClone(display), id: uid('d'), name: `${display.name} copy` }; d.elements.forEach((e) => { e.id = uid(); }); update((p) => ({ ...p, displays: [...p.displays, d] })); setDisplayId(d.id); };
  const delDisplay = async () => { if (project.displays.length < 2) return; if (!(await confirm(`Delete display "${display.name}"?`))) return; update((p) => ({ ...p, displays: p.displays.filter((d) => d.id !== display.id) })); };
  const moveDisplay = (dir: -1 | 1) => update((p) => { const i = p.displays.findIndex((d) => d.id === display.id); const j = i + dir; if (j < 0 || j >= p.displays.length) return p; const ds = [...p.displays]; [ds[i], ds[j]] = [ds[j], ds[i]]; return { ...p, displays: ds }; });

  const linkLabel = { offline: 'Offline', connecting: 'Connecting…', online: 'Online', error: 'Comm error' }[engine.state];
  const exportCsv = async (csv: string) => { await saveFile(null, csv, `events-${new Date().toISOString().slice(0, 10)}.csv`, 'CSV', 'csv'); };

  // ---------------------------------------------------------- render
  return (
    <div className={`app mode-${mode}`}>
      {!(mode === 'run' && kiosk) && (
        <header className="topbar">
          <div className="brand">StamPLC Operator</div>
          {mode === 'edit' && <>
            <button onClick={() => void doNew()} title="New HMI project">New</button>
            <button onClick={() => void doOpen()} title="Open .splchmi">Open</button>
            <button onClick={() => void doSave()} title="Save (Ctrl+S)">Save{dirty ? ' •' : ''}</button>
            <button onClick={() => void doSave(true)}>Save as</button>
            <select value="" title="Load a demo project" onChange={async (ev) => { const which = ev.target.value; if (!which) return; if (dirty && !(await confirm('Replace the current project with the demo?'))) return; await stopRuntime(); loadProject(which === 'objects' ? demoObjectsHmi() : which === 'plant' ? demoPlantHmi() : demoHmi(), null); }}>
              <option value="">Demo…</option><option value="tank">Tank unit (tags)</option><option value="objects">Heater unit (process objects)</option><option value="plant">Plant: two controllers, display hierarchy</option>
            </select>
            <span className="sep" />
          </>}
          <div className="target">
            <select value={target} disabled={engine.state !== 'offline'} onChange={(e) => setTarget(e.target.value as 'plc' | 'sim')} title="Where live data comes from">
              <option value="sim">Simulator</option>
              <option value="plc">PLC {project.plc.host}</option>
            </select>
            {engine.state === 'offline'
              ? <button className="connect" onClick={() => void startRuntime()}>Connect</button>
              : <button onClick={() => void stopRuntime()}>Disconnect</button>}
            <span className={`pill link-${engine.state}`} title={engine.lastError}>{linkLabel}{engine.state === 'error' ? `: ${engine.lastError}` : ''}</span>
          </div>
          <div className="grow" />
          <span className="file-name">{project.name}{path ? ` · ${path.split(/[\\/]/).pop()}` : ''}</span>
          <button className="about-btn" onClick={() => setAbout(true)} title="About StamPLC Operator">ⓘ About</button>
          <UserPill session={session} secured={secured} onLogin={() => void login()} onLogout={logout} />
          <div className="mode-switch">
            <button className={mode === 'edit' ? 'on' : ''} onClick={() => void (mode === 'run' && enterEdit())} title="Engineering: draw displays (F2 from runtime)">✎ Edit</button>
            <button className={mode === 'run' ? 'on' : ''} onClick={() => void (mode === 'edit' && enterRun())} title="Operate the process (F5)">▶ Runtime</button>
          </div>
        </header>
      )}

      {mode === 'edit' ? (
        <div className="body edit">
          <aside className="left">
            <div className="side-head">Displays <span className="grow" /><button onClick={addDisplay} title="New display">＋</button><button onClick={dupDisplay} title="Duplicate display">⧉</button><button onClick={() => moveDisplay(-1)} title="Move up">▲</button><button onClick={() => moveDisplay(1)} title="Move down">▼</button><button onClick={() => void delDisplay()} title="Delete display">✕</button></div>
            <div className="nav-list">
              {project.displays.map((d) => <div key={d.id} className={`nav-item ${editPage === 'display' && d.id === display.id ? 'sel' : ''}`} onClick={() => { setDisplayId(d.id); setEditPage('display'); setSelection([]); }}>▣ {d.name}{project.startDisplay === d.id ? ' ★' : ''}<span className="dim"> {d.elements.length}</span></div>)}
              <div className={`nav-item ${editPage === 'tags' ? 'sel' : ''}`} onClick={() => setEditPage('tags')}>◈ Tags <span className="dim">{project.tags.length}</span></div>
              <div className={`nav-item ${editPage === 'alarms' ? 'sel' : ''}`} onClick={() => setEditPage('alarms')}>⚠ Alarms <span className="dim">{project.alarms.length}</span></div>
              <div className={`nav-item ${editPage === 'settings' ? 'sel' : ''}`} onClick={() => setEditPage('settings')}>⚙ PLC and project</div>
              <div className={`nav-item ${editPage === 'diag' ? 'sel' : ''}`} onClick={() => setEditPage('diag')}>✚ PLC diagnostics</div>
              <div className={`nav-item ${editPage === 'station' ? 'sel' : ''}`} onClick={() => setEditPage('station')}>☷ Station: users, historian</div>
            </div>
            <div className="side-tabs">
              <button className={leftTab === 'library' ? 'on' : ''} onClick={() => setLeftTab('library')}>Symbols</button>
              <button className={leftTab === 'tags' ? 'on' : ''} onClick={() => setLeftTab('tags')}>Tags</button>
              <button className={leftTab === 'objects' ? 'on' : ''} onClick={() => setLeftTab('objects')}>Objects</button>
            </div>
            {leftTab === 'objects' ? (
              <div className="tag-drag">
                {(project.objects ?? []).map((o) => (
                  <div key={o.name} className="tag-item" draggable onDragStart={(e) => e.dataTransfer.setData('application/x-hmi-object', o.name)} title={`${o.comment ?? ''}\nDrag onto the display`}>
                    <span>{o.name}</span><span className="dim">{o.type.replace('DCS_', '')}{o.area ? ` · ${o.area}` : ''}</span>
                  </div>
                ))}
                {!project.objects?.length && <p className="hint">No process objects. Add them in StamPLC Engineering (Objects) and re-import.</p>}
              </div>
            ) : leftTab === 'library' ? <Palette ctx={ctx} onAdd={addSymbol} /> : (
              <div className="tag-drag">
                {project.tags.map((t) => (
                  <div key={t.name} className={`tag-item ${t.table ? '' : 'unreach'}`} draggable={!!t.table} onDragStart={(e) => e.dataTransfer.setData('application/x-hmi-tag', t.name)} title={t.table ? `${t.comment ?? ''}\nDrag onto the display` : 'No Modbus register: the HMI cannot read this tag'}>
                    <span>{t.name}</span><span className="dim">{t.type}{t.writable ? ' ✎' : ''}</span>
                  </div>
                ))}
                {!project.tags.length && <p className="hint">Import the engineering project under PLC and project.</p>}
              </div>
            )}
          </aside>
          <main className="center">
            {editPage === 'display' && <>
              <div className="toolbar">
                <button onClick={doUndo} disabled={!undo.current.length} title="Undo (Ctrl+Z)">↶</button>
                <button onClick={doRedo} disabled={!redo.current.length} title="Redo (Ctrl+Y)">↷</button>
                <span className="sep" />
                <button onClick={delSel} disabled={!selection.length} title="Delete (Del)">Delete</button>
                <button onClick={() => paste(selected)} disabled={!selection.length} title="Duplicate (Ctrl+D)">Duplicate</button>
                <button onClick={() => zorder(true)} disabled={!selection.length} title="Bring to front">Front</button>
                <button onClick={() => zorder(false)} disabled={!selection.length} title="Send to back">Back</button>
                <span className="sep" />
                {([['left', '⇤'], ['hcenter', '↔'], ['right', '⇥'], ['top', '⤒'], ['vcenter', '↕'], ['bottom', '⤓'], ['hdist', '⋯'], ['vdist', '⋮']] as const).map(([k, l]) => <button key={k} disabled={selected.length < 2} onClick={() => align(k)} title={`Align ${k}`}>{l}</button>)}
                <span className="sep" />
                <label className="chk"><input type="checkbox" checked={grid} onChange={(e) => setGrid(e.target.checked)} /> Grid</label>
                <button onClick={() => { setFitZoom(false); setZoom((z) => Math.max(0.3, z / 1.2)); }}>−</button>
                <span className="zoom">{Math.round(zoom * 100)}%</span>
                <button onClick={() => { setFitZoom(false); setZoom((z) => Math.min(3, z * 1.2)); }}>＋</button>
                <button className={fitZoom ? 'on' : ''} onClick={() => setFitZoom(true)}>Fit</button>
                <span className="grow" />
                <button onClick={() => update((p) => ({ ...p, startDisplay: display.id }))} disabled={project.startDisplay === display.id} title="Show this display first in runtime">★ Start display</button>
              </div>
              <div className="canvas-host" ref={mainRef}>
                <EditCanvas project={project} display={display} ctx={ctx} selection={selection} setSelection={setSelection} change={changeDisplay} grid={grid} zoom={zoom} onMenu={editMenu} />
              </div>
            </>}
            {editPage === 'tags' && <TagsPage project={project} update={update} eng={engine} live={engine.state !== 'offline'} filter={tagFilter} setFilter={setTagFilter} onAlarmCfg={setAlarmDlg} />}
            {editPage === 'diag' && <DiagnosticsPage project={project} sim={sim} eng={engine} confirm={confirm} simTarget={target === 'sim'} onStartSim={() => startRuntime('sim')} />}
            {editPage === 'station' && <StationPage project={project} update={update} historian={historian} dataLocation={host ? `Documents/StamPLC Operator/${store.location}` : 'memory (browser build)'} openData={host ? () => void openDataFolder() : undefined} isAdmin={allowed('admin')} extra={<ServicesSection project={project} update={update} lock={!allowed('admin') && (project.users?.length ?? 0) > 0} status={svc} />} />}
            {editPage === 'alarms' && <AlarmDefsPage project={project} update={update} onAlarmCfg={setAlarmDlg} />}
            {editPage === 'settings' && <SettingsPage project={project} update={update} eng={engine} actions={{
              importFile: () => void importFile(), importPlc: () => void importPlc(), reimport: () => void reimport(), discover,
              setPassword: async (pw) => { const h = pw ? await sha256(pw) : undefined; update((p) => ({ ...p, editPasswordHash: h })); notify(pw ? 'Password set' : 'Password removed'); },
            }} extra={<ControllersSection project={project} update={update} actions={{
              addController: () => void addController(),
              reimportController: (id) => void reimportController(id),
              removeController: (id) => void (async () => { const c = project.controllers?.find((x) => x.id === id); if (c && (await confirm(`Remove controller ${c.name} (${id}) with its ${project.tags.filter((t) => t.plc === id).length} tags? Displays bound to them will show ###.`))) { update((p) => removeController(p, id)); audit({ action: 'remove controller', target: id }); } })(),
            }} />} />}
          </main>
          {editPage === 'display' && <aside className="right"><PropertyPanel project={project} display={display} selection={selection} change={changeDisplay} onDisplay={changeDisplay} onAlarmCfg={setAlarmDlg} /></aside>}
        </div>
      ) : (
        <div className="body run">
          <AlarmBanner eng={engine} onOpen={() => setRunPage('alarms')} blink={ctx.blink} />
          <nav className="run-nav">
            {childDisplays(project, undefined).map((d) => <button key={d.id} className={runPage === 'display' && displayPath(project, display.id)[0]?.id === d.id ? 'on' : ''} onClick={() => goDisplay(d.id)}>{d.name}</button>)}
            <span className="grow" />
            {(project.controllers?.length ?? 0) > 0 && <button className={runPage === 'network' ? 'on' : ''} onClick={() => setRunPage('network')}>Network</button>}
            <button className={runPage === 'shiftlog' ? 'on' : ''} onClick={() => setRunPage('shiftlog')}>Shift log</button>
            <button className={runPage === 'diag' ? 'on' : ''} onClick={() => setRunPage('diag')}>PLC diagnostics</button>
            <button className={runPage === 'alarms' ? 'on' : ''} onClick={() => { setAlarmFilter(undefined); setRunPage('alarms'); }}>Alarms{engine.unackedCount() ? ` (${engine.unackedCount()})` : ''}</button>
            <button className={runPage === 'events' ? 'on' : ''} onClick={() => setRunPage('events')}>Events</button>
            <button className={runPage === 'soe' ? 'on' : ''} onClick={() => setRunPage('soe')} title="Time-stamped events recorded in the PLC (firmware 0.5)">SOE</button>
            <button className={runPage === 'kpi' ? 'on' : ''} onClick={() => setRunPage('kpi')}>Alarm KPIs</button>
            {allowed('shelve') && <button className={runPage === 'audit' ? 'on' : ''} onClick={() => setRunPage('audit')}>Audit trail</button>}
            <button className={runPage === 'trends' ? 'on' : ''} onClick={() => { if (!pens.length) setPens(project.tags.filter((t) => t.table && t.type !== 'BOOL').slice(0, 2).map((t) => t.name)); setRunPage('trends'); }}>Trend viewer</button>
            {sim && !simPanel && <button onClick={() => setSimPanel(true)}>Simulator</button>}
            {kiosk && <button onClick={() => void enterEdit()}>✎ Edit</button>}
            {kiosk && <UserPill session={session} secured={secured} onLogin={() => void login()} onLogout={logout} />}
          </nav>
          <main className="center" ref={runPage === 'display' ? mainRef : undefined}>
            {runPage === 'display' && <NavBar project={project} current={display.id} canBack={navHist.current.back.length > 0} canFwd={navHist.current.fwd.length > 0}
              onBack={() => { navHist.current.current = displayId; const id = navHist.current.goBack(); if (id) goDisplay(id, { noHistory: true }); }}
              onFwd={() => { navHist.current.current = displayId; const id = navHist.current.goFwd(); if (id) goDisplay(id, { noHistory: true }); }}
              go={(id) => goDisplay(id)} favourites={favs} toggleFav={toggleFav} />}
            {runPage === 'display' && display.kind === 'group' && <GroupDisplay display={display} ctx={ctx} eng={engine} confirm={confirm} onTrend={(t) => { setPens(t); setSpan(900); setRunPage('trends'); }} />}
            {runPage === 'display' && display.kind !== 'group' && <RunCanvas {...runProps} display={display} zoom={zoom} />}
            {runPage === 'alarms' && <AlarmPage eng={engine} filter={alarmFilter} clearFilter={() => setAlarmFilter(undefined)} displayFor={(a) => displaysForAlarm(project, a, (e) => bindings(e).map((b) => b.tag))[0]?.id} onGoto={(id) => goDisplay(id)} />}
            {runPage === 'network' && <NetworkPage eng={engine} station={stationId} onDiag={(id) => { if (id === MAIN_PLC) setRunPage('diag'); }} onAlarms={(t) => { setAlarmFilter(t); setRunPage('alarms'); }} />}
            {runPage === 'shiftlog' && <ShiftLogPage project={project} journal={journal} eng={engine} station={stationId} user={userName} canWrite={allowed('operate')} onNote={(n) => shareNote.current(n)} />}
            {runPage === 'diag' && <DiagnosticsPage project={project} sim={sim} eng={engine} confirm={confirm} simTarget={target === 'sim'} onStartSim={() => startRuntime('sim')} />}
            {runPage === 'soe' && <SoePage eng={engine} journal={journal} project={project} update={allowed('edit') ? update : undefined} onExport={(c) => void saveFile(null, c, `soe-${new Date().toISOString().slice(0, 10)}.csv`, 'CSV', 'csv')} />}
            {runPage === 'events' && <EventPage eng={engine} onExport={(c) => void exportCsv(c)} />}
            {runPage === 'trends' && <TrendPage project={project} ctx={ctx} pens={pens} setPens={setPens} span={span} setSpan={setSpan} historian={historian} update={allowed('operate') ? update : undefined} onExport={(c, n) => void saveFile(null, c, n, 'CSV', 'csv')} />}
            {runPage === 'kpi' && <KpiPage journal={journal} eng={engine} onExport={(c) => void saveFile(null, c, `alarm-kpi-${new Date().toISOString().slice(0, 10)}.csv`, 'CSV', 'csv')} />}
            {runPage === 'audit' && <AuditPage journal={journal} onExport={(c) => void saveFile(null, c, `audit-${new Date().toISOString().slice(0, 10)}.csv`, 'CSV', 'csv')} />}
            {faceplate && runPage === 'display' && <FaceplateView e={faceplate} ctx={ctx} eng={engine} onClose={() => setFaceplate(null)} confirm={confirm} onTrend={(t) => { setPens(t); setSpan(900); setRunPage('trends'); setFaceplate(null); }} />}
            {sim && simPanel && <SimPanel sim={sim} onClose={() => setSimPanel(false)} />}
            {popups.map((pp) => { const d = project.displays.find((x) => x.id === pp.display); return d ? <PopupWindow key={pp.id} popup={pp} display={d} run={runProps}
              onClose={() => setPopups((ps) => ps.filter((x) => x.id !== pp.id))} onMove={(x, y) => setPopups((ps) => ps.map((q) => (q.id === pp.id ? { ...q, x, y } : q)))}
              onFront={() => setPopups((ps) => (ps[ps.length - 1]?.id === pp.id ? ps : [...ps.filter((x) => x.id !== pp.id), pp]))} /> : null; })}
          </main>
          <footer className="statusbar">
            <span className={`pill link-${engine.state}`}>{linkLabel}</span>
            <span>{engine.linkName}</span>
            {engine.state === 'online' && <span>poll {engine.cycleMs} ms</span>}
            {engine.state === 'error' && <span className="red">{engine.lastError}</span>}
            {engine.hbError && <span className="red" title="heartbeat">heartbeat: {engine.hbError}</span>}
            <span className="grow" />
            <span>{session ? `${session.user} (${ROLE_LABEL[session.role]})` : secured ? 'not logged in: view only' : ''}</span>
            <span>{project.name}</span>
            <span className="mono">{new Date(now).toLocaleString()}</span>
          </footer>
        </div>
      )}

      {toast && <div className={`toast ${toast.err ? 'err' : ''}`} onClick={() => setToast(null)}>{toast.msg}</div>}
      {about && <AboutDialog tool="operator" onClose={() => setAbout(false)} />}
      {confirmBox && (
        <div className="modal-bg"><div className="modal">
          <h3>Confirm</h3><p>{confirmBox.text}</p>
          <div className="modal-btns"><button onClick={() => { confirmBox.resolve(false); setConfirmBox(null); }}>Cancel</button><button className="primary" autoFocus onClick={() => { confirmBox.resolve(true); setConfirmBox(null); }}>OK</button></div>
        </div></div>
      )}
      {menu && <ContextMenu m={menu} onClose={() => setMenu(null)} />}
      {objInfo && <ObjectInfo e={objInfo} project={project} eng={engine} onClose={() => setObjInfo(null)} onTrend={(t) => { setObjInfo(null); setPens(t); if (mode === 'run') setRunPage('trends'); }} onAlarmCfg={async (t) => { if (mode === 'edit' || (await requireEngineer())) { setObjInfo(null); setAlarmDlg(t); } }} />}
      {alarmDlg && (() => { const t = project.tags.find((x) => x.name.toUpperCase() === alarmDlg.toUpperCase()); return t ? <TagAlarmDialog project={project} tag={t} onClose={() => setAlarmDlg(null)} onSave={(alarms) => { update((p) => ({ ...p, alarms })); engine.log('SYSTEM', `Alarm configuration of ${t.name} changed`); audit({ action: 'alarm configuration', target: t.name }); setAlarmDlg(null); notify(`Alarms of ${t.name} saved`); }} /> : null; })()}
      {loginBox && project.users && <LoginDialog users={project.users} onCancel={() => { loginBox.resolve(false); setLoginBox(null); }} onLogin={(u) => {
        setSession({ user: u.name, role: u.role, fullName: u.fullName }); engine.lastLoginRole = u.role; engine.user = u.name;
        journal.audit({ time: new Date().toISOString(), user: u.name, station: stationId, action: 'login', detail: ROLE_LABEL[u.role] });
        engine.log('SYSTEM', `${u.name} logged in (${ROLE_LABEL[u.role]})`);
        loginBox.resolve(true); setLoginBox(null);
      }} />}
      {pwBox && <PasswordBox onDone={(pw) => { pwBox.resolve(pw); setPwBox(null); }} />}
    </div>
  );
}

function UserPill({ session, secured, onLogin, onLogout }: { session: Session | null; secured: boolean; onLogin(): void; onLogout(): void }) {
  if (!secured) return null;
  return (
    <span className="user-pill">
      {session ? <><span title={ROLE_LABEL[session.role]}>👤 {session.user}</span><button onClick={onLogout}>Log off</button><button onClick={onLogin}>Switch</button></> : <button onClick={onLogin}>Log in</button>}
    </span>
  );
}

function PasswordBox({ onDone }: { onDone(pw: string | null): void }) {
  const [pw, setPw] = useState('');
  return (
    <div className="modal-bg"><div className="modal">
      <h3>Edit mode is locked</h3>
      <input type="password" autoFocus value={pw} onChange={(e) => setPw(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && onDone(pw)} placeholder="password" />
      <div className="modal-btns"><button onClick={() => onDone(null)}>Cancel</button><button className="primary" onClick={() => onDone(pw)}>Unlock</button></div>
    </div></div>
  );
}

export { demoPlcProject, demoObjectsPlcProject };
