#!/usr/bin/env python3
"""Non-destructive HTTP regression for browser shortcut login and role switching.

Only creates/revokes this client's login sessions; never submits image jobs,
starts privileged operations, or restarts services. Use --socket to additionally
check that shortcut cookies and control bearer tokens cannot substitute for one
another. Passwords come from --credentials JSON or TILEFLOW_*_PASSWORD/demo.
"""

import argparse
import copy
from datetime import datetime
import http.cookiejar
import json
import os
from pathlib import Path
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

from acceptance import Client, check


ACCOUNTS = ("alice", "bob", "admin")
MAX_RESPONSE = 8 * 1024 * 1024


def progress(phase, status):
    print(json.dumps({"phase": phase, "status": status}), flush=True)


class Browser(Client):
    def __init__(self, url):
        self.url = url.rstrip("/")
        self.cookies = http.cookiejar.CookieJar()
        self.cookie_attributes = {}
        self.opener = urllib.request.build_opener(
            urllib.request.ProxyHandler({}), urllib.request.HTTPCookieProcessor(self.cookies))

    def call(self, path, *, method="GET", body=None, headers=None, status=200):
        request = urllib.request.Request(self.url + path, data=body,
                                         headers=headers or {}, method=method)
        try:
            response = self.opener.open(request, timeout=15)
        except urllib.error.HTTPError as error:
            response = error
        with response:
            data = response.read(MAX_RESPONSE + 1)
            # Never print response bodies: login responses/cookies are private.
            check(response.code == status, f"{method} {path}: HTTP {response.code}; expected {status}")
            check(len(data) <= MAX_RESPONSE, "Response exceeds acceptance limit")
            self.cookie_attributes = {}
            for header in response.headers.get_all("Set-Cookie", []):
                parts = header.split(";")
                name = parts[0].partition("=")[0].strip()
                attrs = {}
                for part in parts[1:]:
                    key, separator, value = part.strip().partition("=")
                    attrs[key.lower()] = value if separator else True
                self.cookie_attributes[name] = attrs
            return data

    def post(self, path, payload=None, status=200):
        return json.loads(self.call(path, method="POST", body=json.dumps(payload or {}).encode(),
                                    headers={"Content-Type": "application/json"}, status=status))

    def cookie(self, name):
        return next((cookie for cookie in self.cookies if cookie.name == name), None)

    def clone(self, *cookies):
        browser = Browser(self.url)
        for cookie in cookies:
            check(cookie is not None, "Cannot clone a missing test cookie")
            browser.cookies.set_cookie(copy.copy(cookie))
        return browser

    def options(self):
        result = json.loads(self.call("/api/login-options"))
        check(set(result) in ({"accounts", "quick_accounts"}, {"accounts", "quick_accounts", "demo_mode"}),
              "Unexpected login metadata fields")
        check("demo_mode" not in result or type(result["demo_mode"]) is bool, "Invalid login mode metadata")
        check(isinstance(result["accounts"], list) and len(result["accounts"]) == 3,
              "Login options must describe exactly three fixed accounts")
        names = []
        for account in result["accounts"]:
            check(set(account) == {"username", "role", "label"}, "Login metadata exposes unexpected fields")
            name = account["username"]
            check(name in ACCOUNTS and account["role"] == ("admin" if name == "admin" else "user"),
                  "Login account metadata has an unexpected name or role")
            names.append(name)
        check(set(names) == set(ACCOUNTS), "Login options omit a fixed account")
        quick = result["quick_accounts"]
        check(isinstance(quick, list) and len(set(quick)) == len(quick) and set(quick) <= set(ACCOUNTS),
              "Quick login lists an unrecognized account")
        return result

    def quick(self, name, status=200):
        result = self.post("/api/quick-login", {"username": name}, status=status)
        if status == 200:
            check(result == {"user": {"username": name, "role": "admin" if name == "admin" else "user"}},
                  "Quick login returned an unexpected principal")
        return result


def login(browser, name, passwords, status=200):
    result = browser.post("/api/login", {"username": name, "password": passwords[name]}, status=status)
    if status == 200:
        check(result == {"user": {"username": name, "role": "admin" if name == "admin" else "user"}},
              "Password login response changed")
    return result


def cookie_checks(browser, name, maximum):
    cookie = browser.cookie(name)
    attrs = browser.cookie_attributes.get(name, {})
    check(cookie is not None and cookie.value, "Expected login cookie missing")
    check(attrs.get("httponly") is True and attrs.get("samesite") == "Strict" and attrs.get("path") == "/",
          "Login cookie lacks expected security attributes")
    check(str(attrs.get("max-age", "")).isdigit() and 0 < int(attrs["max-age"]) <= maximum,
          "Login cookie lifetime exceeds its grant")
    return {"http_only": True, "same_site": "Strict", "path": "/",
            "max_age_seconds": int(attrs["max-age"]), "secure": attrs.get("secure") is True}


def same_hub(browser, token, expires):
    cookie = browser.cookie("tileflow_quick_session")
    check(cookie is not None and cookie.value == token and cookie.expires == expires,
          "Reading/switching unexpectedly rotated or extended the shortcut grant")
    check("tileflow_quick_session" not in browser.cookie_attributes,
          "Reading/switching unexpectedly issued a shortcut cookie")


def run(args, evidence, passwords):
    progress("anonymous", "running")
    fresh = Browser(args.url)
    check(fresh.options().get("demo_mode", False) is False, "Secure shortcut regression requires normal mode")
    check(fresh.options()["quick_accounts"] == [], "New browser received shortcut access")
    for name in ACCOUNTS:
        fresh.quick(name, status=401)
    fresh.post("/api/quick-login", {"username": "unknown"}, status=400)
    fresh.post("/api/quick-login", {"username": "admin", "role": "admin"}, status=400)
    fresh.post("/api/quick-login", {"username": "admin", "expires_at": 9999999999999}, status=400)
    fresh.post("/api/login", {"username": "admin", "password": "incorrect-shortcut-test"}, status=401)
    check(fresh.options()["quick_accounts"] == [], "Failed password proof unlocked shortcuts")
    evidence["anonymous"] = {"fixed_accounts": list(ACCOUNTS), "quick_accounts": [],
                             "unverified_shortcuts_rejected": True, "caller_role_and_expiry_rejected": True}
    progress("anonymous", "passed")

    progress("admin_switching", "running")
    admin = Browser(args.url)
    login(admin, "admin", passwords)
    evidence["hub_cookie"] = cookie_checks(admin, "tileflow_quick_session", 3600)
    hub = copy.copy(admin.cookie("tileflow_quick_session"))
    check(set(admin.options()["quick_accounts"]) == set(ACCOUNTS), "Admin proof did not grant three shortcuts")
    same_hub(admin, hub.value, hub.expires)
    admin.post("/api/logout")
    admin.call("/api/state", status=401)
    check(admin.cookie("tileflow_quick_session") is not None, "Normal logout discarded browser shortcuts")
    check(set(admin.options()["quick_accounts"]) == set(ACCOUNTS), "Logout revoked shortcut scopes")
    ordinary_statuses = {}
    main_cookie_limits = []
    for name in ("alice", "bob", "admin", "alice", "admin"):
        admin.quick(name)
        attrs = cookie_checks(admin, "tileflow_session", 3600)
        main_cookie_limits.append(attrs["max_age_seconds"])
        same_hub(admin, hub.value, hub.expires)
        principal = admin.state()["user"]
        check(principal == {"username": name, "role": "admin" if name == "admin" else "user"},
              "Switched main session has the wrong principal")
        main = admin.cookie("tileflow_session")
        check(main.expires <= hub.expires + 2, "Quick main cookie outlives shortcut grant")
        if name != "admin":
            admin.call("/api/control-session", method="POST", status=403)
            ordinary_statuses[name] = 403
        check(set(admin.options()["quick_accounts"]) == set(ACCOUNTS), "Switching changed shortcut scopes")
        same_hub(admin, hub.value, hub.expires)
    evidence["admin_switching"] = {"accounts_verified": list(ACCOUNTS),
                                   "ordinary_control_statuses": ordinary_statuses,
                                   "lookup_and_switch_did_not_renew_hub": True,
                                   "main_cookie_max_age_seconds": main_cookie_limits}
    if args.socket:
        from control_acceptance import ControlClient
        control = ControlClient(args.socket)
        control.call("/api/control/state", bearer=hub.value, status=401)
        minted = admin.post("/api/control-session")
        substituted = copy.copy(hub)
        substituted.value = minted["token"]
        forged = admin.clone(substituted)
        check(forged.options()["quick_accounts"] == [], "Control bearer was accepted as shortcut cookie")
        forged.quick("admin", status=401)
        control.call("/api/control/session/revoke", method="POST", payload={}, bearer=minted["token"])
        evidence["shortcut_and_control_namespaces_separate"] = True
    progress("admin_switching", "passed")

    progress("ordinary_scope", "running")
    alice = Browser(args.url)
    login(alice, "alice", passwords)
    cookie_checks(alice, "tileflow_quick_session", 3600)
    check(alice.options()["quick_accounts"] == ["alice"], "Fresh Alice browser received another account")
    alice.post("/api/logout")
    alice.quick("admin", status=401)
    alice.quick("bob", status=401)
    alice.quick("alice")
    alice.call("/api/control-session", method="POST", status=403)
    alice.post("/api/quick-login", {"username": "alice", "role": "admin"}, status=400)
    check(alice.state()["user"] == {"username": "alice", "role": "user"}, "Rejected input changed principal")
    evidence["ordinary_scope"] = {"quick_accounts": ["alice"], "admin_and_bob_rejected": True,
                                  "control_session_rejected": True}
    progress("ordinary_scope", "passed")

    progress("rotation_and_forget", "running")
    old_hub = copy.copy(admin.cookie("tileflow_quick_session"))
    login(admin, "admin", passwords)
    new_hub = copy.copy(admin.cookie("tileflow_quick_session"))
    check(new_hub.value != old_hub.value, "Fresh password proof did not rotate shortcut cookie")
    obsolete = admin.clone(old_hub)
    check(obsolete.options()["quick_accounts"] == [], "Rotated shortcut token remains valid")
    obsolete.quick("admin", status=401)
    admin.quick("admin")
    old_main = copy.copy(admin.cookie("tileflow_session"))
    replay = admin.clone(new_hub, old_main)
    admin.post("/api/quick-login/forget")
    cleared = admin.cookie_attributes
    check(all(cleared.get(name, {}).get("max-age") == "0"
              for name in ("tileflow_session", "tileflow_quick_session")), "Forget did not clear both cookies")
    check(admin.cookie("tileflow_session") is None and admin.cookie("tileflow_quick_session") is None,
          "Browser kept a forgotten cookie")
    admin.call("/api/state", status=401)
    check(admin.options()["quick_accounts"] == [], "Forgotten browser still lists shortcuts")
    replay.call("/api/state", status=401)
    check(replay.options()["quick_accounts"] == [], "Forgotten shortcut token can be replayed")
    replay.quick("admin", status=401)
    # Forget one browser must not revoke an independent browser's Alice proof.
    alice.quick("alice")
    alice.post("/api/quick-login/forget")
    fresh.post("/api/quick-login/forget")
    evidence["rotation_and_forget"] = {"password_rotated_old_hub": True,
                                       "forget_revoked_current_main_and_hub": True,
                                       "old_cookie_replay_rejected": True,
                                       "independent_browser_unaffected": True}
    progress("rotation_and_forget", "passed")

    if args.without_helper_url:
        progress("helper_unavailable", "running")
        missing = Browser(args.without_helper_url)
        check(missing.options()["quick_accounts"] == [], "Disabled helper broke login options")
        login(missing, "alice", passwords)
        check(missing.state()["user"] == {"username": "alice", "role": "user"},
              "Valid password login failed without optional helper")
        missing_hub = copy.copy(missing.cookie("tileflow_session"))
        missing_hub.name = "tileflow_quick_session"
        missing_hub.value = "invalid-but-well-formed-shortcut-token" * 2
        missing.cookies.set_cookie(missing_hub)
        check(missing.options()["quick_accounts"] == [], "Unavailable helper broke login metadata")
        missing.quick("alice", status=503)
        result = missing.post("/api/quick-login/forget", status=503)
        check(result.get("local_cleared") is True, "Local clearing must be explicit on helper outage")
        missing.call("/api/state", status=401)
        evidence["helper_unavailable"] = {"password_login_still_works": True,
                                          "login_options_still_work": True,
                                          "local_forget_explicit": True}
        progress("helper_unavailable", "passed")
    evidence["passed"] = True
    progress("quick_login_acceptance", "passed")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--url", required=True)
    parser.add_argument("--socket", help="Optional local helper socket for namespace separation checks")
    parser.add_argument("--without-helper-url", help="Optional prepared app with no control helper configured")
    parser.add_argument("--credentials", type=Path, help="Private JSON account map or {accounts:{...}}")
    parser.add_argument("--evidence", type=Path, required=True)
    args = parser.parse_args()
    for value in (args.url, args.without_helper_url):
        if value:
            parts = urllib.parse.urlsplit(value)
            if parts.scheme not in ("http", "https") or not parts.hostname or parts.username or parts.password or \
                    parts.query or parts.fragment or parts.path not in ("", "/"):
                parser.error("URLs must be plain HTTP(S) origins without embedded credentials")
    if args.credentials:
        loaded = json.loads(args.credentials.read_text())
        passwords = loaded.get("accounts", loaded)
        if any(not isinstance(passwords.get(name), str) or not passwords[name] for name in ACCOUNTS):
            parser.error("Credentials must contain passwords for all three fixed accounts")
    else:
        passwords = {name: os.environ.get("TILEFLOW_" + name.upper() + "_PASSWORD", name + "-demo")
                     for name in ACCOUNTS}
    evidence = {"recorded_at": datetime.now().astimezone().isoformat(timespec="seconds"),
                "url": args.url, "passed": False}
    started = time.monotonic()
    try:
        run(args, evidence, passwords)
    except Exception as error:
        evidence["error"] = str(error)
        progress("quick_login_acceptance", "failed")
        raise
    finally:
        evidence["duration_s"] = round(time.monotonic() - started, 3)
        args.evidence.parent.mkdir(parents=True, exist_ok=True)
        args.evidence.write_text(json.dumps(evidence, ensure_ascii=False, indent=2) + "\n")


if __name__ == "__main__":
    main()
