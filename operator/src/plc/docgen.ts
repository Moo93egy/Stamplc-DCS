// Project documentation: one printable HTML document (title block, contents, hardware and I/O list,
// remote I/O, peer links, communication, variable list, process objects, tasks, program listings,
// cross reference, loop-check status). The desktop app prints it to PDF; the browser build saves HTML.
import { generateSources, type Project } from './project';
import { IO_CHANNELS, normAddr } from './tags';
import { crossReference } from './xref';
import { assignObjectRegisters, objectType } from './objects';
import { loopCheckRows, rioPoll, rioType } from './remoteio';
import { FC_LABEL } from './devconfig';

export interface DocOptions {
  sections?: Partial<Record<DocSection, boolean>>;
  author?: string;
  revision?: string;
  buildHash?: string;
  date?: Date;
}
export type DocSection = 'hardware' | 'remoteio' | 'peers' | 'comms' | 'tags' | 'objects' | 'tasks' | 'pous' | 'xref' | 'loopcheck';
export const DOC_SECTIONS: { id: DocSection; label: string }[] = [
  { id: 'hardware', label: 'Hardware and I/O list' }, { id: 'remoteio', label: 'Remote I/O' }, { id: 'peers', label: 'Peer links' },
  { id: 'comms', label: 'Communication' }, { id: 'tags', label: 'Variable list' }, { id: 'objects', label: 'Process objects' },
  { id: 'tasks', label: 'Task list' }, { id: 'pous', label: 'Program listings' }, { id: 'xref', label: 'Cross reference' },
  { id: 'loopcheck', label: 'Loop-check status' },
];

const esc = (s: unknown) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]!));
const table = (head: string[], rows: unknown[][]) => rows.length
  ? `<table><thead><tr>${head.map((h) => `<th>${esc(h)}</th>`).join('')}</tr></thead><tbody>${rows.map((r) => `<tr>${r.map((c) => `<td>${esc(c)}</td>`).join('')}</tr>`).join('')}</tbody></table>`
  : '<p class="none">None.</p>';

export function projectDocument(p: Project, o: DocOptions = {}): string {
  const on = (s: DocSection) => o.sections?.[s] !== false;
  const date = o.date ?? new Date();
  const tags = p.tags ?? [];
  const toc: string[] = [];
  const parts: string[] = [];
  let n = 0;
  const section = (id: DocSection, title: string, body: string) => { if (!on(id)) return; n++; toc.push(`<li><a href="#s${n}">${n}. ${esc(title)}</a></li>`); parts.push(`<section id="s${n}"><h2>${n}. ${esc(title)}</h2>${body}</section>`); };

  // hardware
  const hw = IO_CHANNELS.map((c) => { const t = tags.find((x) => normAddr(x.io) === c.addr); return [c.addr, c.type, c.group, c.signal, t?.name ?? '', t?.comment ?? '']; });
  section('hardware', 'Hardware and I/O list', `<p>Resource StamPLC (M5Stack Stamp-S3A, ESP32-S3FN8, 8 MB flash). Device ${esc(p.device.connection?.address ?? '')}</p>${table(['Address', 'Type', 'Group', 'Signal', 'Tag', 'Comment'], hw)}`);

  // remote I/O
  const rio = p.remoteIo ?? [];
  const polls = rioPoll(rio);
  section('remoteio', 'Remote I/O', rio.length ? rio.map((m, i) => {
    const t = rioType(m.type);
    const pe = polls[i];
    return `<h3>${esc(m.name)}: ${esc(t?.label ?? m.type)}</h3><p>${m.via === 'tcp' ? `Modbus TCP ${esc(m.host)}:${m.port || 502}` : 'Modbus RTU on RS485'}, unit ${m.unit}, ${esc(FC_LABEL[pe?.fc ?? 0] ?? '')} from ${pe?.start ?? ''}, every ${m.periodMs} ms. Quality: ${esc(m.name)}_OK. ${esc(m.comment ?? '')}</p>`
      + table(['Channel', 'Signal', 'Scaling', 'Comment'], Array.from({ length: t?.channels ?? 0 }, (_, k) => { const c = m.channels[k] ?? {}; return [k + 1, c.obj ? `${c.obj}.RAW (object)` : c.tag ?? '', t?.raw && (c.tag || c.obj) ? `${t.raw.lo}..${t.raw.hi} → ${c.euLo ?? t.raw.eu[0]}..${c.euHi ?? t.raw.eu[1]}` : '', c.comment ?? '']; }));
  }).join('') : '<p class="none">No remote I/O modules.</p>');

  // peers
  const peers = p.peers ?? [];
  section('peers', 'Peer links (lateral communication)', peers.length ? peers.map((l) => `<h3>${esc(l.name)} → ${esc(l.host)}:${l.port || 502}</h3><p>Unit ${l.unit || 1}, every ${l.periodMs} ms${l.project ? `, peer project ${esc(l.project)}` : ''}. Quality: ${esc(l.name)}_OK.</p>`
    + table(['Direction', 'Local tag', 'Peer value', 'Table', 'Register'], l.items.map((it) => [it.dir, it.local, it.remote ?? '', it.table, it.reg]))).join('') : '<p class="none">No peer links.</p>');

  // comms
  const c = p.comms;
  const commsBody = c ? `<ul>
    <li>Network: ${c.net.dhcp ? 'DHCP' : `${esc(c.net.ip)} / ${esc(c.net.mask)}, gateway ${esc(c.net.gw)}`}${c.net.hostname ? `, host name ${esc(c.net.hostname)}` : ''}${c.ntp ? `, time server ${esc(c.ntp)}` : ''}</li>
    <li>RS485: ${esc(c.rs485.mode)}${c.rs485.mode !== 'device' && c.rs485.mode !== 'off' ? `, ${c.rs485.baud} ${c.rs485.parity} ${c.rs485.stop}, unit ${c.rs485.unitId}` : ''}</li>
    <li>Modbus TCP server: ${c.modbusTcp.server ? `on, port ${c.modbusTcp.port}, unit ${c.modbusTcp.unitId}` : 'off'}${c.allowWrite?.length ? `, writes only from ${esc(c.allowWrite.join(', '))}` : ''}</li>
    <li>CAN: ${c.can.enabled ? `${c.can.bitrate / 1000} kbit/s, ${c.can.rx.length} receive, ${c.can.tx.length} transmit` : 'off'}</li>
    <li>Fail-safe outputs: ${esc(Object.entries(c.failsafe ?? {}).filter(([, m]) => m !== 'off').map(([a, m]) => `${a} ${m}`).join(', ') || 'all off on STOP/FAULT')}</li></ul>`
    + `<h3>Modbus map (server)</h3>${table(['Tag', 'Type', 'Register', 'Client may write'], tags.filter((t) => t.modbus).map((t) => [t.name, t.type, t.modbus, t.modbusWrite ? 'yes' : '']))}`
    + `<h3>Poll list (master)</h3>${table(['Via', 'Host', 'Unit', 'Function', 'Start', 'Tag', 'Period ms', 'Status'], c.poll.map((x) => [x.via, x.host ?? '', x.unit, FC_LABEL[x.fc] ?? x.fc, x.start, x.tag, x.periodMs, x.statusTag ?? '']))}`
    : '<p class="none">Device defaults.</p>';
  section('comms', 'Communication', commsBody);

  // tags
  section('tags', 'Variable list', table(['Name', 'Type', 'Address', 'Initial', 'Attr.', 'Modbus', 'Comment'], tags.map((t) => [t.name, t.type, t.io ?? '', t.init ?? '', [t.retain ? 'RETAIN' : '', t.constant ? 'CONSTANT' : ''].filter(Boolean).join(' '), t.modbus ? `${t.modbus}${t.modbusWrite ? ' (w)' : ''}` : '', t.comment ?? ''])));

  // objects
  const objs = assignObjectRegisters(p.objects ?? []);
  section('objects', 'Process objects', table(['Name', 'Type', 'Area', 'Unit', 'Holding registers', 'Comment'], objs.map((x) => [x.name, objectType(x.type)?.title ?? x.type, x.area ?? '', x.unit ?? '', x.hr !== undefined ? `${x.hr}…${x.hr + 49}` : '', x.comment ?? ''])));

  // tasks
  section('tasks', 'Task list', table(['Task', 'Interval ms', 'Priority', 'Watchdog ms', 'Programs'], p.tasks.map((t) => [t.name, t.intervalMs, t.priority, t.watchdogMs ?? `${t.intervalMs * 2} (default)`, t.programs.join(', ')])));

  // POUs
  const gen = generateSources(p).sources;
  section('pous', 'Program listings', p.pous.map((pou) => {
    const src = gen.find((s) => s.pouId === pou.id);
    const lang = { ST: 'Structured Text', FBD: 'Function Block Diagram', LD: 'Ladder Diagram', SFC: 'Sequential Function Chart' }[pou.lang];
    return `<h3>${esc(pou.kind)} ${esc(pou.name)} <small>${lang}${pou.lang !== 'ST' ? ', shown as the generated ST' : ''}</small></h3>${pou.comment ? `<p>${esc(pou.comment)}</p>` : ''}<pre>${esc(src?.text ?? `${pou.vars}\n${pou.st ?? ''}`)}</pre>`;
  }).join(''));

  // xref
  const xr = crossReference(p, tags.map((t) => t.name));
  const xrows = [...xr.values()].filter((e) => e.scope === 'Global').sort((a, b) => a.name.localeCompare(b.name)).map((e) => [e.name, e.uses.filter((u) => u.access === 'read').map((u) => u.pou).filter((v, i, a) => a.indexOf(v) === i).join(', '), e.uses.filter((u) => u.access === 'write').map((u) => u.pou).filter((v, i, a) => a.indexOf(v) === i).join(', '), e.uses.length ? '' : 'not used']);
  section('xref', 'Cross reference (globals)', table(['Variable', 'Read in', 'Written in', ''], xrows));

  // loop check
  const onboard = tags.filter((t) => t.io && IO_CHANNELS.some((ch) => ch.addr === normAddr(t.io))).map((t) => ({ io: normAddr(t.io)!, tag: t.name, comment: t.comment }));
  const rows = loopCheckRows(rio, onboard, p.loopChecks);
  const done = rows.filter((r) => r.check?.result === 'ok').length;
  section('loopcheck', 'Loop-check status', `<p>${done} of ${rows.length} channels checked OK.</p>${table(['Module', 'Channel', 'Kind', 'Signal', 'Result', 'Checked by', 'Date', 'Note'], rows.map((r) => [r.module, r.channel, r.kind, r.signal, r.check?.result ?? 'open', r.check?.by ?? '', r.check ? new Date(r.check.at).toLocaleString() : '', r.check?.note ?? '']))}`);

  return `<!DOCTYPE html><html><head><meta charset="utf-8"><title>${esc(p.name)}: project documentation</title><style>${DOC_CSS}</style></head><body>
<div class="titleblock">
  <div class="tb-name"><div class="tb-label">Project</div><div class="tb-big">${esc(p.name)}</div><div>${esc(p.description ?? '')}</div></div>
  <table class="tb"><tr><td>Document</td><td>Project documentation</td></tr><tr><td>Controller</td><td>StamPLC (IEC 61131-3)</td></tr>
  <tr><td>Date</td><td>${esc(date.toLocaleString())}</td></tr><tr><td>Revision</td><td>${esc(o.revision ?? '')}</td></tr><tr><td>Author</td><td>${esc(o.author ?? '')}</td></tr>
  <tr><td>Build</td><td>${esc(o.buildHash ?? 'not built')}</td></tr><tr><td>Project id</td><td class="mono">${esc(p.id)}</td></tr></table>
</div>
<h2>Contents</h2><ol class="toc">${toc.join('')}</ol>
${parts.join('\n')}
<footer>Generated by StamPLC Engineering</footer>
</body></html>`;
}

const DOC_CSS = `
@page { size: A4; margin: 14mm 12mm 16mm 12mm; }
body { font: 10pt/1.35 "Segoe UI", Arial, sans-serif; color: #111; }
h2 { font-size: 14pt; border-bottom: 2px solid #1d63b8; padding-bottom: 2px; margin-top: 22px; }
section { break-before: page; }
section:first-of-type { break-before: auto; }
h3 { font-size: 11pt; margin: 14px 0 4px; }
h3 small { font-weight: 400; color: #555; }
table { border-collapse: collapse; width: 100%; margin: 4px 0 10px; }
th, td { border: 1px solid #9aa4ae; padding: 2px 5px; text-align: left; vertical-align: top; font-size: 9pt; }
th { background: #e3e8ee; }
tr { break-inside: avoid; }
pre { font: 8.5pt/1.3 Consolas, monospace; background: #f5f6f8; border: 1px solid #c9d0d8; padding: 6px; white-space: pre-wrap; }
.none { color: #666; font-style: italic; }
.titleblock { display: flex; gap: 16px; border: 2px solid #1b2026; padding: 10px; margin-bottom: 10px; }
.tb-name { flex: 1; }
.tb-label { font-size: 8pt; color: #555; text-transform: uppercase; }
.tb-big { font-size: 18pt; font-weight: 700; }
.tb { width: 320px; margin: 0; }
.tb td:first-child { width: 90px; background: #f0f2f5; }
.mono { font-family: Consolas, monospace; font-size: 8pt; }
.toc a { color: #1d63b8; text-decoration: none; }
footer { margin-top: 20px; font-size: 8pt; color: #666; }
`;
