import { OP, OP_BY_CODE, OPERAND_SIZE, OperandKind } from './opcodes';

export class Emitter {
  bytes: number[] = [];
  private labels = new Map<string, number>();
  private fixups: { at: number; label: string }[] = [];
  private n = 0;

  get pc() { return this.bytes.length; }
  newLabel(prefix = 'L'): string { return `${prefix}${this.n++}`; }
  mark(label: string) {
    if (this.labels.has(label)) throw new Error(`label ${label} defined twice`);
    this.labels.set(label, this.pc);
  }
  hasLabel(label: string) { return this.labels.has(label); }
  labelAddr(label: string) { return this.labels.get(label); }

  emit(name: string, ...args: (number | bigint | string)[]) {
    const code = OP[name];
    if (code === undefined) throw new Error(`unknown opcode ${name}`);
    const info = OP_BY_CODE.get(code)!;
    if (args.length !== info.operands.length) throw new Error(`${name} expects ${info.operands.length} operands`);
    this.bytes.push(code);
    info.operands.forEach((k, i) => this.operand(k, args[i]));
  }

  private operand(kind: OperandKind, v: number | bigint | string) {
    if (typeof v === 'string') {
      if (kind !== 'u32') throw new Error('label operand must be u32');
      this.fixups.push({ at: this.pc, label: v });
      this.bytes.push(0, 0, 0, 0);
      return;
    }
    const size = OPERAND_SIZE[kind];
    const dv = new DataView(new ArrayBuffer(8));
    switch (kind) {
      case 'f32': dv.setFloat32(0, Number(v), true); break;
      case 'f64': dv.setFloat64(0, Number(v), true); break;
      case 'i64': dv.setBigInt64(0, BigInt.asIntN(64, BigInt(v)), true); break;
      default: {
        const n = Number(v);
        if (kind === 'u8' && (n < 0 || n > 255)) throw new Error(`u8 out of range: ${n}`);
        if (kind === 'u16' && (n < 0 || n > 0xffff)) throw new Error(`u16 out of range: ${n}`);
        if (kind === 'i8' && (n < -128 || n > 127)) throw new Error(`i8 out of range: ${n}`);
        if (kind === 'i16' && (n < -32768 || n > 32767)) throw new Error(`i16 out of range: ${n}`);
        dv.setUint32(0, n >>> 0, true);
      }
    }
    for (let i = 0; i < size; i++) this.bytes.push(dv.getUint8(i));
  }

  /** Push an integer constant using the shortest encoding. */
  pushInt(v: bigint | number) {
    const b = BigInt.asIntN(64, BigInt(v));
    if (b >= -128n && b <= 127n) this.emit('PUSH_I8', Number(b));
    else if (b >= -32768n && b <= 32767n) this.emit('PUSH_I16', Number(b));
    else if (b >= -2147483648n && b <= 2147483647n) this.emit('PUSH_I32', Number(b));
    else this.emit('PUSH_I64', b);
  }
  pushFloat(v: number, single: boolean) {
    if (single || Math.fround(v) === v) this.emit('PUSH_F32', v);
    else this.emit('PUSH_F64', v);
  }

  finish(): Uint8Array {
    for (const f of this.fixups) {
      const a = this.labels.get(f.label);
      if (a === undefined) throw new Error(`undefined label ${f.label}`);
      this.bytes[f.at] = a & 0xff;
      this.bytes[f.at + 1] = (a >> 8) & 0xff;
      this.bytes[f.at + 2] = (a >> 16) & 0xff;
      this.bytes[f.at + 3] = (a >>> 24) & 0xff;
    }
    return Uint8Array.from(this.bytes);
  }
}

export function disassemble(code: Uint8Array, labels?: Map<number, string>): string {
  const out: string[] = [];
  const dv = new DataView(code.buffer, code.byteOffset, code.byteLength);
  let pc = 0;
  while (pc < code.length) {
    const at = pc;
    const info = OP_BY_CODE.get(code[pc++]);
    if (!info) { out.push(`${at.toString().padStart(5)}  ?? ${code[at]}`); continue; }
    const args: string[] = [];
    for (const k of info.operands) {
      switch (k) {
        case 'i8': args.push(String(dv.getInt8(pc))); break;
        case 'u8': args.push(String(dv.getUint8(pc))); break;
        case 'i16': args.push(String(dv.getInt16(pc, true))); break;
        case 'u16': args.push(String(dv.getUint16(pc, true))); break;
        case 'i32': args.push(String(dv.getInt32(pc, true))); break;
        case 'u32': args.push(String(dv.getUint32(pc, true))); break;
        case 'i64': args.push(String(dv.getBigInt64(pc, true))); break;
        case 'f32': args.push(String(dv.getFloat32(pc, true))); break;
        case 'f64': args.push(String(dv.getFloat64(pc, true))); break;
      }
      pc += OPERAND_SIZE[k];
    }
    const lbl = labels?.get(at);
    if (lbl) out.push(`${lbl}:`);
    out.push(`${at.toString().padStart(5)}  ${info.name.padEnd(9)} ${args.join(', ')}`);
  }
  return out.join('\n');
}
