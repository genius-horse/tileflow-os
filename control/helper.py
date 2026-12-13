#!/usr/bin/env python3
"""Root-only, fixed-configuration Unix HTTP helper for classroom experiments.

No client-supplied command, pathname, unit or PID is ever executed. Run with
``python3 helper.py --config /etc/tileflow-control/config.json`` on Linux.
"""

import argparse
import copy
import errno
from dataclasses import dataclass
import fcntl
import grp
import hashlib
import hmac
from http.server import BaseHTTPRequestHandler
import json
import os
from pathlib import Path
import pwd
import re
import secrets
import shutil
import signal
import socket
from socketserver import ThreadingUnixStreamServer
import stat
import struct
import subprocess
import threading
import time
import urllib.parse
import urllib.request
import uuid


MAX_BODY = 64 * 1024
MAX_RECORD = 2 * 1024 * 1024
MAX_LOG = 80
MAX_OPERATIONS = 64
SNAPSHOT_LIMIT = 8
SESSION_LIMIT = 256
SESSION_TTL_MS = 60 * 60 * 1000
SHORTCUT_LIMIT = 256
SHORTCUT_TTL_MS = 60 * 60 * 1000
SHORTCUT_ACCOUNTS = ("alice", "bob", "admin")
ID = re.compile(r"[a-f0-9]{32}\Z")
JOURNAL = ".tileflow-journal"
CAPABILITIES = {action: True for action in ("benchmark", "crash", "backup", "restore", "delete_backup")}
PROGRESS_STAGES = {"preparing", "starting", "running", "between_runs", "finished"}
POLICIES = ("priority", "fifo", "sjf", "srtf", "rr", "mlfq")
DEFAULT_POLICIES = ("priority", "fifo")
BENCHMARK_EVENTS = {"worker_spawn", "submitted", "dispatch", "commit", "job_done", "worker_exit",
                    "requeue", "job_failed", "tile_failed", "job_recovered"}


def now():
    return int(time.time() * 1000)


class ControlError(Exception):
    def __init__(self, status, message):
        super().__init__(message)
        self.status, self.message = status, message


def require(condition, message, status=400):
    if not condition:
        raise ControlError(status, message)


def sync_directory(path):
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def write_json(path, value):
    raw = json.dumps(value, ensure_ascii=False, allow_nan=False).encode()
    require(len(raw) <= MAX_RECORD, "实验记录超过保存上限", 500)
    temporary = path.with_name("." + path.name + "." + uuid.uuid4().hex)
    fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    try:
        with os.fdopen(fd, "wb") as output:
            output.write(raw)
            output.flush()
            os.fsync(output.fileno())
        os.replace(temporary, path)
        sync_directory(path.parent)
    finally:
        if temporary.exists():
            temporary.unlink()


def read_json(path, owner=None):
    # An unprivileged progress/result writer can replace a path with a FIFO.
    # Open without blocking before fstat rejects every non-regular file.
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    try:
        info = os.fstat(fd)
        require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and info.st_size <= MAX_RECORD,
                "实验记录格式无效", 500)
        require(owner is None or info.st_uid == owner, "实验记录所有者无效", 500)
        with os.fdopen(fd, "rb", closefd=False) as source:
            raw = source.read(MAX_RECORD + 1)
        require(len(raw) <= MAX_RECORD, "实验记录超过读取上限", 500)
        return json.loads(raw)
    finally:
        os.close(fd)


def progress_integer(value, minimum=0, maximum=2 ** 53 - 1):
    require(type(value) is int and minimum <= value <= maximum, "实验进度数值无效", 500)
    return value


def validate_policies(values):
    require(isinstance(values, list) and 2 <= len(values) <= len(POLICIES) and
            all(isinstance(value, str) and value in POLICIES for value in values) and
            len(set(values)) == len(values), "策略必须为 2 到 6 种不同的受支持策略")
    return list(values)


def benchmark_order(policies, trial):
    offset = (trial // 2) % len(policies)
    order = list(policies[offset:]) + list(policies[:offset])
    return order[::-1] if trial % 2 else order


def progress_decision(raw, policy=None):
    fields = {"rule", "total_work", "remaining_work", "level", "quantum", "boost_epoch"}
    require(isinstance(raw, dict) and set(raw) == fields and isinstance(raw.get("rule"), str) and
            raw["rule"] in POLICIES and (policy is None or raw["rule"] == policy), "派发决策格式无效", 500)
    total = progress_integer(raw["total_work"], 1, 419430400)
    remaining = progress_integer(raw["remaining_work"], 1, total)
    level = progress_integer(raw["level"], 0, 2)
    quantum = progress_integer(raw["quantum"], 1, 4)
    boost = progress_integer(raw["boost_epoch"])
    require(quantum == 2 ** level and (raw["rule"] == "mlfq" or
            (level == 0 and quantum == 1 and boost == 0)), "派发层级或配额无效", 500)
    return {"rule": raw["rule"], "total_work": total, "remaining_work": remaining,
            "level": level, "quantum": quantum, "boost_epoch": boost}


def progress_events(values, jobs, timestamp, policy=None, require_decision=False):
    require(isinstance(values, list) and len(values) <= 512, "实验事件数量无效", 500)
    events, previous = [], 0
    for raw in values:
        require(isinstance(raw, dict), "实验事件格式无效", 500)
        seq = progress_integer(raw.get("seq"), 1)
        require(seq > previous and isinstance(raw.get("type"), str) and raw["type"] in BENCHMARK_EVENTS,
                "实验事件顺序或类型无效", 500)
        previous = seq
        job = progress_integer(raw.get("job"))
        require(job == 0 or job in jobs, "实验事件作业无效", 500)
        tile = progress_integer(raw.get("tile"), 0, 8191)
        require(job == 0 or tile < jobs[job]["total"], "实验事件图块无效", 500)
        event = {"seq": seq, "time": progress_integer(raw.get("time"), 0, timestamp + 2000),
                 "type": raw["type"], "job": job, "tile": tile,
                 "pid": progress_integer(raw.get("pid"), 0, 2 ** 31 - 1)}
        if "priority" in raw:
            require(raw["priority"] in ("high", "normal"), "实验事件优先级无效", 500)
            event["priority"] = raw["priority"]
        if "queue_before" in raw:
            before = raw["queue_before"]
            require(isinstance(before, dict), "实验队列快照无效", 500)
            event["queue_before"] = {key: progress_integer(before.get(key), 0, 8192)
                                     for key in ("high", "normal")}
        require(not require_decision or raw["type"] != "dispatch" or "decision" in raw,
                "派发事件缺少真实选择依据", 500)
        if "decision" in raw:
            require(raw["type"] == "dispatch", "非派发事件包含决策", 500)
            event["decision"] = progress_decision(raw["decision"], policy)
        events.append(event)
    return events


def validate_progress(raw, repeats, policies=DEFAULT_POLICIES):
    """Copy only bounded numeric/enumerated data from the unprivileged worker.

    Unknown properties (including messages, paths or credentials) never reach
    the operation record. Invalid snapshots leave the last valid one intact.
    """
    require(isinstance(raw, dict) and raw.get("schema_version") in (1, 2) and
            type(raw.get("schema_version")) is int, "实验进度版本无效", 500)
    version = raw["schema_version"]
    policies = list(policies)
    if version == 1:
        require(policies == list(DEFAULT_POLICIES), "旧进度与所选策略不符", 500)
    else:
        require(validate_policies(raw.get("policies")) == policies, "进度策略与请求不符", 500)
    stage = raw.get("stage")
    require(isinstance(stage, str) and stage in PROGRESS_STAGES, "实验进度阶段无效", 500)
    require(type(raw.get("repeats")) is int and raw["repeats"] == repeats,
            "实验进度轮次无效", 500)
    runs_total = len(policies) * repeats
    run_index = progress_integer(raw.get("run_index"), 1, runs_total)
    trial = progress_integer(raw.get("trial"), 1, repeats)
    require(trial == (run_index - 1) // len(policies) + 1 and raw.get("runs_total") == runs_total and
            type(raw.get("runs_total")) is int, "实验进度总轮次无效", 500)
    order = (list(DEFAULT_POLICIES) if trial % 2 else list(DEFAULT_POLICIES)[::-1]) if version == 1 else benchmark_order(policies, trial - 1)
    policy = raw.get("policy")
    require(policy == order[(run_index - 1) % len(policies)], "实验进度策略无效", 500)
    completed_runs = progress_integer(raw.get("completed_runs"), 0, runs_total)
    expected = run_index if stage in ("between_runs", "finished") else run_index - 1
    require(completed_runs == expected and (stage != "finished" or completed_runs == runs_total),
            "实验完成轮次无效", 500)
    timestamp = progress_integer(raw.get("updated_at"), 1, now() + 2000)
    total = progress_integer(raw.get("total_tiles"), 1, 8192)
    completed = progress_integer(raw.get("completed_tiles"), 0, total)
    require(isinstance(raw.get("jobs"), list) and len(raw["jobs"]) <= (2 if version == 1 else 8), "实验作业数量无效", 500)
    jobs = []
    for row in raw["jobs"]:
        require(isinstance(row, dict), "实验作业格式无效", 500)
        job_id = progress_integer(row.get("id"), 1)
        job_total = progress_integer(row.get("total"), 1, total)
        done = progress_integer(row.get("done"), 0, job_total)
        require(row.get("priority") in ("normal", "high") and
                row.get("status") in ("queued", "running", "done", "failed"), "实验作业状态无效", 500)
        jobs.append({"id": job_id, "priority": row["priority"], "done": done,
                     "total": job_total, "status": row["status"]})
    by_id = {job["id"]: job for job in jobs}
    require(len(by_id) == len(jobs) and sum(job["total"] for job in jobs) <= total and
            sum(job["done"] for job in jobs) == completed, "实验图块计数无效", 500)
    require(isinstance(raw.get("queue_counts"), dict) and isinstance(raw.get("queues"), dict),
            "实验队列格式无效", 500)
    counts = {key: progress_integer(raw["queue_counts"].get(key), 0, total) for key in ("high", "normal")}
    require(sum(counts.values()) <= total, "实验队列计数无效", 500)
    queues = {}
    for key in ("high", "normal"):
        rows = raw["queues"].get(key)
        require(isinstance(rows, list) and len(rows) <= min(12, counts[key]), "实验队列预览无效", 500)
        queues[key] = []
        for row in rows:
            require(isinstance(row, dict), "实验队列图块格式无效", 500)
            job = progress_integer(row.get("job"), 1)
            tile = progress_integer(row.get("tile"), 0, 8191)
            require(job in by_id and tile < by_id[job]["total"], "实验队列图块无效", 500)
            queues[key].append({"job": job, "tile": tile})
    require(isinstance(raw.get("workers"), list) and len(raw["workers"]) <= 4, "实验进程数量无效", 500)
    workers = []
    for row in raw["workers"]:
        require(isinstance(row, dict), "实验进程格式无效", 500)
        worker = {"pid": progress_integer(row.get("pid"), 2, 2 ** 31 - 1), "job": row.get("job"),
                  "tile": row.get("tile")}
        if worker["job"] is None:
            require(worker["tile"] is None, "空闲进程图块无效", 500)
        else:
            job = progress_integer(worker["job"], 1)
            tile = progress_integer(worker["tile"], 0, 8191)
            require(job in by_id and tile < by_id[job]["total"], "进程作业图块无效", 500)
        if "slot" in row:
            worker["slot"] = progress_integer(row["slot"], 1, 4)
        workers.append(worker)
    require(len({worker["pid"] for worker in workers}) == len(workers), "实验进程PID重复", 500)
    result = {"schema_version": version, "stage": stage, "trial": trial, "repeats": repeats, "policy": policy,
            "run_index": run_index, "runs_total": runs_total, "completed_runs": completed_runs,
            "completed_tiles": completed, "total_tiles": total, "updated_at": timestamp,
            "queue_counts": counts, "queues": queues, "workers": workers, "jobs": jobs,
            "events": progress_events(raw.get("events"), by_id, timestamp, policy, version == 2)}
    if version == 2:
        result["policies"] = policies
    return result


def validate_visualization(raw, policy=None):
    require(isinstance(raw, dict), "调度回放格式无效", 500)
    origin = progress_integer(raw.get("origin_time"), 1, now() + 2000)
    normal = progress_integer(raw.get("normal_job"), 1)
    high = progress_integer(raw.get("high_job"), 1)
    require(normal != high, "调度回放作业无效", 500)
    workers = raw.get("workers")
    require(isinstance(workers, list) and len(workers) == 4, "调度回放进程数量无效", 500)
    workers = [progress_integer(pid, 2, 2 ** 31 - 1) for pid in workers]
    require(len(set(workers)) == 4, "调度回放PID重复", 500)
    jobs = {normal: {"total": 8192}, high: {"total": 8192}}
    result = {"origin_time": origin, "normal_job": normal, "high_job": high, "workers": workers}
    if "jobs" in raw:
        require(isinstance(raw["jobs"], list) and 2 <= len(raw["jobs"]) <= 8, "回放作业数量无效", 500)
        metadata = []
        for row in raw["jobs"]:
            require(isinstance(row, dict) and row.get("priority") in ("normal", "high") and
                    row.get("op") in ("blur", "grayscale", "invert"), "回放作业元数据无效", 500)
            metadata.append({"id": progress_integer(row.get("id"), 1),
                             "total": progress_integer(row.get("total"), 1, 8192),
                             "priority": row["priority"], "op": row["op"]})
        jobs = {row["id"]: row for row in metadata}
        require(len(jobs) == len(metadata) and normal in jobs and high in jobs and
                jobs[normal]["priority"] == "normal" and jobs[high]["priority"] == "high",
                "回放作业标识无效", 500)
        normal_jobs = raw.get("normal_jobs")
        require(isinstance(normal_jobs, list) and normal in normal_jobs and len(normal_jobs) <= 7 and
                all(type(job) is int and job in jobs and jobs[job]["priority"] == "normal" for job in normal_jobs) and
                len(set(normal_jobs)) == len(normal_jobs), "普通回放作业列表无效", 500)
        result.update(jobs=metadata, normal_jobs=list(normal_jobs))
    result["events"] = progress_events(raw.get("events"), jobs, now(), policy, "jobs" in raw)
    return result


def file_hash(path):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
    try:
        require(stat.S_ISREG(os.fstat(fd).st_mode), "镜像文件无效", 409)
        digest = hashlib.sha256()
        with os.fdopen(fd, "rb", closefd=False) as source:
            for chunk in iter(lambda: source.read(1024 * 1024), b""):
                digest.update(chunk)
        return digest.hexdigest()
    finally:
        os.close(fd)


def regular(path, owners=None):
    require(path.is_absolute() and path.resolve() == path, "固定镜像路径包含符号链接", 409)
    info = path.lstat()
    require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1,
            "固定镜像必须是普通单链接文件", 409)
    require(owners is None or info.st_uid in owners, "固定镜像所有者无效", 409)
    return info


def verify_atomic_publish(staging, image_parent):
    """Same st_dev is insufficient across distinct Linux bind mounts.

    Use empty, unguessable probe files; never open or rename the actual image.
    This runs inside the helper's final mount namespace before recovery/actions.
    """
    name = ".tileflow-rename-probe-" + uuid.uuid4().hex
    source, target = staging / name, image_parent / name
    fd = os.open(source, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    os.close(fd)
    try:
        os.replace(source, target)
        os.replace(target, source)
    except OSError as error:
        if error.errno == errno.EXDEV:
            raise ControlError(500, "恢复暂存区与镜像跨挂载：请为共同父目录配置单个 ReadWritePaths") from error
        raise ControlError(500, "恢复暂存区无法安全原子发布，请检查固定目录权限") from error
    finally:
        source.unlink(missing_ok=True)
        target.unlink(missing_ok=True)


def trusted(path, directory=False):
    require(path.is_absolute() and path.resolve() == path, "安装路径必须绝对且不含符号链接", 500)
    for item in (path, *path.parents):
        info = item.lstat()
        require(info.st_uid == 0 and not (info.st_mode & 0o022), "安装内容必须由 root 独占管理", 500)
    require(path.is_dir() if directory else path.is_file(), "安装内容类型不正确", 500)


def protected_private_ancestors(path):
    """Root's private children must not be renameable by the application UID.

    A root-owned sticky parent is allowed: the application group can create its
    own image journals, but cannot rename/remove root-owned helper directories.
    """
    require(path.is_absolute() and path.resolve() == path, "私有路径不能包含符号链接", 500)
    for parent in path.parents:
        info = parent.lstat()
        require(stat.S_ISDIR(info.st_mode) and info.st_uid == 0,
                "私有数据路径祖先必须由 root 管理", 500)
        require(not (info.st_mode & 0o022) or bool(info.st_mode & stat.S_ISVTX),
                "可写的 root 父目录必须设置 sticky 位，保护私有子目录", 500)


@dataclass(frozen=True)
class Config:
    socket_path: Path
    socket_group: str
    allowed_session_uid: int
    service_name: str
    image_path: Path
    binary_path: Path
    web_path: Path
    scripts_dir: Path
    data_dir: Path
    workspace_dir: Path
    service_user: str
    health_url: str

    @classmethod
    def load(cls, path):
        trusted(path)
        raw = read_json(path, 0)
        expected = set(cls.__dataclass_fields__)
        require(isinstance(raw, dict) and set(raw) == expected, "配置字段不完整或含未知字段", 500)
        for key in expected:
            if key.endswith("_path") or key in ("scripts_dir", "data_dir", "workspace_dir"):
                raw[key] = Path(raw[key])
                require(raw[key].is_absolute() and ".." not in raw[key].parts,
                        "配置路径必须为固定绝对路径", 500)
        require(type(raw["allowed_session_uid"]) is int and raw["allowed_session_uid"] >= 0,
                "会话 UID 配置无效", 500)
        require(re.fullmatch(r"[A-Za-z0-9_.@-]+\.service", raw["service_name"]), "固定服务名无效", 500)
        require(raw["data_dir"] != raw["workspace_dir"] and
                raw["data_dir"] not in raw["workspace_dir"].parents, "工作区不能位于私有数据目录内", 500)
        endpoint = urllib.parse.urlsplit(raw["health_url"])
        require(endpoint.scheme == "http" and endpoint.hostname in ("127.0.0.1", "::1", "localhost")
                and not endpoint.username and endpoint.path == "/api/health" and not endpoint.query,
                "健康检查只能使用固定回环端点", 500)
        trusted(raw["binary_path"])
        trusted(raw["web_path"], True)
        trusted(raw["scripts_dir"], True)
        trusted(raw["scripts_dir"] / "acceptance.py")
        protected_private_ancestors(raw["data_dir"])
        protected_private_ancestors(raw["workspace_dir"])
        pwd.getpwnam(raw["service_user"])
        grp.getgrnam(raw["socket_group"])
        return cls(**raw)


class Runtime:
    """All privileged effects are here; tests replace this with a fake runtime."""

    def __init__(self, config):
        self.cfg = config
        self.account = pwd.getpwnam(config.service_user)
        self.opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))

    def command(self, args, timeout=60):
        # Output goes to a temporary file rather than an unbounded capture buffer.
        # It is intentionally not copied into public errors or operation logs.
        import tempfile
        with tempfile.TemporaryFile() as output:
            try:
                result = subprocess.run(args, stdin=subprocess.DEVNULL, stdout=output,
                                        stderr=subprocess.STDOUT, timeout=timeout, check=False,
                                        env={"PATH": "/usr/sbin:/usr/bin:/sbin:/bin", "LANG": "C.UTF-8"})
            except subprocess.TimeoutExpired as error:
                raise ControlError(504, "受信任实验命令超时") from error
        require(result.returncode == 0, "受信任实验命令执行失败", 500)

    def service_state(self):
        try:
            result = subprocess.run(["/usr/bin/systemctl", "show", self.cfg.service_name,
                                     "--property=ActiveState,SubState,MainPID"], capture_output=True,
                                    timeout=5, check=True, text=True)
            values = dict(line.split("=", 1) for line in result.stdout.splitlines() if "=" in line)
            return {"name": self.cfg.service_name, "unit": self.cfg.service_name, "active": values.get("ActiveState") == "active",
                    "active_state": values.get("ActiveState", "unknown"),
                    "sub_state": values.get("SubState", "unknown"), "pid": int(values.get("MainPID", 0))}
        except (OSError, ValueError, subprocess.SubprocessError):
            return {"name": self.cfg.service_name, "unit": self.cfg.service_name, "active": False,
                    "active_state": "unavailable", "sub_state": "unknown", "pid": 0}

    def stop(self):
        self.command(["/usr/bin/systemctl", "stop", self.cfg.service_name])
        require(not self.service_state()["active"], "服务未能正常停止", 500)

    def start(self):
        self.command(["/usr/bin/systemctl", "start", self.cfg.service_name])

    def wait_healthy(self, previous_pid=None, timeout=60):
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            state = self.service_state()
            if state["active"] and state["pid"] > 1 and state["pid"] != previous_pid:
                try:
                    with self.opener.open(self.cfg.health_url, timeout=2) as response:
                        if response.status == 200 and json.loads(response.read(4096)).get("status") == "ok":
                            return state
                except (OSError, ValueError):
                    pass
            time.sleep(0.25)
        raise ControlError(504, "服务未在规定时间内恢复健康")

    def worker_pids(self, pid):
        # Workers can be spawned by different threads. Inspection is best effort
        # and must never prevent the actual recovery operation.
        workers = set()
        for children in Path(f"/proc/{pid}/task").glob("*/children"):
            try:
                for child in children.read_text().split():
                    cmd = Path(f"/proc/{int(child)}/cmdline").read_bytes().split(b"\0")
                    if cmd[1:2] == [b"--worker"]:
                        workers.add(int(child))
            except (OSError, ValueError):
                continue
        return sorted(workers)[:16]

    def crash(self, pid):
        require(pid > 1 and self.service_state()["pid"] == pid, "主进程已变化，请重试", 409)
        require(Path(f"/proc/{pid}").stat().st_uid == self.account.pw_uid,
                "主进程不属于固定服务用户", 409)
        os.kill(pid, signal.SIGKILL)

    def copy_image(self, source, target, action):
        require(action in ("backup", "restore"), "内部操作类型无效", 500)
        regular(source, {0, self.account.pw_uid})
        require(not target.exists() and not target.is_symlink() and
                not Path(str(target) + JOURNAL).exists(), "目标镜像已存在", 409)
        self.command([str(self.cfg.binary_path), "--" + action, str(source), str(target)], 120)
        regular(target, {0})
        require(not Path(str(source) + JOURNAL).exists(), "源镜像日志未完成回放", 500)
        require(not Path(str(target) + JOURNAL).exists(), "新镜像存在未完成日志", 500)

    def inspect_backup(self, path):
        # Only the descriptor crosses the privilege boundary. The reader cannot
        # open the private backup directory or write through stdin.
        import tempfile
        with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW), "rb") as source, \
                tempfile.TemporaryFile() as output:
            try:
                result = subprocess.run([str(self.cfg.binary_path), "--snapshot-json"],
                                        stdin=source, stdout=output, stderr=subprocess.DEVNULL,
                                        user=self.account.pw_uid, group=self.account.pw_gid, extra_groups=[],
                                        env={"OMP_NUM_THREADS": "1", "OPENBLAS_NUM_THREADS": "1"},
                                        timeout=10, check=False)
                require(result.returncode == 0 and output.tell() <= MAX_RECORD, "无法解析快照内容", 409)
                output.seek(0)
                return json.load(output)
            except (ValueError, OSError, subprocess.SubprocessError) as error:
                raise ControlError(503, "快照预览暂不可用") from error

    def preflight_memory(self):
        values = dict(line.split(":", 1) for line in Path("/proc/meminfo").read_text().splitlines())
        available = int(values["MemAvailable"].split()[0]) * 1024
        require(available >= 400 * 1024 * 1024, "当前可用内存不足 400 MiB，暂不启动隔离实验", 409)

    def benchmark(self, op_id, repeats, policies=DEFAULT_POLICIES, on_progress=None):
        policies = validate_policies(list(policies))
        self.preflight_memory()
        work = self.cfg.workspace_dir / op_id
        work.mkdir(mode=0o700)
        os.chown(work, self.account.pw_uid, self.account.pw_gid)
        result = work / "scheduling.json"
        progress = work / "progress.json"
        duration = min(600, max(180 if repeats == 1 else 300, 40 * len(policies) * repeats))
        unit = "tileflow-bench-" + op_id
        stopped = threading.Event()

        def read_progress():
            if on_progress is not None:
                try:
                    on_progress(read_json(progress, self.account.pw_uid))
                except (OSError, ValueError, TypeError, RecursionError, ControlError):
                    # Partial/replaced/invalid unprivileged files are never
                    # forwarded. A failed run keeps its last valid snapshot.
                    pass

        def watch_progress():
            while not stopped.wait(0.15):
                read_progress()

        watcher = threading.Thread(target=watch_progress, daemon=True)
        try:
            watcher.start()
            self.command([
                "/usr/bin/systemd-run", "--quiet", "--wait", "--pipe", "--collect", "--unit=" + unit,
                "--property=Type=exec", "--property=User=" + self.cfg.service_user,
                "--property=MemoryMax=512M", "--property=MemorySwapMax=0", "--property=CPUQuota=100%",
                "--property=TasksMax=64", "--property=RuntimeMaxSec=" + str(duration),
                "--property=TimeoutStartSec=" + str(duration), "--property=KillMode=control-group",
                "--property=TimeoutStopSec=10",
                "--property=NoNewPrivileges=yes", "--setenv=OMP_NUM_THREADS=1", "--setenv=OPENBLAS_NUM_THREADS=1",
                "--working-directory=" + str(work), "/usr/bin/python3", str(self.cfg.scripts_dir / "acceptance.py"),
                "--binary", str(self.cfg.binary_path), "--web", str(self.cfg.web_path), "--benchmark",
                "--repeats", str(repeats), "--policies", ",".join(policies),
                "--evidence", str(result), "--progress", str(progress),
            ], duration + 20)
            measured = read_json(result, self.account.pw_uid)
            require(isinstance(measured, dict) and "medians" in measured and "trials" in measured,
                    "隔离实验未返回完整测量", 500)
            require(measured.get("policies") == policies and
                    isinstance(measured.get("measured"), dict) and measured["measured"].get("policies") == policies and
                    set(measured["trials"]) == set(policies) and set(measured["medians"]) == set(policies),
                    "隔离实验返回了不同的策略集合", 500)
            for policy in policies:
                rows = measured["trials"].get(policy)
                require(isinstance(rows, list) and len(rows) == repeats, "隔离实验轮次数量无效", 500)
                for row in rows:
                    require(isinstance(row, dict) and "visualization" in row, "隔离实验缺少真实回放事件", 500)
                    row["visualization"] = validate_visualization(row["visualization"], policy)
            return measured
        finally:
            stopped.set()
            if watcher.is_alive():
                watcher.join(3)
            read_progress()
            # Also stop the bounded unit if the systemd-run client itself timed out.
            self.cleanup_benchmark(op_id)
            shutil.rmtree(work, ignore_errors=True)

    def cleanup_benchmark(self, op_id):
        require(isinstance(op_id, str) and ID.fullmatch(op_id), "隔离实验标识无效", 500)
        subprocess.run(["/usr/bin/systemctl", "stop", "tileflow-bench-" + op_id + ".service"], timeout=15,
                       check=False, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


class Controller:
    def __init__(self, config, runtime=None):
        self.cfg, self.runtime = config, runtime or Runtime(config)
        self.lock = threading.RLock()
        self.sessions, self.operations = {}, {}
        self.watch_key = secrets.token_bytes(32)
        self.preview_lock = threading.Lock()
        self.previews = {}
        # Separate purpose and storage from privileged experiment bearer tokens.
        # Only per-account expiry timestamps are retained; no password is stored.
        self.shortcut_sessions = {}
        self.active = None
        self.threads = []
        self.catalog_path = config.data_dir / "catalog.json"
        self.marker = config.data_dir / "restore-pending.json"
        for path in (config.data_dir, config.data_dir / "backups", config.data_dir / "operations",
                     config.data_dir / "results", config.data_dir / "recovery"):
            path.mkdir(mode=0o700, parents=True, exist_ok=True)
            require(not path.is_symlink() and path.stat().st_uid == os.geteuid(), "私有数据目录所有者无效", 500)
            os.chmod(path, 0o700)
        config.workspace_dir.mkdir(mode=0o751, parents=True, exist_ok=True)
        require(not config.workspace_dir.is_symlink() and config.workspace_dir.stat().st_uid == os.geteuid(),
                "隔离工作区所有者无效", 500)
        os.chmod(config.workspace_dir, 0o751)
        require((config.data_dir / "recovery").stat().st_dev == config.image_path.parent.stat().st_dev,
                "私有恢复暂存区与镜像必须位于同一文件系统", 500)
        verify_atomic_publish(config.data_dir / "recovery", config.image_path.parent)
        self.snapshots = read_json(self.catalog_path, os.geteuid()) if self.catalog_path.exists() else []
        require(isinstance(self.snapshots, list) and len(self.snapshots) <= SNAPSHOT_LIMIT,
                "快照目录记录无效", 500)
        for snapshot in self.snapshots:
            require(isinstance(snapshot, dict) and isinstance(snapshot.get("id"), str) and ID.fullmatch(snapshot["id"]),
                    "快照标识无效", 500)
        # A deletion commits with catalog.json. Reconcile staged files if
        # the helper exited between rename, catalog replacement and unlink.
        for staged in (config.data_dir / "backups").glob("*.deleting"):
            if ID.fullmatch(staged.stem):
                self._finish_delete(staged, self.snapshots)
        unfinished = []
        for path in sorted((config.data_dir / "operations").glob("*.json")):
            require(ID.fullmatch(path.stem), "实验记录标识无效", 500)
            record = read_json(path, os.geteuid())
            if record["status"] in ("queued", "running"):
                unfinished.append(record)
            self.operations[record["id"]] = record
        if self.marker.exists():
            marker = read_json(self.marker, os.geteuid())
            self._rollback(marker["rollback_backup_id"], marker["owner_uid"], marker["owner_gid"], marker["operation_id"])
            self.marker.unlink()
            sync_directory(self.marker.parent)
        for record in unfinished:
            message = "控制服务重启，实验未确认完成"
            try:
                if record["action"] == "benchmark":
                    self.runtime.cleanup_benchmark(record["id"])
                elif record["action"] in ("backup", "restore") and record.get("service_was_running"):
                    self.runtime.start()
                    self.runtime.wait_healthy()
            except Exception:
                message = "控制服务重启；固定服务未恢复健康，请检查系统服务日志"
            record.update(status="failed", phase="interrupted", message=message,
                          error=message, finished_at=now())
            record.setdefault("log", []).append({"time": now(), "message": message})
            record["log"] = record["log"][-MAX_LOG:]
            self._persist(record)
        self._prune()

    def _image_info(self):
        info = regular(self.cfg.image_path, {0, self.runtime.account.pw_uid})
        journal = Path(str(self.cfg.image_path) + JOURNAL)
        if journal.exists() or journal.is_symlink():
            regular(journal, {0, self.runtime.account.pw_uid})
        return info

    def _space(self, requests):
        totals = {}
        for path, needed in requests:
            device = path.stat().st_dev
            old = totals.get(device, (path, 0))
            totals[device] = (path, old[1] + needed)
        for path, needed in totals.values():
            require(shutil.disk_usage(path).free >= needed + 16 * 1024 * 1024,
                    "可用磁盘不足，无法保留完整备份和回退空间", 409)

    def _snapshot_path(self, snapshot_id):
        require(isinstance(snapshot_id, str) and ID.fullmatch(snapshot_id), "备份标识无效")
        return self.cfg.data_dir / "backups" / (snapshot_id + ".img")

    def _snapshot(self, snapshot_id):
        path = self._snapshot_path(snapshot_id)
        record = next((item for item in self.snapshots if item["id"] == snapshot_id), None)
        require(record is not None, "找不到该备份", 404)
        regular(path, {os.geteuid()})
        require(file_hash(path) == record["sha256"], "备份完整性校验失败", 409)
        return record, path

    def snapshot_preview(self, snapshot_id):
        path = self._snapshot_path(snapshot_id)
        # Serialize decodes without holding the controller lock during I/O.
        with self.preview_lock:
            with self.lock:
                record = next((item for item in self.snapshots if item["id"] == snapshot_id), None)
                require(record is not None, "找不到该备份", 404)
            info = regular(path, {os.geteuid()})
            key = (info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns, record["sha256"])
            cached = self.previews.get(snapshot_id)
            if cached and cached[0] == key:
                return cached[1]
            with self.lock:
                require(self.active is None, "实验进行中，请稍后重新读取快照", 409)
            self._snapshot(snapshot_id)
            require(not Path(str(path) + JOURNAL).exists(), "备份包含未回放的日志", 409)
            preview = self.runtime.inspect_backup(path)
            self.previews[snapshot_id] = (key, preview)
            return preview

    def _finish_delete(self, staged, catalog):
        regular(staged, {os.geteuid()})
        if any(s["id"] == staged.stem for s in catalog):
            target = self._snapshot_path(staged.stem)
            require(not target.exists() and not target.is_symlink(), "备份目录存在冲突", 409)
            os.replace(staged, target)
        else:
            staged.unlink()
        sync_directory(staged.parent)

    def _delete_backup(self, operation, body):
        snapshot_id = body["backup_id"]
        path = self._snapshot_path(snapshot_id)
        staged = path.with_suffix(".deleting")
        self._phase(operation, "deleting", "正在删除指定备份")
        with self.preview_lock, self.lock:
            require(not self.marker.exists(), "有待完成的恢复，暂不能删除备份", 409)
            regular(path, {os.geteuid()})
            require(not staged.exists() and not staged.is_symlink(), "该备份正在删除", 409)
            remaining = [s for s in self.snapshots if s["id"] != snapshot_id]
            require(len(remaining) == len(self.snapshots) - 1, "备份编号不唯一或已失效", 409)
            os.replace(path, staged)
            try:
                sync_directory(path.parent)
                write_json(self.catalog_path, remaining)
            except Exception:
                # The atomic catalog replacement may have succeeded before
                # the final directory sync failed. Follow the on-disk state.
                self.snapshots = read_json(self.catalog_path, os.geteuid())
                self._finish_delete(staged, self.snapshots)
                raise
            self.snapshots = remaining
            self.previews.pop(snapshot_id, None)
            self._finish_delete(staged, remaining)
        return {"backup_id": snapshot_id}

    def _new_snapshot(self, label, name=""):
        require(len(self.snapshots) < SNAPSHOT_LIMIT, "已达到 8 份快照上限", 409)
        self._image_info()
        snapshot_id = uuid.uuid4().hex
        target = self._snapshot_path(snapshot_id)
        try:
            self.runtime.copy_image(self.cfg.image_path, target, "backup")
            digest = file_hash(target)
            require(file_hash(self.cfg.image_path) == digest, "备份镜像哈希不一致", 500)
            record = {"id": snapshot_id, "created_at": now(), "bytes": target.stat().st_size,
                      "sha256": digest, "label": label}
            if name:
                record["name"] = name
            with self.lock:
                self.snapshots.append(record)
                try:
                    write_json(self.catalog_path, self.snapshots)
                except Exception:
                    self.snapshots.pop()
                    raise
            return record
        except Exception:
            if target.exists():
                target.unlink()
            raise

    def _persist(self, operation):
        write_json(self.cfg.data_dir / "operations" / (operation["id"] + ".json"), operation)

    def _phase(self, operation, phase, message):
        with self.lock:
            operation.update(phase=phase, message=message)
            operation["log"].append({"time": now(), "phase": phase, "message": message[:240]})
            operation["log"] = operation["log"][-MAX_LOG:]
            self._persist(operation)

    def _prune(self):
        ordered = sorted(self.operations.values(), key=lambda item: item["created_at"], reverse=True)
        for record in ordered[MAX_OPERATIONS:]:
            if record["id"] != self.active:
                (self.cfg.data_dir / "operations" / (record["id"] + ".json")).unlink(missing_ok=True)
                (self.cfg.data_dir / "results" / (record["id"] + ".json")).unlink(missing_ok=True)
                self.operations.pop(record["id"], None)

    def mint(self, body):
        require(set(body) <= {"username", "summary"}, "会话字段无效")
        require(isinstance(body.get("username"), str) and 0 < len(body["username"]) <= 64,
                "会话用户名无效")
        require(isinstance(body.get("summary", {}), dict), "会话摘要无效")
        with self.lock:
            self._expire()
            require(len(self.sessions) < SESSION_LIMIT, "控制会话已达上限，请稍后重试", 503)
            token = secrets.token_urlsafe(32)
            expires = now() + SESSION_TTL_MS
            self.sessions[token] = {"expires_at": expires, "username": body["username"], "summary": body.get("summary", {})}
            return {"token": token, "expires_at": expires, "capabilities": dict(CAPABILITIES)}

    def _expire(self):
        self.sessions = {token: session for token, session in self.sessions.items() if session["expires_at"] > now()}

    def authorize(self, authorization):
        require(isinstance(authorization, str) and authorization.startswith("Bearer "), "请重新登录管理员账号", 401)
        token = authorization[7:]
        with self.lock:
            self._expire()
            require(token in self.sessions, "控制会话已过期，请重新登录", 401)
        return token

    def _expire_shortcuts(self, timestamp):
        active = {}
        for token, session in self.shortcut_sessions.items():
            scopes = {name: expiry for name, expiry in session["scopes"].items() if expiry > timestamp}
            if scopes:
                active[token] = {"scopes": scopes}
        self.shortcut_sessions = active

    @staticmethod
    def _shortcut_body(body, fields):
        require(isinstance(body, dict) and set(body) <= fields, "快捷登录参数包含未知字段")

    @staticmethod
    def _shortcut_token(token):
        require(isinstance(token, str) and 0 < len(token) <= 256,
                "快捷登录验证已失效，请先使用密码登录", 401)
        return token

    @staticmethod
    def _shortcut_view(scopes):
        return {"accounts": [name for name in SHORTCUT_ACCOUNTS if name in scopes],
                "expires_at": max(scopes.values())}

    def shortcut_issue(self, body):
        """Trusted main process calls this only after an actual password login.

        Fresh admin proof refreshes all three scopes. A normal account refreshes
        only itself; other valid scopes keep their original independent expiry.
        Resolve/quick-switch never calls issue, so possession cannot renew a hub.
        """
        self._shortcut_body(body, {"username", "expires_at", "token"})
        username, expiry = body.get("username"), body.get("expires_at")
        require(isinstance(username, str) and username in SHORTCUT_ACCOUNTS, "快捷账号无效")
        require(type(expiry) is int, "原登录到期时间无效")
        old_token = body.get("token")
        require(old_token is None or isinstance(old_token, str) and 0 < len(old_token) <= 256,
                "旧快捷登录令牌无效")
        timestamp = now()
        require(expiry > timestamp, "原密码登录已过期，请重新验证", 401)
        granted_expiry = min(expiry, timestamp + SHORTCUT_TTL_MS)
        with self.lock:
            self._expire_shortcuts(timestamp)
            old = self.shortcut_sessions.get(old_token)
            require(len(self.shortcut_sessions) - int(old is not None) < SHORTCUT_LIMIT,
                    "快捷登录会话已达上限，请稍后重试", 503)
            scopes = dict(old["scopes"]) if old else {}
            granted = SHORTCUT_ACCOUNTS if username == "admin" else (username,)
            for account in granted:
                scopes[account] = granted_expiry
            token = secrets.token_urlsafe(32)
            while token in self.shortcut_sessions or token in self.sessions:
                token = secrets.token_urlsafe(32)
            self.shortcut_sessions[token] = {"scopes": scopes}
            if old is not None:
                self.shortcut_sessions.pop(old_token, None)
            return {"token": token, **self._shortcut_view(scopes)}

    def shortcut_resolve(self, body):
        self._shortcut_body(body, {"token", "username"})
        token = self._shortcut_token(body.get("token"))
        username = body.get("username")
        require("username" not in body or isinstance(username, str) and username in SHORTCUT_ACCOUNTS,
                "快捷账号无效")
        with self.lock:
            self._expire_shortcuts(now())
            session = self.shortcut_sessions.get(token)
            require(session is not None, "快捷登录验证已失效，请先使用密码登录", 401)
            scopes = session["scopes"]
            if username is None:
                return self._shortcut_view(scopes)
            require(username in scopes, "该账号尚未验证或已过期，请先使用密码登录", 401)
            return {"username": username, "role": "admin" if username == "admin" else "user",
                    "expires_at": scopes[username]}

    def shortcut_revoke(self, body):
        self._shortcut_body(body, {"token"})
        token = self._shortcut_token(body.get("token"))
        with self.lock:
            self._expire_shortcuts(now())
            self.shortcut_sessions.pop(token, None)
        return {"revoked": True}

    def _watch_token(self, expires):
        tag = hmac.new(self.watch_key, expires.encode("ascii"), "sha256").hexdigest()
        return expires + "_" + tag

    def watch(self, body):
        # Read-only grants survive a main-process restart, never an independent
        # helper restart. They have no entry in the privileged session table.
        require(body == {}, "通知请求不接受参数")
        expires = now() + 30 * 60 * 1000
        return {"token": self._watch_token(str(expires)), "expires_at": expires}

    def notice(self, authorization):
        match = re.fullmatch(r"Bearer ([0-9]{13})_[0-9a-f]{64}", authorization or "")
        require(match and int(match[1]) > now() and
                hmac.compare_digest(authorization[7:], self._watch_token(match[1])), "通知凭证已过期", 401)
        with self.lock:
            latest = max((op for op in self.operations.values() if op["action"] in
                          ("backup", "restore", "crash")), key=lambda op: op["created_at"], default=None)
            if not latest or (latest.get("finished_at") and now() - latest["finished_at"] > 60000):
                return {"notice": None}
            # Never include admin logs, errors, account data, PID or backup IDs.
            return {"notice": {k: latest.get(k) for k in
                               ("action", "status", "phase", "created_at", "finished_at")}}

    def state(self, compact=False):
        service = self.runtime.service_state()
        with self.lock:
            recent = sorted(self.operations.values(), key=lambda op: op["created_at"], reverse=True)[:12]
            latest = next((op["id"] for op in recent
                           if op["action"] == "benchmark" and op["status"] == "succeeded"), None)
            newest_benchmark = next((op["id"] for op in recent if op["action"] == "benchmark"), None)

            def state_operation(operation, active=False):
                if operation is None:
                    return None
                if operation["action"] != "benchmark" or (not compact and operation["id"] in (self.active, latest, newest_benchmark)):
                    return copy.deepcopy(operation)
                # Filter before deepcopy: old traces can be ~200 KiB each.
                summary_operation = {key: value for key, value in operation.items() if key not in ("progress", "result")}
                if compact:
                    summary_operation["details_available"] = True
                    if active and operation["status"] in ("queued", "running") and "progress" in operation:
                        summary_operation["progress"] = operation["progress"]
                if isinstance(operation.get("result"), dict):
                    result = operation["result"]
                    summary_operation["result"] = {key: value for key, value in result.items() if key != "scheduling"}
                    if isinstance(result.get("scheduling"), dict):
                        scheduling = result["scheduling"]
                        summary = {key: value for key, value in scheduling.items() if key != "trials"}
                        summary["trials"] = {policy: [{key: value for key, value in row.items()
                                                        if key != "visualization"} for row in rows]
                                             for policy, rows in scheduling.get("trials", {}).items()}
                        summary_operation["result"]["scheduling"] = summary
                return copy.deepcopy(summary_operation)

            return {"active_operation": state_operation(self.operations.get(self.active), active=True),
                    "recent_operations": [state_operation(operation) for operation in recent],
                    "snapshots": copy.deepcopy(self.snapshots), "snapshot_limit": SNAPSHOT_LIMIT,
                    "service": service, "capabilities": dict(CAPABILITIES)}

    def operation(self, operation_id):
        require(isinstance(operation_id, str) and ID.fullmatch(operation_id), "实验标识无效", 404)
        with self.lock:
            require(operation_id in self.operations, "找不到该实验", 404)
            return copy.deepcopy(self.operations[operation_id])

    def submit(self, body):
        require(isinstance(body, dict) and set(body) <= {"action", "repeats", "policies", "backup_id", "confirm", "name"},
                "实验参数包含未知字段")
        action = body.get("action")
        require(isinstance(action, str) and action in CAPABILITIES, "实验类型无效")
        if "name" in body:
            name = body["name"]
            require(action == "backup" and isinstance(name, str) and len(name) <= 32
                    and (not name or name.isprintable()), "快照名称最多 32 个可打印字符")
        if action == "benchmark":
            require(type(body.get("repeats", 1)) is int and 1 <= body.get("repeats", 1) <= 3,
                    "实验轮次必须为 1 到 3")
            require(not ({"backup_id", "confirm"} & set(body)), "调度实验参数无效")
            validate_policies(body.get("policies", list(DEFAULT_POLICIES)))
        elif action in ("restore", "delete_backup"):
            require(set(body) == {"action", "backup_id", "confirm"}, "备份操作参数无效")
            backup_id = body.get("backup_id")
            require(isinstance(backup_id, str) and ID.fullmatch(backup_id), "备份标识无效")
            prefix = "RESTORE " if action == "restore" else "DELETE "
            require(body["confirm"] == prefix + backup_id, "备份操作确认文本不匹配")
        else:
            require(set(body) <= {"action", "name"}, "该实验不接受额外参数")
        with self.lock:
            require(self.active is None, "已有实验执行中，请等待完成", 409)
            if action in ("backup", "restore"):
                require(len(self.snapshots) < SNAPSHOT_LIMIT, "已达到 8 份快照上限，无法保留新的回退点", 409)
            if action in ("restore", "delete_backup"):
                require(any(item["id"] == body["backup_id"] for item in self.snapshots), "找不到该备份", 404)
            if action == "delete_backup":
                require(not self.marker.exists(), "有待完成的恢复，暂不能删除备份", 409)
            operation = {"id": uuid.uuid4().hex, "action": action, "status": "queued", "phase": "queued",
                         "message": "实验已排队", "created_at": now(), "finished_at": None,
                         "log": [{"time": now(), "message": "实验已排队"}]}
            self.operations[operation["id"]] = operation
            self.active = operation["id"]
            thread = None
            try:
                self._persist(operation)
                self.threads = [old for old in self.threads if old.is_alive()]
                thread = threading.Thread(target=self._run, args=(operation, dict(body)), daemon=True)
                self.threads.append(thread)
                thread.start()
            except Exception as error:
                self.active = None
                self.operations.pop(operation["id"], None)
                if thread in self.threads:
                    self.threads.remove(thread)
                try:
                    (self.cfg.data_dir / "operations" / (operation["id"] + ".json")).unlink(missing_ok=True)
                except OSError:
                    pass
                raise ControlError(500, "实验无法安全保存或启动，请稍后重试") from error
            return copy.deepcopy(operation)

    def _run(self, operation, body):
        with self.lock:
            operation["status"] = "running"
        try:
            result = getattr(self, "_" + body["action"])(operation, body)
            with self.lock:
                operation.update(status="succeeded", phase="complete", message="实验完成", result=result)
        except ControlError as error:
            with self.lock:
                operation.update(status="failed", phase="failed", message=error.message, error=error.message)
        except Exception:
            with self.lock:
                operation.update(status="failed", phase="failed", message="实验执行失败，请检查控制服务日志",
                                 error="实验执行失败，请检查控制服务日志")
        finally:
            with self.lock:
                operation["finished_at"] = now()
                operation["log"].append({"time": now(), "message": operation["message"][:240]})
                operation["log"] = operation["log"][-MAX_LOG:]
                try:
                    self._persist(operation)
                    self._prune()
                finally:
                    self.active = None

    def _benchmark(self, operation, body):
        self._phase(operation, "benchmark", "在资源受限的独立服务中运行调度对比")
        repeats = body.get("repeats", 1)
        policies = body.get("policies", list(DEFAULT_POLICIES))

        def update_progress(raw):
            try:
                progress = validate_progress(raw, repeats, policies)
                with self.lock:
                    previous = operation.get("progress", {})
                    if progress["updated_at"] < previous.get("updated_at", 0) or progress == previous:
                        return
                    candidate = {**operation, "progress": progress}
                    self._persist(candidate)
                    operation["progress"] = progress
            except (OSError, ValueError, TypeError, ControlError):
                # Keep operation status and its last valid progress intact.
                return

        measured = self.runtime.benchmark(operation["id"], repeats, policies=policies, on_progress=update_progress)
        write_json(self.cfg.data_dir / "results" / (operation["id"] + ".json"), measured)
        return {"run_id": operation["id"], "recorded_at": now(), "scheduling": measured}

    def _crash(self, operation, _body):
        before = self.runtime.service_state()
        require(before["active"] and before["pid"] > 1, "主服务当前未运行，无法注入故障", 409)
        old_workers = self.runtime.worker_pids(before["pid"])
        self._phase(operation, "crash", "终止固定服务主进程，等待自动重启")
        with self.lock:
            operation["before_pid"] = before["pid"]
        self.runtime.crash(before["pid"])
        self._phase(operation, "restarting", "已发送强杀信号，等待新进程通过健康检查")
        after = self.runtime.wait_healthy(previous_pid=before["pid"])
        self._phase(operation, "recovered", "主服务已以新 PID 恢复健康，业务页面需重新登录")
        return {"before_pid": before["pid"], "after_pid": after["pid"], "verified": True,
                "before_workers": old_workers, "after_workers": self.runtime.worker_pids(after["pid"])}

    def _backup(self, operation, body):
        info = self._image_info()
        self._space([(self.cfg.data_dir / "backups", info.st_size)])
        running = self.runtime.service_state()["active"]
        with self.lock:
            operation["service_was_running"] = running
            self._persist(operation)
        try:
            self._phase(operation, "stopping", "正常停止固定服务，取得镜像独占锁")
            self.runtime.stop()
            self._phase(operation, "backup", "回放镜像日志并创建一致的整盘备份")
            record = self._new_snapshot("手动备份", body.get("name", "").strip())
            return {"backup_id": record["id"], "sha256": record["sha256"], "bytes": record["bytes"],
                    "verified": True, "service_restarted": running}
        finally:
            if running:
                self._phase(operation, "starting", "重新启动此前运行的固定服务")
                self.runtime.start()
                self.runtime.wait_healthy()

    def _rollback(self, snapshot_id, owner_uid, owner_gid, operation_id):
        require(ID.fullmatch(operation_id), "恢复事务标识无效", 500)
        _record, source = self._snapshot(snapshot_id)
        self.runtime.stop()
        self._image_info()
        target = self.cfg.data_dir / "recovery" / (operation_id + ".rollback.img")
        target.unlink(missing_ok=True)
        Path(str(target) + JOURNAL).unlink(missing_ok=True)
        self.runtime.copy_image(source, target, "restore")
        os.chown(target, owner_uid, owner_gid)
        os.chmod(target, 0o600)
        # Never attach a journal belonging to the replaced inode to the rollback
        # image. Preserve such a journal for diagnosis instead of deleting it.
        journal = Path(str(self.cfg.image_path) + JOURNAL)
        if journal.exists() or journal.is_symlink():
            regular(journal, {0, self.runtime.account.pw_uid})
            os.replace(journal, self.cfg.data_dir / "recovery" / (operation_id + JOURNAL))
            sync_directory(self.cfg.data_dir / "recovery")
        os.replace(target, self.cfg.image_path)
        sync_directory(self.cfg.image_path.parent)
        self.runtime.start()
        self.runtime.wait_healthy()

    def _restore(self, operation, body):
        # Wait for any in-flight preview to release its shared resource before
        # stopping the live service. New reads are blocked by self.active.
        with self.preview_lock:
            selected, source = self._snapshot(body["backup_id"])
        info = self._image_info()
        self._space([(self.cfg.data_dir / "backups", info.st_size),
                     (self.cfg.image_path.parent, selected["bytes"] + info.st_size)])
        running = self.runtime.service_state()["active"]
        with self.lock:
            operation["service_was_running"] = running
            self._persist(operation)
        rollback = None
        target = self.cfg.data_dir / "recovery" / (operation["id"] + ".restore.img")
        try:
            self._phase(operation, "stopping", "停止固定服务，先为当前状态创建回退快照")
            self.runtime.stop()
            rollback = self._new_snapshot("恢复前自动备份")
            self._phase(operation, "restore", "校验所选备份并准备新的恢复镜像")
            self.runtime.copy_image(source, target, "restore")
            require(file_hash(target) == selected["sha256"], "新恢复镜像哈希不一致", 500)
            os.chown(target, info.st_uid, info.st_gid)
            os.chmod(target, 0o600)
            self._image_info()
            require(not Path(str(self.cfg.image_path) + JOURNAL).exists(), "当前镜像日志尚未回放", 500)
            write_json(self.marker, {"operation_id": operation["id"], "rollback_backup_id": rollback["id"],
                                     "owner_uid": info.st_uid, "owner_gid": info.st_gid})
            os.replace(target, self.cfg.image_path)
            sync_directory(self.cfg.image_path.parent)
            self._phase(operation, "starting", "恢复镜像已原子切换，重新启动同一服务")
            self.runtime.start()
            self.runtime.wait_healthy()
            self.marker.unlink()
            sync_directory(self.marker.parent)
            return {"backup_id": selected["id"], "rollback_backup_id": rollback["id"],
                    "sha256": selected["sha256"], "verified": True, "service_restarted": True}
        except Exception:
            if rollback:
                self._phase(operation, "rollback", "恢复未完成，自动还原恢复前快照并启动服务")
                self._rollback(rollback["id"], info.st_uid, info.st_gid, operation["id"])
                operation["result"] = {"rollback_backup_id": rollback["id"], "rolled_back": True}
                self.marker.unlink(missing_ok=True)
                sync_directory(self.marker.parent)
            elif running:
                self.runtime.start()
                self.runtime.wait_healthy()
            raise
        finally:
            target.unlink(missing_ok=True)


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "TileFlowControl/1"

    def setup(self):
        super().setup()
        self.connection.settimeout(20)

    def log_message(self, *_args):
        # Never log bearer headers, request bodies, query strings or credentials.
        pass

    def _peer_uid(self):
        peer = self.connection.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, struct.calcsize("3i"))
        return struct.unpack("3i", peer)[1]

    def _body(self):
        require(not self.headers.get("Transfer-Encoding"), "控制请求不接受分块编码")
        value = self.headers.get("Content-Length", "0")
        require(value.isdigit(), "请求长度无效")
        size = int(value)
        require(size <= MAX_BODY, "控制请求不能超过 64 KiB", 413)
        raw = self.rfile.read(size)
        require(len(raw) == size, "请求数据不完整")
        try:
            result = json.loads(raw or b"{}")
        except (ValueError, UnicodeError) as error:
            raise ControlError(400, "请求 JSON 无效") from error
        require(isinstance(result, dict), "请求 JSON 必须是对象")
        return result

    def _reply(self, status, value):
        raw = json.dumps(value, ensure_ascii=False, allow_nan=False).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(raw)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("Connection", "close")
        self.end_headers()
        self.wfile.write(raw)
        self.close_connection = True

    def _request(self):
        controller = self.server.controller
        require("?" not in self.path and "#" not in self.path, "控制路径不接受查询参数", 404)
        require(not self.headers.get("Transfer-Encoding"), "控制请求不接受分块编码")
        value = self.headers.get("Content-Length", "0")
        require(value.isdigit() and int(value) <= MAX_BODY, "控制请求不能超过 64 KiB", 413)
        internal = {"/internal/session": controller.mint,
                    "/internal/watch": controller.watch,
                    "/internal/shortcuts/issue": controller.shortcut_issue,
                    "/internal/shortcuts/resolve": controller.shortcut_resolve,
                    "/internal/shortcuts/revoke": controller.shortcut_revoke}
        if self.path in internal and self.command == "POST":
            require(self._peer_uid() == controller.cfg.allowed_session_uid, "内部会话调用方无权访问", 403)
            return 200, internal[self.path](self._body())
        if self.command == "GET" and self.path == "/api/control/notice":
            return 200, controller.notice(self.headers.get("Authorization"))
        token = controller.authorize(self.headers.get("Authorization"))
        if self.command == "GET" and self.path == "/api/control/state":
            if self.headers.get("X-TileFlow-Control-Summary") == "1":
                return 200, controller.state(compact=True)
            return 200, controller.state()
        if self.command == "GET" and self.path.startswith("/api/control/snapshots/"):
            return 200, controller.snapshot_preview(self.path[len("/api/control/snapshots/"):])
        if self.command == "GET" and self.path.startswith("/api/control/operations/"):
            return 200, {"operation": controller.operation(self.path.rsplit("/", 1)[-1])}
        if self.command == "POST" and self.path == "/api/control/operations":
            return 202, {"operation": controller.submit(self._body())}
        if self.command == "POST" and self.path == "/api/control/session/revoke":
            self._body()
            with controller.lock:
                controller.sessions.pop(token, None)
            return 200, {"revoked": True}
        raise ControlError(404, "找不到该控制接口")

    def _handle(self):
        try:
            status, value = self._request()
        except ControlError as error:
            status, value = error.status, {"error": error.message}
        except Exception:
            status, value = 500, {"error": "控制服务未能完成请求"}
        try:
            self._reply(status, value)
        except (OSError, ValueError):
            self.close_connection = True

    do_GET = _handle
    do_POST = _handle


class Server(ThreadingUnixStreamServer):
    daemon_threads = True

    def __init__(self, path, controller, max_connections=16):
        self.controller = controller
        self.connection_slots = threading.BoundedSemaphore(max_connections)
        super().__init__(str(path), Handler)

    def process_request(self, request, client_address):
        if not self.connection_slots.acquire(blocking=False):
            raw = json.dumps({"error": "控制连接已满，请稍后重试"}, ensure_ascii=False).encode()
            response = (b"HTTP/1.1 503 Service Unavailable\r\nContent-Type: application/json; charset=utf-8\r\n"
                        b"Connection: close\r\nContent-Length: " + str(len(raw)).encode() + b"\r\n\r\n" + raw)
            try:
                request.settimeout(0.1)
                request.sendall(response)
            except OSError:
                pass
            finally:
                self.shutdown_request(request)
            return
        try:
            super().process_request(request, client_address)
        except Exception:
            self.connection_slots.release()
            raise

    def process_request_thread(self, request, client_address):
        try:
            super().process_request_thread(request, client_address)
        finally:
            self.connection_slots.release()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", required=True, type=Path)
    args = parser.parse_args()
    require(os.geteuid() == 0, "控制服务必须由 root 启动", 500)
    config = Config.load(args.config)
    config.data_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
    require(not config.data_dir.is_symlink() and config.data_dir.stat().st_uid == 0,
            "私有数据目录不安全", 500)
    lock_fd = os.open(config.data_dir / "control.lock", os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
    try:
        fcntl.flock(lock_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError as error:
        raise ControlError(409, "已有控制服务持有该数据目录") from error
    controller = Controller(config)
    parent = config.socket_path.parent
    require(parent not in (Path("/"), Path("/run"), Path("/tmp")), "控制 socket 需要独立目录", 500)
    parent.mkdir(mode=0o750, parents=True, exist_ok=True)
    require(not parent.is_symlink() and parent.stat().st_uid == 0, "控制 socket 目录不安全", 500)
    gid = grp.getgrnam(config.socket_group).gr_gid
    os.chown(parent, 0, gid)
    os.chmod(parent, 0o750)
    if config.socket_path.exists() or config.socket_path.is_symlink():
        require(stat.S_ISSOCK(config.socket_path.lstat().st_mode), "控制 socket 路径已被占用", 500)
        config.socket_path.unlink()
    with Server(config.socket_path, controller) as server:
        os.chown(config.socket_path, 0, gid)
        os.chmod(config.socket_path, 0o660)
        try:
            server.serve_forever(poll_interval=0.2)
        finally:
            config.socket_path.unlink(missing_ok=True)
            os.close(lock_fd)


if __name__ == "__main__":
    main()
