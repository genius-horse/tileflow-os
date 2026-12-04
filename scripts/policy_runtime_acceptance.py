#!/usr/bin/env python3
"""Verify six policies, live policy switches and worker retry on private images.

Never connects to an existing deployment or systemd. Every process and image is
created by acceptance.server() and cleaned up when its context exits.
"""

import argparse
from datetime import datetime
import json
import os
from pathlib import Path
import signal
import tempfile
import time

from acceptance import (Client, ROOT, check, ended_attempt, finish, four_busy_workers,
                        jobs_by_id, png, recovery_evidence, server, wait_for, workers_running)


POLICIES = ("priority", "fifo", "sjf", "srtf", "rr", "mlfq")


def set_policy(client, policy, status=200, **extra):
    return json.loads(client.call("/api/scheduler/policy", method="POST",
        body=json.dumps({"policy": policy, **extra}).encode(),
        headers={"Content-Type": "application/json"}, status=status))


def clients(port):
    admin, alice = Client(port), Client(port)
    admin.login("admin")
    alice.login("alice")
    return admin, alice


def check_results(admin, state, ids):
    results = []
    for job_id in ids:
        job = jobs_by_id(state)[job_id]
        committed = [event["tile"] for event in state["events"]
                     if event["type"] == "commit" and event["job"] == job_id]
        check(sorted(committed) == list(range(job["total"])), "Result did not commit every tile exactly once")
        check(all(sum(attempt["status"] == "done" for attempt in tile["attempts"]) == 1
                  for tile in job["tiles"]), "A tile lacks a unique successful attempt")
        verified = json.loads(admin.call(f"/api/jobs/{job_id}/verify"))
        check(verified["equal"] and verified["dimensions_match"] and
              verified["different_pixels"] == verified["max_delta"] == 0, "Serial reference comparison failed")
        check(job["estimated_remaining_work"] == 0, "Completed job retains uncommitted estimated work")
        results.append({"job": job_id, "op": job["op"], "tiles": job["total"],
                        "unique_commits": True, "verification": verified})
    return results


def static_policy(binary, web, directory, policy):
    with server(binary, web, directory / (policy + ".img"), 0, policy) as (port, _parent):
        admin, alice = clients(port)
        check(admin.state()["policy"] == policy, "Startup policy was not exposed by live state")
        set_policy(alice, "rr", status=403)
        set_policy(admin, "unknown", status=400)
        set_policy(admin, "rr", status=400, role="admin")
        check(admin.state()["policy"] == policy, "Rejected policy request changed the active policy")
        ids = [alice.submit("policy-small-blur.png", png(513, 385, 120), "blur", "normal"),
               alice.submit("policy-small-gray.png", png(259, 131, 121), "grayscale", "normal"),
               alice.submit("policy-small-invert.png", png(257, 129, 122), "invert", "high")]
        state = finish(admin, ids)
        dispatches = [event for event in state["events"] if event["type"] == "dispatch"]
        check(dispatches and all(event["policy"] == event["decision"]["rule"] == policy
                                 for event in dispatches), "Dispatch decision did not match its startup policy")
        results = check_results(admin, state, ids)
        print(json.dumps({"phase": "static_" + policy, "status": "passed"}), flush=True)
        return {"policy": policy, "permission_rejected": True, "invalid_parameters_rejected": True,
                "dispatches": len(dispatches), "results": results}


def switch_while_busy(admin, policy):
    def busy():
        state = admin.state()
        return state if four_busy_workers(state) else None

    before = wait_for("four busy workers before policy switch", busy, timeout=15)
    inflight = workers_running(before)
    response = set_policy(admin, policy)
    check(response == {"policy": policy}, "Policy switch response is inconsistent")
    after = admin.state()
    check(after["policy"] == policy, "Live policy did not change")
    check({worker["pid"] for worker in before["workers"]} ==
          {worker["pid"] for worker in after["workers"]}, "Switch replaced a live worker")
    by_id = jobs_by_id(after)
    for worker in inflight:
        attempts = by_id[worker["job"]]["tiles"][worker["tile"]]["attempts"]
        old = next((attempt for attempt in attempts if attempt["attempt"] == worker["attempt"]), None)
        check(old is not None and old["pid"] == worker["pid"] and old["start"] == worker["start"] and
              old["status"] in ("running", "done"), "Switch interrupted or replaced an in-flight attempt")
    changed = next(event for event in reversed(after["events"])
                   if event["type"] == "policy_changed" and event["policy"] == policy)

    def next_dispatch():
        state = admin.state()
        event = next((entry for entry in state["events"]
                      if entry["type"] == "dispatch" and entry["seq"] > changed["seq"]), None)
        if event:
            check(event["policy"] == event["decision"]["rule"] == policy,
                  "A subsequent dispatch retained the old policy")
        return event

    dispatched = wait_for("a dispatch under new policy", next_dispatch, timeout=15)
    return {"from": before["policy"], "to": policy, "policy_changed_seq": changed["seq"],
            "inflight_attempts_preserved": [{key: worker[key] for key in ("pid", "job", "tile", "attempt")}
                                             for worker in inflight],
            "next_dispatch": {key: dispatched[key] for key in
                              ("seq", "time", "job", "tile", "pid", "attempt", "policy", "decision")}}


def dynamic_and_retry(binary, web, directory):
    delay = 500
    with server(binary, web, directory / "dynamic.img", delay, "priority") as (port, parent):
        admin, alice = clients(port)
        ids = [alice.submit("dynamic-blur.png", png(1025, 769, 220), "blur", "normal"),
               alice.submit("dynamic-gray.png", png(1025, 769, 221), "grayscale", "normal"),
               alice.submit("dynamic-invert.png", png(769, 513, 222), "invert", "normal")]
        switches = [switch_while_busy(admin, "rr"), switch_while_busy(admin, "mlfq")]

        def fresh_worker():
            now = time.time() * 1000
            return next((worker for worker in workers_running(admin.state())
                         if now - worker["start"] < delay / 2), None)

        target = wait_for("a fresh MLFQ worker attempt", fresh_worker, timeout=15)
        status = Path(f"/proc/{target['pid']}/status").read_text().splitlines()
        ppid = next(int(line.split()[1]) for line in status if line.startswith("PPid:"))
        check(ppid == parent, "Refusing to signal a process outside this private test server")
        os.kill(target["pid"], signal.SIGKILL)
        wait_for("killed attempt exit", lambda: ended_attempt(admin.state(), target), timeout=15)
        state = finish(admin, ids)
        recovery = recovery_evidence(state, target)
        affected = (target["job"], target["tile"])
        for job in state["jobs"]:
            for tile in job["tiles"]:
                count = 2 if (job["id"], tile["id"]) == affected else 1
                check(len(tile["attempts"]) == count, "Failure retried an unaffected tile or produced extra attempts")
        results = check_results(admin, state, ids)
        check(recovery["retry"]["policy"] == "mlfq" and
              recovery["retry"]["decision"]["rule"] == "mlfq", "Retry ignored current policy")
        print(json.dumps({"phase": "dynamic_switch_and_retry", "status": "passed"}), flush=True)
        return {"switches": switches, "fault": {"signal": "SIGKILL", "job": target["job"],
                "tile": target["tile"], "old_pid": target["pid"], "retry_pid": recovery["retry"]["pid"],
                "only_affected_tile_retried": True, "recovery": recovery}, "results": results}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--binary", type=Path, default=ROOT / "build/tileflow")
    parser.add_argument("--web", type=Path, default=ROOT / "web")
    parser.add_argument("--evidence", type=Path, required=True)
    args = parser.parse_args()
    before = {key: os.environ.get(key) for key in ("TILEFLOW_DEMO_LOGIN", "TILEFLOW_CONTROL_SOCKET")}
    for key in before:
        os.environ.pop(key, None)
    evidence = {"recorded_at": datetime.now().astimezone().isoformat(timespec="seconds"),
                "environment": "private child servers and temporary disk images; password mode", "passed": False}
    started = time.monotonic()
    try:
        with tempfile.TemporaryDirectory(prefix="tileflow-policy-runtime-") as directory:
            directory = Path(directory)
            evidence["static"] = [static_policy(args.binary.resolve(), args.web.resolve(), directory, policy)
                                  for policy in POLICIES]
            evidence["dynamic"] = dynamic_and_retry(args.binary.resolve(), args.web.resolve(), directory)
        evidence["passed"] = True
    except Exception as error:
        evidence["error"] = str(error)
        raise
    finally:
        for key, value in before.items():
            if value is not None:
                os.environ[key] = value
        evidence["duration_s"] = round(time.monotonic() - started, 3)
        args.evidence.parent.mkdir(parents=True, exist_ok=True)
        args.evidence.write_text(json.dumps(evidence, ensure_ascii=False, indent=2) + "\n")


if __name__ == "__main__":
    main()
