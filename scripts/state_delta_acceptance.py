#!/usr/bin/env python3
"""Check opt-in state deltas against complete states on disposable servers.

Uses fresh loopback ports and a private temporary image, never a configured
service. A short sequence of runtime policy changes fills the event ring without
creating thousands of image jobs. Evidence contains counts, never credentials.
"""

import argparse
from datetime import datetime
import json
import os
from pathlib import Path
import re
import tempfile
import time
import urllib.parse

from acceptance import Client, ROOT, check, finish, png, server


def delta(client, since=0, epoch=None):
    query = {"delta": "1", "since": str(since)}
    if epoch is not None:
        query["epoch"] = epoch
    result = json.loads(client.call("/api/state?" + urllib.parse.urlencode(query)))
    check(type(result.get("jobs_delta")) is bool and
          isinstance(result.get("state_epoch"), str) and
          re.fullmatch(r"[a-f0-9]{48}", result["state_epoch"]), "Invalid delta metadata")
    return result


def merge(previous, current):
    jobs = {job["id"]: job for job in previous} if current["jobs_delta"] else {}
    jobs.update((job["id"], job) for job in current["jobs"])
    return sorted(jobs.values(), key=lambda job: job["id"], reverse=True)


def ordinary_scope(state, name):
    check(state["user"] == {"username": name, "role": "user"}, "Wrong ordinary principal")
    check(all(job["owner"] == name for job in state["jobs"]), "Delta leaked another owner's job")
    check(state["workers"] == [] and state["queues"] == {"high": [], "normal": []} and
          state["disk"] is None, "Delta exposed administrator state")
    owned = {job["id"] for job in state["jobs"]}
    check(all(event["job"] in owned and "queue_before" not in event for event in state["events"]),
          "Delta leaked another owner's event or queue metadata")


def policy_event(admin, policy):
    result = json.loads(admin.call("/api/scheduler/policy", method="POST",
        body=json.dumps({"policy": policy}).encode(), headers={"Content-Type": "application/json"}))
    check(result == {"policy": policy}, "Policy event setup failed")


def run(binary, web, directory, ring_events):
    image_a, image_b, image_c = png(1025, 769, 12), png(513, 385, 27), png(129, 97, 9)
    disk = directory / "state-delta.img"
    report = {}
    with server(binary, web, disk, 150) as (port, _):
        Client(port).call("/api/state?delta=1", status=401)
        admin, alice, bob = (Client(port) for _ in range(3))
        for name, client in (("admin", admin), ("alice", alice), ("bob", bob)):
            client.login(name)
        first = delta(admin)
        check(first["jobs_delta"] is False and first["jobs"] == [], "First delta request is not complete")
        epoch, since = first["state_epoch"], first["last_seq"]
        legacy = admin.state(since)
        check("state_epoch" not in legacy and "jobs_delta" not in legacy, "Legacy response shape changed")
        check(json.loads(admin.call("/api/state?delta=0"))["jobs"] == legacy["jobs"],
              "Non-opt-in request changed legacy jobs")
        admin.call("/api/state?delta=1", headers={"X-TileFlow-Auth": "tab",
            "Authorization": "Bearer " + epoch}, status=401)

        a = alice.submit("delta-a.png", image_a, "blur", "normal")
        b = bob.submit("delta-b.png", image_b, "invert", "normal")
        active = admin.state()
        active_delta = delta(admin, active["last_seq"], epoch)
        check(active_delta["jobs_delta"] is True, "Active request did not use delta mode")
        active_ids = {job["id"] for job in active_delta["jobs"] if job["status"] in ("queued", "running")}
        check(active_ids, "Test did not observe active work")

        merged, compared, completed_ids = first["jobs"], 0, set()
        deadline = time.monotonic() + 45
        while time.monotonic() < deadline:
            current = delta(admin, since, epoch)
            check(current["jobs_delta"] is True, "Contiguous delta unexpectedly fell back")
            merged = merge(merged, current)
            completed_ids.update(job["id"] for job in current["jobs"] if job["status"] == "done")
            since = current["last_seq"]
            complete = admin.state()
            if since == complete["last_seq"]:
                check(merged == complete["jobs"], "Merged jobs differ from the same-revision complete state")
                expected_active = {job["id"] for job in complete["jobs"] if job["status"] in ("queued", "running")}
                check(expected_active <= {job["id"] for job in current["jobs"]}, "Delta omitted an active job")
                compared += 1
                if all(job["status"] == "done" for job in complete["jobs"]):
                    break
            time.sleep(0.025)
        else:
            raise RuntimeError("Delta merge test did not finish")
        check({a, b} <= completed_ids and compared > 0, "Completed jobs were omitted from deltas")
        idle = delta(admin, since, epoch)
        check(idle["jobs_delta"] is True and idle["jobs"] == [] and idle["events"] == [],
              "Idle delta repeated completed job histories")
        for job in (a, b):
            verification = json.loads(admin.call(f"/api/jobs/{job}/verify"))
            check(verification["different_pixels"] == 0, "Delta observer changed image processing")
        report["merge"] = {"same_revision_comparisons": compared, "active_jobs_observed": len(active_ids),
                           "completed_jobs_observed": len(completed_ids), "idle_job_rows": 0,
                           "legacy_bytes": len(json.dumps(admin.state(since)).encode()),
                           "idle_delta_bytes": len(json.dumps(idle).encode())}

        ordinary = delta(alice)
        ordinary_scope(ordinary, "alice")
        c = bob.submit("delta-private-bob.png", image_c, "grayscale", "high")
        finish(admin, (a, b, c))
        hidden = delta(alice, ordinary["last_seq"], ordinary["state_epoch"])
        ordinary_scope(hidden, "alice")
        check(hidden["jobs_delta"] is True and hidden["jobs"] == [] and hidden["events"] == [],
              "Another owner's change entered an ordinary delta")
        report["permissions"] = {"anonymous_status": 401, "epoch_is_not_a_login_token": True,
                                 "ordinary_owner_filter": True, "ordinary_admin_fields_hidden": True}

        full = admin.state()
        wrong = delta(admin, full["last_seq"], "wrong-epoch")
        ahead = delta(admin, full["last_seq"] + 100, epoch)
        for fallback in (wrong, ahead):
            check(fallback["jobs_delta"] is False and fallback["jobs"] == full["jobs"] and
                  fallback["events"] == full["events"] and fallback["last_seq"] == full["last_seq"],
                  "Full fallback did not rebuild complete jobs and the available event history")

        before_ring = full["last_seq"]
        for index in range(ring_events):
            policy_event(admin, "priority" if index % 2 else "fifo")
        ring = admin.state()
        oldest = ring["events"][0]["seq"]
        check(oldest > before_ring + 1, "Test setup did not truncate the event ring")
        gap = delta(admin, before_ring, epoch)
        check(gap["jobs_delta"] is False and gap["jobs"] == ring["jobs"] and
              gap["events"] == ring["events"], "Truncated history did not force a complete fallback")
        boundary = delta(admin, oldest - 1, epoch)
        check(boundary["jobs_delta"] is True and boundary["events"] == ring["events"],
              "Earliest complete event interval was rejected")
        old_epoch, old_seq = epoch, ring["last_seq"]
        report["fallback"] = {"wrong_epoch": True, "future_sequence": True, "event_ring_gap": True,
                              "oldest_minus_one_is_valid": True, "available_events": len(ring["events"])}

    with server(binary, web, disk, 0) as (port, _):
        admin = Client(port); admin.login("admin")
        restarted = delta(admin, old_seq, old_epoch)
        check(restarted["state_epoch"] != old_epoch and restarted["jobs_delta"] is False,
              "Restart reused an epoch or accepted a stale delta cursor")
        check(restarted["jobs"] == admin.state()["jobs"] and {job["id"] for job in restarted["jobs"]} == {a, b, c},
              "Restart fallback did not preserve completed jobs")
        report["restart"] = {"unique_epoch": True, "full_fallback": True, "retained_jobs": 3}
    return report


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--binary", type=Path, default=ROOT / "build" / "tileflow")
    parser.add_argument("--web", type=Path, default=ROOT / "web")
    parser.add_argument("--evidence", type=Path, required=True)
    parser.add_argument("--ring-events", type=int, default=4102)
    args = parser.parse_args()
    if args.ring_events < 4100:
        parser.error("--ring-events must be at least 4100 to exercise truncation")
    previous = {name: os.environ.pop(name, None) for name in ("TILEFLOW_DEMO_LOGIN", "TILEFLOW_CONTROL_SOCKET")}
    report = {"recorded_at": datetime.now().astimezone().isoformat(timespec="seconds"), "passed": False}
    started = time.monotonic()
    try:
        with tempfile.TemporaryDirectory(prefix="tileflow-state-delta-") as temporary:
            report.update(run(args.binary.resolve(), args.web.resolve(), Path(temporary), args.ring_events))
        report["passed"] = True
        print(json.dumps({"phase": "state_delta", "passed": True}), flush=True)
    finally:
        for name, value in previous.items():
            if value is not None:
                os.environ[name] = value
        report["duration_s"] = round(time.monotonic() - started, 3)
        args.evidence.parent.mkdir(parents=True, exist_ok=True)
        args.evidence.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n")


if __name__ == "__main__":
    main()
