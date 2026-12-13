#!/usr/bin/env python3
"""Exercise independent tab bearers in one real shared browser CookieJar.

Starts disposable loopback servers and images in demo and password modes.
Never uses a configured service, existing disk, helper or public origin.
Session values, cookies, passwords and response bodies are never logged.
"""

import argparse
from contextlib import contextmanager
from datetime import datetime
import hashlib
import http.cookiejar
import json
import os
from pathlib import Path
import re
import tempfile
import time
import urllib.error
import urllib.request

from acceptance import Client, ROOT, check, finish, image_size, png, server


class SharedBrowser:
    def __init__(self, port):
        self.url = f"http://127.0.0.1:{port}"
        self.cookies = http.cookiejar.CookieJar()
        self.opener = urllib.request.build_opener(urllib.request.ProxyHandler({}),
            urllib.request.HTTPCookieProcessor(self.cookies))
        self.last_set_cookie = False
        self.last_disposition = ""

    def snapshot(self):
        return sorted((cookie.domain, cookie.path, cookie.name, cookie.value, cookie.expires,
                       cookie.secure, cookie.discard) for cookie in self.cookies)

    def call(self, path, *, method="GET", body=None, headers=None, status=200):
        request = urllib.request.Request(self.url + path, data=body, headers=headers or {}, method=method)
        try:
            response = self.opener.open(request, timeout=15)
        except urllib.error.HTTPError as error:
            response = error
        with response:
            self.last_set_cookie = bool(response.headers.get_all("Set-Cookie"))
            self.last_disposition = response.headers.get("Content-Disposition", "")
            data = response.read(8 * 1024 * 1024 + 1)
            check(response.code == status, f"{method} {path}: HTTP {response.code}; expected {status}")
            check(len(data) <= 8 * 1024 * 1024, "HTTP response exceeds the acceptance limit")
            return data

    def post(self, path, payload=None, *, headers=None, status=200):
        return json.loads(self.call(path, method="POST", body=json.dumps(payload or {}).encode(),
            headers={"Content-Type": "application/json", **(headers or {})}, status=status))

    def state(self):
        return json.loads(self.call("/api/state"))


class Tab(Client):
    def __init__(self, browser, token=None, expires_at=None):
        self.browser, self.token, self.expires_at = browser, token, expires_at

    def call(self, path, *, method="GET", body=None, headers=None, status=200):
        before = self.browser.snapshot()
        fields = {"X-TileFlow-Auth": "tab", **(headers or {})}
        if self.token and "Authorization" not in fields:
            fields["Authorization"] = "Bearer " + self.token
        data = self.browser.call(path, method=method, body=body, headers=fields, status=status)
        check(not self.browser.last_set_cookie and self.browser.snapshot() == before,
              "A tab request changed the shared browser cookies")
        return data

    def post(self, path, payload=None, status=200):
        return json.loads(self.call(path, method="POST", body=json.dumps(payload or {}).encode(),
            headers={"Content-Type": "application/json"}, status=status))

    def grant(self, result, name):
        check(set(result) == {"user", "session"} and
              result["user"] == {"username": name, "role": "admin" if name == "admin" else "user"},
              "Tab grant changed its fixed principal")
        session = result["session"]
        check(set(session) == {"token", "expires_at"} and isinstance(session["token"], str) and
              re.fullmatch(r"[a-f0-9]{48}", session["token"]) and type(session["expires_at"]) is int,
              "Tab grant has an invalid bounded main-session shape")
        check(time.time() * 1000 < session["expires_at"] <= time.time() * 1000 + 28805000,
              "Tab session does not have a valid fixed lifetime")
        self.token, self.expires_at = session["token"], session["expires_at"]
        return self

    def sign_in(self, name, demo, *, username_login=False):
        path = "/api/quick-login" if demo and not username_login else "/api/login"
        payload = {"username": name}
        if not demo:
            payload["password"] = name + "-demo"
        return self.grant(self.post(path, payload), name)

    def fork(self, name):
        child = Tab(self.browser).grant(self.post("/api/session/fork"), name)
        check(child.token != self.token and child.expires_at == self.expires_at,
              "Fork replaced its parent or extended the original expiry")
        return child


def principal(tab, name):
    check(tab.state()["user"] == {"username": name, "role": "admin" if name == "admin" else "user"},
          "A tab inherited another tab's principal")


@contextmanager
def isolated_mode(demo, directory):
    values = {"TILEFLOW_DEMO_LOGIN": "1" if demo else "0",
              "TILEFLOW_CONTROL_SOCKET": str(directory / "intentionally-absent-helper.sock")}
    previous = {key: os.environ.get(key) for key in values}
    os.environ.update(values)
    try:
        yield
    finally:
        for key, value in previous.items():
            if value is None:
                os.environ.pop(key, None)
            else:
                os.environ[key] = value


def check_presence(browser, alice, bob, admin, demo):
    def poll(tab, key):
        return json.loads(tab.call("/api/state?delta=1", headers={
            "X-TileFlow-Browser": key, "User-Agent": "Example (Windows) Firefox/123.0"}))

    shared, remote = "a" * 32, "b" * 32
    check("online" not in alice.state(), "Non-browser requests should not register a tab")
    Tab(browser).post("/api/session/leave", status=401)
    if not demo:
        check("online" not in poll(alice, shared), "Password mode exposed presence")
        return
    alice.call("/api/state", headers={"X-TileFlow-Browser": "bad"}, status=400)
    check(len(poll(alice, shared)["online"]) == 1, "Idle logins counted as open tabs")
    poll(bob, shared)
    poll(admin, remote)
    rows = poll(alice, shared)["online"]
    check(len(rows) == 3 and all(set(row) == {"username", "role", "device", "label", "current"}
        and row["label"] == "Windows · Firefox" for row in rows), "Roster exposed extra data")
    users = {row["username"]: row for row in rows}
    check(users["alice"]["device"] == users["bob"]["device"] != users["admin"]["device"]
          and users["admin"]["role"] == "admin" and users["alice"]["current"]
          and sum(row["current"] for row in rows) == 1, "Device grouping or current tab is wrong")
    duplicate = alice.fork("alice")
    check(len(poll(duplicate, shared)["online"]) == 4, "Same-role tabs collapsed")
    duplicate.post("/api/logout")
    bob.post("/api/session/leave")
    check({row["username"] for row in poll(admin, remote)["online"]} == {"admin", "alice"},
          "Logout or page close left stale entries")
    check(len(poll(bob, shared)["online"]) == 3, "Page restore lost authentication")


def run_mode(binary, web, directory, demo):
    with isolated_mode(demo, directory), server(binary, web, directory / "private.img", 25) as (port, _):
        browser = SharedBrowser(port)
        options = json.loads(browser.call("/api/login-options"))
        check(options["demo_mode"] is demo, "Private server started in the wrong authentication mode")
        credentials = {"username": "admin"}
        if not demo:
            credentials["password"] = "admin-demo"
        legacy = browser.post("/api/quick-login" if demo else "/api/login", credentials)
        check(legacy == {"user": {"username": "admin", "role": "admin"}} and browser.last_set_cookie,
              "Legacy cookie login changed its response or cookie behavior")
        check(any(cookie.name == "tileflow_session" for cookie in browser.cookies), "Shared admin cookie is missing")
        original_cookies = browser.snapshot()
        alice = Tab(browser).sign_in("alice", demo)
        bob = Tab(browser).sign_in("bob", demo, username_login=True)
        admin = Tab(browser).sign_in("admin", demo)
        check(alice.browser.cookies is bob.browser.cookies is admin.browser.cookies,
              "Acceptance did not use one genuinely shared CookieJar")
        check(len({alice.token, bob.token, admin.token}) == 3, "Independent logins reused a tab bearer")
        for tab, name in ((alice, "alice"), (bob, "bob"), (admin, "admin")):
            principal(tab, name)
        check_presence(browser, alice, bob, admin, demo)
        if not demo:
            Tab(browser).post("/api/quick-login", {"username": "admin"}, status=401)

        missing, wrong = Tab(browser), Tab(browser, "0" * 48)
        for tab in (missing, wrong):
            tab.call("/api/state", status=401)
            tab.post("/api/session/fork", status=401)
            tab.post("/api/control-session", status=401)
            tab.post("/api/logout", status=401 if tab is missing else 200)
        for authorization in ("", "Basic invalid", "Bearer malformed"):
            admin.call("/api/state", headers={"Authorization": authorization}, status=401)
        for marker in ("", "Tab", "cookie"):
            admin.call("/api/state", headers={"X-TileFlow-Auth": marker}, status=401)
        for path in ("/api/state", "/api/session/fork"):
            browser.call(path, method="POST" if path.endswith("fork") else "GET", status=401,
                         headers={"Authorization": "Bearer " + admin.token})
        browser.post("/api/session/fork", status=401)
        check(browser.state()["user"]["username"] == "admin", "Rejected tab credentials changed the legacy cookie session")

        inputs = {"alice": png(513, 385, 101), "bob": png(513, 385, 202)}
        alice_id = alice.submit("alice-private.png", inputs["alice"], "blur", "normal")
        bob_id = bob.submit("bob-private.png", inputs["bob"], "blur", "normal")
        finish(admin, (alice_id, bob_id))
        check({job["id"] for job in alice.state()["jobs"]} == {alice_id} and
              {job["id"] for job in bob.state()["jobs"]} == {bob_id} and
              {job["id"] for job in admin.state()["jobs"]} == {alice_id, bob_id}, "Tab job lists were not isolated")
        check(not alice.state()["workers"] and not bob.state()["workers"], "An ordinary tab received administrator worker state")
        protected_downloads = 0
        for owner, other, job_id, name in ((alice, bob, alice_id, "alice"), (bob, alice, bob_id, "bob")):
            for suffix in ("source", "result", "tiles/0", "verify", "seams"):
                path = f"/api/jobs/{job_id}/{suffix}"
                other.call(path, status=404)
                missing.call(path, status=401)
                wrong.call(path, status=401)
                authorized = owner.call(path)
                check(admin.call(path) == authorized, "Administrator and owner downloaded different immutable data")
                if suffix == "source":
                    check(authorized == inputs[name], "Owner's source download differs from its upload")
                elif suffix == "result":
                    check(image_size(authorized) == (513, 385) and browser.last_disposition.startswith("attachment;"),
                          "Authorized result download lost its image or attachment semantics")
                elif suffix == "tiles/0":
                    check(image_size(authorized) == (256, 256), "Owner's tile download changed")
                protected_downloads += 1
        for ordinary in (alice, bob):
            ordinary.post("/api/control-session", status=403)
            ordinary.call("/api/storage/inspect", status=403)
            ordinary.post("/api/experiments/cache", status=403)
            ordinary.post("/api/scheduler/policy", {"policy": "fifo"}, status=403)
            ordinary.post("/api/workers/999999/stop", status=403)
        admin.post("/api/control-session", status=503)
        admin.post("/api/scheduler/policy", {"policy": "priority"})

        reload_tab = Tab(browser, alice.token, alice.expires_at)
        principal(reload_tab, "alice")
        check(reload_tab.call(f"/api/jobs/{alice_id}/source") == inputs["alice"], "Reloaded bearer lost its own downloads")
        stale_alice = Tab(browser, alice.token, alice.expires_at)
        alice.sign_in("bob", demo)
        stale_alice.call("/api/state", status=401)
        principal(alice, "bob"); principal(bob, "bob"); principal(admin, "admin")
        alice.post("/api/logout")
        alice.call("/api/state", status=401)
        principal(bob, "bob"); principal(admin, "admin")

        parent = Tab(browser).sign_in("alice", demo)
        child = parent.fork("alice")
        child.post("/api/logout"); child.call("/api/state", status=401)
        principal(parent, "alice")
        survivor = parent.fork("alice")
        parent.post("/api/logout"); parent.call("/api/state", status=401)
        principal(survivor, "alice")
        survivor.post("/api/session/fork", {"role": "admin"}, status=400)
        survivor.post("/api/quick-login/forget"); survivor.call("/api/state", status=401)
        principal(bob, "bob"); principal(admin, "admin")
        check(browser.snapshot() == original_cookies and browser.state()["user"]["username"] == "admin",
              "Tab logout, switching or fork changed the shared admin cookie")
        bob.post("/api/logout"); admin.post("/api/logout")
        check(browser.state()["user"]["username"] == "admin", "Closing tab sessions revoked legacy cookie authentication")
        browser.post("/api/logout"); browser.call("/api/state", status=401)
        return {"demo_mode": demo, "shared_cookie_jar": True, "fixed_roles": True,
                "independent_three_tab_principals": True, "reload_with_same_token": True,
                "switch_and_logout_isolated": True, "fork_bidirectional_logout_isolated": True,
                "fork_preserves_exact_expiry": True, "no_tab_set_cookie": True,
                "missing_or_bad_bearer_cannot_fall_back_to_admin_cookie": True,
                "ordinary_management_denied": True, "admin_without_helper_status": 503,
                "cross_user_download_checks": protected_downloads, "legacy_cookie_unchanged_until_own_logout": True,
                "jobs": [{"id": alice_id, "owner": "alice"}, {"id": bob_id, "owner": "bob"}],
                "input_hashes": {name: hashlib.sha256(data).hexdigest() for name, data in inputs.items()}}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--binary", type=Path, default=ROOT / "build" / "tileflow")
    parser.add_argument("--web", type=Path, default=ROOT / "web")
    parser.add_argument("--evidence", type=Path, required=True)
    args = parser.parse_args()
    report = {"recorded_at": datetime.now().astimezone().isoformat(timespec="seconds"), "passed": False}
    started = time.monotonic()
    try:
        with tempfile.TemporaryDirectory(prefix="tileflow-tab-session-") as temporary:
            for demo in (True, False):
                mode = "demo" if demo else "password"
                directory = Path(temporary) / mode; directory.mkdir()
                report[mode] = run_mode(args.binary.resolve(), args.web.resolve(), directory, demo)
        report["passed"] = True
        print(json.dumps({"passed": True, "modes": ["demo", "password"]}), flush=True)
    except Exception as error:
        report["error"] = str(error)
        raise
    finally:
        report["duration_s"] = round(time.monotonic() - started, 3)
        args.evidence.parent.mkdir(parents=True, exist_ok=True)
        args.evidence.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n")


if __name__ == "__main__":
    main()
