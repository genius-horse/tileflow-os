#!/usr/bin/env python3
"""Exercise storage extensions on private Linux images and publish reproducible experiment records."""

import argparse
from datetime import datetime, timedelta, timezone
import hashlib
import json
from pathlib import Path
import struct
import subprocess
import tempfile
from urllib.parse import urlencode

from acceptance import Client, ROOT, check, finish, jobs_by_id, png, run_cli
from recovery_acceptance import instance


def inspect(client, path, **kwargs):
    return json.loads(client.call("/api/storage/inspect?" + urlencode({"path": path, **kwargs})))


def sha(data):
    return hashlib.sha256(data).hexdigest()


def image_hash(path):
    digest = hashlib.sha256()
    with path.open("rb") as image:
        for chunk in iter(lambda: image.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def check_cache(binary, admin):
    http = json.loads(admin.call("/api/experiments/cache", method="POST", body=b""))
    cli = json.loads(run_cli(binary, "--cache-bench"))
    check(http == cli, "Cache CLI and HTTP measured different results")
    trace = http["trace"]
    check(trace == [0, 1, 0, 1, 2, 0, 3, 0, 1, 0, 1, 2] and http["block_bytes"] == 4096,
          "The cache benchmark did not run the documented trace")
    expected = []
    for capacity in (0, 1, 2, 4):
        recency, hits = [], 0
        for block in trace:
            if block in recency:
                recency.remove(block)
                hits += 1
            recency.append(block)
            if len(recency) > capacity:
                recency.pop(0)
        expected.append({"capacity": capacity, "hits": hits, "misses": len(trace) - hits})
    observed_totals = [{key: trial[key] for key in ("capacity", "hits", "misses")}
                       for trial in http["trials"]]
    check(expected == observed_totals, "Measured misses or evictions disagree with reference LRU")
    from process_visualization_acceptance import cache_checks
    cache_checks(http)
    return http


def expect_copy_failure(binary, option, source, target, reason):
    attempt = subprocess.run([str(binary), option, str(source), str(target)],
                             capture_output=True, text=True, timeout=30)
    check(attempt.returncode != 0 and reason in attempt.stderr,
          f"Expected '{reason}' refusal, observed {attempt.returncode}: {attempt.stderr}")
    return attempt.returncode


def check_raw_layout(disk, view, payload):
    # Recount actual bitmap bytes and reconstruct the exposed prefix of the
    # source file independently from its v1 inode's direct and indirect slots.
    with disk.open("rb") as raw:
        magic, version, size, blocks, _, inode_first, bitmap_first, data_first, _, capacity = (
            struct.unpack("<8s8IQ", raw.read(48)))
        check(magic == b"TILEFS1\0" and version == 1 and capacity == disk.stat().st_size,
              "Unexpected v1 superblock")
        check((size, blocks, inode_first, bitmap_first, data_first) ==
              tuple(view[key] for key in ("block_size", "blocks", "inode_start", "bitmap_start", "data_start")),
              "Inspector geometry differs from the raw superblock")
        raw.seek(bitmap_first * size)
        bitmap = raw.read((blocks + 7) // 8)
        used = lambda block: (bitmap[block // 8] >> (block % 8)) & 1
        current = data_first
        total_used = 0
        for first, count, allocated in view["occupancy"]:
            check(first == current and count > 0 and first + count <= blocks, "Noncontiguous allocation buckets")
            check(allocated == sum(used(i) for i in range(first, first + count)), "Bitmap bucket mismatch")
            current += count
            total_used += allocated
        check(current == blocks, "Allocation buckets omit data blocks")
        raw.seek(inode_first * size + 128 * view["target"]["inode"])
        length, kind, *slots = struct.unpack("<QI12II", raw.read(64))
        check(length == len(payload) == view["target"]["bytes"] and kind == 1 and
              view["file_blocks"] == (length + size - 1) // size, "Source inode fields differ")
        n = len(view["pointers"])
        check(12 < n <= 32, "Expected both direct and single-indirect pointers")
        raw.seek(slots[12] * size)
        pointers = slots[:12] + list(struct.unpack(f"<{n - 12}I", raw.read((n - 12) * 4)))
        check(pointers == view["pointers"] and len(set(pointers)) == n, "Physical inode pointers differ")
        for slot, physical in enumerate(pointers):
            check(data_first <= physical < blocks and used(physical), "Unallocated physical file block")
            raw.seek(physical * size)
            expected = payload[slot * size:(slot + 1) * size]
            check(raw.read(len(expected)) == expected, "Inspected pointer does not map to uploaded PNG bytes")
    return {"block_size": size, "blocks": blocks, "inode_start": inode_first, "bitmap_start": bitmap_first,
            "data_start": data_first, "buckets_checked": len(view["occupancy"]), "used_data_blocks": total_used,
            "inode": view["target"]["inode"], "file_bytes": length, "file_blocks": view["file_blocks"],
            "checked_physical_pointers": pointers}


def run(binary, web, directory):
    source, backup, restored = (directory / name for name in ("source.img", "backup.img", "restored.img"))
    payload = png(513, 257, 17)
    with instance(binary, web, source, capacity=16) as (_, admin, port):
        alice, anonymous = Client(port), Client(port)
        alice.login("alice")
        for route, method in (("/api/storage/inspect", "GET"), ("/api/experiments/cache", "POST")):
            anonymous.call(route, method=method, status=401)
            alice.call(route, method=method, status=403)
        job_id = alice.submit("storage-inspector.png", payload, "invert", "normal")
        state = finish(admin, [job_id])
        job_path = "/jobs/" + str(job_id)
        root = inspect(admin, "/")
        jobs = inspect(admin, "/jobs")
        folder = inspect(admin, job_path)
        tiles = inspect(admin, job_path + "/tiles")
        view = inspect(admin, job_path + "/source")
        names = [entry["name"] for entry in folder["children"]]
        check(any(e["directory"] and e["name"] == "jobs" for e in root["children"]) and
              any(e["directory"] and e["name"] == str(job_id) for e in jobs["children"]) and
              {"final.png", "source", "tiles", "meta.json"}.issubset(names), "Inspector job tree incomplete")
        check(tiles["entry_count"] == jobs_by_id(state)[job_id]["total"] == 6 and
              {e["name"] for e in tiles["children"]} == {f"{i}.png" for i in range(6)},
              "Inspector tile directory differs from completed tiles")
        check(inspect(admin, job_path, offset=1)["children"] == folder["children"][1:],
              "Inspector directory pagination changed order")
        check(view["target"]["inode"] == next(e["inode"] for e in folder["children"] if e["name"] == "source"),
              "Directory entry and file inode disagree")
        admin.call("/api/storage/inspect?path=/jobs/missing", status=404)
        admin.call("/api/storage/inspect?path=/jobs/..", status=400)
        admin.call("/api/storage/inspect?offset=invalid", status=400)
        cache = check_cache(binary, admin)
        stats = admin.state()["disk"]
        final = alice.call(f"/api/jobs/{job_id}/result")
        busy = expect_copy_failure(binary, "--backup", source, backup, "lock disk image")
        check(not backup.exists(), "Busy image backup created a target")

    layout = check_raw_layout(source, view, payload)
    check(layout["used_data_blocks"] == stats["total_blocks"] - stats["free_blocks"],
          "Allocation bitmap disagrees with server free-block counters")
    run_cli(binary, "--backup", source, backup)
    run_cli(binary, "--restore", backup, restored)
    original, snapshot, recovered = map(image_hash, (source, backup, restored))
    check(original == snapshot == recovered, "Backup/restore image SHA-256 differs")
    overwrite = expect_copy_failure(binary, "--restore", backup, restored, "destination already exists")
    check(image_hash(restored) == recovered, "Refused restore modified the destination")
    with instance(binary, web, restored, capacity=16) as (_, admin, port):
        owner, bob = Client(port), Client(port)
        owner.login("alice")
        bob.login("bob")
        check(jobs_by_id(admin.state())[job_id]["status"] == "done", "Restored job did not reopen as done")
        check(inspect(admin, job_path)["children"] == folder["children"], "Restored job directory differs")
        bob.call(f"/api/jobs/{job_id}/result", status=404)
        result = owner.call(f"/api/jobs/{job_id}/result")
        check(result == final and owner.call(f"/api/jobs/{job_id}/source") == payload,
              "Restored job download differs from original")
        pixels = json.loads(owner.call(f"/api/jobs/{job_id}/verify"))
        check(pixels["equal"] and pixels["different_pixels"] == 0, "Restored job failed pixel verification")
    return {"recorded_on": datetime.now(timezone(timedelta(hours=8))).date().isoformat(),
            "permissions": {"anonymous": 401, "user": 403, "admin": 200, "restored_other_owner": 404},
            "job_tree": {"path": job_path, "children": names, "tile_count": tiles["entry_count"]},
            "layout": layout, "cache": cache,
            "backup_restore": {"image_bytes": source.stat().st_size, "source_sha256": original,
                               "backup_sha256": snapshot, "restored_sha256": recovered,
                               "source_png_sha256": sha(final), "restored_png_sha256": sha(result),
                               "live_backup_exit_code": busy, "existing_destination_exit_code": overwrite,
                               "restored_job_path": job_path, "serial_different_pixels": pixels["different_pixels"]}}


def recovery_summary(storage, service):
    crash = service["parent_sigkill"]
    retained, dispatched = set(crash["retained_tiles"]), set(crash["redispatched_tiles"])
    check(crash["signal"] == "SIGKILL" and crash["old_workers_exited"], "Expected a verified server SIGKILL run")
    check(len(retained) == crash["recovery"]["retained_tiles"] and
          len(dispatched) == crash["recovery"]["missing_tiles"], "Inconsistent recovery evidence")
    recovery_date = datetime.fromtimestamp(crash["recovery"]["time"] / 1000,
                                           timezone(timedelta(hours=8))).date().isoformat()
    dates = sorted({recovery_date, storage["recorded_on"]})
    copied = storage["backup_restore"]
    return {"recorded_on": " / ".join(dates), "retained": len(retained), "missing": len(dispatched),
            "recomputed_retained": len(retained & dispatched), "different_pixels": crash["verification"]["different_pixels"],
            "restored_job_path": copied["restored_job_path"],
            "same_image": copied["source_sha256"] == copied["backup_sha256"] == copied["restored_sha256"],
            "same_png": copied["source_png_sha256"] == copied["restored_png_sha256"]}


def save(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--binary", type=Path, default=ROOT / "build/tileflow")
    parser.add_argument("--web", type=Path, default=ROOT / "web")
    parser.add_argument("--evidence", type=Path, default=ROOT / "docs/evidence/storage.json")
    parser.add_argument("--recovery", type=Path, default=ROOT / "docs/evidence/recovery.json")
    parser.add_argument("--web-evidence", type=Path, default=ROOT / "web/experiments/recovery.json")
    parser.add_argument("--render-only", action="store_true", help="derive the web record from both existing evidence files")
    args = parser.parse_args()
    service = json.loads(args.recovery.read_text(encoding="utf-8"))
    if args.render_only:
        storage = json.loads(args.evidence.read_text(encoding="utf-8"))
    else:
        with tempfile.TemporaryDirectory(prefix="tileflow-extension-evidence-") as temp:
            storage = run(args.binary.resolve(), args.web.resolve(), Path(temp))
        save(args.evidence, storage)
    summary = recovery_summary(storage, service)
    save(args.web_evidence, summary)
    print(json.dumps(summary, ensure_ascii=False))


if __name__ == "__main__":
    main()
