#!/usr/bin/env python3
"""Host-side online updater for qq805141715/qq-farm-bot-404.

The panel only reads/writes status/request files in its data directory; this
script is installed on the host (systemd timer + path trigger) and performs the
actual GitHub check, source update, build and restart. It never executes code
from the downloaded changes as part of updating.
"""
import base64
import concurrent.futures
import copy
import fcntl
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request

REPO_DIR = os.environ.get("UPDATE_REPO_DIR", "/opt/qq-farm-bot")
MARKER = os.environ.get("UPDATE_MARKER", os.path.join(REPO_DIR, ".deployed-commit"))
REPO = os.environ.get("UPDATE_REPO", "qq805141715/qq-farm-bot-404")
BRANCH = os.environ.get("UPDATE_BRANCH", "custom")
MODE = os.environ.get("UPDATE_MODE", "native").strip().lower()  # native | docker
SERVICE_NAME = os.environ.get("UPDATE_SERVICE", "qq-farm-bot")
COMPOSE_FILE = os.environ.get("UPDATE_COMPOSE_FILE", os.path.join(REPO_DIR, "docker-compose.yml"))
HEALTH_URL = os.environ.get("UPDATE_HEALTH_URL", "http://127.0.0.1:3007/api/ping")
AUTO_APPLY = os.environ.get("AUTO_APPLY", "0").strip().lower() in ("1", "true", "yes", "on")
GITHUB_TOKEN = os.environ.get("GITHUB_TOKEN", "").strip()
LOCK_FILE = os.environ.get("UPDATE_LOCK", "/run/qq-farm-online-update.lock")
API = "https://api.github.com"
CDN_HOSTS = [
    "https://cdn.jsdelivr.net/gh",
    "https://gcore.jsdelivr.net/gh",
    "https://fastly.jsdelivr.net/gh",
]
ENV = os.environ.copy()
ENV["PATH"] = "/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"


def log(*args):
    print(time.strftime("%Y-%m-%d %H:%M:%S"), *args, flush=True)


def resolve_data_dir():
    explicit = os.environ.get("UPDATE_DATA_DIR", "").strip()
    if explicit:
        return explicit
    if MODE == "docker":
        try:
            out = subprocess.check_output(
                ["docker", "volume", "inspect", "qq-farm-data", "--format", "{{.Mountpoint}}"],
                stderr=subprocess.DEVNULL, timeout=10,
            )
            mount = out.decode("utf-8", "replace").strip()
            if mount and os.path.isdir(mount):
                return mount
        except Exception:
            pass
        return "/var/lib/docker/volumes/qq-farm-data/_data"
    return os.path.join(REPO_DIR, "core", "data")


DATA_DIR = resolve_data_dir()
STATUS_FILE = os.path.join(DATA_DIR, "update-status.json")
REQUEST_FILE = os.path.join(DATA_DIR, "update-request.json")
CHECK_FILE = os.path.join(DATA_DIR, "update-check-request")


def ensure_data_dir():
    os.makedirs(DATA_DIR, exist_ok=True)


def read_json(path, default=None):
    try:
        with open(path, encoding="utf-8") as fh:
            return json.load(fh)
    except Exception:
        return default


def write_status(**fields):
    ensure_data_dir()
    current = read_json(STATUS_FILE, {}) or {}
    for key, value in fields.items():
        if value is not None:
            current[key] = value
    current["updatedAt"] = int(time.time() * 1000)
    tmp = STATUS_FILE + ".tmp"
    with open(tmp, "w", encoding="utf-8") as fh:
        json.dump(current, fh, ensure_ascii=False, indent=2)
    os.replace(tmp, STATUS_FILE)
    return current


def api_headers():
    headers = {
        "User-Agent": "qq-farm-online-update",
        "Accept": "application/vnd.github+json",
    }
    if GITHUB_TOKEN:
        headers["Authorization"] = f"Bearer {GITHUB_TOKEN}"
    return headers


def api_get(path):
    last_error = None
    for _ in range(3):
        try:
            req = urllib.request.Request(f"{API}{path}", headers=api_headers())
            with urllib.request.urlopen(req, timeout=45) as resp:
                return json.loads(resp.read().decode("utf-8"))
        except urllib.error.HTTPError as exc:
            body = exc.read(300).decode("utf-8", "replace")
            last_error = RuntimeError(f"GitHub API {exc.code}: {body}")
            # 4xx (other than secondary rate limit) will not become better by retrying immediately.
            if 400 <= exc.code < 500 and exc.code not in (403, 429):
                break
        except Exception as exc:
            last_error = exc
        time.sleep(2)
    raise last_error


def http_get(url, timeout=30):
    req = urllib.request.Request(url, headers={"User-Agent": "qq-farm-online-update"})
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return resp.read()


def run(args, cwd=REPO_DIR, check=True):
    log("+", " ".join(args))
    return subprocess.run(args, cwd=cwd, env=ENV, check=check)


def current_commit():
    try:
        with open(MARKER, encoding="utf-8") as fh:
            value = fh.read().strip()
            if value:
                return value
    except Exception:
        pass
    if os.path.isdir(os.path.join(REPO_DIR, ".git")):
        try:
            return subprocess.check_output(
                ["git", "rev-parse", "HEAD"], cwd=REPO_DIR, env=ENV,
                stderr=subprocess.DEVNULL, text=True, timeout=15,
            ).strip()
        except Exception:
            pass
    return ""


def write_marker(sha):
    tmp = MARKER + ".tmp"
    with open(tmp, "w", encoding="utf-8") as fh:
        fh.write(sha + "\n")
    os.replace(tmp, MARKER)


def health_ok(attempts=45, delay=2):
    for _ in range(attempts):
        try:
            with urllib.request.urlopen(HEALTH_URL, timeout=4) as resp:
                if resp.status == 200:
                    return True
        except Exception:
            pass
        time.sleep(delay)
    return False


def commit_titles(commits):
    result = []
    for item in commits or []:
        message = ((item.get("commit") or {}).get("message") or "").strip()
        if message:
            result.append(message.splitlines()[0][:160])
    return result[-12:]


def check_remote():
    ref = api_get(f"/repos/{REPO}/git/ref/heads/{BRANCH}")
    new_sha = ref["object"]["sha"]
    old_sha = current_commit()
    checked_at = int(time.time() * 1000)
    details = {"deployed": old_sha, "latest": new_sha, "hasUpdate": False, "behind": 0, "commits": [], "files": []}
    if not old_sha:
        details["message"] = "未找到当前部署版本标记，无法比较版本"
        write_status(state="failed", step="check", hasUpdate=False, behind=0, commits=[],
                     deployed=old_sha, deployedShort="未知", latest=new_sha,
                     latestShort=new_sha[:7], checkedAt=checked_at, message=details["message"])
        return details
    if old_sha == new_sha:
        details["message"] = "已是最新版本"
    else:
        try:
            compare = api_get(f"/repos/{REPO}/compare/{old_sha}...{new_sha}")
            behind = int(compare.get("ahead_by") or 0)
            commits = commit_titles(compare.get("commits"))
            status = str(compare.get("status") or "")
            if status == "behind":
                behind = 0
                details["message"] = "当前版本领先远端"
            elif behind > 0 or status in ("ahead", "diverged"):
                details["hasUpdate"] = behind > 0 or status in ("ahead", "diverged")
                details["behind"] = behind
                details["files"] = compare.get("files") or []
                details["message"] = f"发现 {behind or len(details['files'])} 个新提交"
            else:
                details["message"] = "已是最新版本"
            details["commits"] = commits
        except Exception as exc:
            # 旧版本不在远端历史（或比较接口失败）时，只要提交不同仍提示有更新。
            details["hasUpdate"] = True
            details["behind"] = 1
            details["message"] = f"远端 HEAD 与当前版本不同：{exc}"
    write_status(
        state="idle", step="done", hasUpdate=details["hasUpdate"], behind=details["behind"],
        commits=details["commits"], deployed=old_sha, deployedShort=old_sha[:7],
        latest=new_sha, latestShort=new_sha[:7], checkedAt=checked_at,
        message=details["message"],
    )
    return details


def safe_target(rel):
    target = os.path.abspath(os.path.join(REPO_DIR, rel))
    base = os.path.abspath(REPO_DIR)
    if target != base and not target.startswith(base + os.sep):
        raise RuntimeError(f"unsafe repository path: {rel}")
    return target


def backup_paths(paths):
    backup_dir = tempfile.mkdtemp(prefix="qq-farm-update-backup-")
    backups = {}
    for rel in paths:
        target = safe_target(rel)
        if os.path.isfile(target):
            dest = os.path.join(backup_dir, rel)
            os.makedirs(os.path.dirname(dest), exist_ok=True)
            shutil.copy2(target, dest)
            backups[rel] = True
        else:
            backups[rel] = False
    return backup_dir, backups


def restore_paths(backup_dir, backups):
    for rel, existed in backups.items():
        target = safe_target(rel)
        if existed:
            src = os.path.join(backup_dir, rel)
            os.makedirs(os.path.dirname(target), exist_ok=True)
            shutil.copy2(src, target)
        elif os.path.exists(target):
            os.remove(target)
    shutil.rmtree(backup_dir, ignore_errors=True)


def fetch_file(new_sha, rel, mode, blob_sha=None):
    quoted = urllib.parse.quote(rel, safe="/")
    last_error = None
    for _ in range(2):
        for host in CDN_HOSTS:
            try:
                data = http_get(f"{host}/{REPO}@{new_sha}/{quoted}")
                write_download(rel, data, mode)
                return rel, len(data)
            except Exception as exc:
                last_error = exc
                time.sleep(0.5)
    if blob_sha:
        try:
            log("cdn failed, fallback GitHub API blob", rel)
            blob = api_get(f"/repos/{REPO}/git/blobs/{blob_sha}")
            data = base64.b64decode(blob["content"])
            write_download(rel, data, mode)
            return rel, len(data)
        except Exception as exc:
            last_error = exc
    raise RuntimeError(f"download failed for {rel}: {last_error}")


def write_download(rel, data, mode):
    target = safe_target(rel)
    os.makedirs(os.path.dirname(target), exist_ok=True)
    tmp = target + ".online-update.tmp"
    with open(tmp, "wb") as fh:
        fh.write(data)
    os.chmod(tmp, mode if mode is not None else 0o644)
    os.replace(tmp, target)


def apply_source(details):
    old_sha = details["deployed"]
    new_sha = details["latest"]
    compare = api_get(f"/repos/{REPO}/compare/{old_sha}...{new_sha}")
    files = compare.get("files") or []
    if len(files) >= 300:
        raise RuntimeError("变更文件数量达到 GitHub 比较接口上限，请手动更新")
    touched = set()
    for item in files:
        touched.add(item.get("filename", ""))
        if item.get("previous_filename"):
            touched.add(item.get("previous_filename"))
    touched.discard("")
    backup_dir, backups = backup_paths(touched)
    try:
        for item in files:
            status = item.get("status", "modified")
            rel = item.get("filename", "")
            prev = item.get("previous_filename")
            if status == "removed":
                target = safe_target(rel)
                if os.path.exists(target):
                    os.remove(target)
                    log("removed", rel)
                continue
            if status == "renamed" and prev:
                prev_target = safe_target(prev)
                if os.path.exists(prev_target):
                    os.remove(prev_target)
                    log("removed", prev)
        downloads = []
        for item in files:
            status = item.get("status", "modified")
            rel = item.get("filename", "")
            if status == "removed":
                continue
            target = safe_target(rel)
            mode = os.stat(target).st_mode & 0o777 if os.path.exists(target) else None
            downloads.append((rel, mode, item.get("sha")))
        log(f"downloading {len(downloads)} files")
        with concurrent.futures.ThreadPoolExecutor(max_workers=8) as pool:
            futures = [pool.submit(fetch_file, new_sha, rel, mode, blob_sha) for rel, mode, blob_sha in downloads]
            for future in concurrent.futures.as_completed(futures):
                rel, size = future.result()
                log("updated", rel, size)
        return backup_dir, backups
    except Exception:
        restore_paths(backup_dir, backups)
        raise


def rebuild_and_restart():
    if MODE == "docker":
        run(["docker", "compose", "-f", COMPOSE_FILE, "up", "-d", "--build"], cwd=REPO_DIR)
    else:
        run(["pnpm", "install", "--frozen-lockfile"])
        run(["pnpm", "-C", "web", "build"])
        run(["pnpm", "-C", "core", "build:ts"])
        run(["systemctl", "restart", SERVICE_NAME])


def rollback_runtime(backup_dir, backups):
    try:
        restore_paths(backup_dir, backups)
    except Exception as exc:
        log("rollback source restore failed", exc)
    try:
        rebuild_and_restart()
    except Exception as exc:
        log("rollback rebuild failed", exc)


def apply_update(details):
    old_sha = details["deployed"]
    new_sha = details["latest"]
    if not old_sha:
        write_status(state="failed", step="check", hasUpdate=False, checkedAt=int(time.time() * 1000),
                     message="未找到当前部署版本标记，无法更新")
        return 1
    if not details.get("hasUpdate") or old_sha == new_sha:
        write_status(state="idle", step="done", hasUpdate=False, behind=0, checkedAt=int(time.time() * 1000), message="已是最新版本")
        return 0
    log("applying update", old_sha[:8], "->", new_sha[:8])
    write_status(state="running", step="prepare", message=f"正在准备更新到 {new_sha[:7]}", hasUpdate=True, latest=new_sha, latestShort=new_sha[:7])
    backup_dir = None
    backups = {}
    try:
        backup_dir, backups = apply_source(details)
        write_status(state="running", step="build", message="正在构建新版本")
        rebuild_and_restart()
        write_status(state="running", step="health", message="正在等待健康检查")
        if not health_ok():
            raise RuntimeError("重启后健康检查未通过")
        write_marker(new_sha)
        write_status(
            state="success", step="done", hasUpdate=False, behind=0, commits=[],
            deployed=new_sha, deployedShort=new_sha[:7], latest=new_sha,
            latestShort=new_sha[:7], checkedAt=int(time.time() * 1000),
            message=f"已更新到 {new_sha[:7]}",
        )
        shutil.rmtree(backup_dir, ignore_errors=True)
        log("update success", new_sha[:7])
        return 0
    except Exception as exc:
        msg = str(exc) or exc.__class__.__name__
        log("update failed:", msg)
        if backup_dir:
            rollback_runtime(backup_dir, backups)
        write_status(state="failed", step="error", message=f"更新失败：{msg}", hasUpdate=True,
                     latest=new_sha, latestShort=new_sha[:7], checkedAt=int(time.time() * 1000))
        return 1


def consume_request_files():
    check_requested = False
    apply_requested = False
    processing = False
    if os.path.exists(CHECK_FILE):
        try:
            os.remove(CHECK_FILE)
            check_requested = True
        except OSError:
            pass
    if os.path.exists(REQUEST_FILE):
        try:
            os.replace(REQUEST_FILE, REQUEST_FILE + ".processing")
            apply_requested = True
            processing = True
        except OSError:
            pass
    return check_requested, apply_requested, processing


def finish_processing():
    try:
        os.remove(REQUEST_FILE + ".processing")
    except OSError:
        pass


def main():
    args = set(sys.argv[1:])
    ensure_data_dir()
    lock_fh = None
    try:
        lock_fh = open(LOCK_FILE, "w")
        fcntl.flock(lock_fh, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except Exception:
        log("another updater instance is running; skip")
        return 0
    try:
        if "--check" in args:
            details = check_remote()
            return 0 if details.get("deployed") else 1
        if "--apply" in args:
            details = check_remote()
            return apply_update(details)
        check_requested, apply_requested, processing = consume_request_files()
        try:
            details = check_remote()
            # AUTO_APPLY 只对没有人工请求的定时/无人值守检查生效；
            # 手动“检查更新”必须只检查，不能绕过面板的更新确认直接升级。
            unattended = AUTO_APPLY and not check_requested and not apply_requested
            if details.get("hasUpdate") and (unattended or apply_requested or "--apply" in args):
                return apply_update(details)
            if apply_requested and not details.get("hasUpdate"):
                write_status(state="idle", step="done", hasUpdate=False, message="已是最新版本")
            return 0
        finally:
            if processing:
                finish_processing()
    except Exception as exc:
        message = str(exc) or exc.__class__.__name__
        log("update check failed:", message)
        try:
            write_status(state="failed", step="check", message=f"检查更新失败：{message}", checkedAt=int(time.time() * 1000))
        except Exception:
            pass
        if args & {"--check", "--once"} or not args:
            return 1
        return 1
    finally:
        if lock_fh:
            try:
                fcntl.flock(lock_fh, fcntl.LOCK_UN)
                lock_fh.close()
            except Exception:
                pass


if __name__ == "__main__":
    sys.exit(main())
