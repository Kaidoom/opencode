"""Start one disposable Unreal trial, with an optional private Blender stdio connection."""
import asyncio as aio
from contextlib import suppress
import json
from pathlib import Path
import re
import shutil
import subprocess
import time

import aiohttp
from bridge import pump
import projects

ROOT = Path.home() / "Applications/LocalModels/sandbox/unreal-benchmark-tools"
STATE = Path.home() / ".local/state/llama-tools"
KEY = "unreal-benchmark"
BLENDER = "blender-benchmark"
POD = "/usr/bin/podman"


def profile():
    return dict(id=KEY, title="Unreal Benchmark", kind="temp", directory=None, lab=None,
                network=False, access="rw", temporary=True, image="UE5", opencode_agents="disabled",
                managed=True)


def active(name):
    result = subprocess.run([POD, "container", "exists", name])
    if result.returncode not in (0, 1):
        raise RuntimeError("Cannot check Podman container state")
    return result.returncode == 0


def valid_root(root):
    return (root.parent == STATE and re.fullmatch(r"unreal-benchmark\.[a-zA-Z0-9]{8}", root.name)
            and root.resolve() == root)


def owned(name, root, *, cid=None):
    info = projects.container_info(cid or name)
    labels = info["Config"]["Labels"]
    if name == KEY:
        valid = labels.get("local.unreal.fedlab") == str(root)
    else:
        valid = labels.get("local.unreal.work") == str(root / "work")
    if (not valid or info["HostConfig"]["NetworkMode"] != "none"
            or (cid is None and not info["State"]["Running"])
            or (cid is not None and info["Id"] != cid)):
        raise ValueError(f"{name} is not part of this isolated trial")
    return info["Id"]


# A loopback socket in the editor's namespace carries only the fixed Blender MCP stdio stream.
RELAY = """
import os, select, socket, sys
with socket.create_connection(("127.0.0.1", int(sys.argv[1]))) as s:
    while True:
        ready = select.select([0, s], [], [])[0]
        if 0 in ready:
            data = os.read(0, 65536)
            if not data: break
            s.sendall(data)
        if s in ready:
            data = s.recv(65536)
            if not data: break
            sys.stdout.buffer.write(data)
            sys.stdout.buffer.flush()
"""


class Trial:
    def __init__(self):
        self.root = self.cid = self.blender = None
        self.clients = set()

    def status(self, close=False):
        cmd = [POD, "exec", "-i", self.cid, "python3", "-IB", "-"]
        if close:
            cmd.append("--close")
        return subprocess.run(cmd, input=(ROOT / "status.py").read_bytes(),
                              stdout=subprocess.PIPE, stderr=subprocess.STDOUT, timeout=4)

    def launch(self):
        prefs = json.loads((ROOT / "preferences.json").read_text())["blender"]
        if type(prefs["enabled"]) is not bool or prefs["device"] not in ("igpu", "cpu", "nvidia"):
            raise ValueError("Check blender.enabled and blender.device in preferences.json")
        self.enable_blender = prefs["enabled"]
        if active(KEY) or active(BLENDER):
            raise ValueError("An Unreal or Blender trial is already running. Close it before starting another.")
        args = [str(ROOT / "run.sh"), "--fedlab"]
        run = subprocess.run(args, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True,
                             errors="replace", timeout=1200)
        match = re.search(r"^Trial files and logs in (.+)$", run.stdout, re.M)
        if match:
            root = Path(match[1])
            if valid_root(root):
                self.root = root
        if run.returncode or not self.root:
            raise ValueError("Could not start the Unreal trial. " + run.stdout[-280:])
        for _ in range(100):
            if active(KEY):
                self.cid = owned(KEY, self.root)
                (self.root / ".fedlab-owner").write_text(self.cid)
                return
            time.sleep(.1)
        raise ValueError(f"Editor container startup failed. Check {self.root}/editor.log")

    async def start(self, emit, quit_event):
        emit(event="progress", message="Preparing the project and building the Unreal module…")
        await aio.to_thread(self.launch)
        if quit_event.is_set():
            return
        emit(event="progress", message="Starting Unreal Editor and waiting for MAP_bench…")
        async with aio.timeout(1200):
            while not quit_event.is_set():
                with suppress(subprocess.TimeoutExpired):
                    if not (await aio.to_thread(self.status)).returncode:
                        break
                if not await aio.to_thread(self.editor_running):
                    raise RuntimeError(f"Editor exited. Check {self.root}/work/Saved/Logs")
                await aio.sleep(1)
        if quit_event.is_set():
            return
        if self.enable_blender:
            emit(event="progress", message="Starting Blender and checking its MCP connection…")
            await aio.to_thread(self.launch_blender)
        emit(event="progress", message="Connecting OpenCode to the benchmark…")

    def launch_blender(self):
        try:
            run = subprocess.run([str(ROOT / "blender.sh"), "start"], capture_output=True, text=True, timeout=60)
        finally:
            # A timed-out readiness check can still leave a running container.
            if active(BLENDER):
                self.blender = owned(BLENDER, self.root)
        if run.returncode or not self.blender:
            raise RuntimeError("Blender startup failed. " + run.stderr[-260:])

    async def connect(self, reader, writer):
        # Do not allow an unbounded number of processes per lab.
        if len(self.clients) >= 3:
            writer.close()
            return
        client = aio.current_task()
        self.clients.add(client)
        proc = None
        tasks = []
        try:
            proc = await aio.create_subprocess_exec(
                POD, "exec", "-i", self.blender, "/opt/venv/bin/python", "-IB", "/opt/headless_mcp.py",
                stdin=aio.subprocess.PIPE, stdout=aio.subprocess.PIPE, stderr=aio.subprocess.DEVNULL)
            tasks = [aio.create_task(pump(reader, proc.stdin)), aio.create_task(pump(proc.stdout, writer))]
            await aio.wait(tasks, return_when=aio.FIRST_COMPLETED)
        finally:
            writer.close()
            for task in tasks:
                task.cancel()
            await aio.gather(*tasks, return_exceptions=True)
            if proc:
                proc.stdin.close()
                try:
                    await aio.wait_for(proc.wait(), 4)
                except TimeoutError:
                    with suppress(ProcessLookupError):
                        proc.kill()
                    await proc.wait()
            self.clients.discard(client)

    async def configure(self, bridge, config):
        servers = config["mcp"]["servers"]
        servers["ue5"] = dict(type="remote", url="http://127.0.0.1:8001/mcp", disabled=False,
                              protocol="legacy", codemode=False, oauth=False)
        if self.blender:
            sock = bridge.ns.socket()
            sock.bind(("127.0.0.1", 0))
            port = sock.getsockname()[1]
            bridge.servers.append(await aio.start_server(self.connect, sock=sock))
            servers["blender"] = dict(type="local", disabled=False, codemode=False, protocol="legacy",
                                      command=["/usr/bin/python3", "-I", "-c", RELAY, str(port)],
                                      timeout={"execution": 300000})

    def editor_running(self):
        result = subprocess.run([POD, "exec", self.cid, "pgrep", "-x", "UnrealEditor"],
                                capture_output=True, timeout=4)
        if result.returncode not in (0, 1):
            raise RuntimeError("Could not verify the editor process")
        return result.returncode == 0

    async def check_connections(self, bridge, url):
        expected = {"ue5", "blender"} if self.blender else {"ue5"}
        auth = aiohttp.BasicAuth("opencode", bridge.password)
        for _ in range(50):
            async with bridge.client.get(url + "/api/mcp", params={"location[directory]": "/work"},
                                         auth=auth, timeout=8, allow_redirects=False) as res:
                data = (await res.json())["data"]
            connected = {item["name"] for item in data if item["status"]["status"] == "connected"}
            if expected <= connected:
                return
            await aio.sleep(.4)
        raise RuntimeError("OpenCode could not connect to " + ", ".join(sorted(expected - connected)))

    def close_editor(self):
        if self.status(close=True).returncode:
            return
        deadline = time.monotonic() + 8
        while time.monotonic() < deadline and self.editor_running():
            time.sleep(.25)

    def close_blender(self):
        # A disposable scene can end without a save. Leave standalone blender.sh stop guarded.
        subprocess.run([
            POD, "exec", self.blender, "/opt/venv/bin/python", "-IB", "-c",
            'from blmcp.tools_helpers.connection import send_code; '
            'send_code("from blender_mcp_addon import mcp_to_blender_server as server; server.stop()", True)',
        ], capture_output=True, timeout=3)

    def discard_container(self, name, cid, close):
        if not cid or not active(cid):
            return
        try:
            owned(name, self.root, cid=cid)
        except (OSError, ValueError, RuntimeError):
            if active(cid):
                raise
            return
        # The normal MCP close may refuse dirty work, PIE or an unresponsive editor.
        with suppress(OSError, RuntimeError, subprocess.SubprocessError):
            close()
        if active(cid):
            subprocess.run([POD, "rm", "--force", "--ignore", "--time", "2", cid],
                           stdout=subprocess.DEVNULL, check=True, timeout=25)
        if active(cid):
            raise RuntimeError(f"Could not remove {name}")

    def stop(self):
        if not self.cid:
            return
        if not valid_root(self.root) or (self.root / ".fedlab-owner").read_text() != self.cid:
            raise RuntimeError("Unexpected Unreal trial owner. Leaving files in place.")
        failures = []
        for name, cid, close in ((BLENDER, self.blender, self.close_blender),
                                 (KEY, self.cid, self.close_editor)):
            try:
                self.discard_container(name, cid, close)
            except (OSError, ValueError, RuntimeError, subprocess.SubprocessError) as exc:
                failures.append(f"{name}: {exc}")
        if failures:
            raise RuntimeError("Failed to discard trial. " + " | ".join(failures))
        self.finish_display()
        if not active(self.cid) and valid_root(self.root):
            shutil.rmtree(self.root)

    def finish_display(self):
        # Normally watch.sh closes the nested display. Only stop leftovers from this trial.
        units = [f"{KEY}-{part}.service" for part in ("editor", "monitor", "display")]
        for _ in range(25):
            if subprocess.run(["systemctl", "--user", "is-active", "--quiet", *units]).returncode:
                return
            time.sleep(.2)
        for unit in units:
            result = subprocess.run(["systemctl", "--user", "show", "-p", "WorkingDirectory",
                                     "--value", unit], capture_output=True, text=True, timeout=5)
            if result.stdout.strip() == str(self.root):
                subprocess.run(["systemctl", "--user", "stop", unit], check=True, timeout=95)


def retry_cleanup():
    """Only retry the cleanup of an interrupted managed trial, never a standalone launch."""
    trial = Trial()
    info = projects.container_info(KEY)
    trial.root = Path(info["Config"]["Labels"].get("local.unreal.fedlab", ""))
    if not valid_root(trial.root):
        raise ValueError("This is not a managed Unreal trial")
    trial.cid = owned(KEY, trial.root)
    if active(BLENDER):
        trial.blender = owned(BLENDER, trial.root)
    trial.stop()
