// About window screenshot: xvfb-run electron --no-sandbox scripts/shot-about.cjs <outdir> <name> <menu|button>
const { app, BrowserWindow } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const [out, name, how] = process.argv.slice(-3);
app.whenReady().then(async () => {
  const win = new BrowserWindow({ width: 1400, height: 860, show: true, webPreferences: { preload: path.join(__dirname, '..', 'electron', 'preload.cjs'), contextIsolation: true } });
  win.webContents.on('console-message', (_e, level, msg) => { if (level >= 2) console.log('console:', msg); });
  await win.loadFile(path.join(__dirname, '..', 'dist', 'index.html'));
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const js = (code) => win.webContents.executeJavaScript(code);
  await sleep(1500);
  if (how === 'menu') {
    await js(`(() => { const x = [...document.querySelectorAll('.menu')].find(e => e.textContent.startsWith('Help')); x && x.click(); })()`); await sleep(200);
    console.log('menu', await js(`(() => { const el = [...document.querySelectorAll('.mitem')].find(e => e.textContent.includes('About')); if (el) { el.click(); return true; } return false; })()`));
  } else {
    console.log('btn', await js(`(() => { const el = document.querySelector('.about-btn'); if (el) { el.click(); return true; } return false; })()`));
  }
  await sleep(700);
  const img = await win.webContents.capturePage(); fs.writeFileSync(path.join(out, name + '.png'), img.toPNG());
  app.quit();
});
