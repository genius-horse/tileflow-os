#!/usr/bin/env python3
"""Validate real cache snapshots against independent reuse-distance checks."""

import argparse
from datetime import datetime
import json
from pathlib import Path
import subprocess

from acceptance import check
from quick_login_acceptance import Browser


SCENARIOS = {"classic": (4, 12), "locality": (24, 96), "scan": (32, 128), "thrash": (17, 116),
             "lesson": (4, 6), "focus": (62, 122), "album": (36, 141), "switching": (32, 144)}
PAIRS = {"thrash": [16, 17], "focus": [16, 24], "album": [20, 32], "switching": [24, 32]}


def verify(data, scenario):
    working_set, length = SCENARIOS[scenario]
    trace = data["trace"]
    check(data["real_reads"] is True and data["scenario"] == scenario, "Not a real requested Disk experiment")
    check(data["working_set"] == working_set and len(trace) == length and
          set(trace) == set(range(working_set)), "Unexpected cache workload")
    physical = {row["id"]: row["physical_block"] for row in data["logical_blocks"]}
    check(len(physical) == working_set and len(set(physical.values())) == working_set,
          "Physical block mapping is not one-to-one")
    check([trial["capacity"] for trial in data["trials"]] == data["capacities"], "Capacity ordering changed")
    # Reuse distance counts distinct intervening references. It predicts LRU
    # hits without simulating the implementation's linked list or evictions.
    previous_occurrence, distances = {}, []
    for index, block in enumerate(trace):
        previous = previous_occurrence.get(block)
        distances.append(None if previous is None else len(set(trace[previous + 1:index])))
        previous_occurrence[block] = index
    totals = []
    for trial in data["trials"]:
        capacity = trial["capacity"]
        hits = misses = evictions = 0
        check(len(trial["steps"]) == length, "Read steps were omitted")
        before = []
        for index, step in enumerate(trial["steps"]):
            block = trace[index]
            hit = distances[index] is not None and distances[index] < capacity
            check(step["hit"] is hit, "Measured hit disagrees with reference reuse distance")
            check(step["index"] == index + 1 and step["request"] == block and
                  step["physical_block"] == physical[block], "Read identity differs from physical mapping")
            check(step["before"] == before, "Cache snapshots are disconnected")
            expected = list(dict.fromkeys(reversed(trace[:index + 1])))[:capacity]
            check(step["after"] == expected, "Actual MRU order differs from last-reference order")
            victim = before[-1] if capacity and not hit and len(before) == capacity else None
            check(step["evicted"] == victim, "Eviction does not match oldest last reference")
            hits += hit
            misses += not hit
            evictions += victim is not None
            check(step["hits"] == hits and step["misses"] == misses, "Read counters disagree with outcomes")
            before = step["after"]
        check(trial["hits"] == hits and trial["misses"] == misses, "Final counters differ from snapshots")
        totals.append({"capacity": capacity, "hits": hits, "misses": misses, "evictions": evictions})
    by_capacity = {row["capacity"]: row for row in totals}
    if scenario in PAIRS:
        small, large = PAIRS[scenario]
        check({small, large} <= set(by_capacity), "Missing classroom comparison pair")
        check(0 < by_capacity[small]["hits"] < by_capacity[large]["hits"], "Expected hits on both sides and a visible gap")
        check(all(len(next(t for t in data["trials"] if t["capacity"] == n)["steps"][-1]["after"]) == n
                  for n in (small, large)), "Recommended cache did not fill")
    if scenario == "scan" and 32 in by_capacity:
        check(by_capacity[32]["hits"] == 96, "32-block cache failed to retain the complete scan working set")
    if scenario == "thrash" and {16, 17} <= set(by_capacity):
        check(by_capacity[16]["hits"] == 48 and by_capacity[17]["hits"] == 99,
              "16/17 mixed-locality workload must produce hits at both capacities, with more at 17")
    return {"working_set": working_set, "reads": length, "trials": totals, "reuse_distance_verified": True}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--binary", type=Path)
    parser.add_argument("--url", help="Optional prepared password-free classroom origin")
    parser.add_argument("--evidence", required=True, type=Path)
    args = parser.parse_args()
    check(bool(args.binary or args.url), "Provide a binary or a classroom origin")
    report = {"recorded_at": datetime.now().astimezone().isoformat(timespec="seconds"), "passed": False}
    browser = Browser(args.url) if args.url else None
    try:
        if browser:
            check(browser.options().get("demo_mode") is True, "HTTP checks require classroom demo mode")
            browser.quick("admin")
        for scenario in SCENARIOS:
            cli = None
            if args.binary:
                result = subprocess.run([str(args.binary.resolve()), "--cache-bench", scenario], check=True,
                                        capture_output=True, text=True, timeout=30)
                cli = json.loads(result.stdout)
                report.setdefault("cli", {})[scenario] = verify(cli, scenario)
            if browser:
                measured = browser.post("/api/experiments/cache", {"scenario": scenario})
                report.setdefault("http", {})[scenario] = verify(measured, scenario)
                if cli is not None:
                    check(measured == cli, "HTTP and CLI ran different cache workloads")
        if browser:
            custom = browser.post("/api/experiments/cache", {"scenario": "scan", "capacities": [32, 0, 17, 1]})
            report["custom"] = verify(custom, "scan")
            check(custom["capacities"] == [32, 0, 17, 1], "Requested custom capacity order was lost")
            for payload in ({"scenario": "unknown"}, {"scenario": "scan", "capacities": []},
                            {"capacities": [False]}, {"capacities": [33]}, {"capacities": [-1]},
                            {"capacities": [1, 1]}, {"capacities": list(range(9))},
                            {"scenario": "scan", "path": "/etc/passwd"}):
                browser.post("/api/experiments/cache", payload, status=400)
            report["invalid_inputs_rejected"] = True
        report["passed"] = True
        print(json.dumps({"passed": True, "scenarios": list(SCENARIOS)}), flush=True)
    except Exception as error:
        report["error"] = str(error)
        raise
    finally:
        if browser:
            try:
                browser.post("/api/logout")
            except Exception:
                report["cleanup_failed"] = True
        args.evidence.parent.mkdir(parents=True, exist_ok=True)
        args.evidence.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n")


if __name__ == "__main__":
    main()
