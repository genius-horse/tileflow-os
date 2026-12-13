#!/usr/bin/env python3
"""Verify scheduler SIGKILL recovery, the tile/manifest write gap and full-disk failure on private images."""

import argparse
from contextlib import contextmanager
import hashlib
import json
import os
from pathlib import Path
import signal
import subprocess
import tempfile
import time
import urllib.error

from acceptance import Client, ROOT, available_port, check, finish, jobs_by_id, png, stop_process, wait_for


@contextmanager
def instance(binary, web, disk, delay=0, capacity=32, tile_size=256):
    port = available_port()
    env = {**os.environ, **{f"TILEFLOW_{name.upper()}_PASSWORD": name + "-demo"
                           for name in ("admin", "alice", "bob")}}
    with tempfile.TemporaryFile() as log:
        proc = subprocess.Popen(
            [str(binary), "--web", str(web), "--image", str(disk), "--disk-mib", str(capacity),
             "--port", str(port), "--workers", "4", "--tile-size", str(tile_size), "--demo-delay-ms", str(delay)],
            cwd=disk.parent, env=env, stdout=log, stderr=subprocess.STDOUT, start_new_session=True)
        try:
            def ready():
                check(proc.poll() is None, f"Server exited with {proc.returncode}")
                try:
                    return Client(port).call("/api/health")
                except urllib.error.URLError:
                    return None

            wait_for("health", ready)
            admin = Client(port)
            admin.login("admin")
            yield proc, admin, port
        finally:
            code = stop_process(proc)
            if code not in (0, -signal.SIGKILL):
                log.seek(0)
                raise RuntimeError(log.read().decode("utf-8", "replace"))


def stopped(pid):
    try:
        lines = Path(f"/proc/{pid}/status").read_text().splitlines()
    except (FileNotFoundError, ProcessLookupError):
        # The process may exit between opening and reading its procfs entry.
        return True
    return any(line.startswith("State:") and line.split()[1] in ("Z", "X") for line in lines)


def assert_verification(client, job_id, width, height):
    result = json.loads(client.call(f"/api/jobs/{job_id}/verify"))
    check(result["equal"] and result["dimensions_match"], "Parallel result differs from serial OpenCV")
    check((result["width"], result["height"]) == (width, height) and
          (result["result_width"], result["result_height"]) == (width, height), "Incorrect dimensions")
    check(result["total_pixels"] == width * height and result["different_pixels"] == result["max_delta"] == 0,
          "Pixel verification statistics are inconsistent")
    return result


def kill_and_resume(binary, web, disk):
    delay = 1200
    with instance(binary, web, disk, delay=delay) as (proc, admin, port):
        alice, bob = Client(port), Client(port)
        alice.login("alice")
        bob.login("bob")
        job_id = alice.submit("odd-blur.png", png(1025, 769, 139), "blur", "normal")
        route = f"/api/jobs/{job_id}/verify"
        Client(port).call(route, status=401)
        bob.call(route, status=404)
        alice.call(route, status=409)

        def partial():
            job = jobs_by_id(admin.state())[job_id]
            running = [tile for tile in job["tiles"] if tile["status"] == "running"]
            now = time.time() * 1000
            if 0 < job["done"] < job["total"] and len(running) == 4 and all(
                    now - tile["attempts"][-1]["start"] < delay / 2 for tile in running):
                return job
            return None

        before = wait_for("four new attempts after some durable commits", partial)
        proc.kill()
        check(proc.wait(timeout=5) == -signal.SIGKILL, "Parent did not die from SIGKILL")
        old_pids = [tile["pid"] for tile in before["tiles"] if tile["status"] == "running"]
        wait_for("old workers to exit after parent death", lambda: all(stopped(pid) for pid in old_pids), timeout=5)
        old_parent = proc.pid

    with instance(binary, web, disk) as (proc, admin, port):
        state = finish(admin, [job_id])
        job = jobs_by_id(state)[job_id]
        retained = {t["id"] for t in before["tiles"] if t["status"] == "done"}
        missing = {t["id"] for t in before["tiles"]} - retained
        interrupted = {t["id"] for t in before["tiles"] if t["status"] == "running"}
        counts = job["recovery"]
        check(counts["tile_map"] == "".join("R" if i in retained else "I" if i in interrupted else "W"
                                              for i in range(job["total"])) and counts["pid"] == proc.pid,
              "Visual boundary must match actual pre-crash commits and interruptions")
        check((counts["retained_tiles"], counts["missing_tiles"], counts["interrupted_attempts"]) ==
              (len(retained), len(missing), len(interrupted)), "Restore counts did not match pre-kill state")
        for kind in ("dispatch", "commit"):
            observed = [e["tile"] for e in state["events"] if e["job"] == job_id and e["type"] == kind]
            check(sorted(observed) == sorted(missing), f"Unexpected post-restart {kind} tiles {observed}")
        for old, new in zip(before["tiles"], job["tiles"]):
            attempts = new["attempts"]
            check(sum(a["status"] == "done" for a in attempts) == 1, f"Nonunique success on tile {new['id']}")
            if old["id"] in retained:
                check(attempts == old["attempts"] and new["pid"] == old["pid"], "Retained receipt changed")
            if old["id"] in interrupted:
                prior, retry = attempts[-2:]
                actual = old["attempts"][-1]
                check(all(prior[k] == actual[k] for k in ("pid", "attempt", "start")) and
                      prior["status"] == "failed" and prior["reason"] == "server_restart" and
                      retry["attempt"] > prior["attempt"] and retry["pid"] != prior["pid"],
                      "Interrupted attempt lost its identity or was not retried")
        attempt_ids = [a["attempt"] for t in job["tiles"] for a in t["attempts"]]
        check(len(attempt_ids) == len(set(attempt_ids)), "Attempt ID reused across restarts")
        alice = Client(port)
        alice.login("alice")
        verification = assert_verification(alice, job_id, 1025, 769)
        check(assert_verification(admin, job_id, 1025, 769) == verification, "Admin and owner verification differ")
        digest = hashlib.sha256(alice.call(f"/api/jobs/{job_id}/result")).hexdigest()
        return {"job": job_id, "signal": "SIGKILL", "parent_before": old_parent, "parent_after": proc.pid,
                "old_worker_pids": old_pids, "old_workers_exited": True,
                "retained_tiles": sorted(retained), "redispatched_tiles": sorted(missing),
                "interrupted_tiles": sorted(interrupted), "recovery": counts, "verification": verification,
                "sha256": digest, "tiles": job["tiles"]}


def write_gap(binary, web, disk, previous):
    # Recreate the precise two-transaction boundary offline using the public Disk
    # API. Keep the actual committed tile and actual PID/attempt of the last run.
    code = r'''
#include "tileflow/disk.hpp"
#include <nlohmann/json.hpp>
#include <iostream>
#include <iterator>
int main(int argc, char** argv) {
    if (argc != 3 && argc != 4) return 2;
    tileflow::Disk disk(argv[1], 0);
    const std::string base = std::string("/jobs/") + argv[2];
    if (argc == 4 && std::string(argv[3]) == "fill") {
        disk.put("/external-fill", tileflow::Bytes(992 * 4096));
        return 0;
    }
    if (argc == 4) {
        if (std::string(argv[3]) != "replace-final") return 2;
        tileflow::Bytes data{std::istreambuf_iterator<char>(std::cin), {}};
        disk.put(base + "/final.png", data);
        return 0;
    }
    auto job = nlohmann::json::parse(disk.read(base + "/meta.json"));
    auto& tile = job.at("tiles").back();
    auto& last = tile.at("attempts").back();
    last["status"] = tile["status"] = job["status"] = "running";
    last["end"] = nullptr;
    job["finished"] = 0;
    job["done"] = job.at("done").get<int>() - 1;
    disk.put(base + "/active", tileflow::Bytes(4096));
    disk.remove(base + "/final.png");
    const auto manifest = job.dump();
    disk.put(base + "/meta.json", {manifest.begin(), manifest.end()});
    std::cout << tile.at("id") << "\n";
}
'''
    tool = disk.parent / "fixture-boundary"
    subprocess.run(["c++", "-std=c++17", "-pthread", "-I", str(ROOT / "include"), "-I", str(ROOT / "third_party"),
                    "-x", "c++", "-", str(ROOT / "src/disk.cpp"), "-o", str(tool)], input=code, text=True,
                   check=True, timeout=90)
    job_id = previous["job"]
    tile_id = int(subprocess.check_output([str(tool), str(disk), str(job_id)], text=True))
    with instance(binary, web, disk) as (_, admin, _):
        state = finish(admin, [job_id])
        job = jobs_by_id(state)[job_id]
        check(not any(e["job"] == job_id and e["type"] in ("dispatch", "commit") for e in state["events"]),
              "The tile/manifest gap dispatched or committed existing work again")
        observed = job["tiles"][tile_id]["attempts"][-1]
        expected = previous["tiles"][tile_id]["attempts"][-1]
        check(all(observed[k] == expected[k] for k in ("attempt", "pid", "start", "status")) and
              observed["end_observed_on_restart"], "Stored tile attributed to the wrong attempt")
        final = admin.call(f"/api/jobs/{job_id}/result")
        sha = hashlib.sha256(final).hexdigest()
        check(sha == previous["sha256"], "Reassembled output changed after checkpoint-gap recovery")
        evidence = {"fixture": "offline reconstruction of tile-committed / manifest-running boundary",
                    "tile": tile_id, "attempt": observed, "recovery": job["recovery"], "redispatches": 0, "sha256": sha}

    # Negative controls use this disposable image only. Inverting 8-bit values
    # changes each channel of every pixel. A smaller PNG exercises geometry mismatch.
    original, inverted = (disk.parent / name for name in ("reference.png", "inverted.png"))
    original.write_bytes(final)
    subprocess.run([str(binary), "--serial", "invert", str(original), str(inverted)], check=True)
    for tag, image in (("inverted", inverted.read_bytes()), ("smaller", png(5, 7, 11))):
        subprocess.run([str(tool), str(disk), str(job_id), "replace-final"], input=image, check=True)
        with instance(binary, web, disk) as (_, admin, _):
            actual = json.loads(admin.call(f"/api/jobs/{job_id}/verify"))
            check(not actual["equal"], f"Incorrectly verified {tag} negative control")
            if tag == "inverted":
                check(actual["dimensions_match"] and actual["different_pixels"] == actual["total_pixels"] and
                      0 < actual["max_delta"] <= 255, "Incorrect per-pixel mismatch counts")
            else:
                check(not actual["dimensions_match"] and (actual["result_width"], actual["result_height"]) ==
                      (5, 7) and actual["max_delta"] is None and actual["different_pixels"] is None,
                      "Incorrect geometry mismatch result")
            evidence[f"verify_negative_{tag}"] = actual
    return evidence


def disk_full(binary, web, disk, width, height, failure_stage):
    with instance(binary, web, disk, capacity=8) as (_, admin, _):
        first = admin.submit("prior.png", png(97, 91, 5), "invert", "normal")
        finish(admin, [first])
        sha = hashlib.sha256(admin.call(f"/api/jobs/{first}/result")).hexdigest()
    # Simulate loss of space AFTER admission so the runtime failure path still
    # runs even though new submissions now have a conservative capacity check.
    with instance(binary, web, disk, delay=3000) as (_, admin, _):
        second = admin.submit("too-large.png", png(width, height, 8), "invert", "normal")

    subprocess.run([str(disk.parent / "fixture-boundary"), str(disk), str(second), "fill"], check=True)
    with instance(binary, web, disk) as (_, admin, _):
        def failed():
            job = jobs_by_id(admin.state())[second]
            return job if job["status"] == "failed" and all(t["status"] != "running" for t in job["tiles"]) else None

        before = wait_for("disk-full job to fail", failed)
        check("No space" in before["error"], f"Unexpected disk full failure {before['error']}")
        if failure_stage == "tile":
            check(0 < before["done"] < before["total"], "Expected a failure while storing tile PNGs")
        else:
            check(before["done"] == before["total"], "Expected a failure while storing the final PNG")
    with instance(binary, web, disk, capacity=8) as (_, admin, _):
        after = jobs_by_id(admin.state())[second]
        check(after["status"] == "failed" and after["done"] == before["done"] and
              after["error"], f"Full-disk job lost progress or failure state: {after['status']}, {after['done']}")
        for old, new in zip(before["tiles"], after["tiles"]):
            check(old == new, f"Full-disk tile receipt changed on restart: {old} -> {new}")
        check(hashlib.sha256(admin.call(f"/api/jobs/{first}/result")).hexdigest() == sha, "Prior result lost")
        admin.call(f"/api/jobs/{second}/result", status=404)
        return {"capacity_mib": 8, "offline_fill_blocks": 992, "stage": failure_stage,
                "status_after_restart": after["status"], "error": after["error"],
                "committed": after["done"], "total": after["total"], "prior_result_sha256": sha}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--binary", type=Path, default=ROOT / "build/tileflow")
    parser.add_argument("--web", type=Path, default=ROOT / "web")
    parser.add_argument("--evidence", type=Path)
    args = parser.parse_args()
    binary, web = args.binary.resolve(), args.web.resolve()
    with tempfile.TemporaryDirectory(prefix="tileflow-scheduler-recovery-") as temp:
        disk = Path(temp) / "isolated.img"
        crash = kill_and_resume(binary, web, disk)
        window = write_gap(binary, web, disk, crash)
        full = [disk_full(binary, web, Path(temp) / "full-final.img", 801, 701, "final"),
                disk_full(binary, web, Path(temp) / "full-tile.img", 929, 841, "tile")]
    if args.evidence:
        args.evidence.write_text(json.dumps({"parent_sigkill": crash, "checkpoint_gap": window, "disk_full": full},
                                            ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(f"SIGKILL recovered {len(crash['retained_tiles'])} retained tiles and {len(crash['redispatched_tiles'])} "
          f"missing tiles; {len(crash['interrupted_tiles'])} running attempts preserved. "
          f"Pixel differences={crash['verification']['different_pixels']}, checkpoint-gap redispatches=0, "
          f"full-disk failures retained " + ", ".join(f"{r['committed']}/{r['total']}" for r in full) + " tiles.")


if __name__ == "__main__":
    main()
