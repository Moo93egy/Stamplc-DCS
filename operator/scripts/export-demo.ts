// Writes the demo files: npx tsx scripts/export-demo.ts <outdir>
import fs from 'node:fs';
import path from 'node:path';
import { demoHmi, demoPlcProject } from '../src/core/demo';
const out = process.argv[2] ?? '.';
fs.writeFileSync(path.join(out, 'demo-plc.splcproj'), JSON.stringify(demoPlcProject(), null, 1));
fs.writeFileSync(path.join(out, 'demo.splchmi'), JSON.stringify(demoHmi(), null, 1));
console.log('written to', out);
