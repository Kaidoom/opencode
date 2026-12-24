"""Runs inside Fedora. Receives a dedicated config, never the user's desktop configuration."""

import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import tempfile
import selectors

MCP = r"""
import json,sys,urllib.request
opener=urllib.request.build_opener(urllib.request.ProxyHandler({}))
for line in sys.stdin:
    msg=json.loads(line)
    if 'id' not in msg:
        continue
    try:
        request=urllib.request.Request(sys.argv[1], data=line.encode(),headers={'Content-Type':'application/json'})
        with opener.open(request,timeout=100) as result:
            reply=json.load(result)
    except Exception as exc:
        reply={'jsonrpc':'2.0','id':msg['id'],'error':{'code':-32603,'message':str(exc)}}
    print(json.dumps(reply),flush=True)
"""


def main():
    print("bootstrap", flush=True)
    with tempfile.TemporaryDirectory(prefix="oc-fedlab-", dir="/var/tmp") as d:
        root = Path(d)
        boot = json.loads(sys.stdin.buffer.readline())
        exe = Path("/usr/local/bin/opencode")
        if boot["bytes"]:
            exe = root / "opencode"
            left = boot["bytes"]
            with exe.open("xb") as f:
                while left:
                    data = sys.stdin.buffer.read(min(left, 256 * 1024))
                    if not data:
                        raise EOFError("Interrupted while copying the OpenCode executable")
                    f.write(data)
                    left -= len(data)
            exe.chmod(0o700)
        relay = root / "mcp.py"
        relay.write_text(MCP)
        cfg = boot["config"]
        for server in cfg["mcp"]["servers"].values():
            if "endpoint" in server:
                server["command"] = ["/usr/bin/python3", "-I", str(relay), server.pop("endpoint")]
        conf = root / "config" / "opencode"
        conf.mkdir(parents=True)
        (conf / "opencode.json").write_text(json.dumps(cfg))
        agents = boot.get("agents")
        # An empty global file suppresses OpenCode's home CLAUDE.md fallback in an existing lab.
        home = "/root" if os.getuid() == 0 else "/home/trial"
        if agents is not None or Path(home, ".claude/CLAUDE.md").is_file():
            with (conf / "AGENTS.md").open("xb") as f:
                os.fchmod(f.fileno(), 0o600)
                f.write((agents or "").encode("utf-8"))
        env = {k: v for k, v in os.environ.items() if not k.startswith(("OPENCODE_", "XDG_"))}
        env.update(
            HOME=home,
            XDG_CONFIG_HOME=str(conf.parent),
            XDG_DATA_HOME=home + "/.local/share/fedlab-rune",
            XDG_STATE_HOME=home + "/.local/state/fedlab-rune",
            XDG_CACHE_HOME=home + "/.cache/fedlab-rune",
            OPENCODE_DISABLE_AUTOUPDATE="1",
            OPENCODE_DISABLE_FREE_MODELS="1",
            OPENCODE_SERVER_PASSWORD=boot["password"],
            OPENCODE_PASSWORD=boot["password"],
        )
        child = subprocess.Popen(
            [str(exe), "serve", "--stdio", "--hostname", "127.0.0.1", "--port", "0"],
            stdin=subprocess.PIPE,
            env=env,
        )
        try:
            signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
            with selectors.DefaultSelector() as poll:
                poll.register(0, selectors.EVENT_READ)
                while child.poll() is None:
                    if poll.select(0.5):
                        return
            raise SystemExit(child.returncode)
        finally:
            child.stdin.close()
            try:
                child.wait(timeout=6)
            except subprocess.TimeoutExpired:
                child.terminate()
                try:
                    child.wait(timeout=3)
                except subprocess.TimeoutExpired:
                    child.kill()
                    child.wait()


main()
