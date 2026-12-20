"""离线验收包装器的公开 CLI；以 Python 子进程替代 aria2c。"""

from contextlib import contextmanager
import json
import os
from pathlib import Path
import platform
from queue import Queue
import subprocess
import sys
from tempfile import TemporaryDirectory
from threading import Thread
import unittest


WRAPPER = Path(__file__).resolve().parents[2] / "skills" / "aria-filedown" / "scripts" / "aria2-wrapper.py"
URL = "https://example.invalid/file.zip?token=test-url-secret"
PROXY = "http://test-user:test-proxy-secret@127.0.0.1:7897"
HEADER = "Authorization: Bearer test-header-secret"
DOWNLOAD_DIR = "download dir with spaces"
FAKE_ARIA2 = r"""
import sys

args = sys.argv[2:]
if args[:5] != ['--dir', 'download dir with spaces', '--header',
                'Authorization: Bearer test-header-secret',
                'https://example.invalid/file.zip?token=test-url-secret']:
    sys.exit(99)
if sum(a == '--dir' or a.startswith('--dir=') for a in args) != 1:
    sys.exit(98)
print('\x1b[0m' + repr(args), flush=True)
print('native diagnostic ' + repr(args), file=sys.stderr, flush=True)
sys.exit(int(sys.argv[1]))
"""


class WrapperCliTests(unittest.TestCase):
    def setUp(self):
        excluded = {"ARIA2C_BIN", "ARIA2C", "ARIA2_PROXY", "PROXY"}
        self.env = {key: value for key, value in os.environ.items() if key.upper() not in excluded}
        self.env["ARIA2C_BIN"] = sys.executable
        self.command = [sys.executable, "-I", "-B", "-X", "utf8", str(WRAPPER)]

    def run_cli(self, *args, cwd=None):
        return subprocess.run(
            [*self.command, *args], env=self.env, cwd=cwd, capture_output=True,
            text=True, encoding="utf-8", timeout=10,
        )

    def jsonl_args(self, exit_code):
        return (
            "--progress", "jsonl", "--proxy", PROXY, "--", "-I", "-B", "-c",
            FAKE_ARIA2, str(exit_code), "--dir", DOWNLOAD_DIR, "--header", HEADER, URL,
        )

    @contextmanager
    def fixture_dir(self):
        with TemporaryDirectory(prefix="aria-filedown-test-") as directory:
            print(f"临时夹具（用毕删除）: {directory}", file=sys.stderr)
            yield Path(directory)
        self.assertFalse(Path(directory).exists())

    def events(self, result):
        return [json.loads(line) for line in result.stdout.splitlines()]

    # Given：子进程收到带空格的目录和测试凭据，并向两条流写入原始日志。
    # When：以 JSONL 模式下载并成功退出。
    # Then：标准输出只有有序事件，标准错误只报告安全诊断，不回显任何测试凭据。
    def test_jsonl_success_keeps_both_streams_safe(self):
        result = self.run_cli(*self.jsonl_args(0))
        self.assertEqual(result.returncode, 0, result.stderr)
        events = self.events(result)
        self.assertEqual([event["type"] for event in events], ["started", "completed"])
        self.assertEqual(events[-1]["returncode"], 0)
        self.assertIn("代理来源", result.stderr)
        for fragment in ("test-url-secret", "test-header-secret", "test-proxy-secret", "\x1b", "native diagnostic"):
            self.assertNotIn(fragment, result.stdout + result.stderr)

    # Given：aria2 子进程返回非零退出码并输出诊断。
    # When：机器通过 JSONL 消费下载结果。
    # Then：终止事件和包装器保留同一退出码，诊断不回显原始参数。
    def test_jsonl_failure_forwards_exit_code(self):
        result = self.run_cli(*self.jsonl_args(23))
        self.assertEqual(result.returncode, 23)
        events = self.events(result)
        self.assertEqual([event["type"] for event in events], ["started", "error"])
        self.assertEqual(events[-1]["returncode"], 23)
        self.assertIn("exit=23", result.stderr)
        self.assertNotIn("test-url-secret", result.stderr)

    # Given：发现的二进制是不可启动的文件。
    # When：JSONL 下载尝试启动 aria2。
    # Then：仍有一条终止事件，标准错误只给出不含原始命令的启动失败诊断。
    def test_jsonl_launch_failure_also_ends_the_stream(self):
        with self.fixture_dir() as directory:
            binary = directory / "aria2c.exe"
            binary.write_bytes(b"not an executable")
            binary.chmod(0o755)
            self.env["ARIA2C_BIN"] = str(binary)
            result = self.run_cli(*self.jsonl_args(0))
        self.assertEqual(result.returncode, 2)
        events = self.events(result)
        self.assertEqual([event["type"] for event in events], ["started", "error"])
        self.assertEqual(events[-1]["returncode"], 2)
        self.assertIn("无法启动", result.stderr)
        self.assertNotIn("Traceback", result.stderr)
        self.assertNotIn("test-proxy-secret", result.stderr)

    # Given：调用者还不知道包装器选项与 aria2c 选项的分隔方式。
    # When：查看帮助，或拼错一个包装器选项。
    # Then：帮助展示可复制的模板，解析错误以退出码 2 指回同一示例。
    def test_help_and_argument_error_show_passthrough(self):
        help_result = self.run_cli("--help")
        self.assertEqual(help_result.returncode, 0)
        self.assertIn('--progress jsonl -- --dir "download dir" "https://example.com/file.zip"', help_result.stdout)
        invalid = self.run_cli("--instal", URL)
        self.assertEqual(invalid.returncode, 2)
        self.assertIn("-- 后", invalid.stderr)
        self.assertIn("--help", invalid.stderr)
        self.assertEqual(invalid.stdout, "")
        self.assertNotIn("test-url-secret", invalid.stderr)

    # Given：调用者以 -d 起手，并传入含空格的路径。
    # When：省略分隔符执行下载。
    # Then：-d、完整路径和 URL 仍交给子进程，包装器返回成功。
    def test_short_dir_option_works_without_a_separator(self):
        with self.fixture_dir() as directory:
            child = directory / "fake aria2.py"
            child.write_text(f"import sys\nsys.exit(0 if sys.argv[1] == {URL!r} else 99)\n", encoding="utf-8")
            result = self.run_cli("--progress", "jsonl", "--proxy", PROXY, "-d", str(child), URL)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual([event["type"] for event in self.events(result)], ["started", "completed"])

    # Given：假 aria2 会等到调用者写入标准输入才退出。
    # When：调用者先等待 JSONL 首行，再给子进程发继续信号。
    # Then：started 在下载尚未结束时可读，终止事件随后到达。
    def test_started_is_visible_before_child_finishes(self):
        probe = "import sys; sys.exit(0 if sys.stdin.readline().strip() == 'continue' else 99)"
        cmd = [*self.command, "--progress", "jsonl", "--proxy", PROXY, "--", "-I", "-c", probe,
               "--dir", DOWNLOAD_DIR, URL]
        with subprocess.Popen(cmd, env=self.env, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                              stderr=subprocess.PIPE, text=True, encoding="utf-8") as process:
            first_line = Queue()
            reader = Thread(target=lambda: first_line.put(process.stdout.readline()), daemon=True)
            reader.start()
            try:
                self.assertEqual(json.loads(first_line.get(timeout=5))["type"], "started")
                stdout, stderr = process.communicate("continue\n", timeout=10)
                self.assertEqual(json.loads(stdout)["type"], "completed")
                self.assertEqual(process.returncode, 0, stderr)
            finally:
                if process.poll() is None:
                    if not process.stdin.closed:
                        process.stdin.close()
                    process.kill()
                reader.join(timeout=5)

    # Given：aria2 可用，但当前目录的 .env 无法按 UTF-8 读取。
    # When：只执行 --check。
    # Then：仍然成功报告 aria2 路径，不解析代理也不启动下载。
    def test_check_succeeds_without_reading_dotenv(self):
        with self.fixture_dir() as directory:
            (directory / ".env").write_bytes(b"ARIA2_PROXY=\xff")
            result = self.run_cli("--check", cwd=directory)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout.strip(), f"aria2c: {Path(sys.executable).resolve()}")
        self.assertEqual(result.stderr, "")

    def run_ua_probe(self, expression, *options):
        probe = f"import sys\nargs = sys.argv[1:]\nsys.exit(0 if {expression} else 99)"
        return self.run_cli("--progress", "jsonl", "--proxy", PROXY, "--", "-I", "-c", probe,
                            URL, *options, "--dir", DOWNLOAD_DIR)

    # Given：Windows Shell 已配置系统 Downloads 目录，调用者没有显式指定目录。
    # When：包装器启动目标文件下载。
    # Then：子进程收到 Shell 报告的下载目录，且不依赖当前工作目录。
    @unittest.skipUnless(platform.system() == "Windows", "需要 Windows Shell")
    def test_windows_download_defaults_to_shell_downloads_folder(self):
        shell = subprocess.run(
            ["powershell.exe", "-NoProfile", "-NonInteractive", "-Command",
             "[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding; "
             "[Console]::WriteLine((New-Object -ComObject Shell.Application).NameSpace('shell:Downloads').Self.Path)"],
            capture_output=True, text=True, encoding="utf-8-sig", timeout=10, check=True,
        )
        expected = shell.stdout.strip()
        self.assertTrue(Path(expected).is_absolute(), shell.stdout)
        probe = f"from pathlib import Path\nimport sys\nsys.exit(0 if any(a.startswith('--dir=') and " \
                f"Path(a[6:]) == Path({expected!r}) for a in sys.argv[1:]) else 99)"
        with self.fixture_dir() as directory:
            result = self.run_cli("--progress", "jsonl", "--proxy", PROXY, "--", "-I", "-c", probe, URL, cwd=directory)
        self.assertEqual(result.returncode, 0, result.stderr)

    # Given：调用者没有指定 UA。
    # When：包装器执行目标文件下载。
    # Then：子进程只收到一个 Chromium 桌面兼容 UA。
    def test_download_defaults_to_browser_user_agent(self):
        result = self.run_ua_probe("sum(a.startswith('--user-agent=Mozilla/5.0 ') and ' Chrome/' in a for a in args) == 1")
        self.assertEqual(result.returncode, 0, result.stderr)

    # Given：调用者以 aria2 选项或 HTTP 头指定 UA。
    # When：包装器执行目标文件下载。
    # Then：保留用户传入的参数，不再附加默认 UA。
    def test_explicit_user_agent_takes_precedence(self):
        for options in (
            ("-U", "MyAgent"), ("-UMyAgent",),
            ("--user-agent", "MyAgent"), ("--user-agent=MyAgent",),
            ("--header", "user-agent: MyAgent"), ("--header=User-Agent: MyAgent",),
        ):
            with self.subTest(options=options):
                result = self.run_ua_probe(f"args[1:{1 + len(options)}] == {list(options)!r} and "
                                           "not any(a.startswith('--user-agent=Mozilla/') for a in args)", *options)
                self.assertEqual(result.returncode, 0, result.stderr)


if __name__ == "__main__":
    unittest.main()
