#!/usr/bin/env python3
"""Cross-account notices on a disposable server. Never targets a live site."""
import tempfile
from pathlib import Path

from acceptance import Client, ROOT, check, choose_worker, finish, four_busy_workers, png, server, wait_for
from state_delta_acceptance import delta


def main():
    with tempfile.TemporaryDirectory() as tmp, server(
            ROOT / "build/tileflow", ROOT / "web", Path(tmp) / "notices.img", 600) as (port, _):
        clients = {name: Client(port) for name in ("admin", "alice", "bob")}
        for name, client in clients.items():
            client.login(name)
        admin, alice, bob = clients.values()
        empty = {"high": [], "stops": []}
        initial = delta(bob)
        check(initial["schedule_notices"] == empty, "Unexpected notices on an empty server")
        normal = alice.submit("private.png", png(1025, 769, 58), "grayscale", "normal")
        wait_for("normal running", lambda: four_busy_workers(admin.state()))
        worker = choose_worker(admin)
        route = f"/api/workers/{worker['pid']}/stop"
        bob.call(route, method="POST", status=403)
        check(not alice.state()["schedule_notices"]["stops"], "Denied operation generated an alert")
        admin.call(route, method="POST", status=202)
        high = admin.submit("urgent.png", png(769, 513, 3), "invert", "high")
        wait_for("high in progress", lambda: any(w["job"] == high for w in admin.state()["workers"]))
        for client in (admin, alice, bob):
            data = delta(client, initial["last_seq"], initial["state_epoch"])
            notices = data["schedule_notices"]
            urgent = notices["high"][0]
            stopped = notices["stops"][0]
            check(urgent["admin"] and urgent["status"] == "running", "Missing live priority alert")
            check(stopped["status"] in ("queued", "running", "recovered"), "Missing stop alert")
            if client is admin:
                check(urgent["job"] == high, "Admin lost priority job details")
            else:
                check(set(urgent) == {"admin", "time", "status"}, "Private priority metadata leaked")
            if client is bob:
                check(set(stopped) == {"time", "status"} and not data["events"] and not data["jobs"],
                      "Bystander received another account's data")
            else:
                check(all(stopped[key] == worker[key] for key in ("job", "tile", "pid")),
                      "Stopped assignment is incorrect")
        finish(admin, [normal, high])
        for client in clients.values():
            state = delta(client)
            snapshot = delta(client, state["last_seq"], state["state_epoch"])
            check(not snapshot["events"] and not snapshot["jobs"], "Expected an empty delta")
            notices = snapshot["schedule_notices"]
            check(notices["high"][0]["status"] == "done" and notices["stops"][0]["status"] == "recovered",
                  "Missing completion or retry notice")
        wait_for("automatic expiry", lambda: bob.state()["schedule_notices"] == empty, timeout=17)
        print("PASS: notices, concurrent priority and stop, retry, roles, delta, expiry")


if __name__ == "__main__":
    main()
