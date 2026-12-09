import { readFileSync, writeFileSync } from 'node:fs';
import { OPS, SYS, NFB } from '../src/core/opcodes';
import { nativeFbTypes, typeName } from '../src/core/types';

const hex = (n: number) => '0x' + n.toString(16).toUpperCase().padStart(2, '0');
const esc = (s: string) => s.replace(/\|/g, '\\|');

const opRows = [...OPS].sort((a, b) => a.code - b.code).map((o) =>
  `| ${hex(o.code)} | \`${o.name}\` | ${o.operands.join(', ') || '—'} | \`${esc(o.stack)}\` | ${esc(o.doc)} |`);
const opcodes = ['| Code | Name | Operands | Stack | Description |', '|---|---|---|---|---|', ...opRows].join('\n');

const sys = ['| Id | Name | Stack | Description |', '|---|---|---|---|',
  ...SYS.map((s) => `| ${hex(s.id)} | \`${s.name}\` | \`${s.stack}\` | ${s.doc} |`)].join('\n');

const types = nativeFbTypes();
const nfb = NFB.map((n) => {
  const t = types.get(n.name)!;
  return [`### ${hex(n.id)} ${n.name} — ${n.doc} (size ${t.size})`, '', '| Offset | Field | Type | Dir |', '|---|---|---|---|',
    ...t.fields.map((f) => `| ${f.offset} | ${f.name} | ${typeName(f.type)} | ${f.dir} |`)].join('\n');
}).join('\n\n');

const tpl = readFileSync('docs/spec/bytecode.template.md', 'utf8');
writeFileSync('docs/spec/bytecode.md', tpl.replace('{{OPCODES}}', opcodes).replace('{{SYS}}', sys).replace('{{NFB}}', nfb));
console.log('wrote docs/spec/bytecode.md');
