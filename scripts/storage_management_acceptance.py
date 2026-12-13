"""Private loopback images only. Test deletion, scope, warnings and admission."""
import json
from pathlib import Path
import subprocess
import tempfile
from acceptance import ROOT, Client, finish, png
from recovery_acceptance import instance

binary, web = ROOT / "build/tileflow", ROOT / "web"


def delta(client):
    return json.loads(client.call("/api/state?delta=1"))


def delete(client, epoch, ids, status=200):
    return json.loads(client.call("/api/jobs/delete", method="POST", status=status,
        headers={"Content-Type": "application/json"}, body=json.dumps({"epoch": epoch, "ids": ids}).encode()))


with tempfile.TemporaryDirectory() as tmp:
    disk = Path(tmp) / "demo.img"
    with instance(binary, web, disk, delay=250, capacity=8) as (_, admin, port):
        alice, bob = Client(port), Client(port)
        alice.login("alice")
        bob.login("bob")
        epoch = delta(alice)["state_epoch"]
        first = alice.submit("first.png", png(101, 99, 1), "invert", "normal")
        finish(admin, [first])
        second = bob.submit("second.png", png(450, 450, 2), "blur", "normal")
        delete(admin, epoch, [first, second], 409)
        finish(admin, [second])
        delete(alice, epoch, [first, second], 404)
        delete(bob, epoch, [first], 404)
        delete(admin, "stale", [first], 409)
        delete(admin, epoch, [first, first], 400)
        delete(Client(port), epoch, [first], 401)
        before = delta(admin)
        assert len(before["jobs"]) == 2
        removed = delete(alice, epoch, [first])
        assert removed["freed_blocks"] == before["jobs"][-1]["allocated_blocks"]
        assert removed["freed_inodes"] == 6
        after = json.loads(admin.call(f"/api/state?delta=1&epoch={epoch}&since={before['last_seq']}"))
        assert not after["jobs_delta"] and [j["id"] for j in after["jobs"]] == [second]
        admin.call(f"/api/jobs/{first}/result", status=404)
        old_result = admin.call(f"/api/jobs/{second}/result")
        third = bob.submit("third.png", png(111, 36, 3), "grayscale", "normal")
        finish(admin, [third])

    large = disk.with_name("large.img")
    subprocess.run([binary, "--grow", disk, large, "1024"], check=True)
    assert large.stat().st_size == 1024**3
    with instance(binary, web, large) as (_, admin, port):
        assert admin.call(f"/api/jobs/{second}/result") == old_result
        assert len(admin.state()["jobs"]) == 2
        removed = delete(admin, delta(admin)["state_epoch"], [second, third])
        assert removed["deleted"] == 2 and removed["freed_blocks"] > 0
    with instance(binary, web, large) as (_, admin, port):
        assert not admin.state()["jobs"]
    print("Growth, permissions, delta, active-job protection, rollback and recycling passed")

    with instance(binary, web, Path(tmp) / "space.img", capacity=4) as (_, admin, port):
        empty = admin.state()["capacity"]
        assert empty["level"] == "normal"
        admin.submit("oversize.png", png(801, 701, 4), "invert", "normal", status=507)
        assert admin.state()["capacity"] == empty and not admin.state()["jobs"]
        ids = []
        for i in range(30):
            size = 300 if i < 4 else 89
            ids.append(admin.submit("fill.png", png(size, size, i), "invert", "normal"))
            cap = finish(admin, ids)["capacity"]
            if cap["percent"] >= 95:
                assert cap["level"] == "critical"
                break
            assert cap["level"] == ("warning" if cap["percent"] >= 80 else "normal")
        assert cap["level"] == "critical"
        assert "95%" in admin.submit("tiny.png", png(4, 4, 1), "invert", "normal", status=507)
        delete(admin, delta(admin)["state_epoch"], ids)
        assert admin.state()["capacity"] == empty
        job = admin.submit("retry.png", png(91, 90, 0), "invert", "normal")
        finish(admin, [job])
        print("Capacity guard, warning, critical, cleanup and resubmission passed")
