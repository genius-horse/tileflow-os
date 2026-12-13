#!/usr/bin/env python3
"""Validate passive cache monitoring and actual file-read receipts on a private image."""
import json
import tempfile
from pathlib import Path
from acceptance import Client, ROOT, check, server, finish, png

def live(client):
    return json.loads(client.call("/api/state?delta=1&cache=1"))

def run():
    with tempfile.TemporaryDirectory() as tmp, server(ROOT / "build/tileflow", ROOT / "web",
            Path(tmp) / "monitor.img", 30) as (port, _):
        admin, owner = Client(port), Client(port)
        admin.login("admin")
        owner.login("alice")
        check("cache_live" not in live(owner), "Cache history leaked to a user")
        check("cache_live" not in admin.state(), "Normal polling sends debug data")
        job = owner.submit("probe.png", png(701, 530, 4), "invert", "normal")
        finish(admin, [job])
        snap = live(admin)["cache_live"]
        check(snap["reads"][0]["purpose"] == "assemble" and snap["evictions"] > 0, "Missing composition reads")
        check(live(admin)["cache_live"] == snap, "Monitoring mutated cache")
        path = f"/api/storage/reread/{job}/0"
        owner.call(path, method="POST", body=b"{}", status=403)
        admin.call(path + "9999", method="POST", body=b"{}", status=409)
        owner.call(f"/api/jobs/{job}/tiles/0?preview=1")
        before = live(admin)["cache_live"]
        check(before["reads"][0]["purpose"] == "preview", "Missing preview reads")
        receipt = json.loads(admin.call(path, method="POST", body=b"{}"))
        after = live(admin)["cache_live"]
        check(receipt == after["reads"][0] and receipt["purpose"] == "reread", "Mismatched receipt")
        check(receipt["hits"] > 0 and receipt["misses"] == 0 and
              after["hits"] == before["hits"] + receipt["hits"] and after["misses"] == before["misses"],
              "Repeated read was not served from LRU")
        check(after["blocks"][0] == receipt["block"] and len(after["blocks"]) == after["occupied"] == 64,
              "MRU order or size incorrect")
        admin.call("/api/experiments/cache", method="POST", body=b'{"scenario":"focus"}')
        check(live(admin)["cache_live"] == after, "Temporary experiments affected production LRU")
        print("PASS: live reads, isolation, admin scope, eviction, hit counters, MRU and passive polling")

if __name__ == "__main__":
    run()
