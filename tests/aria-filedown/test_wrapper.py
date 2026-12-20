"""覆盖包装器 CLI 的离线安装与复用；不访问网络或安装到用户目录。"""

from concurrent.futures import ThreadPoolExecutor
from contextlib import redirect_stderr, redirect_stdout
import io
import os
from pathlib import Path
import platform
import runpy
import sys
import tempfile
from threading import Event
import unittest
from unittest.mock import patch
import zipfile


ROOT = Path(__file__).resolve().parents[2]
MAIN = runpy.run_path(str(ROOT / "skills/aria-filedown/scripts/aria2-wrapper.py"))["main"]
WINDOWS_X64 = os.name == "nt" and platform.machine().lower() in {"amd64", "x86_64", "x64"}


def release_zip():
    payload = io.BytesIO()
    with zipfile.ZipFile(payload, "w") as archive:
        # 使用当前解释器的 PE 文件作夹具，不会执行这个副本。
        archive.write(sys.executable, "aria2-1.37.0-win-64bit-build1/aria2c.exe")
    return payload.getvalue()


class WrapperTests(unittest.TestCase):
    def setUp(self):
        workspace = tempfile.TemporaryDirectory(prefix="aria-filedown-test-")
        self.root = Path(workspace.name)
        self.addCleanup(lambda: self.assertFalse(self.root.exists(), "测试夹具未清理"))
        self.addCleanup(workspace.cleanup)
        print(f"ARIA_TEST_TMP={self.root}", file=sys.stderr)
        self.addCleanup(os.chdir, Path.cwd())
        os.chdir(self.root)
        env = patch.dict(os.environ, {
            "ARIA2C": "", "ARIA2C_BIN": "", "ARIA2_PROXY": "", "PROXY": "",
            "PATH": "", "LOCALAPPDATA": str(self.root / "user-data"),
            "XDG_DATA_HOME": str(self.root / "user-data"),
        })
        env.start()
        self.addCleanup(env.stop)

    # Given：首次在一个项目显式安装，未配置 PATH 或自定义安装目录。
    # When：从另一个目录检查并再次请求按需安装。
    # Then：检查找到共享副本，两次调用只下载一次安装包。
    @unittest.skipUnless(WINDOWS_X64, "自动安装仅在 Windows x64 验收")
    def test_install_then_reuse_across_projects(self):
        first = self.root / "first"
        second = self.root / "second"
        first.mkdir()
        second.mkdir()
        payload = release_zip()
        with patch("urllib.request.OpenerDirector.open", side_effect=lambda *a, **kw: io.BytesIO(payload)) as fetch:
            os.chdir(first)
            self.assertEqual(MAIN(["--install"]), 0)
            os.chdir(second)
            self.assertEqual(MAIN(["--check"]), 0)
            self.assertEqual(MAIN(["--install"]), 0)
        self.assertEqual(fetch.call_count, 1)

    # Given：同一用户的共享目录尚未安装，两个调用重叠。
    # When：两个显式安装请求同时进入包装器。
    # Then：两者均成功，但只有持锁者下载，等待者复用其产物。
    @unittest.skipUnless(WINDOWS_X64, "自动安装仅在 Windows x64 验收")
    def test_concurrent_installs_only_fetch_once(self):
        payload = release_zip()
        first_fetch = Event()
        other_called = Event()
        second_fetch = Event()
        release = Event()

        def open_release(*args, **kwargs):
            if first_fetch.is_set():
                second_fetch.set()
            first_fetch.set()
            if not release.wait(5):
                raise AssertionError("测试未释放安装包请求")
            return io.BytesIO(payload)

        def second_install():
            other_called.set()
            return MAIN(["--install"])

        with patch("urllib.request.OpenerDirector.open", side_effect=open_release) as fetch:
            with ThreadPoolExecutor(max_workers=2) as pool:
                first = pool.submit(MAIN, ["--install"])
                try:
                    self.assertTrue(first_fetch.wait(5))
                    second = pool.submit(second_install)
                    self.assertTrue(other_called.wait(5))
                    self.assertFalse(second_fetch.wait(0.5), "重叠安装触发了第二次下载")
                finally:
                    release.set()
                self.assertEqual((first.result(5), second.result(5)), (0, 0))
        self.assertEqual(fetch.call_count, 1)

    # Given：归档成员开始解包后中断，已经写出一部分二进制字节。
    # When：安装失败后检查，再显式安装一次。
    # Then：检查拒绝残件，下一次安装可以正常发布并复用。
    @unittest.skipUnless(WINDOWS_X64, "自动安装仅在 Windows x64 验收")
    def test_failed_extraction_does_not_publish_binary(self):
        payload = release_zip()
        read_member = zipfile.ZipExtFile.read
        read_calls = 0

        def interrupted_read(member, size):
            nonlocal read_calls
            read_calls += 1
            if read_calls == 1:
                return read_member(member, 64)
            raise OSError("离线夹具模拟解包中断")

        with patch("urllib.request.OpenerDirector.open", side_effect=lambda *a, **kw: io.BytesIO(payload)) as fetch:
            with patch.object(zipfile.ZipExtFile, "read", interrupted_read):
                self.assertEqual(MAIN(["--install"]), 2)
            self.assertEqual(MAIN(["--check"]), 1)
            self.assertFalse(list((self.root / "user-data").rglob("aria2c.exe")))
            self.assertEqual(MAIN(["--install"]), 0)
            self.assertEqual(MAIN(["--check"]), 0)
        self.assertEqual(fetch.call_count, 2)

    # Given：项目代理配置不是有效 UTF-8，且系统没有可复用的 aria2c。
    # When：只发起检查，或发起未授权安装的普通下载。
    # Then：返回本地缺失状态，不读取代理配置、不联网、不创建用户目录。
    def test_check_and_missing_download_do_not_bootstrap(self):
        os.chdir(self.root)
        (self.root / ".env").write_bytes(b"\xff")
        with patch("urllib.request.OpenerDirector.open") as fetch:
            self.assertEqual(MAIN(["--check"]), 1)
            self.assertEqual(MAIN(["--", "https://example.invalid/file"]), 2)
        fetch.assert_not_called()
        self.assertFalse((self.root / "user-data").exists())

    # Given：ARIA2C_BIN 指定了一份外部可执行文件，未安装共享副本。
    # When：检查或请求按需安装。
    # Then：复用指定路径，不执行版本检查、不下载、不创建安装目录。
    def test_external_binary_keeps_precedence(self):
        override = str(Path(sys.executable).resolve())
        with patch.dict(os.environ, {"ARIA2C_BIN": override}):
            with patch("urllib.request.OpenerDirector.open") as fetch, redirect_stdout(io.StringIO()) as stdout:
                self.assertEqual(MAIN(["--check"]), 0)
                self.assertEqual(MAIN(["--install", "--install-dir", str(self.root / "custom")]), 0)
        self.assertIn(override, stdout.getvalue())
        fetch.assert_not_called()
        self.assertFalse((self.root / "custom").exists())
        self.assertFalse((self.root / "user-data").exists())

    # Given：当前平台没有受支持的自动安装资产，且没有可用的外部二进制。
    # When：用户显式请求安装。
    # Then：给出系统安装提示，不获取不适用的资产。
    def test_unsupported_platform_does_not_fetch_archive(self):
        with patch("platform.system", return_value="Linux"), patch("urllib.request.OpenerDirector.open") as fetch:
            with redirect_stderr(io.StringIO()) as stderr:
                self.assertEqual(MAIN(["--install"]), 2)
        self.assertIn("系统包管理器", stderr.getvalue())
        fetch.assert_not_called()
        self.assertFalse((self.root / "user-data").exists())

    # Given：共享副本已经成功安装，但随后其二进制内容变动。
    # When：先检查，再显式请求安装。
    # Then：检查拒绝不匹配产物且不联网，只有显式安装才替换它。
    @unittest.skipUnless(WINDOWS_X64, "自动安装仅在 Windows x64 验收")
    def test_modified_shared_copy_requires_explicit_install(self):
        payload = release_zip()
        with patch("urllib.request.OpenerDirector.open", side_effect=lambda *a, **kw: io.BytesIO(payload)) as fetch:
            self.assertEqual(MAIN(["--install"]), 0)
            binary, = (self.root / "user-data").rglob("aria2c.exe")
            with binary.open("ab") as stream:
                stream.write(b"changed")
            self.assertEqual(MAIN(["--check"]), 1)
            self.assertEqual(fetch.call_count, 1)
            self.assertEqual(MAIN(["--install"]), 0)
            self.assertEqual(MAIN(["--check"]), 0)
        self.assertEqual(fetch.call_count, 2)


if __name__ == "__main__":
    unittest.main(verbosity=2)
