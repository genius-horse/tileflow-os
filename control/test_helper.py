"""Fake-runtime tests; never call systemd or touch a production disk.

Run: python3 -m unittest discover -s control -p 'test_*.py' -v
Optional real Disk CLI test: TILEFLOW_TEST_BINARY=/absolute/test/build/tileflow ...
"""

import http.client
import copy
import errno
import importlib.util
import json
import os
from pathlib import Path
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
from types import SimpleNamespace
import unittest
from unittest.mock import patch


spec = importlib.util.spec_from_file_location("tileflow_control_helper", Path(__file__).with_name("helper.py"))
helper = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = helper
spec.loader.exec_module(helper)


def live_progress():
    timestamp = helper.now()
    return {"schema_version": 1, "stage": "running", "trial": 1, "repeats": 1, "policy": "priority",
            "run_index": 1, "runs_total": 2, "completed_runs": 0, "completed_tiles": 1, "total_tiles": 4,
            "updated_at": timestamp, "queue_counts": {"high": 0, "normal": 0},
            "queues": {"high": [], "normal": []},
            "workers": [{"pid": 101 + index, "job": None, "tile": None} for index in range(4)],
            "jobs": [{"id": 1, "priority": "normal", "done": 1, "total": 3, "status": "running"},
                     {"id": 2, "priority": "high", "done": 0, "total": 1, "status": "queued"}],
            "events": [{"seq": 1, "time": timestamp - 10, "type": "submitted", "job": 1, "tile": 0, "pid": 0},
                       {"seq": 2, "time": timestamp - 5, "type": "dispatch", "job": 1, "tile": 0,
                        "pid": 101, "priority": "normal", "queue_before": {"high": 0, "normal": 3}},
                       {"seq": 3, "time": timestamp, "type": "commit", "job": 1, "tile": 0, "pid": 101}]}


class FakeRuntime:
    def __init__(self, config):
        self.cfg = config
        self.account = SimpleNamespace(pw_uid=os.getuid(), pw_gid=os.getgid())
        self.running, self.pid = True, 200
        self.started, self.stopped = 0, 0
        self.fail_next_health = False
        self.benchmark_entered = threading.Event()
        self.benchmark_continue = threading.Event()
        self.benchmark_continue.set()
        self.cleaned = []
        self.copy_targets = []
        self.progress_frames = []
        self.benchmark_failure = False
        self.benchmark_result = None

    def service_state(self):
        return {"name": self.cfg.service_name, "unit": self.cfg.service_name,
                "active": self.running, "active_state": "active" if self.running else "inactive",
                "sub_state": "running" if self.running else "dead", "pid": self.pid if self.running else 0}

    def stop(self):
        self.stopped += 1
        self.running = False

    def start(self):
        self.started += 1
        self.pid += 1
        self.running = True

    def wait_healthy(self, previous_pid=None):
        if self.fail_next_health:
            self.fail_next_health = False
            raise helper.ControlError(504, "测试健康检查失败")
        assert self.running and self.pid != previous_pid
        return self.service_state()

    def worker_pids(self, pid):
        return [pid + 1000]

    def crash(self, pid):
        assert pid == self.pid and pid > 1
        self.pid += 1  # Fake automatic systemd restart.

    def copy_image(self, source, target, action):
        assert action in ("backup", "restore")
        self.copy_targets.append((action, target))
        with target.open("xb") as output:
            output.write(source.read_bytes())
        Path(str(source) + helper.JOURNAL).unlink(missing_ok=True)

    def benchmark(self, operation_id, repeats, policies=helper.DEFAULT_POLICIES, on_progress=None):
        self.benchmark_policies = list(policies)
        self.benchmark_entered.set()
        assert self.benchmark_continue.wait(5)
        for frame in self.progress_frames:
            if on_progress is not None:
                on_progress(frame)
        if self.benchmark_failure:
            raise helper.ControlError(500, "测试实验失败")
        if self.benchmark_result is not None:
            return copy.deepcopy(self.benchmark_result)
        return {"policies": list(policies), "measured": {"policies": list(policies)},
                "medians": {policy: {"high_dispatch_wait_ms": 2} for policy in policies},
                "trials": {policy: [{}] * repeats for policy in policies}, "demo_delay_ms": 0}

    def cleanup_benchmark(self, operation_id):
        self.cleaned.append(operation_id)


class UnixHTTP(http.client.HTTPConnection):
    def __init__(self, path):
        super().__init__("localhost", timeout=3)
        self.path = str(path)

    def connect(self):
        self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.sock.connect(self.path)


class HelperTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="tfc-", dir="/tmp")
        root = Path(self.temp.name).resolve()
        self.image = root / "image.img"
        self.image.write_bytes(b"original image")
        self.config = helper.Config(root / "control.sock", "unused", os.getuid(), "test-only.service",
                                    self.image, root / "test-binary", root, root, root / "private",
                                    root / "workspace", "unused", "http://127.0.0.1:1/api/health")
        self.runtime = FakeRuntime(self.config)
        self.controller = helper.Controller(self.config, self.runtime)

    def tearDown(self):
        self.runtime.benchmark_continue.set()
        for thread in self.controller.threads:
            thread.join(5)
        self.temp.cleanup()

    def run_action(self, body):
        operation = self.controller.submit(body)
        for _ in range(200):
            value = self.controller.operation(operation["id"])
            if value["status"] in ("succeeded", "failed"):
                return value
            time.sleep(0.01)
        self.fail("fake operation did not finish")

    def test_session_expiry_limit_revoke_state_has_no_token(self):
        session = self.controller.mint({"username": "admin", "summary": {"total_jobs": 2}})
        self.assertEqual(self.controller.authorize("Bearer " + session["token"]), session["token"])
        self.assertNotIn(session["token"], json.dumps(self.controller.state()))
        self.controller.sessions[session["token"]]["expires_at"] = helper.now() - 1
        with self.assertRaises(helper.ControlError) as error:
            self.controller.authorize("Bearer " + session["token"])
        self.assertEqual(error.exception.status, 401)
        with patch.object(helper, "SESSION_LIMIT", 1):
            self.controller.mint({"username": "admin"})
            with self.assertRaises(helper.ControlError):
                self.controller.mint({"username": "admin"})

    def test_unknown_command_path_pid_repeats_and_confirm_rejected(self):
        invalid = [ {"action": "shell"}, {"action": "crash", "pid": 1},
                    {"action": "backup", "path": "/etc/shadow"},
                    {"action": "benchmark", "repeats": True}, {"action": "benchmark", "repeats": 4},
                    {"action": "benchmark", "policies": ["priority"]},
                    {"action": "benchmark", "policies": ["priority", "priority"]},
                    {"action": "benchmark", "policies": ["fifo", "shell"]},
                    {"action": "benchmark", "policies": "priority,fifo"},
                    {"action": "benchmark", "policies": ["fifo", {}]},
                    {"action": "restore", "backup_id": "../x", "confirm": "RESTORE ../x"},
                    {"action": "restore", "backup_id": "a" * 32, "confirm": "yes"} ]
        for body in invalid:
            with self.subTest(body=body), self.assertRaises(helper.ControlError):
                self.controller.submit(body)
        self.assertIsNone(self.controller.active)

    def test_single_operation_and_raw_benchmark_result(self):
        self.runtime.benchmark_continue.clear()
        initial = self.controller.submit({"action": "benchmark", "repeats": 2})
        self.assertTrue(self.runtime.benchmark_entered.wait(2))
        with self.assertRaises(helper.ControlError) as error:
            self.controller.submit({"action": "crash"})
        self.assertEqual(error.exception.status, 409)
        self.runtime.benchmark_continue.set()
        for thread in self.controller.threads:
            thread.join(3)
        result = self.controller.operation(initial["id"])
        self.assertEqual(result["status"], "succeeded")
        self.assertEqual(len(result["result"]["scheduling"]["trials"]["fifo"]), 2)
        self.assertTrue((self.config.data_dir / "results" / (initial["id"] + ".json")).exists())

    def test_six_policy_selection_reaches_runtime_without_changing_defaults(self):
        requested = list(helper.POLICIES)
        result = self.run_action({"action": "benchmark", "policies": requested, "repeats": 3})
        self.assertEqual(result["status"], "succeeded")
        self.assertEqual(self.runtime.benchmark_policies, requested)
        self.assertEqual(set(result["result"]["scheduling"]["trials"]), set(requested))
        self.assertTrue(all(len(rows) == 3 for rows in result["result"]["scheduling"]["trials"].values()))
        self.run_action({"action": "benchmark"})
        self.assertEqual(self.runtime.benchmark_policies, list(helper.DEFAULT_POLICIES))

    def test_progress_v2_six_policy_orders_and_strict_decisions(self):
        policies = list(helper.POLICIES)
        for trial in range(3):
            order = helper.benchmark_order(policies, trial)
            self.assertEqual(set(order), set(policies))
            for position, policy in enumerate(order):
                value = live_progress()
                run = trial * len(policies) + position + 1
                value.update(schema_version=2, policies=policies, repeats=3, trial=trial + 1,
                             policy=policy, run_index=run, runs_total=18, completed_runs=run - 1)
                value["jobs"].append({"id": 3, "priority": "normal", "done": 0, "total": 6, "status": "queued"})
                value["total_tiles"] = 10
                value["events"][1]["decision"] = {"rule": policy, "total_work": 750,
                    "remaining_work": 500, "level": 2 if policy == "mlfq" else 0,
                    "quantum": 4 if policy == "mlfq" else 1, "boost_epoch": 1 if policy == "mlfq" else 0}
                clean = helper.validate_progress(value, 3, policies)
                self.assertEqual(clean["policies"], policies)
                self.assertEqual(clean["events"][1]["decision"]["rule"], policy)
                self.assertEqual(len(clean["jobs"]), 3)
        self.assertEqual(helper.benchmark_order(policies, 0), policies)
        self.assertEqual(helper.benchmark_order(policies, 1), policies[::-1])
        self.assertEqual(helper.benchmark_order(policies, 2), policies[1:] + policies[:1])
        for field, bad in (("rule", "shell"), ("remaining_work", 751), ("total_work", True),
                           ("level", 3), ("quantum", 3), ("boost_epoch", -1)):
            record = copy.deepcopy(value)
            record["events"][1]["decision"][field] = bad
            with self.subTest(field=field), self.assertRaises(helper.ControlError):
                helper.validate_progress(record, 3, policies)
        record = copy.deepcopy(value)
        record["events"][1]["decision"]["path"] = "/private"
        with self.assertRaises(helper.ControlError):
            helper.validate_progress(record, 3, policies)
        record = copy.deepcopy(value)
        del record["events"][1]["decision"]
        with self.assertRaises(helper.ControlError):
            helper.validate_progress(record, 3, policies)
        with self.assertRaises(helper.ControlError):
            helper.validate_progress(value, 3, policies[::-1])

    def test_three_job_replay_preserves_metadata_and_rejects_unknown_ids(self):
        value = live_progress()
        replay = {"origin_time": value["updated_at"] - 10, "normal_job": 1, "high_job": 2,
                  "normal_jobs": [1, 3], "workers": [101, 102, 103, 104],
                  "jobs": [{"id": 1, "total": 3, "priority": "normal", "op": "blur"},
                           {"id": 2, "total": 1, "priority": "high", "op": "grayscale"},
                           {"id": 3, "total": 6, "priority": "normal", "op": "invert"}],
                  "events": value["events"]}
        replay["events"][1]["decision"] = {"rule": "srtf", "total_work": 750, "remaining_work": 750,
            "level": 0, "quantum": 1, "boost_epoch": 0}
        self.assertEqual(helper.validate_visualization(replay, "srtf")["normal_jobs"], [1, 3])
        replay["events"][1]["job"] = 999
        with self.assertRaises(helper.ControlError):
            helper.validate_visualization(replay, "srtf")

    def test_runtime_forwards_only_allowed_policies_with_bounded_resources(self):
        runtime = helper.Runtime.__new__(helper.Runtime)
        runtime.cfg, runtime.account = self.config, self.runtime.account
        runtime.preflight_memory = lambda: None
        cleaned, commands = [], []
        runtime.cleanup_benchmark = cleaned.append
        op_id = "a" * 32
        policies = list(helper.POLICIES)
        def command(arguments, timeout):
            commands.append((arguments, timeout))
            trials = {}
            for policy in policies:
                event = live_progress()["events"][1]
                event["decision"] = {"rule": policy, "total_work": 75, "remaining_work": 75,
                                     "level": 0, "quantum": 1, "boost_epoch": 0}
                replay = {"origin_time": event["time"], "normal_job": 1, "high_job": 2,
                          "workers": [101, 102, 103, 104], "events": [event]}
                trials[policy] = [{"visualization": replay} for _ in range(3)]
            helper.write_json(Path(arguments[arguments.index("--evidence") + 1]),
                              {"policies": policies, "measured": {"policies": policies},
                               "medians": {policy: {} for policy in policies}, "trials": trials})
        runtime.command = command
        result = runtime.benchmark(op_id, 3, policies)
        self.assertEqual(set(result["trials"]), set(policies))
        arguments, timeout = commands[0]
        self.assertEqual(arguments[arguments.index("--policies") + 1], ",".join(policies))
        self.assertEqual(arguments[arguments.index("--web") + 1], str(self.config.web_path))
        self.assertIn("--property=MemoryMax=512M", arguments)
        self.assertIn("--property=MemorySwapMax=0", arguments)
        self.assertIn("--property=CPUQuota=100%", arguments)
        self.assertIn("--property=TasksMax=64", arguments)
        self.assertIn("--property=RuntimeMaxSec=600", arguments)
        self.assertEqual(timeout, 620)
        self.assertEqual(cleaned, [op_id])
        self.assertFalse((self.config.workspace_dir / op_id).exists())

    def test_crash_fixed_pid_only(self):
        result = self.run_action({"action": "crash"})
        self.assertEqual(result["status"], "succeeded")
        self.assertEqual(result["result"]["before_pid"], 200)
        self.assertEqual(result["result"]["after_pid"], 201)
        self.assertEqual(result["result"]["before_workers"], [1200])
        self.assertEqual(result["result"]["after_workers"], [1201])

    def test_progress_whitelist_and_bounds(self):
        value = live_progress()
        value["password"] = "private-marker"
        value["events"][0]["message"] = "private-marker"
        value["workers"][0]["path"] = "private-marker"
        cleaned = helper.validate_progress(value, 1)
        self.assertNotIn("private-marker", json.dumps(cleaned))
        self.assertEqual(cleaned["completed_tiles"], 1)
        self.assertEqual(len(cleaned["events"]), 3)
        invalid = []
        for key, bad in (("completed_tiles", 99), ("run_index", 0), ("repeats", 3),
                         ("policy", "round_robin"), ("updated_at", helper.now() + 100000)):
            record = live_progress()
            record[key] = bad
            invalid.append(record)
        record = live_progress()
        record["events"] = record["events"] * 172
        invalid.append(record)
        record = live_progress()
        record["events"][0]["type"] = {"path": "private-marker"}
        invalid.append(record)
        record = live_progress()
        record["jobs"][0]["done"] = 4
        invalid.append(record)
        record = live_progress()
        record["workers"][0]["pid"] = "/etc/private"
        invalid.append(record)
        for record in invalid:
            with self.subTest(record=record), self.assertRaises(helper.ControlError):
                helper.validate_progress(record, 1)

    def test_progress_fifo_rejected_without_waiting_for_writer(self):
        fifo = self.image.with_name("progress-fifo")
        os.mkfifo(fifo, 0o600)
        started = time.monotonic()
        with self.assertRaises(helper.ControlError):
            helper.read_json(fifo, os.getuid())
        self.assertLess(time.monotonic() - started, 1)

    def test_final_progress_same_timestamp_updates_stage(self):
        value = live_progress()
        finished = copy.deepcopy(value)
        finished.update(stage="between_runs", completed_runs=1, completed_tiles=4)
        for job in finished["jobs"]:
            job.update(done=job["total"], status="done")
        self.runtime.progress_frames = [value, finished]
        result = self.run_action({"action": "benchmark", "repeats": 1})
        self.assertEqual(result["progress"]["stage"], "between_runs")
        self.assertEqual(result["progress"]["completed_tiles"], 4)

    def test_failed_benchmark_keeps_last_valid_progress(self):
        valid = live_progress()
        bad = {**valid, "updated_at": valid["updated_at"] + 1, "completed_tiles": 100,
               "password": "must-not-leak"}
        self.runtime.progress_frames = [valid, bad]
        self.runtime.benchmark_failure = True
        result = self.run_action({"action": "benchmark", "repeats": 1})
        self.assertEqual(result["status"], "failed")
        self.assertEqual(result["progress"], helper.validate_progress(valid, 1))
        self.assertNotIn("must-not-leak", json.dumps(result))
        restored = helper.Controller(self.config, self.runtime)
        self.assertEqual(restored.operation(result["id"])["progress"], result["progress"])
        self.assertEqual(restored.state()["recent_operations"][0]["progress"], result["progress"])

    def test_old_state_benchmarks_omit_replay_without_mutating_records(self):
        replay = {"origin_time": helper.now(), "normal_job": 1, "high_job": 2,
                  "workers": [101, 102, 103, 104], "events": live_progress()["events"]}
        self.runtime.benchmark_result = {
            "medians": {"priority": {}, "fifo": {}},
            "trials": {policy: [{"trial": 1, "visualization": replay}] for policy in ("priority", "fifo")}}
        self.runtime.progress_frames = [live_progress()]
        first = self.run_action({"action": "benchmark", "repeats": 1})
        time.sleep(0.002)
        second = self.run_action({"action": "benchmark", "repeats": 1})
        state = self.controller.state()
        by_id = {record["id"]: record for record in state["recent_operations"]}
        self.assertNotIn("progress", by_id[first["id"]])
        self.assertNotIn("visualization", by_id[first["id"]]["result"]["scheduling"]["trials"]["priority"][0])
        self.assertIn("visualization", by_id[second["id"]]["result"]["scheduling"]["trials"]["priority"][0])
        self.assertIn("progress", by_id[second["id"]])
        self.assertIn("visualization", self.controller.operation(first["id"])["result"]["scheduling"]["trials"]["priority"][0])

    def test_preview_validation_and_cache(self):
        for body in ({"action": "backup", "name": "x" * 33}, {"action": "backup", "name": "a\nb"},
                     {"action": "crash", "name": "a"}):
            with self.assertRaises(helper.ControlError):
                self.controller.submit(body)
        for key in ("../disk", "f" * 32):
            with self.assertRaises(helper.ControlError):
                self.controller.snapshot_preview(key)
        snap = self.run_action({"action": "backup", "name": "  演示  "})["result"]["backup_id"]
        self.assertEqual(self.controller.state()["snapshots"][0]["name"], "演示")
        original = self.image.read_bytes()
        with patch.object(self.runtime, "inspect_backup", create=True, return_value={"jobs": []}) as read:
            self.assertEqual(self.controller.snapshot_preview(snap), {"jobs": []})
            self.controller.snapshot_preview(snap)
            read.assert_called_once()
            self.controller._snapshot_path(snap).write_bytes(b"changed")
            with self.assertRaises(helper.ControlError):
                self.controller.snapshot_preview(snap)
        self.assertEqual(self.image.read_bytes(), original)

    def test_delete_at_limit_only_removes_selected_backup(self):
        ids = [self.run_action({"action": "backup"})["result"]["backup_id"] for _ in range(8)]
        target = ids.pop(2)
        self.controller.previews[target] = ("cached", {})
        self.image.write_bytes(b"current state")
        pid = self.runtime.pid
        request = {"action": "delete_backup", "backup_id": target, "confirm": "DELETE " + target}
        outcome = self.run_action(request)
        self.assertEqual(outcome["status"], "succeeded")
        self.assertNotIn(target, self.controller.previews)
        self.assertFalse(self.controller._snapshot_path(target).exists())
        self.assertEqual(self.image.read_bytes(), b"current state")
        self.assertEqual(self.runtime.pid, pid)
        self.assertEqual([s["id"] for s in helper.Controller(self.config, self.runtime).snapshots], ids)
        for key in ids:
            self.assertEqual(self.controller._snapshot(key)[1].read_bytes(), b"original image")
        with self.assertRaises(helper.ControlError):
            self.controller.submit(request)
        self.assertEqual(self.run_action({"action": "backup"})["status"], "succeeded")

    def test_delete_guards_and_catalog_failure(self):
        key = self.run_action({"action": "backup"})["result"]["backup_id"]
        request = {"action": "delete_backup", "backup_id": key, "confirm": "DELETE " + key}
        for changes in ({"backup_id": "../disk"}, {"confirm": "RESTORE " + key}, {"confirm": ""},
                        {"path": "disk.img"}, {"name": "x"}, {"repeats": 1}):
            with self.assertRaises(helper.ControlError):
                self.controller.submit({**request, **changes})
        self.controller.marker.touch()
        with self.assertRaises(helper.ControlError):
            self.controller.submit(request)
        self.controller.marker.unlink()
        original = helper.write_json
        def fail_catalog(path, data):
            if path == self.controller.catalog_path:
                raise OSError("catalog write failed")
            original(path, data)
        with patch.object(helper, "write_json", side_effect=fail_catalog):
            self.assertEqual(self.run_action(request)["status"], "failed")
        self.assertEqual(self.controller._snapshot(key)[1].read_bytes(), b"original image")

    def test_interrupted_deletion_follows_committed_catalog(self):
        key = self.run_action({"action": "backup"})["result"]["backup_id"]
        path = self.controller._snapshot_path(key)
        staged = path.with_suffix(".deleting")
        path.rename(staged)
        reopened = helper.Controller(self.config, self.runtime)
        self.assertEqual(reopened._snapshot(key)[1].read_bytes(), b"original image")
        path.rename(staged)
        helper.write_json(reopened.catalog_path, [])
        self.assertEqual(helper.Controller(self.config, self.runtime).snapshots, [])
        self.assertFalse(staged.exists())
        self.assertFalse(path.exists())

    def test_backup_restore_hash_owner_mode_and_prebackup(self):
        backup = self.run_action({"action": "backup"})["result"]
        self.assertTrue(self.runtime.running)
        self.image.write_bytes(b"new data after backup")
        restored = self.run_action({"action": "restore", "backup_id": backup["backup_id"],
                                    "confirm": "RESTORE " + backup["backup_id"]})
        self.assertEqual(restored["status"], "succeeded")
        self.assertEqual(self.image.read_bytes(), b"original image")
        self.assertEqual(self.image.stat().st_mode & 0o777, 0o600)
        self.assertEqual(len(self.controller.snapshots), 2)
        prebackup = self.controller._snapshot(restored["result"]["rollback_backup_id"])[1]
        self.assertEqual(prebackup.read_bytes(), b"new data after backup")
        self.assertFalse(self.controller.marker.exists())
        for action, path in self.runtime.copy_targets:
            if action == "restore":
                self.assertEqual(path.parent, self.config.data_dir / "recovery")
        self.assertEqual((self.config.data_dir / "recovery").stat().st_mode & 0o777, 0o700)

    def test_failed_restored_service_automatically_rolls_back(self):
        backup = self.run_action({"action": "backup"})["result"]
        self.image.write_bytes(b"preserve me on failure")
        self.runtime.fail_next_health = True
        result = self.run_action({"action": "restore", "backup_id": backup["backup_id"],
                                  "confirm": "RESTORE " + backup["backup_id"]})
        self.assertEqual(result["status"], "failed")
        self.assertTrue(result["result"]["rolled_back"])
        self.assertEqual(self.image.read_bytes(), b"preserve me on failure")
        self.assertTrue(self.runtime.running)

    def test_backup_space_and_eight_snapshot_limit(self):
        with patch.object(helper.shutil, "disk_usage", return_value=SimpleNamespace(free=0)):
            result = self.run_action({"action": "backup"})
        self.assertEqual(result["status"], "failed")
        self.assertEqual(self.runtime.stopped, 0)
        for _ in range(8):
            self.assertEqual(self.run_action({"action": "backup"})["status"], "succeeded")
        with self.assertRaises(helper.ControlError) as error:
            self.controller.submit({"action": "backup"})
        self.assertEqual(error.exception.status, 409)
        first = self.controller.snapshots[0]["id"]
        with self.assertRaises(helper.ControlError):
            self.controller.submit({"action": "restore", "backup_id": first, "confirm": "RESTORE " + first})

    def test_symlink_image_and_journal_fail_before_stop(self):
        other = self.image.with_name("other.img")
        self.image.rename(other)
        self.image.symlink_to(other)
        self.assertEqual(self.run_action({"action": "backup"})["status"], "failed")
        self.assertEqual(self.runtime.stopped, 0)
        self.image.unlink()
        other.rename(self.image)
        Path(str(self.image) + helper.JOURNAL).symlink_to(other)
        self.assertEqual(self.run_action({"action": "backup"})["status"], "failed")
        self.assertEqual(self.runtime.stopped, 0)

    def test_unfinished_maintenance_recovers_previous_running_service(self):
        op_id = "a" * 32
        record = {"id": op_id, "action": "backup", "status": "running", "created_at": helper.now(),
                  "phase": "backup", "message": "backup", "finished_at": None, "log": [], "service_was_running": True}
        helper.write_json(self.config.data_dir / "operations" / (op_id + ".json"), record)
        self.runtime.running = False
        restarted = helper.Controller(self.config, self.runtime)
        self.assertTrue(self.runtime.running)
        self.assertEqual(restarted.operation(op_id)["status"], "failed")
        self.assertEqual(restarted.sessions, {})

    def test_unfinished_benchmark_cleans_only_its_owned_unit(self):
        op_id = "b" * 32
        helper.write_json(self.config.data_dir / "operations" / (op_id + ".json"),
                          {"id": op_id, "action": "benchmark", "status": "queued", "created_at": 1, "log": []})
        helper.Controller(self.config, self.runtime)
        self.assertEqual(self.runtime.cleaned, [op_id])

    def test_submit_persistence_or_thread_failure_does_not_wedge_mutex(self):
        with patch.object(self.controller, "_persist", side_effect=OSError("simulated full disk")):
            with self.assertRaises(helper.ControlError):
                self.controller.submit({"action": "crash"})
        self.assertIsNone(self.controller.active)
        self.assertEqual(self.controller.operations, {})
        with patch.object(helper.threading.Thread, "start", side_effect=RuntimeError("simulated thread exhaustion")):
            with self.assertRaises(helper.ControlError):
                self.controller.submit({"action": "crash"})
        self.assertIsNone(self.controller.active)
        self.assertEqual(self.controller.operations, {})
        self.assertEqual(list((self.config.data_dir / "operations").glob("*.json")), [])
        self.assertEqual(self.run_action({"action": "crash"})["status"], "succeeded")

    def test_private_staging_requires_same_filesystem(self):
        original = Path.stat
        recovery = self.config.data_dir / "recovery"
        def other_device(path, *args, **kwargs):
            value = original(path, *args, **kwargs)
            if path == recovery:
                fields = list(value)
                fields[2] += 1
                return os.stat_result(fields)
            return value
        with patch.object(Path, "stat", other_device), self.assertRaises(helper.ControlError) as error:
            helper.Controller(self.config, self.runtime)
        self.assertIn("同一文件系统", error.exception.message)

    def test_same_device_but_cross_bind_mount_is_rejected_before_action(self):
        original = helper.os.replace
        recovery = self.config.data_dir / "recovery"
        def cross_mount(source, target):
            if Path(source).parent == recovery and Path(target).parent == self.image.parent:
                raise OSError(errno.EXDEV, "simulated distinct bind mounts")
            return original(source, target)
        with patch.object(helper.os, "replace", cross_mount), self.assertRaises(helper.ControlError) as error:
            helper.Controller(self.config, self.runtime)
        self.assertIn("跨挂载", error.exception.message)
        self.assertEqual(self.image.read_bytes(), b"original image")
        self.assertEqual(self.runtime.stopped, 0)
        self.assertEqual(list(recovery.glob(".tileflow-rename-probe-*")), [])
        self.assertEqual(list(self.image.parent.glob(".tileflow-rename-probe-*")), [])

    def test_private_ancestors_require_root_and_sticky_if_writable(self):
        parent = self.image.parent
        original = Path.lstat
        def root_owned(path, *args, **kwargs):
            result = original(path, *args, **kwargs)
            fields = list(result)
            fields[4] = 0  # Simulate installed root ownership without requiring sudo.
            return os.stat_result(fields)
        parent.chmod(0o770)
        with patch.object(Path, "lstat", root_owned), self.assertRaises(helper.ControlError) as error:
            helper.protected_private_ancestors(parent / "control")
        self.assertIn("sticky", error.exception.message)
        parent.chmod(0o1770)
        with patch.object(Path, "lstat", root_owned):
            helper.protected_private_ancestors(parent / "control")
        def non_root_parent(path, *args, **kwargs):
            result = root_owned(path, *args, **kwargs)
            if path == parent:
                fields = list(result)
                fields[4] = 12345
                return os.stat_result(fields)
            return result
        with patch.object(Path, "lstat", non_root_parent), self.assertRaises(helper.ControlError):
            helper.protected_private_ancestors(parent / "control")

    def test_restore_marker_rolls_back_after_helper_restart(self):
        snapshot = self.run_action({"action": "backup"})["result"]["backup_id"]
        self.image.write_bytes(b"partially applied newer image")
        helper.write_json(self.controller.marker, {"operation_id": "c" * 32, "rollback_backup_id": snapshot,
                                                  "owner_uid": os.getuid(), "owner_gid": os.getgid()})
        helper.Controller(self.config, self.runtime)
        self.assertEqual(self.image.read_bytes(), b"original image")
        self.assertTrue(self.runtime.running)
        self.assertFalse(self.controller.marker.exists())

    def test_recovery_watch_scope_and_expiry(self):
        grant = self.controller.watch({})
        auth = "Bearer " + grant["token"]
        self.assertIsNone(self.controller.notice(auth)["notice"])
        with self.assertRaises(helper.ControlError):
            self.controller.authorize(auth)
        with self.assertRaises(helper.ControlError):
            self.controller.notice(auth[:-2] + "xx")
        op = self.run_action({"action": "backup"})
        notice = self.controller.notice(auth)["notice"]
        self.assertEqual(set(notice), {"action", "phase", "status", "created_at", "finished_at"})
        self.assertEqual(notice["status"], "succeeded")
        self.run_action({"action": "delete_backup", "backup_id": op["result"]["backup_id"],
                         "confirm": "DELETE " + op["result"]["backup_id"]})
        self.assertEqual(self.controller.notice(auth)["notice"], notice)
        with patch.object(helper, "now", return_value=notice["finished_at"] + 61000):
            self.assertIsNone(self.controller.notice(auth)["notice"])
        with patch.object(helper, "now", return_value=grant["expires_at"]):
            with self.assertRaises(helper.ControlError):
                self.controller.notice(auth)

    def test_unix_http_auth_body_limit_and_operation_wrapper(self):
        token = self.controller.mint({"username": "admin"})["token"]
        with helper.Server(self.config.socket_path, self.controller) as server:
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            try:
                def request(method, path, body=None, headers=None):
                    connection = UnixHTTP(self.config.socket_path)
                    try:
                        connection.request(method, path, body=body, headers=headers or {})
                        response = connection.getresponse()
                        return response.status, json.loads(response.read())
                    finally:
                        connection.close()
                self.assertEqual(request("GET", "/api/control/state")[0], 401)
                headers = {"Authorization": "Bearer " + token}
                grant = request("POST", "/internal/watch", "{}")[1]
                watch = {"Authorization": "Bearer " + grant["token"]}
                self.assertEqual(request("GET", "/api/control/notice")[0], 401)
                self.assertEqual(request("GET", "/api/control/notice", headers=watch), (200, {"notice": None}))
                self.assertEqual(request("POST", "/api/control/operations", "{}", watch)[0], 401)
                self.assertEqual(request("GET", "/api/control/state", headers=watch)[0], 401)
                self.assertEqual(request("GET", "/api/control/state", headers=headers)[0], 200)
                too_large = {**headers, "Content-Length": str(helper.MAX_BODY + 1)}
                self.assertEqual(request("POST", "/api/control/operations", headers=too_large)[0], 413)
                result = self.run_action({"action": "crash"})
                status, value = request("GET", "/api/control/operations/" + result["id"], headers=headers)
                self.assertEqual(status, 200)
                self.assertEqual(value["operation"]["id"], result["id"])
                self.assertEqual(request("POST", "/api/control/session/revoke", "{}", headers)[0], 200)
                self.assertEqual(request("GET", "/api/control/state", headers=headers)[0], 401)
            finally:
                server.shutdown()
                thread.join(2)

    def test_unix_connection_limit_returns_503_and_releases_slots(self):
        token = self.controller.mint({"username": "admin"})["token"]
        held = []
        with helper.Server(self.config.socket_path, self.controller, max_connections=2) as server:
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            try:
                for _ in range(2):
                    connection = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
                    connection.settimeout(2)
                    connection.connect(str(self.config.socket_path))
                    connection.sendall(b"GET /api/control/state HTTP/1.1\r\n")
                    held.append(connection)
                deadline = time.monotonic() + 2
                while server.connection_slots._value and time.monotonic() < deadline:
                    time.sleep(0.01)
                with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as overflow:
                    overflow.settimeout(2)
                    overflow.connect(str(self.config.socket_path))
                    self.assertIn(b"503 Service Unavailable", overflow.recv(4096))
                held.pop().close()
                status = 503
                deadline = time.monotonic() + 2
                while status == 503 and time.monotonic() < deadline:
                    time.sleep(0.02)
                    connection = UnixHTTP(self.config.socket_path)
                    try:
                        connection.request("GET", "/api/control/state", headers={"Authorization": "Bearer " + token})
                        response = connection.getresponse()
                        status = response.status
                        response.read()
                    finally:
                        connection.close()
                self.assertEqual(status, 200)
            finally:
                for connection in held:
                    connection.close()
                server.shutdown()
                thread.join(2)

    def test_shortcut_first_admin_grants_three_scopes_and_clamps_expiry(self):
        with patch.object(helper, "now", return_value=1_000_000):
            issued = self.controller.shortcut_issue({"username": "admin", "expires_at": 1_000_000 + 8 * 3600_000})
            self.assertEqual(set(issued["accounts"]), {"alice", "bob", "admin"})
            self.assertEqual(issued["expires_at"], 1_000_000 + 3600_000)
            for name in helper.SHORTCUT_ACCOUNTS:
                resolved = self.controller.shortcut_resolve({"token": issued["token"], "username": name})
                self.assertEqual(resolved["username"], name)
                self.assertEqual(resolved["role"], "admin" if name == "admin" else "user")
                self.assertEqual(resolved["expires_at"], issued["expires_at"])
        self.assertEqual(self.controller.sessions, {})

    def test_shortcut_normal_account_cannot_grant_admin_or_supply_role(self):
        expiry = helper.now() + 60_000
        issued = self.controller.shortcut_issue({"username": "alice", "expires_at": expiry})
        self.assertEqual(issued["accounts"], ["alice"])
        self.assertEqual(issued["expires_at"], expiry)
        with self.assertRaises(helper.ControlError) as error:
            self.controller.shortcut_resolve({"token": issued["token"], "username": "admin"})
        self.assertEqual(error.exception.status, 401)
        for extra in ("role", "accounts", "scopes", "action"):
            with self.subTest(extra=extra), self.assertRaises(helper.ControlError) as error:
                self.controller.shortcut_issue({"username": "alice", "expires_at": expiry, extra: "admin"})
            self.assertEqual(error.exception.status, 400)
        with self.assertRaises(helper.ControlError):
            self.controller.shortcut_resolve({"token": issued["token"], "username": "admin", "role": "admin"})
        with self.assertRaises(helper.ControlError):
            self.controller.shortcut_resolve({"token": issued["token"], "expires_at": expiry + 1000})
        with self.assertRaises(helper.ControlError):
            self.controller.shortcut_issue({"username": "admin", "expires_at": True})

    def test_shortcut_normal_refresh_preserves_admin_independent_expiry(self):
        clock = {"time": 1_000_000}
        with patch.object(helper, "now", side_effect=lambda: clock["time"]):
            admin = self.controller.shortcut_issue({"username": "admin", "expires_at": clock["time"] + 8 * 3600_000})
            clock["time"] += 15 * 60_000
            alice = self.controller.shortcut_issue({"username": "alice", "expires_at": clock["time"] + 8 * 3600_000,
                                                     "token": admin["token"]})
            with self.assertRaises(helper.ControlError):
                self.controller.shortcut_resolve({"token": admin["token"]})
            self.assertEqual(self.controller.shortcut_resolve({"token": alice["token"], "username": "admin"})["expires_at"],
                             admin["expires_at"])
            self.assertGreater(alice["expires_at"], admin["expires_at"])
            clock["time"] = admin["expires_at"] + 1
            self.assertEqual(self.controller.shortcut_resolve({"token": alice["token"]})["accounts"], ["alice"])
            with self.assertRaises(helper.ControlError) as error:
                self.controller.shortcut_resolve({"token": alice["token"], "username": "admin"})
            self.assertEqual(error.exception.status, 401)
            # A new admin password proof may refresh all three scopes.
            fresh = self.controller.shortcut_issue({"username": "admin", "expires_at": clock["time"] + 8 * 3600_000,
                                                   "token": alice["token"]})
            self.assertEqual(set(fresh["accounts"]), {"alice", "bob", "admin"})
            for name in helper.SHORTCUT_ACCOUNTS:
                self.assertEqual(self.controller.shortcut_resolve({"token": fresh["token"], "username": name})["expires_at"],
                                 fresh["expires_at"])

    def test_shortcut_resolve_never_renews_and_rotation_revoke_expire(self):
        clock = {"time": 1_000_000}
        with patch.object(helper, "now", side_effect=lambda: clock["time"]):
            first = self.controller.shortcut_issue({"username": "alice", "expires_at": clock["time"] + 10_000})
            clock["time"] += 2000
            self.assertEqual(self.controller.shortcut_resolve({"token": first["token"]})["expires_at"], first["expires_at"])
            second = self.controller.shortcut_issue({"username": "bob", "expires_at": clock["time"] + 20_000,
                                                    "token": first["token"]})
            self.assertEqual(set(second["accounts"]), {"alice", "bob"})
            with self.assertRaises(helper.ControlError):
                self.controller.shortcut_resolve({"token": first["token"]})
            self.assertEqual(self.controller.shortcut_revoke({"token": second["token"]}), {"revoked": True})
            with self.assertRaises(helper.ControlError):
                self.controller.shortcut_resolve({"token": second["token"]})
            third = self.controller.shortcut_issue({"username": "alice", "expires_at": clock["time"] + 1000})
            clock["time"] = third["expires_at"]
            with self.assertRaises(helper.ControlError) as error:
                self.controller.shortcut_resolve({"token": third["token"]})
            self.assertEqual(error.exception.status, 401)
            # An expired cookie does not interfere with a genuinely fresh password proof.
            fresh = self.controller.shortcut_issue({"username": "bob", "expires_at": clock["time"] + 2000,
                                                   "token": third["token"]})
            self.assertEqual(fresh["accounts"], ["bob"])

    def test_shortcut_limit_allows_rotation_but_not_new_hubs(self):
        expiry = helper.now() + 60_000
        with patch.object(helper, "SHORTCUT_LIMIT", 1):
            first = self.controller.shortcut_issue({"username": "alice", "expires_at": expiry})
            with self.assertRaises(helper.ControlError) as error:
                self.controller.shortcut_issue({"username": "bob", "expires_at": expiry})
            self.assertEqual(error.exception.status, 503)
            second = self.controller.shortcut_issue({"username": "bob", "expires_at": expiry, "token": first["token"]})
            self.assertEqual(set(second["accounts"]), {"alice", "bob"})
            self.assertEqual(len(self.controller.shortcut_sessions), 1)

    def test_shortcut_is_not_control_bearer_and_is_never_persisted(self):
        control = self.controller.mint({"username": "admin"})
        shortcut = self.controller.shortcut_issue({"username": "admin", "expires_at": helper.now() + 60_000})
        with self.assertRaises(helper.ControlError) as error:
            self.controller.authorize("Bearer " + shortcut["token"])
        self.assertEqual(error.exception.status, 401)
        with self.assertRaises(helper.ControlError):
            self.controller.shortcut_resolve({"token": control["token"]})
        self.run_action({"action": "crash"})
        self.assertEqual(set(self.controller.shortcut_resolve({"token": shortcut["token"]})["accounts"]),
                         {"alice", "bob", "admin"})
        for path in self.config.data_dir.rglob("*.json"):
            self.assertNotIn(shortcut["token"], path.read_text())
            self.assertNotIn(control["token"], path.read_text())
        restarted = helper.Controller(self.config, self.runtime)
        self.assertEqual(restarted.shortcut_sessions, {})
        with self.assertRaises(helper.ControlError):
            restarted.shortcut_resolve({"token": shortcut["token"]})

    def test_shortcut_internal_peer_and_no_public_issuance_endpoint(self):
        with helper.Server(self.config.socket_path, self.controller) as server:
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            def request(path, body, bearer=None, declared_size=None):
                connection = UnixHTTP(self.config.socket_path)
                try:
                    headers = {"Content-Type": "application/json"}
                    if bearer:
                        headers["Authorization"] = "Bearer " + bearer
                    if declared_size is not None:
                        headers["Content-Length"] = str(declared_size)
                    write_error = None
                    try:
                        connection.request("POST", path, json.dumps(body) if declared_size is None else None, headers)
                    except BrokenPipeError as error:
                        # The server may reject a path, peer or body length
                        # before reading the body. Still verify its response.
                        write_error = error
                    response = connection.getresponse()
                    if write_error is not None and response.status < 400:
                        raise write_error
                    return response.status, json.loads(response.read())
                finally:
                    connection.close()
            try:
                proof = {"username": "admin", "expires_at": helper.now() + 60_000}
                with patch.object(helper.Handler, "_peer_uid", return_value=self.config.allowed_session_uid + 1):
                    for action, body in (("issue", proof), ("resolve", {"token": "unknown"}), ("revoke", {"token": "unknown"})):
                        self.assertEqual(request("/internal/shortcuts/" + action, body)[0], 403)
                self.assertEqual(self.controller.shortcut_sessions, {})
                with patch.object(helper.Handler, "_peer_uid", return_value=self.config.allowed_session_uid):
                    status, issued = request("/internal/shortcuts/issue", proof)
                    self.assertEqual(status, 200)
                    self.assertEqual(request("/internal/shortcuts/resolve", {"token": issued["token"]})[0], 200)
                    self.assertEqual(request("/internal/shortcuts/resolve", {"token": issued["token"], "role": "admin"})[0], 400)
                    self.assertEqual(request("/internal/shortcuts/resolve", {}, declared_size=helper.MAX_BODY + 1)[0], 413)
                bearer = self.controller.mint({"username": "admin"})["token"]
                self.assertEqual(request("/api/control/shortcuts/issue", proof, bearer)[0], 404)
                self.assertEqual(request("/api/control/shortcuts/issue", proof)[0], 401)
                self.assertEqual(request("/api/control/operations", {"action": "crash"}, issued["token"])[0], 401)
                with patch.object(helper.Handler, "_peer_uid", return_value=self.config.allowed_session_uid):
                    self.assertEqual(request("/internal/shortcuts/revoke", {"token": issued["token"]})[1], {"revoked": True})
                    self.assertEqual(request("/internal/shortcuts/resolve", {"token": issued["token"]})[0], 401)
            finally:
                server.shutdown()
                thread.join(2)


@unittest.skipUnless(os.environ.get("TILEFLOW_TEST_BINARY"), "set TILEFLOW_TEST_BINARY for an isolated real Disk CLI test")
class RealDiskCLITest(unittest.TestCase):
    def test_real_cli_private_image_backup_and_restore(self):
        binary = str(Path(os.environ["TILEFLOW_TEST_BINARY"]).resolve())
        with tempfile.TemporaryDirectory(prefix="tileflow-real-cli-") as directory:
            root = Path(directory)
            image, backup, restored = [root / name for name in ("source.img", "backup.img", "restored.img")]
            # The real server initializes only this disposable image. Pick an
            # ephemeral test port; never use a configured service or production image.
            with socket.socket() as reserved:
                reserved.bind(("127.0.0.1", 0))
                port = reserved.getsockname()[1]
            web = Path(__file__).resolve().parents[1] / "web"
            process = subprocess.Popen([binary, "--image", str(image), "--disk-mib", "4", "--port", str(port),
                                        "--web", str(web), "--workers", "4"], stdout=subprocess.DEVNULL,
                                       stderr=subprocess.DEVNULL)
            try:
                for _ in range(100):
                    if image.exists() and image.stat().st_size > 0:
                        break
                    if process.poll() is not None:
                        self.fail("private real binary exited during initialization")
                    time.sleep(0.05)
            finally:
                process.terminate()
                process.wait(timeout=15)
            subprocess.run([binary, "--backup", str(image), str(backup)], check=True, timeout=30)
            subprocess.run([binary, "--restore", str(backup), str(restored)], check=True, timeout=30)
            self.assertEqual(helper.file_hash(image), helper.file_hash(backup))
            self.assertEqual(helper.file_hash(image), helper.file_hash(restored))


if __name__ == "__main__":
    unittest.main()
