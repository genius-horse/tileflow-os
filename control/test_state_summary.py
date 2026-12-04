"""Opt-in control summaries must not duplicate immutable playback records."""

import copy
import json
import threading
import unittest

import test_helper as fixtures


class StateSummaryTest(unittest.TestCase):
    setUp = fixtures.HelperTest.setUp
    tearDown = fixtures.HelperTest.tearDown

    def records(self):
        progress = fixtures.live_progress()
        finished = {
            "id": "a" * 32, "action": "benchmark", "status": "succeeded", "created_at": 1,
            "progress": progress, "log": [],
            "result": {"run_id": "saved-run", "scheduling": {
                "policies": ["priority", "fifo"], "medians": {"priority": {"wait": 1}},
                "trials": {"priority": [{"trial": 1, "high_dispatch_wait_ms": 1,
                                           "visualization": {"events": progress["events"]}}]}}},
        }
        active = {"id": "b" * 32, "action": "benchmark", "status": "running",
                  "created_at": 2, "progress": progress, "log": [], "result": None}
        self.controller.operations = {finished["id"]: finished, active["id"]: active}
        self.controller.active = active["id"]
        return finished, active

    def test_summary_keeps_metrics_and_full_operation_immutable(self):
        finished, active = self.records()
        original = copy.deepcopy(self.controller.operations)
        state = self.controller.state(compact=True)
        recent = {row["id"]: row for row in state["recent_operations"]}
        self.assertTrue(recent[finished["id"]]["details_available"])
        self.assertNotIn("progress", recent[finished["id"]])
        trial = recent[finished["id"]]["result"]["scheduling"]["trials"]["priority"][0]
        self.assertEqual(trial, {"trial": 1, "high_dispatch_wait_ms": 1})
        self.assertEqual(recent[finished["id"]]["result"]["scheduling"]["medians"],
                         finished["result"]["scheduling"]["medians"])
        self.assertEqual(state["active_operation"]["progress"], active["progress"])
        self.assertNotIn("progress", recent[active["id"]])
        self.assertEqual(self.controller.operations, original)
        self.assertEqual(self.controller.operation(finished["id"]), finished)
        self.assertEqual(self.controller.state()["recent_operations"][1], finished)

    def test_nonbenchmark_recovery_details_are_preserved(self):
        self.records()
        recovery = {"id": "c" * 32, "action": "restore", "status": "failed", "created_at": 3,
                    "result": {"rolled_back": True, "backup_id": "snapshot"}, "log": [{"message": "kept"}]}
        self.controller.operations[recovery["id"]] = recovery
        self.assertEqual(self.controller.state(compact=True)["recent_operations"][0], recovery)

    def test_summary_header_remains_authenticated_and_details_are_on_demand(self):
        finished, _ = self.records()
        token = self.controller.mint({"username": "admin"})["token"]
        with fixtures.helper.Server(self.config.socket_path, self.controller) as server:
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            def request(path, headers):
                connection = fixtures.UnixHTTP(self.config.socket_path)
                try:
                    connection.request("GET", path, headers=headers)
                    response = connection.getresponse()
                    return response.status, json.loads(response.read())
                finally:
                    connection.close()
            try:
                self.assertEqual(request("/api/control/state", {"X-TileFlow-Control-Summary": "1"})[0], 401)
                headers = {"Authorization": "Bearer " + token}
                status, legacy = request("/api/control/state", headers)
                self.assertEqual(status, 200)
                status, compact = request("/api/control/state", {**headers, "X-TileFlow-Control-Summary": "1"})
                self.assertEqual(status, 200)
                self.assertLess(len(json.dumps(compact)), len(json.dumps(legacy)))
                status, detail = request("/api/control/operations/" + finished["id"], headers)
                self.assertEqual((status, detail["operation"]), (200, finished))
            finally:
                server.shutdown()
                thread.join(2)


if __name__ == "__main__":
    unittest.main()
