// Redundant operator stations: partner stations on the same PLCs exchange alarm actions (acknowledge,
// shelve, out of service), shift log notes and their alarm state over UDP. Every station polls the PLCs
// itself (Modbus TCP serves 4 clients), so losing one station loses nothing but its screen.
// Messages are JSON, signed with HMAC-SHA256 over a shared key so a foreign station cannot acknowledge.
'use strict';
const dgram = require('node:dgram');
const crypto = require('node:crypto');

class StationSync {
  /** @param {{ port: number, partners: string[], key?: string, station: string, project: string }} o */
  constructor(o, onMessage) {
    this.o = o;
    this.onMessage = onMessage;
    this.sock = null;
    this.seen = new Map();          // msg id -> time (drop duplicates)
    this.partners = new Map();      // "host" -> { station, last, project }
    this.timer = null;
  }

  sign(body) { return crypto.createHmac('sha256', this.o.key || 'stamplc').update(body).digest('hex').slice(0, 32); }

  start() {
    return new Promise((resolve, reject) => {
      const s = dgram.createSocket({ type: 'udp4', reuseAddr: true });
      s.on('error', (e) => { if (!this.sock) reject(e); });
      s.on('message', (buf, rinfo) => this.receive(buf, rinfo));
      s.bind(this.o.port, () => {
        this.sock = s;
        this.send({ type: 'hello', want: true });
        this.timer = setInterval(() => { this.send({ type: 'hello' }); this.prune(); }, 5000);
        resolve();
      });
    });
  }

  stop() {
    clearInterval(this.timer);
    if (this.sock) { try { this.sock.close(); } catch { /* closed */ } }
    this.sock = null;
  }

  /** Sends to every partner. `msg.type`: hello | action | note | state. */
  send(msg) {
    if (!this.sock) return;
    const full = { ...msg, id: crypto.randomBytes(6).toString('hex'), station: this.o.station, project: this.o.project, t: Date.now() };
    const body = JSON.stringify(full);
    const pkt = Buffer.from(JSON.stringify({ b: body, h: this.sign(body) }));
    if (pkt.length > 60000) return;
    for (const p of this.o.partners) {
      const [host, port] = p.includes(':') ? [p.slice(0, p.lastIndexOf(':')), Number(p.slice(p.lastIndexOf(':') + 1))] : [p, this.o.port];
      this.sock.send(pkt, port || this.o.port, host);
    }
  }

  receive(buf, rinfo) {
    let outer;
    try { outer = JSON.parse(buf.toString('utf8')); } catch { return; }
    if (!outer || typeof outer.b !== 'string' || outer.h !== this.sign(outer.b)) return;   // wrong key
    let m;
    try { m = JSON.parse(outer.b); } catch { return; }
    if (m.station === this.o.station || m.project !== this.o.project) return;               // own echo / other plant
    if (this.seen.has(m.id)) return;
    this.seen.set(m.id, Date.now());
    const first = !this.partners.has(rinfo.address + ':' + m.station);
    this.partners.set(rinfo.address + ':' + m.station, { station: m.station, host: rinfo.address, last: Date.now() });
    // a partner we have not heard from yet (it or we just started): exchange alarm state both ways
    if (first || (m.type === 'hello' && m.want)) this.onMessage({ type: 'state-request', station: m.station });
    if (first && !(m.type === 'hello' && m.want)) this.send({ type: 'hello', want: true });
    if (m.type !== 'hello') this.onMessage(m);
  }

  prune() {
    const now = Date.now();
    for (const [k, t] of this.seen) if (now - t > 60000) this.seen.delete(k);
  }

  status() {
    const now = Date.now();
    return [...this.partners.values()].map((p) => ({ station: p.station, host: p.host, ok: now - p.last < 15000, last: p.last }));
  }
}

module.exports = { StationSync };
