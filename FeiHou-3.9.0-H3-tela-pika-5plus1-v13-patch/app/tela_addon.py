# -*- coding: utf-8 -*-
"""画布「tela Studio」栏目（3.5.0）：外挂独立的小肥猴 H3-tela Studio 程序包。

程序包是独立软件，自己能单独用；画布只负责：
  - 找到程序包：先找画布目录\\tela（或解压出来的「小肥猴H3-tela Studio」文件夹），找不到让用户选目录；
  - 启动它的后台（程序包自带 python 跑 webui/server.py --no-browser，带 TELA_STUDIO_HOST=canvas），
    已经开着（比如用户单独打开了 tela Studio）就直接连上，不开第二个；
  - 页面嵌进栏目（?embed=canvas，1.5.0 起配色跟画布）；
  - 更新走程序包自己的更新器（栏目里的更新按钮就是它的）：装更新时后台会退出，画布等安装器装完再自动拉起来。
画布的软件更新不带任何 tela 文件。素材、成片、设置、模型都在程序包自己的文件夹里。
"""
import asyncio
import json
import os
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request
from collections import deque
from pathlib import Path

from fastapi import APIRouter, HTTPException, Request

APP_DIR = Path(__file__).resolve().parent
CLIENT_ROOT = APP_DIR.parent
STATE_FILE = APP_DIR / "data" / "tela-addon.json"
LOG_FILE = APP_DIR / "data" / "tela-addon.log"
DOWNLOAD_FILE = APP_DIR / "static" / "tela-addon.json"
DEFAULT_NAMES = ("tela", "小肥猴H3-tela Studio")      # 画布目录下自动找的文件夹名
EMBED_MIN = (1, 5, 0)                                  # 1.5.0 起页面支持嵌入（配色跟画布、更新后不弹独立窗口）
NOFLAGS = subprocess.CREATE_NO_WINDOW if sys.platform == "win32" else 0


def load_json(path, default):
    try:
        return json.loads(Path(path).read_text(encoding="utf-8-sig"))
    except Exception:
        return default


def save_json(path, obj):
    Path(path).parent.mkdir(parents=True, exist_ok=True)
    tmp = Path(path).with_suffix(".tmp")
    tmp.write_text(json.dumps(obj, ensure_ascii=False, indent=1), encoding="utf-8")
    os.replace(tmp, path)


def vtuple(v):
    try:
        return tuple(int(x) for x in str(v).split(".")[:3])
    except Exception:
        return (0, 0, 0)


def shown_version(v):
    """对外两段：1.5.0 → 1.5（和独立版自己一致）。"""
    parts = str(v or "").split(".")
    return ".".join(parts[:2]) if len(parts) == 3 and parts[2] == "0" else str(v or "")


def check_root(path):
    """返回 (程序包目录, 问题)。允许选到程序包里面的 exe、或者解压出来的上一层文件夹。"""
    if not path:
        return None, "没有选择文件夹"
    p = Path(str(path).strip().strip('"'))
    if p.is_file():
        p = p.parent
    if not p.is_dir():
        return None, f"文件夹不存在：{p}"
    for cand in (p, *(p / n for n in DEFAULT_NAMES)):
        if (cand / "webui" / "server.py").is_file():
            p = cand
            break
    else:
        return None, f"这个文件夹里没有 tela Studio 程序包（找不到 webui\\server.py）：{p}"
    if not (p / "python" / "python.exe").is_file():
        return None, f"程序包不完整：缺少 python 文件夹（{p}）。请下载完整包重新解压。"
    return p.resolve(), ""


def package_version(root):
    return str(load_json(Path(root) / "webui" / "version.json", {}).get("version") or "")


def package_port(root):
    try:
        return int(load_json(Path(root) / "webui" / "data" / "settings.json", {}).get("webui_port") or 8770)
    except Exception:
        return 8770


def probe(port, timeout=1.5):
    """端口上是不是 tela Studio 的后台：是就返回它的 /api/settings。"""
    try:
        with urllib.request.urlopen(f"http://127.0.0.1:{port}/api/settings", timeout=timeout) as r:
            data = json.loads(r.read().decode("utf-8"))
        return data if isinstance(data, dict) and "webui_port" in (data.get("settings") or {}) else None
    except urllib.error.HTTPError as exc:
        # A password-protected Studio still identifies itself by the authenticated API's 401.
        # Attach to it so the canvas can show an explicit authentication error instead of
        # starting a duplicate Studio process and waiting for a timeout.
        if exc.code == 401:
            return {"settings": {"webui_port": int(port)}, "auth_required": True}
        return None
    except Exception:
        return None


def same_dir(a, b):
    try:
        return os.path.normcase(str(Path(a).resolve())) == os.path.normcase(str(Path(b).resolve()))
    except Exception:
        return False


def home_of(info):
    """后台报告的程序包目录：1.5.0 起有 home；旧版从 own_models（<程序包>\\models）推出来。"""
    if info.get("home"):
        return info["home"]
    own = info.get("own_models")
    return str(Path(own).parent) if own else ""


# ---- 不留孤儿进程：画布被关掉时，画布起的 tela Studio 后台（连同它起的 tela.exe）一起结束
_JOB = None


def _job_handle():
    global _JOB
    if _JOB is not None or os.name != "nt":
        return _JOB
    try:
        import ctypes
        from ctypes import wintypes
        k = ctypes.WinDLL("kernel32", use_last_error=True)
        k.CreateJobObjectW.restype = wintypes.HANDLE
        k.CreateJobObjectW.argtypes = [ctypes.c_void_p, wintypes.LPCWSTR]
        k.SetInformationJobObject.argtypes = [wintypes.HANDLE, ctypes.c_int, ctypes.c_void_p, wintypes.DWORD]
        k.AssignProcessToJobObject.argtypes = [wintypes.HANDLE, wintypes.HANDLE]

        class BASIC(ctypes.Structure):
            _fields_ = [("PerProcessUserTimeLimit", ctypes.c_int64), ("PerJobUserTimeLimit", ctypes.c_int64),
                        ("LimitFlags", wintypes.DWORD), ("MinimumWorkingSetSize", ctypes.c_size_t),
                        ("MaximumWorkingSetSize", ctypes.c_size_t), ("ActiveProcessLimit", wintypes.DWORD),
                        ("Affinity", ctypes.c_size_t), ("PriorityClass", wintypes.DWORD), ("SchedulingClass", wintypes.DWORD)]

        class IOC(ctypes.Structure):
            _fields_ = [(n, ctypes.c_uint64) for n in ("a", "b", "c", "d", "e", "f")]

        class EXT(ctypes.Structure):
            _fields_ = [("Basic", BASIC), ("Io", IOC), ("ProcessMemoryLimit", ctypes.c_size_t), ("JobMemoryLimit", ctypes.c_size_t),
                        ("PeakProcessMemoryUsed", ctypes.c_size_t), ("PeakJobMemoryUsed", ctypes.c_size_t)]

        h = k.CreateJobObjectW(None, None)
        info = EXT()
        # KILL_ON_JOB_CLOSE | BREAKAWAY_OK：程序包的更新安装器用 CREATE_BREAKAWAY_FROM_JOB 脱离出去，画布关了它也能装完
        info.Basic.LimitFlags = 0x2000 | 0x0800
        if h and k.SetInformationJobObject(h, 9, ctypes.byref(info), ctypes.sizeof(info)):
            _JOB = (k, h)
        else:
            _JOB = False
    except Exception:
        _JOB = False
    return _JOB


def bind_child(proc):
    j = _job_handle()
    if j:
        try:
            j[0].AssignProcessToJobObject(j[1], int(proc._handle))
        except Exception:
            pass


class Host:
    """画布这边对 tela Studio 后台的管理（只管自己起的那个；连上的别人的只看不停）。"""

    def __init__(self):
        self.lock = threading.RLock()
        self.proc = None            # 画布起的后台进程
        self.root = None
        self.port = 0
        self.state = "idle"         # idle / starting / running / updating / stopped / error
        self.message = ""
        self.attached = False       # 连上的是已经开着的后台（比如独立窗口），不归画布管
        self.version = ""
        self.tail = deque(maxlen=60)
        self.want = False           # 栏目打开过：后台意外停了 / 装完更新后要自动拉起来
        self.gen = 0

    # ---- 找程序包
    def saved_root(self):
        return load_json(STATE_FILE, {}).get("root") or ""

    def locate(self):
        """返回 (目录, 来源, 问题)。"""
        saved = self.saved_root()
        if saved:
            d, problem = check_root(saved)
            if d:
                return d, "saved", ""
            saved_problem = f"之前选的 tela Studio 文件夹用不了了：{problem}"
        else:
            saved_problem = ""
        for name in DEFAULT_NAMES:
            d, _ = check_root(CLIENT_ROOT / name) if (CLIENT_ROOT / name).is_dir() else (None, "")
            if d:
                return d, "default", ""
        return None, "", saved_problem

    def choose(self, path):
        d, problem = check_root(path)
        if not d:
            raise HTTPException(400, problem)
        save_json(STATE_FILE, {"root": str(d)})
        with self.lock:
            if self.root and not same_dir(self.root, d):
                self._stop_owned()
                self.state, self.message = "idle", ""
        return d

    # ---- 启动 / 连上
    def start(self, force=False):
        with self.lock:
            self.want = True
            if self.state in ("starting", "updating"):
                return
            if self.state == "running" and not force and self._alive():
                return
            root, _, problem = self.locate()
            if not root:
                self.state, self.message, self.root = "missing", problem, None
                return
            self.root, self.state, self.message = root, "starting", ""
            self.gen += 1
            gen = self.gen
        threading.Thread(target=self._start, args=(root, gen), daemon=True).start()

    def _start(self, root, gen):
        port = package_port(root)
        info = probe(port)
        if info:
            home = home_of(info)
            if home and not same_dir(home, root):
                return self._set(gen, "error", f"端口 {port} 已经被另一份 tela Studio 占用（{home}）。"
                                               f"请先关掉它，或者在这里选那一份。")
            with self.lock:
                if gen != self.gen:
                    return
                self.port, self.attached, self.proc = port, True, None
                self.version = str(info.get("version") or package_version(root))
                self.state, self.message = "running", ""
            return
        # 程序包刚装完更新、安装器还在换文件：等它装完
        if (root / ".updates" / "job.json").exists():
            with self.lock:
                if gen == self.gen:
                    self.state, self.message = "updating", "tela Studio 正在安装更新，装好后自动连上…"
            return
        py = root / "python" / "python.exe"
        env = dict(os.environ, TELA_STUDIO_HOST="canvas", PYTHONIOENCODING="utf-8", PYTHONUTF8="1")
        env.pop("TELA_STUDIO_LAUNCHER_PID", None)
        for k in ("PYTHONHOME", "PYTHONPATH"):          # 画布自己的 python 环境变量不能带过去
            env.pop(k, None)
        try:
            LOG_FILE.parent.mkdir(parents=True, exist_ok=True)
            log = open(LOG_FILE, "a", encoding="utf-8", errors="replace")
            log.write(f"\n==== {time.strftime('%Y-%m-%d %H:%M:%S')} 启动 {root}\n")
            log.flush()
            proc = subprocess.Popen([str(py), "-X", "utf8", "-B", str(root / "webui" / "server.py"), "--no-browser"],
                                    cwd=str(root), env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                                    stdin=subprocess.DEVNULL, creationflags=NOFLAGS)
        except Exception as e:
            return self._set(gen, "error", f"tela Studio 后台起不来：{e}")
        bind_child(proc)
        with self.lock:
            if gen != self.gen:
                proc.terminate()
                return
            self.proc, self.port, self.attached = proc, port, False
            self.version = package_version(root)
            self.tail.clear()
        threading.Thread(target=self._pump, args=(proc, log), daemon=True).start()
        deadline = time.time() + 90
        while time.time() < deadline:
            if proc.poll() is not None:
                return self._set(gen, "error", "tela Studio 后台启动失败（退出码 %s）。" % proc.returncode)
            if probe(port, 1.0):
                return self._set(gen, "running", "")
            time.sleep(0.5)
        self._set(gen, "error", f"tela Studio 后台 90 秒没响应（端口 {port}）。")

    def _pump(self, proc, log):
        try:
            for raw in iter(proc.stdout.readline, b""):
                line = raw.decode("utf-8", "replace").rstrip()
                self.tail.append(line)
                log.write(line + "\n")
                log.flush()
        except Exception:
            pass
        finally:
            try:
                log.close()
            except Exception:
                pass

    def _set(self, gen, state, message):
        with self.lock:
            if gen == self.gen:
                self.state, self.message = state, message

    def _alive(self):
        if self.attached:
            return bool(probe(self.port, 1.0))
        return self.proc is not None and self.proc.poll() is None

    # ---- 巡检：后台退出了（装更新 / 崩了 / 独立窗口关了）
    def tick(self):
        with self.lock:
            if self.state not in ("running", "updating") or not self.root:
                return
            root, state = self.root, self.state
            if state == "running" and self._alive():
                return
            if state == "running" and self.attached and probe(self.port, 2.5):
                return
        updating = (root / ".updates" / "job.json").exists()
        with self.lock:
            if updating:
                self.state, self.message = "updating", "tela Studio 正在安装更新，装好后自动连上…"
                return
            if state == "updating":
                # 安装器装完（job.json 删掉了）：独立窗口模式下它会自己重开，先看看是不是已经有后台
                self.state = "idle"
            else:
                self.state = "stopped"
                self.message = ("tela Studio 已关闭（独立窗口关了，后台跟着停了）。" if self.attached
                                else "tela Studio 后台停了（被关掉或者出错了），下面是它最后的日志。")
            self.proc = None
            self.attached = False
        if self.want and (state == "updating"):
            time.sleep(2)
            self.start(force=True)

    def _stop_owned(self):
        p = self.proc
        self.proc = None
        if p is not None and p.poll() is None:
            try:
                subprocess.run(["taskkill", "/PID", str(p.pid), "/T", "/F"], capture_output=True, timeout=15, creationflags=NOFLAGS)
            except Exception:
                try:
                    p.kill()
                except Exception:
                    pass

    def stop(self):
        with self.lock:
            self.gen += 1
            self._stop_owned()
            self.state, self.message = "idle", ""

    def body(self):
        with self.lock:
            if self.root:
                root, problem = self.root, ""
            else:
                root, _, problem = self.locate()
            # 没找到程序包 → missing；用户刚把程序包放好（之前是 missing）→ idle，页面会接着点启动
            state = self.state if root else "missing"
            if state == "missing" and root:
                state = "idle"
            saved = self.saved_root()
            src = ("saved" if saved and same_dir(saved, root) else "default") if root else ""
            ver = self.version or (package_version(root) if root else "")
            return {
                "ok": True, "state": state, "message": self.message or problem,
                "installed": bool(root), "root": str(root or ""), "source": src,
                "version": shown_version(ver), "embed_ok": bool(ver) and vtuple(ver) >= EMBED_MIN,
                "port": self.port or (package_port(root) if root else 0),
                "attached": self.attached, "log": list(self.tail)[-30:] if self.state in ("error", "stopped") else [],
                "default_dir": str(CLIENT_ROOT / "tela"), "client_dir": str(CLIENT_ROOT),
                "download": load_json(DOWNLOAD_FILE, {}),
            }


HOST = Host()


def api_base_url():
    """Loopback URL of the managed/attached H3-tela Studio backend, if known."""
    with HOST.lock:
        port = int(HOST.port or (package_port(HOST.root) if HOST.root else 0))
    return f"http://127.0.0.1:{port}" if port else ""


async def ensure_api_ready(timeout=90):
    """Start/attach H3-tela Studio and wait until its local API responds."""
    HOST.start()
    deadline = time.monotonic() + max(1, float(timeout))
    last = ""
    while time.monotonic() < deadline:
        body = HOST.body()
        if body.get("state") in ("error", "missing", "stopped"):
            last = body.get("message") or body.get("state")
            if body.get("state") in ("missing", "error"):
                raise RuntimeError(last)
        base = api_base_url()
        if base:
            try:
                import httpx
                async with httpx.AsyncClient(timeout=3, trust_env=False) as client:
                    response = await client.get(base + "/api/config")
                if response.status_code == 401:
                    raise RuntimeError("H3-tela Studio 设置了访问密码；当前画布适配尚不能自动登录，请先关闭访问密码后重试")
                response.raise_for_status()
                data = response.json()
                if isinstance(data, dict) and data.get("ok"):
                    return base, data
            except RuntimeError:
                raise
            except Exception as exc:
                last = str(exc)
        await asyncio.sleep(0.5)
    raise RuntimeError(last or "H3-tela Studio 启动超时，请先在「tela Studio」栏目启动它")


def _watch():
    while True:
        time.sleep(2)
        try:
            HOST.tick()
        except Exception:
            pass


def create_router(g=None):
    router = APIRouter(prefix="/api/tela")

    async def body_json(request):
        try:
            return json.loads((await request.body()).decode("utf-8") or "{}")
        except Exception:
            return {}

    @router.on_event("startup")
    async def _startup():
        threading.Thread(target=_watch, daemon=True).start()

    @router.on_event("shutdown")
    async def _shutdown():
        HOST.stop()

    @router.get("/addon")
    async def addon_status():
        return HOST.body()

    @router.get("/canvas/config")
    async def canvas_config():
        """Canvas-side local H3 model discovery; this does not expose a public URL."""
        try:
            base, config = await ensure_api_ready(90)
            import httpx
            async with httpx.AsyncClient(timeout=8, trust_env=False) as client:
                settings_response = await client.get(base + "/api/settings")
                settings_response.raise_for_status()
                settings = settings_response.json()
                status_response = await client.get(base + "/api/status")
                status_response.raise_for_status()
                status = status_response.json()
            latent_upscalers = config.get("latent_upscalers") or []
            host_info = HOST.body()
            model_settings = settings.get("settings") or {}
            return {
                "ok": True, "state": "running", "version": HOST.version,
                "checkpoints": config.get("checkpoints") or [],
                "loras": config.get("loras") or [],
                "loras_more": config.get("loras_more") or [],
                "latent_upscalers": latent_upscalers,
                "settings": model_settings,
                "status": status,
                "diagnostics": {
                    "studio_base": base,
                    "studio_port": int(base.rsplit(":", 1)[-1]) if ":" in base else 0,
                    "studio_root": host_info.get("root") or "",
                    "studio_version": HOST.version or config.get("version") or "",
                    "attached": bool(host_info.get("attached")),
                    "models_dir": config.get("models_dir") or "",
                    "model_dirs": config.get("model_dirs") or [],
                    "latent_upscalers_count": len(latent_upscalers),
                    "config_keys": sorted(config.keys()),
                    "settings_model_dirs": model_settings.get("model_dirs") or [],
                },
            }
        except Exception as exc:
            raise HTTPException(503, str(exc)[:500])

    @router.post("/addon/start")
    async def addon_start(request: Request):
        HOST.start(force=bool((await body_json(request)).get("force")))
        return HOST.body()

    @router.post("/addon/pick")
    async def addon_pick():
        from canvas_agent import pick_folder
        path = await pick_folder("选择 tela Studio 程序包所在的文件夹（里面有 webui、python、bin）")
        if not path:
            return {"ok": False, "cancelled": True}
        HOST.choose(path)
        HOST.start(force=True)
        return HOST.body()

    @router.post("/addon/locate")
    async def addon_locate(request: Request):
        HOST.choose((await body_json(request)).get("dir"))
        HOST.start(force=True)
        return HOST.body()

    @router.post("/addon/open")
    async def addon_open(request: Request):
        which = (await body_json(request)).get("which")
        target = CLIENT_ROOT if which == "client" else HOST.locate()[0]
        if not target:
            raise HTTPException(404, "没有找到 tela Studio 程序包")
        subprocess.Popen(["explorer", str(target)])
        return {"ok": True}

    return router
