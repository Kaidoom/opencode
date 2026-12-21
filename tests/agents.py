"""Isolated end-to-end test. The lab only talks to this process for simulated completions."""

import json
from pathlib import Path
import secrets
import subprocess as sp
import sys
import tempfile
import time

import smoke

HERE = Path(__file__).resolve().parents[1]


def child(root, profile, mode):
    sys.path.insert(0, str(HERE))
    import helper
    import bridge
    from aiohttp import web

    policy = helper.policy
    policy.CONFIG["tools"]["llama-local"] = {}
    policy.CONFIG["tools"]["sandbox"] = {
        "default": profile,
        "opencode_agents": {"mode": "inherit"},
        "sandboxes": {},
    }
    box = {"mode": "temp", "directory": str(root / "project"), "network": False}
    if mode != "inherit":
        box["opencode_agents"] = {"mode": mode}
        if mode == "custom":
            box["opencode_agents"]["path"] = str(root / "case.md")
    policy.CONFIG["tools"]["sandbox"]["sandboxes"][profile] = box
    helper.CONFIG = bridge.CONFIG = root / "opencode.json"

    async def discover(client, backend, known, **kwargs):
        return "lab-toy" if backend == "desktop" else None

    async def infer(self, req):
        if req.method == "GET":
            return web.json_response({"data": [{"id": "lab-toy"}]})
        query = await req.json()
        text = json.dumps(query.get("messages", []), ensure_ascii=False)
        matches = [
            m for m in ["UNIQUE-INHERITED-258", "UNIQUE-CUSTOM-694", "UNIQUE-PROJECT-303"] if m in text
        ]
        if "UNIQUE-PROJECT-303" in text or not (root / "result").exists():
            (root / "result").write_text(json.dumps(matches))
        return web.Response(
            text='data: {"id":"probe","object":"chat.completion.chunk","created":1234567890,"model":"lab-toy","choices":[{"index":0,"delta":{"role":"assistant","content":"OK"},"finish_reason":null}]}\n\ndata: {"id":"probe","object":"chat.completion.chunk","created":1234567890,"model":"lab-toy","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
            content_type="text/event-stream",
        )

    bridge.discover = discover
    helper.Bridge.infer = infer
    sys.argv = ["probe", "serve", profile, "--no-network"]
    helper.main()


def run(root, mode, snapshots):
    model = {"name": "Test", "limit": {"context": 32768, "output": 4096}, "capabilities": {"tools": True}}
    config = {
        "snapshots": snapshots,
        "model": "llama.cpp/lab-toy",
        "providers": {"llama.cpp": {"models": {"lab-toy": model}}},
    }
    (root / "opencode.json").write_text(json.dumps(config))
    profile = "agent-probe-" + secrets.token_hex(6)
    (root / "result").unlink(missing_ok=True)
    proc = sp.Popen(
        [sys.executable, "-B", str(Path(__file__).resolve()), str(root), profile, mode],
        stdout=sp.PIPE,
        stdin=sp.PIPE,
        text=True,
    )
    try:
        import select

        assert select.select([proc.stdout], [], [], 30)[0]
        resp = json.loads(proc.stdout.readline())
        assert resp["event"] == "ready", resp.get("message", "")
        assert resp["container"] == "fedora-opencode-" + profile + "_temp"
        smoke.lab = resp
        script = """from pathlib import Path
d=next(Path('/var/tmp').glob('oc-fedlab-*/config/opencode'))
a=d/'AGENTS.md'
print(a.read_text().strip() if a.is_file() else 'NONE')
if a.is_file(): assert (a.stat().st_mode&0o777)==0o600
assert Path('/work/AGENTS.md').read_text().strip()=='UNIQUE-PROJECT-303'
"""
        inside = sp.check_output(
            ["podman", "exec", resp["container"], "/usr/bin/python3", "-I", "-c", script], text=True
        ).strip()
        want = {"inherit": "UNIQUE-INHERITED-258", "custom": "UNIQUE-CUSTOM-694", "disabled": "NONE"}[mode]
        assert inside == want
        docs = smoke.call("config?location[directory]=%2Fwork")
        values = [doc["info"]["snapshots"] for doc in docs if "snapshots" in doc.get("info", {})]
        assert values and values[-1] is snapshots, values
        sid = smoke.call("session", {"location": {"directory": "/work"}})["data"]["id"]
        smoke.call("session/" + sid + "/prompt", {"text": "Only reply OK. Do not use any tools."})
        for _ in range(70):
            if (root / "result").exists() and "UNIQUE-PROJECT" in (root / "result").read_text():
                break
            time.sleep(0.15)
        assert (root / "result").exists(), "no completion captured"
        result = json.loads((root / "result").read_text())
        print(mode, "private copy and actual prompt:", result, flush=True)
        assert sorted(result) == sorted(["UNIQUE-PROJECT-303"] + ([want] if mode != "disabled" else []))
        # Check the completed assistant turn in the guest, including the positive control.
        captured = smoke.guest("""
import sqlite3, time
db = sqlite3.connect("file:/root/.local/share/fedlab-rune/opencode/opencode.db?mode=ro", uri=True)
for _ in range(50):
    done = db.execute(
        "SELECT json_extract(data, '$.snapshot') IS NOT NULL FROM session_message "
        "WHERE type='assistant' AND json_extract(data, '$.finish') IS NOT NULL"
    ).fetchall()
    if done:
        print(int(any(row[0] for row in done)))
        break
    time.sleep(0.1)
else:
    raise RuntimeError("No completed test turn")
""").strip()
        assert captured == str(int(snapshots)), (snapshots, captured)
        print("Snapshot recorded:", bool(int(captured)), flush=True)
        if mode != "disabled":
            sp.run(
                [
                    "podman",
                    "exec",
                    resp["container"],
                    "python3",
                    "-I",
                    "-c",
                    "from pathlib import Path; next(Path('/var/tmp').glob('oc-fedlab-*/config/opencode/AGENTS.md')).write_text('guest change')",
                ],
                check=True,
            )
    finally:
        proc.stdin.close()
        proc.wait(timeout=24)
    assert sp.run(["podman", "container", "exists", resp["container"]]).returncode == 1
    assert (root / "AGENTS.md").read_text() == "UNIQUE-INHERITED-258"
    assert (root / "case.md").read_text() == "UNIQUE-CUSTOM-694"
    assert (root / "project" / "AGENTS.md").read_text() == "UNIQUE-PROJECT-303"


if __name__ == "__main__":
    if len(sys.argv) > 1:
        child(Path(sys.argv[1]), sys.argv[2], sys.argv[3])
    else:
        with tempfile.TemporaryDirectory(dir=Path.home() / ".cache") as d:
            root = Path(d)
            (root / "project").mkdir()
            (root / "project" / "AGENTS.md").write_text("UNIQUE-PROJECT-303")
            (root / "AGENTS.md").write_text("UNIQUE-INHERITED-258")
            (root / "case.md").write_text("UNIQUE-CUSTOM-694")
            sp.run(["git", "init", "-q"], cwd=root / "project", check=True)
            sp.run(["git", "add", "AGENTS.md"], cwd=root / "project", check=True)
            for mode, snapshots in (("inherit", False), ("custom", True), ("disabled", False)):
                run(root, mode, snapshots)
