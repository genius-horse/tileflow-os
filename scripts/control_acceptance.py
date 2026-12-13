#!/usr/bin/env python3
"""Exercise a prepared, isolated Linux TileFlow/control deployment end to end.

Run as root after starting the test app and helper systemd units. This client
does not install units and refuses public URLs or production-looking unit names.
Credentials come from TILEFLOW_{ADMIN,ALICE}_PASSWORD, or the test demo defaults.
Bearer tokens and passwords are never printed or written to the evidence file.
"""

import argparse
from datetime import datetime
import hashlib
import http.client
import http.cookiejar
import json
import os
from pathlib import Path
import re
import socket
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

from acceptance import Client, DEFAULT_POLICIES, check, four_busy_workers, jobs_by_id, parse_policies, png
from process_visualization_acceptance import visualization_checks


MAX_RESPONSE = 32 * 1024 * 1024
TERMINAL = {"succeeded", "failed"}
_CURRENT = object()


def progress(phase, status):
    print(json.dumps({"phase": phase, "status": status}), flush=True)


def wait(label, predicate, timeout=300, interval=0.06):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        found = predicate()
        if found:
            return found
        time.sleep(interval)
    raise RuntimeError(f"Timed out waiting for {label}")


def expected_status(actual, expected, method, path):
    allowed = {expected} if isinstance(expected, int) else set(expected)
    # Do not include response data: an unexpected successful mint contains a token.
    check(actual in allowed, f"{method} {path}: HTTP {actual}; expected {sorted(allowed)}")


class AppClient(Client):
    def __init__(self, url):
        self.url = url.rstrip("/")
        self.opener = urllib.request.build_opener(
            urllib.request.ProxyHandler({}),
            urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar()),
        )

    def call(self, path, *, method="GET", body=None, headers=None, status=200):
        request = urllib.request.Request(self.url + path, data=body,
                                         headers=headers or {}, method=method)
        try:
            response = self.opener.open(request, timeout=20)
        except urllib.error.HTTPError as error:
            response = error
        with response:
            data = response.read(MAX_RESPONSE + 1)
            expected_status(response.code, status, method, path)
            check(len(data) <= MAX_RESPONSE, "Application response exceeds test limit")
            return data


class UnixConnection(http.client.HTTPConnection):
    def __init__(self, path):
        super().__init__("localhost", timeout=10)
        self.path = path

    def connect(self):
        connection = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        connection.settimeout(self.timeout)
        try:
            connection.connect(self.path)
        except BaseException:
            connection.close()
            raise
        self.sock = connection


class ControlClient:
    def __init__(self, path):
        self.socket = path
        self.token = None

    def call(self, path, *, method="GET", payload=None, bearer=_CURRENT, status=200):
        token = self.token if bearer is _CURRENT else bearer
        headers = {"Accept": "application/json"}
        if token:
            headers["Authorization"] = "Bearer " + token
        body = None
        if payload is not None:
            body = json.dumps(payload).encode()
            headers["Content-Type"] = "application/json"
        connection = UnixConnection(self.socket)
        try:
            connection.request(method, path, body=body, headers=headers)
            response = connection.getresponse()
            data = response.read(MAX_RESPONSE + 1)
            expected_status(response.status, status, method, path)
            check(len(data) <= MAX_RESPONSE, "Control response exceeds test limit")
            return json.loads(data) if data else {}
        finally:
            connection.close()

    def state(self):
        return self.call("/api/control/state")

    def start(self, action, **fields):
        result = self.call("/api/control/operations", method="POST",
                           payload={"action": action, **fields}, status=202)
        operation = result.get("operation", result)
        check(isinstance(operation, dict) and isinstance(operation.get("id"), str),
              "Operation did not return an ID")
        return operation

    def operation(self, operation_id):
        result = self.call("/api/control/operations/" + urllib.parse.quote(operation_id, safe=""))
        return result.get("operation", result)

    def finish(self, operation, timeout=300):
        operation_id = operation["id"]
        last = None

        def terminal():
            nonlocal last
            current = self.operation(operation_id)
            state = (current.get("phase"), current.get("status"))
            if state != last:
                progress(operation.get("action", "operation") + ":" + str(state[0]), state[1])
                last = state
            return current if current.get("status") in TERMINAL else None

        result = wait("control operation", terminal, timeout=timeout, interval=0.15)
        check(result.get("status") == "succeeded", "Control operation failed; inspect its persisted server record")
        return result


def safe_evidence(value):
    if isinstance(value, dict):
        return {key: safe_evidence(item) for key, item in value.items()
                if not (any(part in key.lower() for part in ("token", "password", "authorization")) and
                        not isinstance(item, (bool, int, float, type(None))))}
    if isinstance(value, list):
        return [safe_evidence(item) for item in value]
    return value


def unit_pid(unit):
    value = subprocess.check_output(
        ["systemctl", "show", unit, "--property=MainPID", "--value"], text=True, timeout=10).strip()
    check(value.isdigit() and int(value) > 1, "Test service has no active main process")
    return int(value)


def service_identity(state):
    service = state.get("service", {})
    for field in ("unit", "unit_name", "service_name", "name"):
        value = service.get(field)
        if isinstance(value, str):
            return value if value.endswith(".service") else value + ".service"
    raise RuntimeError("Control state must identify its fixed target systemd unit")


def snapshot_id(snapshot):
    if isinstance(snapshot, str):
        return snapshot
    check(isinstance(snapshot, dict), "Snapshot entry must be an object")
    value = snapshot.get("id", snapshot.get("backup_id"))
    check(isinstance(value, str) and value, "Snapshot has no ID")
    return value


def snapshot_ids(state):
    return {snapshot_id(snapshot) for snapshot in state.get("snapshots", [])}


def recent_ids(state):
    return {operation["id"] for operation in state.get("recent_operations", [])}


def mint(app, control, issued):
    session = json.loads(app.call("/api/control-session", method="POST"))
    check(isinstance(session.get("token"), str) and len(session["token"]) >= 32,
          "Control mint returned an invalid session")
    check(session.get("expires_at", 0) > time.time() * 1000, "Control session already expired")
    check(all(session.get("capabilities", {}).get(action) is True
              for action in ("benchmark", "crash", "backup", "restore")), "Missing control capabilities")
    control.token = session["token"]
    issued.append(session["token"])


def login(app, name):
    password = os.environ.get("TILEFLOW_" + name.upper() + "_PASSWORD", name + "-demo")
    app.login(name, password=password)


def ready(app):
    def healthy():
        try:
            return json.loads(app.call("/api/health")).get("status") == "ok"
        except (urllib.error.URLError, TimeoutError, ConnectionError):
            return None
    return wait("application health", healthy)


def finished(app, ids):
    def complete():
        state = app.state()
        jobs = jobs_by_id(state)
        check(all(job in jobs for job in ids), "Expected test job disappeared")
        check(not any(jobs[job]["status"] == "failed" for job in ids), "A test image job failed")
        return state if all(jobs[job]["status"] == "done" for job in ids) else None
    return wait("image processing completion", complete, interval=0.08)


def verify(app, job):
    checked = json.loads(app.call(f"/api/jobs/{job}/verify"))
    check(checked.get("equal") is True and checked.get("dimensions_match") is True and
          checked.get("different_pixels") == checked.get("max_delta") == 0,
          "Image result differs from its serial reference")
    return checked


def digest(app, job):
    return hashlib.sha256(app.call(f"/api/jobs/{job}/result")).hexdigest()


def run(args, evidence):
    anonymous = AppClient(args.url)
    alice = AppClient(args.url)
    admin = AppClient(args.url)
    control = ControlClient(args.socket)
    issued = []
    operations = []
    ready(anonymous)
    progress("authorization", "running")
    anonymous.call("/api/control-session", method="POST", status=401)
    login(alice, "alice")
    alice.call("/api/control-session", method="POST", status=403)
    control.call("/api/control/state", bearer=None, status=401)
    control.call("/api/control/state", bearer="invalid-bearer", status=401)
    control.call("/internal/session", method="POST", payload={"username": "admin", "summary": {}},
                 bearer=None, status=403)
    login(admin, "admin")
    mint(admin, control, issued)
    initial = control.state()
    check(service_identity(initial) == args.service, "Helper targets a different unit; refusing destructive tests")
    check(initial.get("active_operation") is None, "Helper already has a running operation")
    check(initial.get("snapshot_limit", 0) - len(snapshot_ids(initial)) >= 3,
          "Isolated helper needs space for three new test snapshots")
    before_pid = unit_pid(args.service)
    check(initial["service"].get("pid") == before_pid, "Helper and systemd disagree about the target PID")
    evidence["authorization"] = {"anonymous_mint": 401, "ordinary_mint": 403,
                                 "missing_bearer": 401, "invalid_bearer": 401,
                                 "root_internal_mint": 403, "admin_mint": 200}
    progress("authorization", "passed")

    progress("crash_recovery", "running")
    first = alice.submit("control-e2e-before.png", png(1025, 769, 501), "blur", "normal")

    def partial():
        state = admin.state()
        job = jobs_by_id(state)[first]
        if 0 < job["done"] < job["total"] // 2 and four_busy_workers(state):
            return job
        return None

    before = wait("partial job with four busy workers", partial, timeout=20, interval=0.015)
    retained_before = {tile["id"] for tile in before["tiles"] if tile["status"] == "done"}
    mint(admin, control, issued)
    crash = control.finish(control.start("crash"))
    operations.append(crash)
    after_pid = unit_pid(args.service)
    check(after_pid != before_pid, "Main process did not change after SIGKILL")
    check(crash.get("result", {}).get("before_pid") == before_pid and
          crash["result"].get("after_pid") == after_pid and crash["result"].get("verified") is True,
          "Crash operation did not identify the actual old and new process")
    ready(anonymous)
    admin.call("/api/state", status=401)
    alice.call("/api/state", status=401)
    login(admin, "admin")
    state = finished(admin, [first])
    recovered = jobs_by_id(state)[first]
    check(recovered["recovery"] and recovered["recovery"]["retained_tiles"] >= len(retained_before),
          "Crash recovery lost previously committed tiles")
    check(recovered["recovery"]["missing_tiles"] > 0, "Crash did not interrupt an active image job")
    old_tiles = {tile["id"]: tile for tile in before["tiles"]}
    for tile in recovered["tiles"]:
        check(sum(attempt["status"] == "done" for attempt in tile["attempts"]) == 1,
              "Tile did not have exactly one successful attempt")
        if tile["id"] in retained_before:
            check(tile["attempts"] == old_tiles[tile["id"]]["attempts"],
                  "A previously committed tile was recomputed")
    first_verification = verify(admin, first)
    first_digest = digest(admin, first)
    evidence["crash_recovery"] = {"job": first, "main_pid_before": before_pid,
                                  "main_pid_after": after_pid, "committed_before_request": sorted(retained_before),
                                  "recovery": recovered["recovery"], "verification": first_verification,
                                  "result_sha256": first_digest, "unique_successful_attempts": True,
                                  "old_app_sessions_rejected": True,
                                  "independent_control_polling_completed": True}
    progress("crash_recovery", "passed")

    progress("backup_restore", "running")
    mint(admin, control, issued)
    previous_snapshots = snapshot_ids(control.state())
    backup = control.finish(control.start("backup", name="故障恢复后"))
    operations.append(backup)
    after_backup = control.state()
    added = snapshot_ids(after_backup) - previous_snapshots
    check(len(added) == 1, "Backup did not publish exactly one snapshot")
    original_snapshot = next(iter(added))
    check(next(s for s in after_backup["snapshots"] if s["id"] == original_snapshot)["name"] == "故障恢复后",
          "Custom snapshot name was lost")
    preview_path = "/api/control/snapshots/" + original_snapshot
    control.call(preview_path, bearer=None, status=401)
    preview = control.call(preview_path)
    saved = next(j for j in preview["jobs"] if j["id"] == first)
    check(saved["done"] == saved["total"] and saved["status"] == "done" and
          saved["thumbnail"].startswith("/9j/") and preview["free_blocks"] < preview["total_blocks"],
          "Snapshot preview should contain a JPEG, completion and disk usage")
    check(backup.get("result", {}).get("backup_id") == original_snapshot and
          backup["result"].get("verified") is True and backup["result"].get("bytes", 0) > 0 and
          re.fullmatch(r"[0-9a-f]{64}", backup["result"].get("sha256", "")),
          "Backup operation did not publish a verified full-image snapshot")
    ready(anonymous)
    admin.call("/api/state", status=401)
    login(admin, "admin")
    check(digest(admin, first) == first_digest, "Backup altered the existing result")
    second = admin.submit("control-e2e-after.png", png(513, 385, 502), "invert", "normal")
    finished(admin, [first, second])
    second_verification = verify(admin, second)
    second_digest = digest(admin, second)
    mint(admin, control, issued)
    prior_to_invalid = control.state()
    control.call("/api/control/operations", method="POST",
                 payload={"action": "restore", "backup_id": original_snapshot, "confirm": "WRONG"},
                 status=range(400, 500))
    after_invalid = control.state()
    check(recent_ids(after_invalid) == recent_ids(prior_to_invalid) and
          snapshot_ids(after_invalid) == snapshot_ids(prior_to_invalid) and
          after_invalid.get("active_operation") is None,
          "Invalid restore confirmation changed operation or snapshot state")
    restore = control.finish(control.start("restore", backup_id=original_snapshot,
                                           confirm="RESTORE " + original_snapshot))
    operations.append(restore)
    restored_state = control.state()
    automatic = snapshot_ids(restored_state) - snapshot_ids(after_invalid)
    check(len(automatic) == 1, "Restore did not create exactly one pre-restore safety snapshot")
    rollback_snapshot = next(iter(automatic))
    newer = control.call("/api/control/snapshots/" + rollback_snapshot)
    check({j["id"] for j in newer["jobs"]} - {j["id"] for j in preview["jobs"]} == {second},
          "Snapshot preview does not reflect the removed job")
    check(restore.get("result", {}).get("backup_id") == original_snapshot and
          restore["result"].get("rollback_backup_id") == rollback_snapshot and
          restore["result"].get("verified") is True,
          "Restore operation did not identify its restored image and safety snapshot")
    ready(anonymous)
    admin.call("/api/state", status=401)
    login(admin, "admin")
    selected = jobs_by_id(admin.state())
    check(first in selected and second not in selected, "Selected backup was not restored")
    admin.call(f"/api/jobs/{second}/result", status=404)
    check(digest(admin, first) == first_digest, "Restored first result differs from backup")
    verify(admin, first)
    mint(admin, control, issued)
    rollback = control.finish(control.start("restore", backup_id=rollback_snapshot,
                                            confirm="RESTORE " + rollback_snapshot))
    operations.append(rollback)
    check(rollback.get("result", {}).get("backup_id") == rollback_snapshot and
          rollback["result"].get("verified") is True,
          "Safety snapshot restoration was not verified")
    ready(anonymous)
    admin.call("/api/state", status=401)
    login(admin, "admin")
    finished(admin, [first, second])
    check(digest(admin, first) == first_digest and digest(admin, second) == second_digest,
          "Pre-restore safety snapshot did not recover both original results")
    verify(admin, first)
    verify(admin, second)
    evidence["backup_restore"] = {"initial_snapshot": original_snapshot,
                                  "automatic_pre_restore_snapshot": rollback_snapshot,
                                  "first_job": first, "second_job": second,
                                  "second_absent_after_restore": True,
                                  "second_recovered_from_safety_snapshot": True,
                                  "invalid_confirmation_rejected_without_operation": True,
                                  "first_result_sha256": first_digest,
                                  "second_result_sha256": second_digest,
                                  "second_verification": second_verification}
    progress("backup_restore", "passed")

    progress("live_benchmark", "running")
    mint(admin, control, issued)
    benchmark_requested_at = int(time.time() * 1000)
    benchmark_started = control.start("benchmark", repeats=1, policies=args.policies)
    control.call("/api/control/operations", method="POST", payload={"action": "backup"}, status=409)
    benchmark = control.finish(benchmark_started, timeout=640)
    operations.append(benchmark)
    scheduling = benchmark.get("result", {}).get("scheduling")
    check(isinstance(scheduling, dict), "Benchmark did not return live scheduling evidence")
    check(benchmark["result"].get("run_id") == benchmark["id"] and
          benchmark["result"].get("recorded_at", 0) >= benchmark_requested_at and
          scheduling.get("workers") == 4 and scheduling.get("demo_delay_ms") == 0,
          "Benchmark result does not belong to this fresh four-worker operation")
    for policy, expected_priority in (("priority", "high"), ("fifo", "normal")):
        if policy not in args.policies:
            continue
        trials = scheduling.get("trials", {}).get(policy, [])
        check(len(trials) == 1, "Benchmark did not run one live trial per policy")
        trial = trials[0]
        check(trial["first_dispatch_priority"] == expected_priority and
              trial["first_dispatch_queues"]["high"] > 0 and trial["first_dispatch_queues"]["normal"] > 0,
              "Benchmark first dispatch does not match its configured strategy")
    evidence["benchmark"] = {"operation": benchmark["id"], "scheduling": scheduling,
                             "replays": visualization_checks(scheduling, 1, args.policies),
                             "concurrent_operation_rejected": True}
    progress("live_benchmark", "passed")

    persistence = control.state()
    known_snapshots = snapshot_ids(persistence)
    known_operations = {operation["id"] for operation in operations}
    check(known_operations <= recent_ids(persistence), "Completed operations absent from history")
    revoked = control.token
    control.call("/api/control/session/revoke", method="POST", payload={})
    control.call("/api/control/state", bearer=revoked, status=401)
    evidence["explicit_revocation"] = True
    if args.helper_service:
        progress("helper_persistence", "running")
        subprocess.run(["systemctl", "restart", args.helper_service], check=True, timeout=30)

        def helper_ready():
            try:
                control.call("/api/control/state", bearer=None, status=401)
                return True
            except (OSError, http.client.HTTPException):
                return None

        wait("helper socket after restart", helper_ready, timeout=30)
        mint(admin, control, issued)
        restored = control.state()
        check(snapshot_ids(restored) == known_snapshots, "Snapshot catalogue changed across helper restart")
        check(known_operations <= recent_ids(restored), "Operation history did not survive helper restart")
        for operation in operations:
            check(control.operation(operation["id"])["status"] == "succeeded",
                  "Persisted operation lost its completed state")
        control.call("/api/control/state", bearer=revoked, status=401)
        evidence["helper_restart"] = {"service": args.helper_service,
                                       "snapshots_persisted": len(known_snapshots),
                                       "operations_persisted": len(known_operations),
                                       "old_token_rejected": True}
        progress("helper_persistence", "passed")

    evidence["final_verifications"] = [verify(admin, job) for job in (first, second)]
    evidence["operations"] = safe_evidence(operations)
    for bearer in issued:
        control.call("/api/control/session/revoke", method="POST", payload={}, bearer=bearer, status=(200, 401))
    admin.call("/api/logout", method="POST")
    evidence["passed"] = True
    progress("control_acceptance", "passed")


def test_unit(value):
    check(bool(re.fullmatch(r"[A-Za-z0-9_.@-]+\.service", value)), "Invalid test service name")
    check("e2e" in value.lower() or "test" in value.lower(),
          "Refusing to operate a unit without e2e/test in its name")
    return value


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--url", required=True, help="Loopback HTTP URL of the isolated app")
    parser.add_argument("--socket", required=True, help="Unix socket of its isolated control helper")
    parser.add_argument("--service", required=True, help="Prepared app systemd unit, must contain e2e/test")
    parser.add_argument("--helper-service", help="Optional helper unit to restart after all operations")
    parser.add_argument("--policies", default=",".join(DEFAULT_POLICIES), help="2–6 strategies for the isolated benchmark")
    parser.add_argument("--evidence", type=Path, required=True)
    args = parser.parse_args()
    try:
        args.policies = parse_policies(args.policies)
    except ValueError as error:
        parser.error(str(error))
    if not sys.platform.startswith("linux") or os.geteuid() != 0:
        parser.error("This acceptance client must run as Linux root against isolated test units")
    parts = urllib.parse.urlsplit(args.url)
    if parts.scheme != "http" or parts.hostname not in ("127.0.0.1", "localhost", "::1") or \
            parts.username or parts.password or parts.query or parts.fragment or parts.path not in ("", "/"):
        parser.error("--url must be a plain loopback HTTP origin")
    if not Path(args.socket).is_absolute():
        parser.error("--socket must be absolute")
    try:
        args.service = test_unit(args.service)
        if args.helper_service:
            args.helper_service = test_unit(args.helper_service)
    except RuntimeError as error:
        parser.error(str(error))
    evidence = {"recorded_at": datetime.now().astimezone().isoformat(timespec="seconds"),
                "url": args.url, "service": args.service, "passed": False}
    started = time.monotonic()
    try:
        run(args, evidence)
    except Exception as error:
        # The test's own error strings intentionally contain no response bodies.
        evidence["error"] = str(error)
        progress("control_acceptance", "failed")
        raise
    finally:
        evidence["duration_s"] = round(time.monotonic() - started, 3)
        args.evidence.parent.mkdir(parents=True, exist_ok=True)
        args.evidence.write_text(json.dumps(safe_evidence(evidence), ensure_ascii=False, indent=2) + "\n")


if __name__ == "__main__":
    main()
