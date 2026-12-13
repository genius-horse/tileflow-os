"""Real process stats, allocation bits and role boundaries on an isolated image."""
import argparse
import base64
import json
import tempfile
import time
from pathlib import Path

from acceptance import Client, ROOT, finish, png
from recovery_acceptance import instance


def inspect(admin, path="/jobs"):
    view = json.loads(admin.call("/api/storage/inspect?bitmap=1&pointers=all&path=" + path))
    bits = base64.b64decode(view["bitmap"], validate=True)
    assert len(bits) == (view["blocks"] + 7) // 8
    def allocated(i):
        return bool(bits[i // 8] & (1 << (i % 8)))
    for start, length, used in view["occupancy"]:
        assert sum(allocated(i) for i in range(start, start + length)) == used
    ids = view["pointers"] + view["index_blocks"]
    assert len(view["pointers"]) == view["file_blocks"]
    assert len(ids) == len(set(ids)) and all(allocated(i) for i in ids)
    return bits, view


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--binary", type=Path, default=ROOT / "build/tileflow")
    args = parser.parse_args()
    with tempfile.TemporaryDirectory() as tmp, instance(
            args.binary.resolve(), ROOT / "web", Path(tmp) / "live.img", delay=100, capacity=16
    ) as (_, admin, port):
        alice = Client(port)
        alice.login("alice")
        assert "resources" not in json.loads(alice.call("/api/state?resources=1"))
        alice.call("/api/storage/inspect?bitmap=1", status=403)
        Client(port).call("/api/recovery-watch", method="POST", status=401)
        initial, _ = inspect(admin)
        first = json.loads(admin.call("/api/state?resources=1&delta=1"))
        assert first["resources"]["cpu"] is None
        job = alice.submit("monitor.png", png(390, 385, 7), "invert", "normal")
        finish(admin, [job])
        time.sleep(1.05)
        state = json.loads(admin.call("/api/state?resources=1"))
        stats = state["resources"]
        assert 0 <= stats["cpu"] <= 100 and stats["cores"] > 0
        for kind in ["memory", "disk"]:
            assert 0 < stats[kind]["used"] <= stats[kind]["total"]
        assert {p["pid"] for p in stats["processes"]} == {state["disk"]["main_pid"]} | {
            worker["pid"] for worker in state["workers"]}
        assert all(p["cpu"] >= 0 and p["rss"] > 0 for p in stats["processes"])
        bits, view = inspect(admin, f"/jobs/{job}/tiles/0.png")
        assert bits != initial and view["pointers"]
        path = f"/jobs/{job}/final.png"
        _, result = inspect(admin, path)
        assert result["file_blocks"] > 32 and len(result["index_blocks"]) == 1
        short = json.loads(admin.call("/api/storage/inspect?path=" + path))
        assert short["pointers"] == result["pointers"][:32]
        alice.call("/api/storage/inspect?pointers=all&path=" + path, status=403)
        admin.call("/api/jobs/delete", method="POST", headers={"Content-Type": "application/json"},
                   body=json.dumps({"epoch": first["state_epoch"], "ids": [job]}).encode())
        after, _ = inspect(admin)
        for i in view["pointers"] + result["pointers"] + result["index_blocks"]:
            assert not after[i // 8] & (1 << (i % 8))
        print("PASS: host and process statistics, role checks, inode and bitmap allocation/release")


if __name__ == "__main__":
    main()
