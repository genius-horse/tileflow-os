# Live classroom control

`helper.py` is a separate, root-run Unix HTTP service. It controls one fixed
systemd application unit and one fixed image. It never accepts a client PID,
filesystem path, unit name, shell command, or binary path. The C++ service and
web interface remain separate processes.

Install this directory, the binary, scripts, web assets, and their parent
directories under a root-owned prefix such as `/opt/tileflow`. None may be
writable by the application user. Install `config.example.json` as
`/etc/tileflow-control/config.json`, owned by root without group/other write
permission, and replace `allowed_session_uid` with the real application's UID.
Every example configuration key is required; unknown keys are rejected.

Use a shared `tileflow-control` group containing the application user and Caddy.
The helper creates `/run/tileflow-control` as root:tileflow-control 0750 and its
socket as 0660. Prepare `/var/lib/tileflow` as **root:tileflow mode 1770**. The
application group can create the image's `.tileflow-journal` there, while the
sticky bit prevents it renaming or deleting root-owned private subdirectories.
The image itself remains owned by the application user. The helper alone owns
`/var/lib/tileflow/control` and its
`backups`, `operations`, `results`, and `recovery` subdirectories, all 0700.
Prepare a separate root-owned `/var/lib/tileflow/experiments` directory (0751);
individual benchmark workspaces are owned by the application user and 0700.
The private `recovery` directory and the configured image parent **must be on
the same filesystem and mount view**, so publishing a restored image uses atomic
rename. The helper's systemd sandbox must have a **single** writable bind mount
for `/var/lib/tileflow`, rather than separate `ReadWritePaths` bind mounts
for the image and control directories: Linux rename can return EXDEV across those mounts even
when both report the same `st_dev`. Startup checks this with empty private probe
files without touching the configured image. The application's own unit can
keep its writable image parent; its UID cannot enter root's 0700 control tree.
Configuration validation rejects non-root-owned ancestors and writable
non-sticky ancestors of private data and experiment directories.

The application service needs `TILEFLOW_CONTROL_SOCKET` pointing at this socket,
membership in the shared group, and `Restart=on-failure` for crash recovery.
The supplied `tileflow-control.service` is an installation example; prepare its
directories before starting it. It intentionally allows writes only to the
fixed application image directory, helper directories, and socket directory.
Restart the web proxy after changing its supplementary groups.

Proxy only `/api/control/*` to this socket. Do **not** expose `/internal/session`
through Caddy. Internal session creation verifies Linux `SO_PEERCRED` against
the configured application UID; the C++ endpoint must first authorize the
administrator. Privileged helper endpoints require the returned random bearer token.
Tokens live only in memory, expire after one hour, and are never included in
saved results or logs. Restarting the helper invalidates existing tokens.

## Read-only recovery notices

Authenticated tabs request a 30-minute read-only grant from the C++ service
at `POST /api/recovery-watch`. It calls `/internal/watch` over the same
UID-checked socket. Never expose internal paths to the proxy. The helper checks
the grant independently of admin sessions. Only `GET /api/control/notice`
accepts it. This route returns the most recent crash, backup or restore phase,
status and timing until 60 seconds after completion. There are no operation IDs,
logs, filenames, per-user details or commands. Recovery counts come from the
user's own authenticated state after signing in again.

## Verified-browser account shortcuts

The helper also keeps a **separate**, memory-only shortcut registry, capped at
256 hubs. These tokens cannot authorize `/api/control/*`, and control bearer
tokens cannot resolve account shortcuts. Do not expose any `/internal/shortcuts/*`
endpoint through the public proxy. All three internal endpoints enforce the
same Linux peer UID check and 64KiB JSON body limit as internal control sessions.

* `POST /internal/shortcuts/issue` accepts only `username`, the original main
  session's `expires_at` in Unix milliseconds, and an optional previous `token`.
  The C++ service must call it **only following a genuine successful password
  login**, deriving the expiry from its own session map. New browsers must verify
  a password first; no public default password or anonymous admin login is added.
* Fresh admin password proof grants/refreshes Alice, Bob and admin. Fresh Alice
  or Bob proof grants/refreshes only that account. When combining a previously
  verified hub, other accounts retain their original individual expiry. Thus a
  normal password login can never extend an old admin grant. Every refreshed
  scope expires at the earlier of the original main expiry and one hour from
  issuance. Already-expired scopes are discarded; an unknown/expired old token
  does not prevent a newly verified account creating its own fresh hub.
* Successful issuance rotates the hub token and immediately revokes the old
  token. The response contains `{token, expires_at, accounts}`, where accounts
  is a string array containing only `alice`, `bob` and/or `admin`, and expires_at
  is the latest remaining scope expiry.
* `POST /internal/shortcuts/resolve` accepts only `{token, username?}`. Without
  a username it returns currently valid `{accounts, expires_at}`. With one it
  checks that specific scope and returns `{username, role, expires_at}` using
  that scope's own expiry. Role is derived from the fixed account name; callers
  cannot supply a role, scope set or new expiry. Resolution never renews a scope.
* `POST /internal/shortcuts/revoke` accepts only `{token}` and returns
  `{revoked: true}`. Missing/expired hubs or account scopes resolve with 401.

The main service should use a Secure, HttpOnly, SameSite cookie for the shortcut
token and issue normal application sessions with no later expiry than the
resolved scope. Quick-login and GET account-options must never call issue,
otherwise an unverified password-free action could turn into sliding renewal.
A main-process crash does not clear the helper registry, so a verified browser
can switch back in until its scope expires. A helper restart clears all hubs;
the next visit must verify a password again. No shortcut token or password is
written to the catalog, operation records, benchmark results or logs.

## Operations and persistence

Only one operation can be queued/running at a time. It runs asynchronously, and
its bounded progress log and final result are persisted. State returns the last
12 operations; at most 64 operation records/raw benchmark results are retained.
All timestamps are Unix milliseconds. HTTP request bodies are limited to 64KiB;
there are at most 16 concurrent Unix HTTP handlers, with a 20-second connection
timeout. Excess connections receive 503 and close.

* `benchmark`: one to three paired trials, using the installed `acceptance.py`,
  explicit binary and web paths, and disposable images. A distinct systemd unit
  runs as the application user with 512MiB memory, no swap, one CPU quota, 64
  tasks, and a 180-second (one trial) or 300-second runtime. Host MemAvailable
  must be at least 400MiB. The result contains newly measured `scheduling` JSON,
  `run_id`, and `recorded_at`; historical web JSON is never overwritten.
* `crash`: reads only the configured unit's MainPID, requires PID greater than
  one and the configured application owner, sends SIGKILL, then waits for a new
  healthy PID. This briefly interrupts application requests and invalidates its
  in-memory login sessions; the administrator must log in again.
* `backup`: stops the fixed service normally, uses its binary's `--backup` to
  replay the genuine `.tileflow-journal` and copy the image, and compares SHA256.
  A previously running service is started again even if backup fails.
* `restore`: requires the exact text `RESTORE <backup_id>`. The ID must exist in
  the root-owned catalog. A new pre-restore snapshot is retained before touching
  the current image. The selected backup is restored to private staging,
  checked, given the original image UID/GID and mode 0600, then atomically
  published and the same service restarted. A failure automatically restores
  the pre-restore snapshot. A durable pending marker also rolls back after a
  helper crash during image replacement. A stale journal from the replaced
  inode is preserved privately, never applied to the rollback image.

The administrator operation `delete_backup` requires a catalogued `backup_id` and
the exact confirmation `DELETE <backup_id>`. It removes one manual or automatic
snapshot without stopping the main service. The helper serializes removal with
other operations and snapshot previews. If interrupted, the committed catalog
determines whether to restore or discard the staged file on startup.

At most **eight snapshots**, including pre-restore snapshots, may be retained.
The ninth backup or a restore without room for its rollback snapshot is rejected.
There is no public deletion API. Free-space checks reserve full-size images and
rollback capacity rather than assuming sparse files consume no space.

A second helper cannot acquire the same data directory's `control.lock`.
On restart, unfinished maintenance operations are marked failed and the
previously running application is restarted. Unfinished benchmarks clean up
only their own `tileflow-bench-<operation-id>.service` units. The pending restore
marker is resolved before accepting new requests.

## Tests

The default tests use a fake runtime and temporary files; they never call a real
systemd unit or touch a production image:

```sh
PYTHONDONTWRITEBYTECODE=1 python3 -m unittest discover -s control -p 'test_*.py' -v
```

To additionally test the actual Disk CLI on Linux, supply a compiled binary.
This opt-in test starts a disposable server with an ephemeral port and a private
4MiB image, stops it, then compares real backup and restore image hashes:

```sh
TILEFLOW_TEST_BINARY=/absolute/test/build/tileflow python3 -m unittest discover -s control -p 'test_*.py' -v
```

Full Unix-peer/systemd/HTTP validation should use a dedicated disposable test
unit, different fixed image, and different application port. Do not point that
test configuration at a production unit or image.
