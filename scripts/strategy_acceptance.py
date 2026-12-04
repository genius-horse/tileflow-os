#!/usr/bin/env python3
"""Run real scheduling comparisons using disposable images and four workers.

No systemd unit, production image or control endpoint is used. Algorithm
selector unit tests remain separate; these checks inspect actual server events.
"""

import argparse
import json
from pathlib import Path
import tempfile
import time

from acceptance import POLICIES, ROOT, benchmark, check, parse_policies
from process_visualization_acceptance import benchmark_workload, visualization_checks


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--binary", type=Path, default=ROOT / "build" / "tileflow")
    parser.add_argument("--web", type=Path, default=ROOT / "web")
    parser.add_argument("--policies", default=",".join(POLICIES))
    parser.add_argument("--repeats", type=int, choices=(1, 2, 3), default=1)
    parser.add_argument("--progress", type=Path)
    parser.add_argument("--validate", type=Path, help="Validate a previously captured raw scheduling JSON instead of running")
    parser.add_argument("--evidence", type=Path, required=True)
    args = parser.parse_args()
    try:
        policies = parse_policies(args.policies)
    except ValueError as error:
        parser.error(str(error))
    started = time.monotonic()
    report = {"passed": False, "policies": policies, "repeats": args.repeats}
    try:
        if args.validate:
            measured = json.loads(args.validate.read_text())
            measured = measured.get("scheduling", measured)
        else:
            with tempfile.TemporaryDirectory(prefix="tileflow-strategy-acceptance-") as temporary:
                measured = benchmark(args.binary.resolve(), args.web.resolve(), Path(temporary),
                                     args.repeats, args.progress, policies)
        check(measured.get("workers") == 4 and measured.get("demo_delay_ms") == 0 and
              measured.get("tile_size") == 256, "Strategies were not measured with the same four-worker configuration")
        recorded_policies = measured.get("policies") or measured.get("measured", {}).get("policies") or list(measured.get("trials", {}))
        check(recorded_policies == policies, "Unexpected strategy selection metadata")
        workload = benchmark_workload(measured)
        report["workload"] = {"version": workload["version"], "tiles_per_run": workload["tiles_per_run"],
                              "job_tiles": {name: job["total"] for name, job in workload["jobs"].items()}}
        report["checks"] = visualization_checks(measured, args.repeats, policies)
        report["scheduling"] = measured
        report["scheduling_bytes"] = len(json.dumps(measured, ensure_ascii=False, allow_nan=False).encode())
        check(report["scheduling_bytes"] < 2 * 1024 * 1024 - 8192,
              "Scheduling result leaves insufficient room in the bounded operation record")
        report["passed"] = True
    except Exception as error:
        report["error"] = str(error)
        raise
    finally:
        report["duration_s"] = round(time.monotonic() - started, 3)
        args.evidence.parent.mkdir(parents=True, exist_ok=True)
        args.evidence.write_text(json.dumps(report, ensure_ascii=False, separators=(",", ":")) + "\n")
    print(json.dumps({key: report[key] for key in ("passed", "policies", "repeats", "scheduling_bytes", "duration_s")}))


if __name__ == "__main__":
    main()
