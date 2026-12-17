#!/usr/bin/env python3
"""发现、按需安装并调用 aria2c；代理配置始终保持脱敏。"""

import argparse
from contextlib import contextmanager
import errno
import hashlib
from http.client import IncompleteRead
import json
import os
import platform
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
import zipfile
from pathlib import Path


ARIA2_VERSION = "1.37.0"
RELEASE_BASE = f"https://github.com/aria2/aria2/releases/download/release-{ARIA2_VERSION}"
PROGRESS_MODES = {"auto", "tty", "jsonl", "off"}
RETRY_ROUNDS = 2
RETRIES_PER_ROUND = 2
RETRY_WAIT_SECONDS = 10
ROUND_WAIT_SECONDS = 25
DEFAULT_PROXY_HINTS = (
    "http://localhost:7897",
    "socks5://localhost:7897",
    "http://host.docker.internal:7897",
    "socks5://host.docker.internal:7897",
)


def system_type():
    return platform.system().lower() or "unknown"


def architecture():
    machine = platform.machine().lower()
    if machine in {"amd64", "x86_64", "x64"}:
        return "x64"
    if machine in {"arm64", "aarch64"}:
        return "arm64"
    return "unknown"


def binary_name():
    return "aria2c.exe" if system_type() == "windows" else "aria2c"


def release_filename():
    if system_type() == "windows" and architecture() == "x64":
        return f"aria2-{ARIA2_VERSION}-win-64bit-build1.zip"
    return None


def managed_install_dir():
    home = Path.home()
    system = system_type()
    if system == "windows":
        setting, fallback = "LOCALAPPDATA", home / "AppData" / "Local"
    elif system == "darwin":
        setting, fallback = None, home / "Library" / "Application Support"
    else:
        setting, fallback = "XDG_DATA_HOME", home / ".local" / "share"
    configured = Path(os.environ[setting]) if setting and os.environ.get(setting) else fallback
    root = configured if configured.is_absolute() else fallback
    return root / "aria-filedown" / "aria2" / ARIA2_VERSION / f"{system}-{architecture()}"


def configured_install_dir(explicit_dir):
    directory = explicit_dir or os.environ.get("ARIA2C")
    return Path(directory).expanduser().resolve() if directory else None


def is_executable(path):
    return path is not None and path.is_file() and os.access(path, os.X_OK)


def binary_receipt(path):
    return path.with_name(f".aria-filedown-{path.name}.sha256")


def sha256_file(path):
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(block)
    return digest.hexdigest()


def usable_binary(path, *, managed=False):
    if not is_executable(path):
        return False
    try:
        expected = binary_receipt(path).read_text(encoding="ascii").strip()
    except FileNotFoundError:
        # 用户自己安装的二进制没有包装器生成的校验记录。
        return not managed
    except (OSError, UnicodeError):
        return False
    try:
        return len(expected) == 64 and sha256_file(path) == expected
    except OSError:
        return False


def find_aria2(configured_dir, managed_dir):
    def usable(candidate):
        return usable_binary(candidate, managed=candidate.parent == managed_dir)

    env_bin = os.environ.get("ARIA2C_BIN")
    if env_bin:
        candidate = Path(env_bin).expanduser().resolve()
        if usable(candidate):
            return candidate, "ARIA2C_BIN"

    from_path = shutil.which(binary_name())
    if from_path:
        candidate = Path(from_path).expanduser().resolve()
        if usable(candidate):
            return candidate, "PATH"

    for directory, source in ((configured_dir, "安装目录"), (managed_dir, "用户级共享目录")):
        if directory:
            candidate = directory / binary_name()
            if usable(candidate):
                return candidate, source
    return None, None


def project_root(cwd=None):
    cwd = Path(cwd or Path.cwd()).resolve()
    try:
        result = subprocess.run(
            ["git", "rev-parse", "--show-toplevel"], cwd=cwd, text=True,
            capture_output=True, check=False,
        )
    except OSError:
        return cwd
    if result.returncode == 0 and result.stdout.strip():
        return Path(result.stdout.strip()).resolve()
    return cwd


def read_dotenv(path):
    """读取最小 .env 子集；不做变量展开，避免把配置意外带入日志。"""
    values = {}
    if not path.is_file():
        return values
    for raw_line in path.read_text(encoding="utf-8").splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#"):
            continue
        if line.startswith("export "):
            line = line[7:].lstrip()
        if "=" not in line:
            continue
        key, value = (part.strip() for part in line.split("=", 1))
        if key not in {"ARIA2_PROXY", "PROXY"}:
            continue
        if len(value) >= 2 and value[0] == value[-1] and value[0] in {"'", '"'}:
            value = value[1:-1]
        values[key] = value
    return values


def resolve_proxy(explicit_proxy=None, environ=None, root=None):
    """返回 (proxy, source)，source 从不含代理值。"""
    if explicit_proxy:
        return explicit_proxy, "命令行 --proxy/-p"
    environ = os.environ if environ is None else environ
    for key in ("ARIA2_PROXY", "PROXY"):
        if environ.get(key):
            return environ[key], f"进程环境 {key}"
    values = read_dotenv(Path(root or project_root()) / ".env")
    for key in ("ARIA2_PROXY", "PROXY"):
        if values.get(key):
            return values[key], f"项目 .env 的 {key}"
    return None, "未配置"


def redact_proxy(proxy):
    if not proxy:
        return ""
    parsed = urllib.parse.urlsplit(proxy)
    if parsed.username or parsed.password:
        host = parsed.hostname or ""
        if parsed.port:
            host = f"{host}:{parsed.port}"
        return f"{parsed.scheme}://***@{host}"
    return proxy


def redact_command(command):
    protected = ("--all-proxy=", "--http-proxy=", "--https-proxy=")
    return " ".join(
        f"{item.split('=', 1)[0]}={redact_proxy(item.split('=', 1)[1])}"
        if item.startswith(protected) else item
        for item in command
    )


def proxy_opener(proxy):
    if not proxy:
        return urllib.request.build_opener()
    return urllib.request.build_opener(urllib.request.ProxyHandler({"http": proxy, "https": proxy}))


def download_file(url, destination, proxy=None, sleep=time.sleep):
    """下载 bootstrap 包；只重试网络/I/O 故障。"""
    last_error = None
    for round_index in range(RETRY_ROUNDS):
        for attempt in range(RETRIES_PER_ROUND):
            try:
                with proxy_opener(proxy).open(url, timeout=30) as response, open(destination, "wb") as output:
                    shutil.copyfileobj(response, output)
                return
            except (urllib.error.URLError, OSError, IncompleteRead) as error:
                last_error = error
                is_last = round_index == RETRY_ROUNDS - 1 and attempt == RETRIES_PER_ROUND - 1
                if is_last:
                    break
                print(f"aria2 安装包下载失败，将重试（第 {round_index + 1} 轮第 {attempt + 1} 次）。", file=sys.stderr)
                sleep(ROUND_WAIT_SECONDS if attempt == RETRIES_PER_ROUND - 1 else RETRY_WAIT_SECONDS)
    raise last_error


def extract_binary(archive_path, target):
    with zipfile.ZipFile(archive_path) as archive:
        candidates = [
            entry for entry in archive.infolist()
            if not entry.is_dir() and entry.filename.replace("\\", "/").rsplit("/", 1)[-1] == target.name
        ]
        if len(candidates) != 1:
            raise ValueError(f"安装包应包含唯一的 {target.name}")
        with archive.open(candidates[0]) as source, target.open("wb") as output:
            shutil.copyfileobj(source, output)

    # ZIP 成员读完时校验 CRC；再确认产物是 Windows x64 PE，不执行下载文件。
    with target.open("rb") as stream:
        header = stream.read(64)
        if len(header) == 64 and header[:2] == b"MZ":
            stream.seek(int.from_bytes(header[60:64], "little"))
            if stream.read(6) == b"PE\x00\x00\x64\x86":
                return
    raise ValueError(f"安装包中的 {target.name} 不是 Windows x64 可执行文件")


@contextmanager
def installation_lock(install_dir):
    """由 Windows 释放进程锁；保留锁文件，避免等待者锁住不同的文件。"""
    import msvcrt

    deadline = time.monotonic() + 300
    with (install_dir / ".aria2-install.lock").open("a+b") as lock:
        while True:
            lock.seek(0)
            try:
                msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
                break
            except OSError as error:
                if error.errno not in {errno.EACCES, errno.EAGAIN, errno.EDEADLK}:
                    raise
                if time.monotonic() >= deadline:
                    raise TimeoutError("等待另一个 aria2 安装进程超时") from error
                time.sleep(0.1)
        try:
            yield
        finally:
            lock.seek(0)
            msvcrt.locking(lock.fileno(), msvcrt.LK_UNLCK, 1)


def install_aria2(install_dir, *, managed, proxy=None):
    filename = release_filename()
    try:
        install_dir.mkdir(parents=True, exist_ok=True)
        with installation_lock(install_dir):
            target = install_dir / binary_name()
            if usable_binary(target, managed=managed):
                return target
            with tempfile.TemporaryDirectory(prefix=".aria2-stage-", dir=install_dir) as directory:
                staging = Path(directory)
                archive = staging / filename
                staged_binary = staging / target.name
                download_file(f"{RELEASE_BASE}/{filename}", archive, proxy=proxy)
                extract_binary(archive, staged_binary)
                receipt = binary_receipt(staged_binary)
                receipt.write_text(sha256_file(staged_binary) + "\n", encoding="ascii")
                # 先发布校验记录，再原子替换二进制。任一步中断都不会接受不匹配的文件。
                os.replace(receipt, binary_receipt(target))
                os.replace(staged_binary, target)
                return target
    except (urllib.error.URLError, OSError, IncompleteRead, ValueError, zipfile.BadZipFile) as error:
        print(f"aria2 安装失败: {error}", file=sys.stderr)
        print("可提供 --proxy/-p 后重试；例如 http://localhost:7897。", file=sys.stderr)
        return None


def append_defaults(command):
    if "-s" not in command and "--split" not in command:
        command.extend(["-s", "10"])
    if "-x" not in command and "--max-connection-per-server" not in command:
        command.extend(["-x", "10"])
    if "-c" not in command and "--continue=true" not in command:
        command.append("-c")


def emit_json(event_type, returncode=None):
    payload = {"type": event_type, "timestamp": int(time.time())}
    if returncode is not None:
        payload["returncode"] = returncode
    print(json.dumps(payload, ensure_ascii=False))


def run_download(binary, download_args, proxy, proxy_source, progress):
    command = [str(binary), *download_args]
    if proxy:
        command.append(f"--all-proxy={proxy}")
    append_defaults(command)
    print(f"代理来源: {proxy_source}")
    if progress == "jsonl":
        emit_json("started")
    elif progress != "off":
        print(f"执行命令: {redact_command(command)}")
    result = subprocess.run(command)
    if progress == "jsonl":
        emit_json("completed" if result.returncode == 0 else "error", result.returncode)
    elif result.returncode != 0:
        print(f"aria2 执行失败(exit={result.returncode})", file=sys.stderr)
    return result.returncode


def build_parser():
    parser = argparse.ArgumentParser(description="发现、安装并调用 aria2c 的包装脚本。")
    parser.add_argument("--check", action="store_true", help="仅检查 aria2c，不下载。")
    parser.add_argument("--install", action="store_true", help="缺少 aria2c 时安装。")
    parser.add_argument("--install-dir", help="aria2 安装目录；默认读取 ARIA2C 或使用用户级共享目录。")
    parser.add_argument("--proxy", "-p", help="代理地址；优先级最高。")
    parser.add_argument("--progress", choices=sorted(PROGRESS_MODES), default="auto")
    parser.add_argument("download_args", nargs=argparse.REMAINDER, help="透传给 aria2c 的参数。")
    return parser


def main(argv=None):
    args = build_parser().parse_args(argv)
    download_args = list(args.download_args)
    if download_args[:1] == ["--"]:
        download_args.pop(0)
    managed_dir = managed_install_dir().resolve()
    configured_dir = configured_install_dir(args.install_dir)
    target_dir = configured_dir or managed_dir
    binary, source = find_aria2(configured_dir, managed_dir)
    if args.check:
        print(f"aria2c: {binary}" if binary else "未找到可用 aria2c")
        if not binary:
            if release_filename():
                print(f"候选安装目录: {target_dir}", file=sys.stderr)
            else:
                print("请使用系统包管理器安装 aria2，或配置 ARIA2C_BIN。", file=sys.stderr)
        return 0 if binary else 1
    proxy_config = None
    if not binary and args.install:
        if not release_filename():
            print("当前平台无可用的自动安装包；请使用系统包管理器安装 aria2，或配置 ARIA2C_BIN。", file=sys.stderr)
            return 2
        proxy_config = resolve_proxy(args.proxy)
        managed = target_dir == managed_dir
        binary = install_aria2(target_dir, managed=managed, proxy=proxy_config[0])
        source = "用户级共享目录" if managed else "安装目录"
    if not binary:
        print("aria2 不可用，无法执行下载。", file=sys.stderr)
        return 2
    if not download_args:
        print(f"最终使用的 aria2c: {binary} (source={source})")
        return 0
    proxy, proxy_source = proxy_config or resolve_proxy(args.proxy)
    return run_download(binary, download_args, proxy, proxy_source, args.progress)


if __name__ == "__main__":
    raise SystemExit(main())
