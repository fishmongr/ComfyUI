#!/usr/bin/env python3
# ruff: noqa: T201
"""Benchmark a ComfyUI API-format workflow on a running ComfyUI server and log
one JSON line per run, with cold/hot separation.

Per-step timings come from ComfyUI's websocket `progress` events (the sampler
reports every denoising step), node phases from `executing` events, and the
wall clock from `execution_start` -> `execution_success`. The first sampler
step is reported separately from the steady-state mean because it carries
Metal shader compilation and page-cache effects on MPS.

Every run is appended to a JSONL log together with the machine state at
submit time (free RAM, swap in use, free disk, torch version, ComfyUI
args), so numbers from different days stay comparable.

    python benchmarks/mac-mps/bench.py WORKFLOW.json --label krea2-fp16-1024 \
        --repeat 2 --log benchmarks/mac-mps/results.jsonl

`--repeat 2` gives one cold run (model load included in wall time, first step
includes shader warm-up) and one hot run (weights resident, kernels compiled).
Use `--cold` to force a fresh ComfyUI model cache before the first run via
`/free` (unloads models; the OS page cache is not dropped).
"""

import argparse
import json
import os
import platform
import statistics
import subprocess
import sys
import time
import urllib.request
import uuid

try:
    import websocket  # websocket-client
except ImportError:  # pragma: no cover
    websocket = None


def http_json(url, data=None, timeout=60):
    req = urllib.request.Request(
        url,
        data=json.dumps(data).encode() if data is not None else None,
        headers={"Content-Type": "application/json"} if data is not None else {},
    )
    with urllib.request.urlopen(req, timeout=timeout) as r:
        body = r.read()
        return json.loads(body) if body else None


def machine_state(host):
    state = {"platform": platform.platform(), "machine": platform.machine()}
    try:
        vm = subprocess.run(
            ["vm_stat"], capture_output=True, text=True, timeout=5
        ).stdout
        page = 16384
        free = sum(
            int(line.split(":")[1].strip().rstrip("."))
            for line in vm.splitlines()
            if line.startswith(("Pages free", "Pages inactive", "Pages speculative"))
        )
        state["ram_free_gb"] = round(free * page / 2**30, 2)
    except Exception:
        pass
    try:
        sw = subprocess.run(
            ["sysctl", "-n", "vm.swapusage"], capture_output=True, text=True, timeout=5
        ).stdout
        used = [t for t in sw.split() if t.endswith("M")]
        state["swap_used_gb"] = (
            round(float(used[1].rstrip("M")) / 1024, 2) if len(used) >= 2 else None
        )
    except Exception:
        pass
    try:
        st = os.statvfs("/")
        state["disk_free_gb"] = round(st.f_bavail * st.f_frsize / 2**30, 1)
    except Exception:
        pass
    try:
        state["chip"] = subprocess.run(
            ["sysctl", "-n", "machdep.cpu.brand_string"],
            capture_output=True,
            text=True,
            timeout=5,
        ).stdout.strip()
        state["ram_total_gb"] = round(
            int(
                subprocess.run(
                    ["sysctl", "-n", "hw.memsize"],
                    capture_output=True,
                    text=True,
                    timeout=5,
                ).stdout
            )
            / 2**30
        )
    except Exception:
        pass
    try:
        ss = http_json(f"http://{host}/system_stats")
        state["comfyui_version"] = ss["system"].get("comfyui_version")
        state["pytorch_version"] = ss["system"].get("pytorch_version")
        state["comfy_argv"] = ss["system"].get("argv")
    except Exception:
        pass
    return state


SEED_KEYS = ("seed", "noise_seed")


def with_seed_offset(workflow, offset):
    """Copy of the workflow with every sampler seed shifted by `offset`.

    ComfyUI caches node outputs by input; resubmitting an identical prompt
    executes nothing (wall 0 s), so hot runs shift the seed instead. Loaders
    keep their cache, which is exactly what a hot run should measure."""
    if not offset:
        return workflow
    out = json.loads(json.dumps(workflow))
    for node in out.values():
        ins = node.get("inputs", {})
        for k in SEED_KEYS:
            if isinstance(ins.get(k), int):
                ins[k] = ins[k] + offset
    return out


def run_once(host, workflow, client_id, timeout_s):
    ws = websocket.WebSocket()
    ws.settimeout(timeout_s)
    ws.connect(f"ws://{host}/ws?clientId={client_id}")
    submit_t = time.time()
    resp = http_json(
        f"http://{host}/prompt", {"prompt": workflow, "client_id": client_id}
    )
    prompt_id = resp["prompt_id"]
    start_t = None
    end_t = None
    phases = []  # (node, start_time)
    steps = []  # (step_index, timestamp)
    last_progress_t = None
    status = None
    error = None
    while True:
        msg = ws.recv()
        if isinstance(msg, (bytes, bytearray)):
            continue  # preview images
        ev = json.loads(msg)
        t = time.time()
        typ, data = ev.get("type"), ev.get("data", {})
        if data.get("prompt_id") not in (None, prompt_id):
            continue
        if typ == "execution_start":
            start_t = t
        elif typ == "executing":
            node = data.get("node")
            phases.append((node, t))
            last_progress_t = t  # step 1 is timed from the sampler node's start
            if node is None:
                end_t = t
                break
        elif typ == "progress":
            value = data.get("value")
            if last_progress_t is not None:
                steps.append((value, t - last_progress_t))
            last_progress_t = t
        elif typ == "execution_error":
            error = data.get("exception_message")
            status = "error"
            end_t = t
            break
        elif typ == "execution_success":
            status = "success"
            end_t = t
            break
    ws.close()
    # phases -> durations
    phase_durations = {}
    for i, (node, ts) in enumerate(phases):
        if node is None:
            continue
        nxt = phases[i + 1][1] if i + 1 < len(phases) else end_t
        phase_durations[str(node)] = round((nxt or ts) - ts, 2)
    step_durations = [d for _, d in steps]
    return {
        "prompt_id": prompt_id,
        "status": status or "success",
        "error": error,
        "queue_wait_s": round((start_t or submit_t) - submit_t, 2),
        "wall_s": round((end_t or time.time()) - (start_t or submit_t), 2),
        "node_seconds": phase_durations,
        "steps": len(step_durations),
        "step_first_s": round(step_durations[0], 2) if step_durations else None,
        "step_mean_steady_s": round(statistics.mean(step_durations[1:]), 2)
        if len(step_durations) > 1
        else None,
        "step_median_s": round(statistics.median(step_durations), 2)
        if step_durations
        else None,
        "step_durations_s": [round(d, 2) for d in step_durations],
    }


def main():
    ap = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    ap.add_argument("workflow")
    ap.add_argument(
        "--label",
        required=True,
        help="short id for this configuration, e.g. krea2-fp16-1024",
    )
    ap.add_argument("--host", default="127.0.0.1:8188")
    ap.add_argument(
        "--repeat",
        type=int,
        default=2,
        help="runs per configuration (1st = cold, rest = hot)",
    )
    ap.add_argument(
        "--cold", action="store_true", help="unload ComfyUI models before the first run"
    )
    ap.add_argument(
        "--log", default=os.path.join(os.path.dirname(__file__), "results.jsonl")
    )
    ap.add_argument("--notes", default="")
    ap.add_argument("--timeout", type=int, default=4 * 3600)
    args = ap.parse_args()
    if websocket is None:
        print("pip install websocket-client", file=sys.stderr)
        return 2
    workflow = json.load(open(args.workflow))
    loaders = {
        k: v["inputs"]
        for k, v in workflow.items()
        if "Loader" in v.get("class_type", "")
    }
    if args.cold:
        http_json(
            f"http://{args.host}/free", {"unload_models": True, "free_memory": True}
        )
        time.sleep(3)
    for i in range(args.repeat):
        state = machine_state(args.host)
        client_id = f"bench-{uuid.uuid4().hex[:8]}"
        res = run_once(
            args.host, with_seed_offset(workflow, i), client_id, args.timeout
        )
        res["seed_offset"] = i
        record = {
            "ts": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
            "label": args.label,
            "run": i + 1,
            "kind": "cold" if i == 0 else "hot",
            "workflow": os.path.basename(args.workflow),
            "loaders": loaders,
            "notes": args.notes,
            "machine": state,
            **res,
        }
        with open(args.log, "a") as f:
            f.write(json.dumps(record) + "\n")
        print(
            f"[{args.label} run {i + 1} {record['kind']}] status={res['status']} wall={res['wall_s']}s "
            f"steps={res['steps']} first={res['step_first_s']}s steady={res['step_mean_steady_s']}s "
            f"nodes={res['node_seconds']}",
            flush=True,
        )
        if res["status"] != "success":
            print(res["error"], file=sys.stderr)
            return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
