"""Install the independently versioned helper and Rune plugin for the current user."""

import json
import os
from pathlib import Path
import tempfile
import subprocess
import sys

ROOT = Path(__file__).resolve().parent
LIB = Path.home() / ".local/lib/opencode-fedlab"
SANDBOX = Path.home() / "Sandbox"
PLUGIN = (
    Path(os.environ.get("XDG_DATA_HOME") or Path.home() / ".local/share")
    / "rune-opencode.stable/plugins/fedlab"
)


def put(target, content):
    target.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    if target.exists() and target.read_bytes() == content:
        return
    with tempfile.NamedTemporaryFile(dir=target.parent, delete=False) as f:
        f.write(content)
    os.replace(f.name, target)


def main():
    os.umask(0o077)
    for name in ["bridge.py", "sockets_in_lab.py", "guest.py", "unreal.py", "helper.py"]:
        content = (ROOT / name).read_bytes()
        compile(content, name, "exec")
        put(LIB / name, content)
    helper = LIB / "helper.py"
    subprocess.run([sys.executable, "-I", str(helper), "list"], check=True, stdout=subprocess.DEVNULL)
    if SANDBOX.is_symlink():
        raise ValueError(f"Expected a desktop folder at {SANDBOX}")
    SANDBOX.mkdir(mode=0o700, exist_ok=True)
    for name in ["app.js", "archive.js", "init.js", "plugin.toml"]:
        content = (ROOT / "fedlab" / name).read_text().replace('"@@HELPER@@"', json.dumps(str(helper)))
        content = content.replace('"@@SANDBOX@@"', json.dumps(str(SANDBOX)))
        put(PLUGIN / name, content.encode())
    print("Installed", PLUGIN, "and", LIB)


if __name__ == "__main__":
    main()
