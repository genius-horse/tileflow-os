#!/usr/bin/env python3
"""Non-destructive HTTP checks for explicitly enabled public classroom accounts.

Does not create image jobs, invoke control operations or change any service.
--normal-url optionally checks a separate prepared password-authenticated app;
--without-helper-url optionally checks a demo app without a control helper.
"""

import argparse
import copy
from datetime import datetime
import json
import os
from pathlib import Path
import time
import urllib.parse

from acceptance import check
from quick_login_acceptance import ACCOUNTS, Browser, cookie_checks


def progress(phase, status):
    print(json.dumps({"phase": phase, "status": status}), flush=True)


def principal(browser, name):
    check(browser.state()["user"] == {"username": name, "role": "admin" if name == "admin" else "user"},
          "Demo session has an unexpected principal")


def demo_origin(url):
    statuses, cookie_lifetimes = {}, []
    for name in ACCOUNTS:
        browser = Browser(url)
        options = browser.options()
        check(options.get("demo_mode") is True and set(options["quick_accounts"]) == set(ACCOUNTS),
              "Fresh browser cannot choose all three classroom accounts")
        check(browser.cookie("tileflow_quick_session") is None, "Fresh browser unexpectedly has a shortcut Hub")
        browser.quick(name)
        security = cookie_checks(browser, "tileflow_session", 28800)
        check(security["max_age_seconds"] == 28800, "Classroom main session must last eight hours")
        cookie_lifetimes.append(security["max_age_seconds"])
        check(browser.cookie("tileflow_quick_session") is None and
              "tileflow_quick_session" not in browser.cookie_attributes, "Demo login issued a shortcut Hub")
        principal(browser, name)
        if name != "admin":
            browser.call("/api/control-session", method="POST", status=403)
            statuses[name] = 403
        old = copy.copy(browser.cookie("tileflow_session"))
        browser.post("/api/logout")
        browser.clone(old).call("/api/state", status=401)
        check(set(browser.options()["quick_accounts"]) == set(ACCOUNTS),
              "Logout imposed a verification requirement in demo mode")
        browser.quick(name)
        browser.post("/api/quick-login/forget")
        browser.call("/api/state", status=401)

    browser = Browser(url)
    for name in ("alice", "admin", "bob", "alice"):
        previous = copy.copy(browser.cookie("tileflow_session"))
        browser.quick(name)
        principal(browser, name)
        if previous is not None:
            browser.clone(previous).call("/api/state", status=401)
    for endpoint in ("/api/login", "/api/quick-login"):
        for payload in ({"username": "unknown"}, {"username": "admin", "role": "admin"},
                        {"username": "admin", "expires_at": 9999999999999}, {"username": True}):
            browser.post(endpoint, payload, status=400)
    for name in ACCOUNTS:
        browser.post("/api/login", {"username": name})
        cookie_checks(browser, "tileflow_session", 28800)
        principal(browser, name)
        check(browser.cookie("tileflow_quick_session") is None, "Username-only login issued a Hub")
        browser.post("/api/login", {"username": name, "password": "ignored-classroom-field"})
        cookie_checks(browser, "tileflow_session", 28800)
        principal(browser, name)
    browser.post("/api/quick-login/forget")
    browser.call("/api/state", status=401)
    return {"fresh_accounts": list(ACCOUNTS), "password_required": False,
            "main_cookie_max_age_seconds": cookie_lifetimes,
            "ordinary_control_statuses": statuses, "fixed_roles": True,
            "switch_revoked_previous_main_session": True, "role_and_expiry_injection_rejected": True,
            "no_shortcut_hub_issued": True, "username_only_and_legacy_password_fields_work": True}


def normal_origin(url, passwords):
    browser = Browser(url)
    options = browser.options()
    check(options.get("demo_mode", False) is False and options["quick_accounts"] == [],
          "Normal mode exposed unverified classroom login")
    for name in ACCOUNTS:
        browser.quick(name, status=401)
    browser.post("/api/login", {"username": "admin"}, status=400)
    wrong = "incorrect-demo-mode-check"
    if wrong == passwords["admin"]:
        wrong += "-different"
    browser.post("/api/login", {"username": "admin", "password": wrong}, status=401)
    query = json.loads(browser.call("/api/login-options?demo_mode=1"))
    check(query.get("demo_mode", False) is False and query["quick_accounts"] == [],
          "URL parameter enabled classroom mode")
    browser.post("/api/quick-login?demo_mode=1", {"username": "admin"}, status=401)
    browser.post("/api/login", {"username": "admin", "password": passwords["admin"]})
    principal(browser, "admin")
    browser.post("/api/quick-login/forget")
    browser.call("/api/state", status=401)
    return {"demo_mode": False, "unverified_quick_login_rejected": True,
            "missing_and_wrong_password_rejected": True,
            "query_cannot_enable_demo_mode": True, "valid_password_still_works": True}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--url", required=True, help="Prepared demo-mode HTTP(S) origin")
    parser.add_argument("--normal-url", help="Prepared normal-mode origin for fail-closed regression")
    parser.add_argument("--without-helper-url", help="Prepared demo origin without helper configuration")
    parser.add_argument("--credentials", type=Path, help="Optional private normal-mode password JSON")
    parser.add_argument("--evidence", type=Path, required=True)
    args = parser.parse_args()
    for url in (args.url, args.normal_url, args.without_helper_url):
        if url:
            parsed = urllib.parse.urlsplit(url)
            if parsed.scheme not in ("http", "https") or not parsed.hostname or parsed.username or parsed.password or \
                    parsed.query or parsed.fragment or parsed.path not in ("", "/"):
                parser.error("URLs must be plain HTTP(S) origins without embedded credentials")
    if args.credentials:
        loaded = json.loads(args.credentials.read_text())
        passwords = loaded.get("accounts", loaded)
        if not isinstance(passwords.get("admin"), str) or not passwords["admin"]:
            parser.error("Normal-mode credentials must contain the admin password")
    else:
        passwords = {"admin": os.environ.get("TILEFLOW_ADMIN_PASSWORD", "admin-demo")}
    evidence = {"recorded_at": datetime.now().astimezone().isoformat(timespec="seconds"),
                "url": args.url, "passed": False}
    started = time.monotonic()
    try:
        progress("demo_login", "running")
        evidence["demo"] = demo_origin(args.url)
        progress("demo_login", "passed")
        if args.without_helper_url:
            progress("demo_without_helper", "running")
            evidence["without_helper"] = demo_origin(args.without_helper_url)
            progress("demo_without_helper", "passed")
        if args.normal_url:
            progress("normal_authentication", "running")
            evidence["normal"] = normal_origin(args.normal_url, passwords)
            progress("normal_authentication", "passed")
        evidence["passed"] = True
    except Exception as error:
        evidence["error"] = str(error)
        progress("demo_login_acceptance", "failed")
        raise
    finally:
        evidence["duration_s"] = round(time.monotonic() - started, 3)
        args.evidence.parent.mkdir(parents=True, exist_ok=True)
        args.evidence.write_text(json.dumps(evidence, ensure_ascii=False, indent=2) + "\n")


if __name__ == "__main__":
    main()
