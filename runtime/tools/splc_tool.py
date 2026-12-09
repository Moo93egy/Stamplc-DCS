#!/usr/bin/env python3
"""splc_tool - command-line client for the StamPLC runtime (SPLC protocol v1).

Reference client for the firmware: lets you download, run and monitor a program over USB or
Wi-Fi without the IDE. Pure Python 3; USB needs `pip install pyserial`.

Connection (pick one):
  --tcp 192.168.1.50        Wi-Fi, port 5020 (or host:port)
  --serial /dev/ttyACM0     USB-C (COMx on Windows)

Examples:
  splc_tool.py discover
  splc_tool.py --serial COM5 wifi MyNetwork MyPassword
  splc_tool.py --tcp 192.168.1.50 info
  splc_tool.py --tcp 192.168.1.50 download demo.splc --activate 2
  splc_tool.py --tcp 192.168.1.50 monitor 0x00:1 0x40:1 0x120:i16
  splc_tool.py --tcp 192.168.1.50 force 0x40 0x01 0x01     # force relay 1 on
  splc_tool.py --tcp 192.168.1.50 unforce                  # clear all forces
"""
import argparse
import binascii
import socket
import struct
import sys
import time

CMD = dict(HELLO=0x01, STATUS=0x02, DIAG=0x03, STOP=0x10, START=0x11, RESET_FAULT=0x12, REBOOT=0x13,
           DL_BEGIN=0x20, DL_DATA=0x21, DL_END=0x22, UL_BEGIN=0x23, UL_DATA=0x24,
           READ_MEM=0x30, WRITE_MEM=0x31, READ_MULTI=0x32, FORCE_SET=0x38, FORCE_CLEAR=0x39,
           FORCE_LIST=0x3A, WIFI_SET=0x40, WIFI_STATUS=0x41, RTC_GET=0x48, RTC_SET=0x49, LOG_READ=0x50)
STATUS_NAMES = ["OK", "UNKNOWN_CMD", "BAD_ARG", "BAD_STATE", "CRC_MISMATCH", "TOO_BIG",
                "FLASH_ERROR", "BUSY", "BAD_IMAGE"]
STATES = ["NO_PROGRAM", "STOPPED", "RUNNING", "FAULTED"]
FAULTS = ["NONE", "DIV0", "BOUNDS", "STACK_OVERFLOW", "STACK_UNDERFLOW", "BAD_OPCODE",
          "BAD_ADDRESS", "WATCHDOG", "CALL_DEPTH", "BAD_SYS"]


def crc16(data: bytes) -> int:
    crc = 0xFFFF
    for b in data:
        crc ^= b << 8
        for _ in range(8):
            crc = ((crc << 1) ^ 0x1021) & 0xFFFF if crc & 0x8000 else (crc << 1) & 0xFFFF
    return crc


class DeviceError(Exception):
    pass


class Link:
    def __init__(self, tcp=None, serial_port=None, timeout=1.0):
        self.seq = 0
        self.timeout = timeout
        self.buf = b""
        if tcp:
            host, _, port = tcp.partition(":")
            self.sock = socket.create_connection((host, int(port or 5020)), timeout=3)
            self.sock.settimeout(0.05)
            self.ser = None
        elif serial_port:
            import serial  # pyserial
            self.ser = serial.Serial(serial_port, 115200, timeout=0.05)
            self.sock = None
        else:
            raise SystemExit("give --tcp HOST or --serial PORT")

    def _send(self, data):
        (self.sock.sendall if self.sock else self.ser.write)(data)

    def _recv(self):
        if self.sock:
            try:
                return self.sock.recv(4096)
            except socket.timeout:
                return b""
        return self.ser.read(4096)

    def _read_frame(self, deadline):
        while time.time() < deadline:
            i = self.buf.find(b"\xA5\x5A")
            if i >= 0 and len(self.buf) >= i + 6:
                ln = self.buf[i + 2] | self.buf[i + 3] << 8
                if ln > 1024:
                    self.buf = self.buf[i + 2:]
                    continue
                end = i + 6 + ln + 2
                if len(self.buf) >= end:
                    body = self.buf[i + 2:i + 6 + ln]
                    crc = self.buf[end - 2] | self.buf[end - 1] << 8
                    self.buf = self.buf[end:]
                    if crc16(body) == crc:
                        return body[2], body[3], body[4:]
                    continue
            elif i < 0:
                self.buf = self.buf[-1:]
            self.buf += self._recv()
        return None

    def call(self, cmd, payload=b"", check=True):
        name = cmd
        cmd = CMD[cmd]
        self.seq = (self.seq + 1) & 0xFF
        body = struct.pack("<HBB", len(payload), self.seq, cmd) + payload
        frame = b"\xA5\x5A" + body + struct.pack("<H", crc16(body))
        for _attempt in range(3):  # protocol: retry with the same seq after 1 s
            self._send(frame)
            deadline = time.time() + self.timeout
            while True:
                f = self._read_frame(deadline)
                if f is None:
                    break
                seq, rcmd, resp = f
                if seq == self.seq and rcmd == cmd | 0x80:
                    if check and resp[0] != 0:
                        st = STATUS_NAMES[resp[0]] if resp[0] < len(STATUS_NAMES) else resp[0]
                        raise DeviceError(f"{name} failed: {st}")
                    return resp
        raise DeviceError(f"{name}: no response")


def parse_hello(r):
    proto, maxp, mc, md, mr, ma = struct.unpack_from("<HHIIII", r, 1)
    o = 21
    fw = r[o + 1:o + 1 + r[o]].decode(); o += 1 + r[o]
    name = r[o + 1:o + 1 + r[o]].decode(); o += 1 + r[o]
    mac = ":".join(f"{b:02X}" for b in r[o:o + 6])
    return dict(protocol=proto, max_payload=maxp, max_code=mc, max_data=md, max_retain=mr,
                max_archive=ma, firmware=fw, name=name, mac=mac)


def parse_status(r):
    state, fault, ftask = r[1], r[2], r[3]
    fpc, = struct.unpack_from("<I", r, 4)
    pid = r[8:24].hex()
    build, layout, uptime = struct.unpack_from("<III", r, 24)
    n = r[36]
    tasks = []
    for i in range(n):
        c, last, mx, ov = struct.unpack_from("<IIIH", r, 37 + i * 14)
        tasks.append(dict(cycles=c, last_us=last, max_us=mx, overruns=ov))
    return dict(state=STATES[state], fault=FAULTS[fault] if fault < len(FAULTS) else fault, fault_task=ftask,
                fault_pc=fpc, project_id=pid, build_hash=f"{build:08X}", layout_hash=f"{layout:08X}",
                uptime_s=uptime / 1000, tasks=tasks)


def num(s):
    return int(s, 0)


TYPES = {"u8": ("<B", 1), "i8": ("<b", 1), "bool": ("<B", 1), "u16": ("<H", 2), "i16": ("<h", 2),
         "u32": ("<I", 4), "i32": ("<i", 4), "u64": ("<Q", 8), "i64": ("<q", 8),
         "real": ("<f", 4), "lreal": ("<d", 8), "1": ("<B", 1)}


def download(link, data, kind, activate):
    crc = binascii.crc32(data) & 0xFFFFFFFF
    link.call("DL_BEGIN", struct.pack("<BII", kind, len(data), crc))
    step = 1020
    for off in range(0, len(data), step):
        link.call("DL_DATA", struct.pack("<I", off) + data[off:off + step])
        print(f"\r  {min(off + step, len(data))}/{len(data)} bytes", end="", flush=True)
    print()
    r = link.call("DL_END", bytes([activate]))
    return r[1] if len(r) > 1 else 0


def upload(link, kind):
    r = link.call("UL_BEGIN", bytes([kind]))
    size, crc = struct.unpack_from("<II", r, 1)
    out = b""
    while len(out) < size:
        n = min(1000, size - len(out))
        out += link.call("UL_DATA", struct.pack("<IH", len(out), n))[1:]
    if binascii.crc32(out) & 0xFFFFFFFF != crc:
        raise DeviceError("upload CRC mismatch")
    return out


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--tcp")
    ap.add_argument("--serial")
    sub = ap.add_subparsers(dest="cmd", required=True)
    d = sub.add_parser("discover", help="find devices on the LAN (UDP 5021)")
    d.add_argument("--port", type=int, default=5021)
    d.add_argument("--addr", default="255.255.255.255")
    sub.add_parser("info", help="HELLO + STATUS")
    dl = sub.add_parser("download", help="download a .splc program")
    dl.add_argument("file")
    dl.add_argument("--activate", type=int, default=1, choices=[0, 1, 2],
                    help="0 store only, 1 online change (cold start if layout changed), 2 cold start + RUN")
    sub.add_parser("upload", help="read the program back").add_argument("file")
    sub.add_parser("archive-put", help="store the IDE project archive").add_argument("file")
    sub.add_parser("archive-get", help="read the IDE project archive").add_argument("file")
    sub.add_parser("config-put", help="download a device configuration JSON (kind 2)").add_argument("file")
    sub.add_parser("config-get", help="read the device configuration JSON back").add_argument("file")
    sub.add_parser("diag", help="hardware and communication diagnostics (DIAG)")
    st = sub.add_parser("start")
    st.add_argument("--cold", action="store_true")
    sub.add_parser("stop")
    sub.add_parser("reset-fault")
    sub.add_parser("reboot")
    rd = sub.add_parser("read", help="read RAM bytes")
    rd.add_argument("addr", type=num)
    rd.add_argument("len", type=num)
    wr = sub.add_parser("write", help="write RAM bytes (hex string)")
    wr.add_argument("addr", type=num)
    wr.add_argument("hex")
    mo = sub.add_parser("monitor", help="poll variables: addr:type (u8 i16 real bool ...) or addr:bit.N")
    mo.add_argument("vars", nargs="+")
    mo.add_argument("--interval", type=float, default=0.5)
    mo.add_argument("--count", type=int, default=0)
    fo = sub.add_parser("force", help="force RAM byte bits: addr mask value")
    fo.add_argument("addr", type=num)
    fo.add_argument("mask", type=num)
    fo.add_argument("value", type=num)
    uf = sub.add_parser("unforce", help="clear forces (all if no address)")
    uf.add_argument("addr", type=num, nargs="*")
    sub.add_parser("forces", help="list forces")
    wi = sub.add_parser("wifi", help="set Wi-Fi (empty ssid turns it off)")
    wi.add_argument("ssid")
    wi.add_argument("password", nargs="?", default="")
    sub.add_parser("wifi-status")
    sub.add_parser("rtc-sync", help="set the device clock from this PC")
    sub.add_parser("rtc-get")
    lg = sub.add_parser("log", help="print the device log")
    lg.add_argument("--follow", action="store_true")
    a = ap.parse_args()

    if a.cmd == "discover":
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.setsockopt(socket.SOL_SOCKET, socket.SO_BROADCAST, 1)
        s.settimeout(1.5)
        s.sendto(b"SPLC", (a.addr, a.port))
        found = 0
        try:
            while True:
                data, (ip, _) = s.recvfrom(512)
                h = parse_hello(data)
                print(f"{ip:15s}  {h['name']:14s}  fw {h['firmware']}  mac {h['mac']}")
                found += 1
        except socket.timeout:
            pass
        if not found:
            print("no devices answered")
        return

    link = Link(a.tcp, a.serial)
    if a.cmd == "info":
        h = parse_hello(link.call("HELLO"))
        s = parse_status(link.call("STATUS"))
        for k, v in {**h, **s}.items():
            print(f"{k:12s} {v}")
    elif a.cmd == "download":
        data = open(a.file, "rb").read()
        res = download(link, data, 0, a.activate)
        print(["stored", "online change done", "cold started"][res])
    elif a.cmd == "upload":
        open(a.file, "wb").write(upload(link, 0))
    elif a.cmd == "archive-put":
        download(link, open(a.file, "rb").read(), 1, 0)
    elif a.cmd == "archive-get":
        open(a.file, "wb").write(upload(link, 1))
    elif a.cmd == "config-put":
        download(link, open(a.file, "rb").read(), 2, 0)
        print("configuration applied")
    elif a.cmd == "config-get":
        open(a.file, "wb").write(upload(link, 2))
    elif a.cmd == "diag":
        r = link.call("DIAG")
        o = 1
        def take(fmt):
            nonlocal o
            v = struct.unpack_from("<" + fmt, r, o)
            o += struct.calcsize("<" + fmt)
            return v if len(v) > 1 else v[0]
        heap, minheap, load, temp, rst, up, hw, rssi = take("IIBhBIBb")
        rx, tx, err = take("III"); cl = take("B"); treq, terr = take("II")
        cst = take("B"); crx, ctx, cerr = take("III"); pc = take("B")
        chips = ["AW9523", "PI4IOE", "INA226", "LM75B", "RX8130", "LCD", "SD"]
        print(f"heap        {heap} free, {minheap} min")
        print(f"plc load    {load} %   chip {temp / 10:.1f} C   reset reason {rst}   uptime {up / 1000:.0f} s")
        print("chips       " + " ".join(f"{c}{'+' if hw >> i & 1 else '-'}" for i, c in enumerate(chips)))
        print(f"wifi rssi   {rssi} dBm")
        print(f"rtu         rx {rx} tx {tx} err {err}")
        print(f"modbus tcp  clients {cl} req {treq} exceptions {terr}")
        print(f"can         {['off', 'error active', 'error passive', 'bus off'][cst & 3]} rx {crx} tx {ctx} err {cerr}")
        for i in range(pc):
            ok, er, ex = take("IIB")
            print(f"poll {i:<3}    ok {ok} err {er} last {'timeout' if ex == 0xFF else ex}")
    elif a.cmd == "start":
        link.call("START", bytes([1 if a.cold else 0]))
    elif a.cmd == "stop":
        link.call("STOP")
    elif a.cmd == "reset-fault":
        link.call("RESET_FAULT")
    elif a.cmd == "reboot":
        link.call("REBOOT")
    elif a.cmd == "read":
        print(link.call("READ_MEM", struct.pack("<HH", a.addr, a.len))[1:].hex(" "))
    elif a.cmd == "write":
        link.call("WRITE_MEM", struct.pack("<H", a.addr) + bytes.fromhex(a.hex))
    elif a.cmd == "monitor":
        specs = []
        for v in a.vars:
            addr, _, t = v.partition(":")
            t = t or "u8"
            if t.startswith("bit."):
                specs.append((v, num(addr), 1, ("bit", int(t[4:]))))
            else:
                fmt, n = TYPES[t]
                specs.append((v, num(addr), n, fmt))
        req = bytes([len(specs)]) + b"".join(struct.pack("<HB", s[1], s[2]) for s in specs)
        i = 0
        while a.count == 0 or i < a.count:
            r = link.call("READ_MULTI", req)[1:]
            o, parts = 0, []
            for name, _, n, fmt in specs:
                raw = r[o:o + n]
                o += n
                val = (raw[0] >> fmt[1]) & 1 if isinstance(fmt, tuple) else struct.unpack(fmt, raw)[0]
                parts.append(f"{name}={val:.6g}" if isinstance(val, float) else f"{name}={val}")
            print(time.strftime("%H:%M:%S"), "  ".join(parts), flush=True)
            i += 1
            time.sleep(a.interval)
    elif a.cmd == "force":
        link.call("FORCE_SET", bytes([1]) + struct.pack("<HBB", a.addr, a.mask, a.value))
    elif a.cmd == "unforce":
        link.call("FORCE_CLEAR", bytes([len(a.addr)]) + b"".join(struct.pack("<H", x) for x in a.addr))
    elif a.cmd == "forces":
        r = link.call("FORCE_LIST")
        for k in range(r[1]):
            addr, mask, val = struct.unpack_from("<HBB", r, 2 + 4 * k)
            print(f"0x{addr:04X}  mask 0x{mask:02X}  value 0x{val:02X}")
    elif a.cmd == "wifi":
        ss, pw = a.ssid.encode(), a.password.encode()
        link.call("WIFI_SET", bytes([len(ss)]) + ss + bytes([len(pw)]) + pw)
        print("stored; the device connects now")
    elif a.cmd == "wifi-status":
        r = link.call("WIFI_STATUS")
        print(["off", "connecting", "connected"][r[1]], ".".join(map(str, r[2:6])), f"{struct.unpack('b', r[6:7])[0]} dBm",
              r[8:8 + r[7]].decode())
    elif a.cmd == "rtc-sync":
        link.call("RTC_SET", struct.pack("<q", int(time.time())))
    elif a.cmd == "rtc-get":
        t, = struct.unpack_from("<q", link.call("RTC_GET"), 1)
        print(t, time.strftime("%Y-%m-%d %H:%M:%S UTC", time.gmtime(t)) if t else "(not set)")
    elif a.cmd == "log":
        while True:
            txt = link.call("LOG_READ")[1:].decode(errors="replace")
            if txt:
                print(txt, end="", flush=True)
            if not a.follow:
                break
            time.sleep(0.5)


if __name__ == "__main__":
    try:
        main()
    except DeviceError as e:
        sys.exit(f"error: {e}")
