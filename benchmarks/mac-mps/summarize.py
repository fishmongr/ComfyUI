#!/usr/bin/env python3
# ruff: noqa: T201
"""Print a comparison table from results.jsonl (one row per label, cold and hot
side by side). Usage: summarize.py [results.jsonl] [--markdown]"""

import json
import os
import sys
from collections import OrderedDict


def main():
    path = next(
        (a for a in sys.argv[1:] if not a.startswith("--")),
        os.path.join(os.path.dirname(__file__), "results.jsonl"),
    )
    md = "--markdown" in sys.argv
    rows = [json.loads(line) for line in open(path) if line.strip()]
    by_label = OrderedDict()
    for r in rows:
        by_label.setdefault(
            r["label"],
            {
                "cold": None,
                "hot": None,
                "chip": r.get("machine", {}).get("chip"),
                "torch": r.get("machine", {}).get("pytorch_version"),
            },
        )
        slot = "cold" if r.get("kind") == "cold" else "hot"
        by_label[r["label"]][slot] = r  # last run of each kind wins
    head = [
        "label",
        "steps",
        "cold wall s",
        "cold load s",
        "cold first step s",
        "cold steady s/step",
        "hot wall s",
        "hot steady s/step",
        "swap used GB",
        "torch",
    ]
    out = []
    for label, v in by_label.items():
        c, h = v["cold"], v["hot"]

        def load_s(r):
            if not r:
                return None
            ns = r.get("node_seconds", {})
            loaders = [k for k, ins in r.get("loaders", {}).items()]
            return round(sum(ns.get(k, 0) for k in loaders), 1) if loaders else None

        out.append(
            [
                label,
                (c or h or {}).get("steps"),
                c and c.get("wall_s"),
                c and load_s(c),
                c and c.get("step_first_s"),
                c and c.get("step_mean_steady_s"),
                h and h.get("wall_s"),
                h and h.get("step_mean_steady_s"),
                (h or c or {}).get("machine", {}).get("swap_used_gb"),
                v["torch"],
            ]
        )
    fmt = (
        lambda x: "—"
        if x is None
        else (f"{x:g}" if isinstance(x, (int, float)) else str(x))
    )
    if md:
        print("| " + " | ".join(head) + " |")
        print("|" + "---|" * len(head))
        for r in out:
            print("| " + " | ".join(fmt(x) for x in r) + " |")
    else:
        widths = [max(len(fmt(r[i])) for r in [head] + out) for i in range(len(head))]
        for r in [head] + out:
            print("  ".join(fmt(x).ljust(widths[i]) for i, x in enumerate(r)))
    return 0


if __name__ == "__main__":
    sys.exit(main())
