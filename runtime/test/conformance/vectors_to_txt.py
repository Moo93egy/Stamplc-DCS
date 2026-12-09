#!/usr/bin/env python3
"""Convert the IDE's conformance vectors (JSON) into a flat text format for the C++ runner.
Usage: vectors_to_txt.py <vectors_dir> <out_dir>
Output per case: <name>.txt
  name <n> | step_ms <ms> | final <STATE> | fault <code> <pc>   (fault -1 -1 if none)
  cycle <time_us> <inputs addr=val,...|-> <tasks 0,1|-> <ramcrc hex> <outputs hex>
"""
import json, os, sys

src, dst = sys.argv[1], sys.argv[2]
os.makedirs(dst, exist_ok=True)
for case in json.load(open(os.path.join(src, "index.json"))):
    name = case["name"]
    d = json.load(open(os.path.join(src, name + ".json")))
    lines = [f"name {name}", f"step_ms {d['stepMs']}", f"final {d['finalState']}"]
    f = d.get("fault")
    lines.append(f"fault {f['code']} {f['pc']}" if f else "fault -1 -1")
    for s in d["steps"]:
        ins = ",".join(f"{k}={v}" for k, v in s["inputs"].items()) or "-"
        tasks = ",".join(str(t) for t in s["tasksRun"]) or "-"
        lines.append(f"cycle {s['timeUs']} {ins} {tasks} {s['ramCrc32']} {s['outputs']}")
    open(os.path.join(dst, name + ".txt"), "w").write("\n".join(lines) + "\n")
    print(name, len(d["steps"]), "cycles")
