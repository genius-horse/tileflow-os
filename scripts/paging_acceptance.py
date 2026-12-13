#!/usr/bin/env python3
"""Verify paging playback and all four fault curves on a private TileFlow instance."""

import argparse
from functools import lru_cache
import json
from pathlib import Path
import random
import tempfile
import time

from acceptance import Client, ROOT, check
from recovery_acceptance import instance


API = "/api/experiments/paging"


def experiment(pages, left=("fifo", 3), right=("fifo", 4), writes=()):
    return {"trace": [{"page": page, "write": i in writes} for i, page in enumerate(pages)],
            "left": {"policy": left[0], "capacity": left[1]},
            "right": {"policy": right[0], "capacity": right[1]}}


def post(client, payload, status=200):
    body = payload if isinstance(payload, bytes) else json.dumps(payload).encode()
    return json.loads(client.call(API, method="POST", body=body, status=status,
                                  headers={"Content-Type": "application/json"}))


def validation(admin, port):
    base = experiment([0])
    post(Client(port), base, 401)
    alice = Client(port)
    alice.login("alice")
    post(alice, base, 403)
    post(alice, b"{", 403)
    for bad in [b"{", None, [], {}, {**base, "extra": 0}, {"trace": [], "left": base["left"]},
                experiment([]), experiment([0] * 65), {**base, "trace": {}},
                {**base, "left": None}, {**base, "right": {**base["right"], "extra": 1}},
                {**base, "trace": [0]}, {**base, "trace": [{"page": 0}]},
                {**base, "trace": [{"page": 0, "write": 1}]},
                {**base, "trace": [{"page": 0, "write": False, "unknown": 1}]}]:
        post(admin, bad, 400)
    for page in (-1, 1000, 2**32 + 1, 2**64 - 1, 1.0, True, "5", None):
        post(admin, experiment([page]), 400)
    for capacity in (-1, 0, 9, 2**32 + 3, 1.0, True, "3", None):
        post(admin, experiment([0], right=("clock", capacity)), 400)
    for policy in ("lfu", "FIFO", 1, False, None):
        post(admin, experiment([0], left=(policy, 3)), 400)
    post(admin, b" " * 16385, 413)
    print("PASS admin ACL and paging input bounds")


def minimum_faults(pages, capacity):
    # Explore every possible eviction on short traces, independently of OPT's rule.
    @lru_cache(None)
    def visit(index, resident):
        if index == len(pages):
            return 0
        page = pages[index]
        if page in resident:
            return visit(index + 1, resident)
        if len(resident) < capacity:
            return 1 + visit(index + 1, resident | {page})
        return 1 + min(visit(index + 1, resident - {old} | {page}) for old in resident)

    return visit(0, frozenset())


def verify(admin, payload):
    result = post(admin, payload)
    trace, curves = result["trace"], result["curves"]
    check(trace == payload["trace"], "Access sequence was changed")
    check(set(curves) == {"fifo", "lru", "clock", "opt"} and all(len(c) == 8 for c in curves.values()),
          "Missing fault curve")
    pages = [ref["page"] for ref in trace]
    if len(trace) <= 12:
        check(curves["opt"] == [minimum_faults(pages, n) for n in range(1, 9)], "OPT failed exhaustive check")
    for side in ("left", "right"):
        run = result[side]
        policy, n = run["policy"], run["capacity"]
        check({"policy": policy, "capacity": n} == payload[side] and len(run["steps"]) == len(trace),
              "Wrong playback configuration or length")
        frames, dirty, bits = [None] * n, [False] * n, [False] * n
        hand = 0 if policy == "clock" else None
        faults = replacements = writebacks = 0
        for t, (ref, step) in enumerate(zip(trace, run["steps"])):
            page, slot = ref["page"], step["slot"]
            check(0 <= slot < n, "Invalid slot")
            hit = page in frames
            victim = None if hit else frames[slot]
            writeback = not hit and dirty[slot]
            check(step["hit"] is hit and step["evicted"] == victim and step["writeback"] is writeback,
                  f"Wrong access result at {policy} step {t}")
            if hit:
                check(slot == frames.index(page), "Hit moved a page")
            elif None in frames:
                check(slot == frames.index(None), "Expected first free slot")
            elif policy == "fifo":
                check(slot == faults % n, "FIFO insertion order changed")
            elif policy == "lru":
                check(victim == max(frames, key=pages[:t][::-1].index), "LRU victim was recently accessed")
            if policy == "clock" and not hit:
                for cleared in step["cleared"]:
                    check(cleared == hand and bits[hand], "CLOCK skipped or cleared an unreferenced slot")
                    bits[hand] = False
                    hand = (hand + 1) % n
                check(slot == hand and not bits[slot], "CLOCK selected a referenced slot")
                hand = (hand + 1) % n
            else:
                check(step["cleared"] == [], "Unexpected CLOCK scan")
            bits[slot] = policy == "clock"
            frames[slot] = page
            dirty[slot] = ref["write"] or (hit and dirty[slot])
            faults += not hit
            replacements += victim is not None
            writebacks += writeback
            check(step["frames"] == frames and step["dirty"] == dirty and step["bits"] == bits
                  and step["hand"] == hand, f"Wrong frame snapshot at {policy} step {t}")
            check((step["hits"], step["faults"], step["replacements"], step["writebacks"]) ==
                  (t + 1 - faults, faults, replacements, writebacks), "Cumulative totals disagree")
        check(curves[policy][n - 1] == faults, "Fault curve differs from playback")
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--binary", type=Path, default=ROOT / "build/tileflow")
    binary = parser.parse_args().binary.resolve()
    with tempfile.TemporaryDirectory() as tmp, instance(binary, ROOT / "web", Path(tmp) / "paging.img") as (_, admin, port):
        validation(admin, port)
        classic = experiment([1, 2, 3, 4, 1, 2, 5, 1, 2, 3, 4, 5])
        first = verify(admin, classic)
        check(first["curves"]["fifo"][2:4] == [9, 10], "Missing Belady anomaly")
        print("PASS Belady FIFO 3/4 frames, 9/10 faults")
        dirty = experiment([0, 1, 2, 0, 0, 3, 1, 4, 5, 6, 7], ("clock", 3), ("opt", 3), (3, 7))
        result = verify(admin, dirty)
        steps = result["left"]["steps"]
        check(steps[0]["frames"] == [0, None, None] and type(steps[0]["frames"][0]) is int
              and steps[0]["evicted"] is None and type(steps[5]["evicted"]) is int and steps[5]["evicted"] == 0,
              "Page zero must be distinct from an empty frame or absent eviction")
        check(steps[5]["cleared"] == [0, 1, 2] and steps[5]["writeback"] and steps[-1]["writebacks"] == 2,
              "CLOCK full sweep or dirty eviction missing")
        check(result["right"]["steps"][5]["slot"] == 0, "OPT tie must use the lowest slot")
        verify(admin, experiment([999], ("clock", 1), ("opt", 8), (0,)))
        rng = random.Random(1234)
        for n in range(1, 9):
            pages = [rng.randrange(5) for _ in range(12)]
            for pair in (("clock", "opt"), ("lru", "fifo")):
                verify(admin, experiment(pages, (pair[0], n), (pair[1], n), (0, 1, 4, 9)))
        check(post(admin, classic) == first, "Runs leaked state")
        print("PASS dirty writebacks, CLOCK scans, OPT exhaustive oracle, deterministic replay")
        largest = experiment(range(64), ("clock", 8), ("opt", 8), range(64))
        start = time.perf_counter()
        result = verify(admin, largest)
        check(all(c == [64] * 8 for c in result["curves"].values()), "Cold unique-page fault counts differ")
        print(f"PASS 64 accesses, 8 frames, 32 curve points, HTTP with checks {(time.perf_counter()-start)*1000:.2f} ms")


if __name__ == "__main__":
    main()
