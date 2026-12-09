// v0.2 screenshot driver: electron scripts/shots2.cjs <outdir>
const { app, BrowserWindow } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const out = process.argv[process.argv.length - 1];
app.commandLine.appendSwitch('no-sandbox');
app.whenReady().then(async () => {
  const win = new BrowserWindow({ width: 1560, height: 940, show: true, webPreferences: { backgroundThrottling: false, preload: path.join(__dirname, '..', 'electron', 'preload.cjs'), contextIsolation: true } });
  win.webContents.on('console-message', (_e, level, msg) => { if (level >= 2) console.log('console:', msg); });
  await win.loadFile(path.join(__dirname, '..', 'dist', 'index.html'));
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const js = (code) => win.webContents.executeJavaScript(code);
  const click = (text, sel = 'button, .nav-item') => js(`(() => { const el = [...document.querySelectorAll(${JSON.stringify(sel)})].find(e => e.textContent.trim().includes(${JSON.stringify(text)})); if (el) { el.click(); return true; } return false; })()`);
  const shot = async (name) => { await sleep(700); const img = await win.webContents.capturePage(); fs.writeFileSync(path.join(out, name + '.png'), img.toPNG()); console.log('shot', name); };
  const ctx = (sel, match) => js(`(() => { const el = [...document.querySelectorAll(${JSON.stringify(sel)})].find(g => ${match}); if (!el) return false; const r = el.getBoundingClientRect(); el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, clientX: r.x + r.width / 2, clientY: r.y + r.height / 2 })); return true; })()`);
  const hover = (text) => js(`(() => { const el = [...document.querySelectorAll('.ctx-item')].find(e => e.textContent.trim().startsWith(${JSON.stringify(text)})); if (!el) return false; el.dispatchEvent(new MouseEvent('mouseover', { bubbles: true })); return true; })()`);
  const esc = () => js(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))`);
  await js(`localStorage.clear()`); await win.reload(); await sleep(1500);
  // 1. edit context menu on the pump, with the Align submenu
  console.log('ctx', await ctx('svg.canvas .el', `g.textContent.includes('P-101')`));
  await sleep(200); console.log('hover', await hover('Align'));
  await shot('13-edit-context-menu');
  await esc();
  // 2. background menu with Add symbol submenu
  await js(`(() => { const s = document.querySelector('svg.canvas'); const r = s.getBoundingClientRect(); s.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, clientX: r.x + 300, clientY: r.y + 560 })); })()`);
  await sleep(200); await hover('Add symbol');
  await shot('14-edit-background-menu');
  await esc();
  // 3. palette with the new groups
  await click('Symbols', '.side-tabs button');
  await shot('15-symbol-library');
  // 4. alarm config from tag table
  await click('Tags', '.nav-item');
  await sleep(300);
  await js(`(() => { const row = [...document.querySelectorAll('.grid.tags tr')].find(r => r.cells[0] && r.cells[0].textContent.trim() === 'Level'); row && row.querySelector('button.mini')?.click(); })()`);
  await shot('16-tag-alarm-dialog');
  await click('Cancel', '.modal button');
  await click('Alarms', '.nav-item');
  await shot('17-alarm-list-config');
  // 5. diagnostics (edit side, simulator)
  await click('PLC diagnostics', '.nav-item');
  await sleep(300); await click('Start simulator', '.page-head button');
  await sleep(2500);
  await shot('18-plc-diagnostics');
  // 6. runtime
  await click('Tank unit', '.nav-item');
  await click('Runtime', '.mode-switch button');
  await sleep(1500);
  await js(`(() => { const t = [...document.querySelectorAll('.run-click')].find(g => g.textContent.trim() === 'START'); t && t.dispatchEvent(new MouseEvent('click', { bubbles: true })); })()`);
  await sleep(300); await click('OK', '.modal button');
  await js(`(() => { const r = document.querySelectorAll('.sim-panel input[type=range]')[0]; const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set; set.call(r, '60'); r.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  await sleep(8000);
  console.log('rctx', await ctx('svg .el', `g.textContent.includes('T-100')`));
  await sleep(200); await hover('Shelve');
  await shot('19-runtime-context-menu');
  await esc();
  await ctx('svg .el', `g.textContent.includes('P-101')`);
  await sleep(200); await click('Object info', '.ctx-item');
  await shot('20-object-info');
  await click('Close', '.modal button');
  await click('Alarms', '.run-nav button');
  await sleep(300);
  await js(`(() => { const b = [...document.querySelectorAll('.shelve-wrap button')][0]; b && b.click(); })()`);
  await shot('21-alarm-shelve');
  await click('PLC diagnostics', '.run-nav button');
  await sleep(2500);
  await js(`document.querySelector('.sim-panel .fp-head button')?.click()`);
  await shot('22-runtime-diagnostics');
  await click('Tank unit', '.run-nav button');
  await sleep(1500);
  await shot('23-runtime-new-symbols');
  app.quit();
});
