#!/usr/bin/env python3
"""Verify real cache-read traces and an isolated live scheduling comparison.

Creates only this client's authentication sessions and one resource-limited
benchmark. Never kills or restores the main image service or submits image jobs
to it. Evidence excludes credentials and cookies.
"""

import argparse
from datetime import datetime
import json
import os
from pathlib import Path
import time

from acceptance import DEFAULT_POLICIES, POLICIES, check, parse_policies
from quick_login_acceptance import Browser, login


TRACE = [0, 1, 0, 1, 2, 0, 3, 0, 1, 0, 1, 2]
EXPECTED_HITS = {0: 0, 1: 0, 2: 5, 4: 8}


def cache_checks(data):
    trace = data.get("trace")
    check(data.get("real_reads") is True and isinstance(trace, list) and 0 < len(trace) <= 1024 and
          all(type(request) is int and request >= 0 for request in trace),
          "Cache visualization is not identified as bounded real Disk reads")
    trials = data.get("trials", [])
    capacities = [row["capacity"] for row in trials]
    check(0 < len(capacities) <= 8 and len(set(capacities)) == len(capacities) and
          all(type(value) is int and 0 <= value <= 32 for value in capacities), "Invalid cache capacities")
    if "capacities" in data:
        check(data["capacities"] == capacities, "Cache capacity metadata disagrees with trials")
    blocks = data.get("logical_blocks", [])
    check(blocks and len({row["id"] for row in blocks}) == len(blocks), "Cache omitted unique logical mappings")
    physical = {row["id"]: row["physical_block"] for row in blocks}
    check(set(trace) <= set(physical) and len(set(physical.values())) == len(physical) and
          all(type(value) is int and value > 0 for value in physical.values()),
          "Cache mapping does not describe distinct physical data blocks")
    for trial in trials:
        capacity = trial["capacity"]
        steps = trial.get("steps", [])
        check(len(steps) == len(trace), "Cache experiment omitted actual read steps")
        previous = []
        hits = misses = 0
        for index, step in enumerate(steps, 1):
            request = trace[index - 1]
            check(step["index"] == index and step["request"] == request, "Cache trace read order changed")
            check(step["before"] == previous, "Cache snapshots do not connect between reads")
            check(step["physical_block"] == physical[request], "Read step contradicts its physical block mapping")
            check(step["hit"] is (request in previous), "Cache hit contradicts the actual before snapshot")
            hits += step["hit"]
            misses += not step["hit"]
            check(step["hits"] == hits and step["misses"] == misses, "Cache counters disagree with read outcomes")
            expected_after = ([request] + [block for block in previous if block != request])[:capacity]
            expected_evicted = previous[-1] if capacity and not step["hit"] and len(previous) == capacity else None
            check(step["after"] == expected_after, "Read did not preserve MRU promotion and remaining LRU order")
            check(step["evicted"] == expected_evicted, "Read did not evict exactly the LRU tail when full")
            previous = step["after"]
        check(hits == trial["hits"] and misses == trial["misses"] == len(trace) - hits,
              "Cold-read workload totals contradict actual steps")
        if trace == TRACE and len(physical) == 4 and capacity in EXPECTED_HITS:
            check(hits == EXPECTED_HITS[capacity], "Classic workload changed its known hit totals")
    return {"trace": trace, "capacities": [{"capacity": r["capacity"], "steps": len(r["steps"]),
                                             "hits": r["hits"], "misses": r["misses"]} for r in trials],
            "real_mru_promotion_and_lru_eviction": True, "physical_block_mapping_present": True}


def benchmark_workload(measured):
    """Read each record's workload contract without changing historical data."""
    metadata = measured.get("measured", {})
    check(isinstance(metadata, dict), "Invalid measured workload metadata")
    version = metadata.get("workload_version", measured.get("workload_version", 1))
    check(type(version) is int and version in (1, 2), "Unknown benchmark workload version")
    if "workload_version" in measured:
        check(measured["workload_version"] == version, "Workload versions disagree")
    tile_size = measured.get("tile_size", 256)
    check(type(tile_size) is int and tile_size > 0, "Invalid measured tile size")

    def count(field):
        dimensions = measured.get(field)
        check(isinstance(dimensions, (list, tuple)) and len(dimensions) == 2 and
              all(type(value) is int and value > 0 for value in dimensions), "Missing benchmark input dimensions")
        return ((dimensions[0] + tile_size - 1) // tile_size) * ((dimensions[1] + tile_size - 1) // tile_size)

    jobs = {"normal": {"total": count("normal_dimensions"), "priority": "normal", "op": "blur"},
            "high": {"total": count("high_dimensions"), "priority": "high", "op": "blur" if version == 2 else "grayscale"}}
    if "secondary_dimensions" in measured:
        jobs["secondary"] = {"total": count("secondary_dimensions"), "priority": "normal", "op": "invert"}
    total = sum(job["total"] for job in jobs.values())
    if metadata:
        check(metadata.get("job_count") == len(jobs) and metadata.get("tiles_per_run") == total,
              "Measured tile/job counts disagree with input dimensions")
    if version == 2:
        check(tile_size == 256 and total == 186 and len(jobs) == 3 and
              list(measured["normal_dimensions"]) == [3073, 2049] and
              list(measured["secondary_dimensions"]) == [513, 385] and
              list(measured["high_dimensions"]) == [2049, 1537] and jobs["high"]["total"] == 63,
              "Version-two workload did not include the complete multi-tile urgent blur job")
    for source in (metadata, measured):
        if "high_op" in source:
            check(source["high_op"] == jobs["high"]["op"], "High-job operation disagrees with workload version")
        if "high_tiles" in source:
            check(source["high_tiles"] == jobs["high"]["total"], "High-job tile count disagrees with input dimensions")
    return {"version": version, "tiles_per_run": total, "jobs": jobs}


def visualization_checks(measured, repeats, policies=None):
    policies = list(policies or measured.get("policies") or measured.get("measured", {}).get("policies") or DEFAULT_POLICIES)
    check(set(measured["trials"]) == set(policies), "Benchmark returned a different strategy set")
    workload = benchmark_workload(measured)
    expected_total = workload["tiles_per_run"]
    result = {}
    for policy in policies:
        trials = measured["trials"][policy]
        check(len(trials) == repeats, "Benchmark trial count changed")
        result[policy] = []
        for trial in trials:
            view = trial.get("visualization", {})
            events = view.get("events", [])
            check(0 < len(events) <= 512, "Benchmark lacks bounded actual dispatch history")
            check(len(view["workers"]) == 4 and len(set(view["workers"])) == 4,
                  "Replay does not describe four real worker PIDs")
            worker_ids = set(view["workers"])
            seq = [e["seq"] for e in events]
            check(seq == sorted(set(seq)), "Replay event sequence is duplicated or out of order")
            normal, high = view["normal_job"], view["high_job"]
            check(normal != high, "Replay conflates benchmark jobs")
            urgent = next(e for e in events if e["type"] == "submitted" and e["job"] == high)
            first = next(e for e in events if e["type"] == "dispatch" and e["seq"] > urgent["seq"])
            if workload["version"] == 2:
                candidates = first.get("queue_before", {})
                check(candidates.get("high", 0) > 0 and candidates.get("normal", 0) > 0 and
                      trial.get("first_dispatch_queues") == candidates,
                      "Urgent-job comparison did not record competition between nonempty queues")
            if policy in DEFAULT_POLICIES:
                check(first["job"] == (high if policy == "priority" else normal),
                      "Recorded first dispatch disagrees with the actual policy")
            dispatch = next(e for e in events if e["type"] == "dispatch" and e["job"] == high)
            check(dispatch["time"] - urgent["time"] == trial["high_dispatch_wait_ms"],
                  "Replay timing disagrees with the measured benchmark")
            metadata = view.get("jobs")
            if metadata is not None:
                check(isinstance(metadata, list), "Replay task metadata is invalid")
                jobs = {job["id"]: job for job in metadata}
                check(len(jobs) == len(metadata) == len(workload["jobs"]) and normal in jobs and high in jobs,
                      "Replay omits workload jobs or repeats their IDs")
                normal_ids = view.get("normal_jobs", [])
                check(len(normal_ids) == len(set(normal_ids)) and set(normal_ids) == set(jobs) - {high} and normal in normal_ids,
                      "Replay normal-job list disagrees with metadata")
                expected = {normal: workload["jobs"]["normal"], high: workload["jobs"]["high"]}
                if "secondary" in workload["jobs"]:
                    secondary = next(job for job in normal_ids if job != normal)
                    expected[secondary] = workload["jobs"]["secondary"]
                for job_id, specification in expected.items():
                    check(all(jobs[job_id].get(key) == value for key, value in specification.items()),
                          "Replay task operation, priority or tile count differs from its source workload")
            else:
                # The first two-job benchmark stored no jobs array. Its exact
                # tile counts remain recoverable from the original dimensions.
                check(len(workload["jobs"]) == 2, "Multi-job replay omitted task metadata")
                jobs = {normal: workload["jobs"]["normal"], high: workload["jobs"]["high"]}
            check(sum(job["total"] for job in jobs.values()) == expected_total,
                  "Replay job totals differ from measured.tiles_per_run")
            expected_tiles = {(job_id, tile) for job_id, job in jobs.items() for tile in range(job["total"])}
            dispatches = [event for event in events if event["type"] == "dispatch"]
            commits = [event for event in events if event["type"] == "commit"]
            dispatched = [(event["job"], event["tile"]) for event in dispatches]
            committed = [(event["job"], event["tile"]) for event in commits]
            check(len(dispatched) == len(set(dispatched)) == expected_total and set(dispatched) == expected_tiles,
                  "Replay loses, duplicates or invents a dispatched job tile")
            check(len(committed) == len(set(committed)) == expected_total and set(committed) == expected_tiles,
                  "Replay loses, duplicates or invents a successful job tile")
            active, decisions = {}, []
            for event in events:
                if event["type"] == "dispatch":
                    if metadata is not None:
                        decision = event.get("decision", {})
                        check(set(decision) == {"rule", "total_work", "remaining_work", "level", "quantum", "boost_epoch"} and
                              decision["rule"] == policy and 0 < decision["remaining_work"] <= decision["total_work"],
                              "Real dispatch did not preserve its strategy decision")
                        decisions.append(decision)
                    check(event["pid"] in worker_ids and event["pid"] not in active,
                          "Replay reused a busy worker or invented a worker PID")
                    active[event["pid"]] = (event["job"], event["tile"])
                elif event["type"] == "commit":
                    check(active.pop(event["pid"], None) == (event["job"], event["tile"]),
                          "Commit does not finish its actual worker assignment")
            check(not active, "Replay leaves a real dispatch unfinished")
            turnaround = {}
            for job_id, job in jobs.items():
                submitted = [event for event in events if event["type"] == "submitted" and event["job"] == job_id]
                finished = [event for event in events if event["type"] == "job_done" and event["job"] == job_id]
                check(len(submitted) == len(finished) == 1 and
                      submitted[0]["seq"] < min(event["seq"] for event in dispatches if event["job"] == job_id) and
                      finished[0]["seq"] > max(event["seq"] for event in commits if event["job"] == job_id),
                      "Job did not finish exactly once after all of its tile commits")
                turnaround[job_id] = finished[0]["time"] - submitted[0]["time"]
                check(turnaround[job_id] >= 0, "Job completion precedes its submission")
            check(turnaround[normal] == trial["normal_turnaround_ms"] and
                  turnaround[high] == trial["high_turnaround_ms"], "Job turnaround differs from the recorded event times")
            high_tiles = sum(event["job"] == high for event in dispatches)
            high_execution_span = max(event["time"] for event in commits if event["job"] == high) - dispatch["time"]
            if workload["version"] == 2:
                check(high_tiles == 63 and high_tiles > 1 and high_execution_span > 0,
                      "Version-two replay omitted the complete measured urgent execution")
            if "secondary" in workload["jobs"]:
                check("secondary_turnaround_ms" in trial and "average_turnaround_ms" in trial,
                      "Three-job fairness metrics are missing")
                expected_average = sum(trial[key] for key in ("normal_turnaround_ms", "secondary_turnaround_ms", "high_turnaround_ms")) / 3
                check(turnaround[secondary] == trial["secondary_turnaround_ms"] and
                      abs(trial["average_turnaround_ms"] - expected_average) < 1e-6, "Average/secondary turnaround is inconsistent")
            result[policy].append({"trial": trial["trial"], "events": len(events), "workers": view["workers"],
                                   "workload_version": workload["version"], "committed_tiles": len(committed),
                                   "high_dispatched_tiles": high_tiles,
                                   "high_execution_span_ms": high_execution_span,
                                   "first_dispatch_queues": first.get("queue_before"),
                                   "job_tiles": {str(job_id): job["total"] for job_id, job in jobs.items()},
                                   "first_dispatch_job_after_high": first["job"],
                                   "decision_levels": sorted({d["level"] for d in decisions}),
                                   "boost_epochs": sorted({d["boost_epoch"] for d in decisions}),
                                   "high_dispatch_wait_ms": trial["high_dispatch_wait_ms"]})
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--url", required=True)
    parser.add_argument("--credentials", type=Path)
    parser.add_argument("--repeats", type=int, choices=(1, 2, 3), default=1)
    parser.add_argument("--policies", default=",".join(DEFAULT_POLICIES))
    parser.add_argument("--evidence", type=Path, required=True)
    args = parser.parse_args()
    try:
        policies = parse_policies(args.policies)
    except ValueError as error:
        parser.error(str(error))
    passwords = json.loads(args.credentials.read_text()) if args.credentials else {
        name: os.environ.get("TILEFLOW_" + name.upper() + "_PASSWORD", name + "-demo")
        for name in ("admin", "alice", "bob")}
    passwords = passwords.get("accounts", passwords)
    admin = Browser(args.url)
    report = {"recorded_at": datetime.now().astimezone().isoformat(timespec="seconds"),
              "url": args.url, "passed": False}
    token = None
    try:
        login(admin, "admin", passwords)
        before = json.loads(admin.call("/api/state"))
        original_jobs = {job["id"]: job["status"] for job in before["jobs"]}
        report["cache"] = cache_checks(admin.post("/api/experiments/cache"))
        token = admin.post("/api/control-session")["token"]
        def control(path, payload=None, status=200):
            raw = admin.call(path, method="POST" if payload is not None else "GET",
                             body=json.dumps(payload).encode() if payload is not None else None,
                             headers={"Authorization": "Bearer " + token, "Content-Type": "application/json"},
                             status=status)
            return json.loads(raw)
        check(not control("/api/control/state").get("active_operation"), "Another control operation is running")
        submitted = control("/api/control/operations", {"action": "benchmark", "repeats": args.repeats, "policies": policies}, status=202)
        operation = submitted.get("operation", submitted)
        op_id = operation["id"]
        seen, snapshots = set(), []
        deadline = time.monotonic() + 640
        intermediate = False
        while True:
            answer = control("/api/control/operations/" + op_id)
            operation = answer.get("operation", answer)
            progress = operation.get("progress")
            if progress:
                identity = (progress["run_index"], progress["stage"], progress["completed_tiles"])
                if identity not in seen:
                    seen.add(identity)
                    snapshots.append({key: progress[key] for key in ("stage", "trial", "policy", "run_index",
                                      "runs_total", "completed_runs", "completed_tiles", "total_tiles", "updated_at")})
                intermediate |= operation["status"] == "running" and progress["stage"] == "running" and \
                    0 < progress["completed_tiles"] < progress["total_tiles"]
                check(progress["schema_version"] == 2 and progress["policies"] == policies and
                      progress["runs_total"] == len(policies) * args.repeats and
                      0 <= progress["completed_runs"] <= progress["runs_total"], "Invalid strategy/run progress")
                check(len(progress["workers"]) <= 4 and len(progress["jobs"]) <= 3 and len(progress["events"]) <= 512,
                      "Live progress exceeds bounded worker/event limits")
            if operation["status"] in ("succeeded", "failed"):
                break
            check(time.monotonic() < deadline, "Benchmark did not reach a terminal state")
            time.sleep(.10)
        check(operation["status"] == "succeeded", "Benchmark failed; consult its operation record")
        check(intermediate, "Did not observe actual partial tile progress before completion")
        report["benchmark"] = {"operation_id": op_id, "progress_observations": snapshots,
                               "partial_execution_observed": intermediate,
                               "replays": visualization_checks(operation["result"]["scheduling"], args.repeats, policies),
                               "serialized_operation_bytes": len(json.dumps(operation).encode())}
        after = json.loads(admin.call("/api/state"))
        current_jobs = {job["id"]: job["status"] for job in after["jobs"]}
        report["original_jobs_preserved"] = all(current_jobs.get(job_id) == status
                                                for job_id, status in original_jobs.items() if status == "done")
        check(report["original_jobs_preserved"], "An existing completed image job changed")
        report["passed"] = True
        print(json.dumps({"passed": True, "operation_id": op_id, "progress_states": len(snapshots),
                          "record_bytes": report["benchmark"]["serialized_operation_bytes"]}), flush=True)
    except Exception as error:
        report["error"] = str(error)
        raise
    finally:
        cleanup_errors = []
        if token:
            try:
                admin.call("/api/control/session/revoke", method="POST", body=b"{}",
                           headers={"Authorization": "Bearer " + token, "Content-Type": "application/json"})
            except Exception as error:
                cleanup_errors.append("control revoke: " + str(error))
        try:
            admin.post("/api/quick-login/forget")
        except Exception as error:
            cleanup_errors.append("login cleanup: " + str(error))
        if cleanup_errors:
            report["cleanup_errors"] = cleanup_errors
            report["passed"] = False
        args.evidence.parent.mkdir(parents=True, exist_ok=True)
        args.evidence.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n")
        if cleanup_errors and "error" not in report:
            raise RuntimeError("Authentication cleanup failed; consult acceptance evidence")


if __name__ == "__main__":
    main()
