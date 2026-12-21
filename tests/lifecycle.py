"""Integration check using only unique scratch paths and a new, temporary test role."""

import json
from pathlib import Path
import secrets
import subprocess as sp
import sys
import tempfile

ROOT = Path(__file__).resolve().parents[1]
key = "runecheck" + secrets.token_hex(5)
role = key + "_persistent"
lab = "fedora-" + role
volume = lab + "-work"


def pod(*args):
    return sp.check_output(["podman", *args], text=True).strip()


def inside(name, *args):
    return pod("exec", name, *args)


def open_lab(profile, *options):
    script = """import sys
sys.path.insert(0,sys.argv.pop(1))
import helper
helper.policy.CONFIG["tools"]["sandbox"]["sandboxes"][sys.argv[1]]={"mode":"persistent"}
helper.policy.CONFIG["tools"]["sandbox"]["sandboxes"][sys.argv[1]+"t"]={"mode":"temp"}
sys.argv[1]="serve"
helper.main()
"""
    proc = sp.Popen(
        [sys.executable, "-I", "-c", script, str(ROOT), key, profile, *options],
        stdin=sp.PIPE,
        stdout=sp.PIPE,
        text=True,
    )
    msg = json.loads(proc.stdout.readline())
    assert msg["event"] == "ready", msg.get("message")
    return proc, msg["container"]


def close(proc):
    proc.stdin.close()
    assert proc.wait(timeout=18) == 0


def check():
    with tempfile.TemporaryDirectory() as folder:
        proc, target = open_lab(key + "t", "--mount", folder, "--no-network")
        try:
            inside(target, "sh", "-c", "pwd; echo folder >/work/check")
            assert Path(folder, "check").read_text().strip() == "folder"
            print("Folder mapped correctly")
        finally:
            close(proc)
        assert sp.run(["podman", "container", "exists", target]).returncode == 1
        proc, target = open_lab(key, "--mount", folder, "--no-network")
        assert target.startswith("fedora-" + key + "-") and target.endswith("_persistent")
        try:
            try:
                assert inside(target, "pwd") == folder
                assert inside(target, "cat", "check") == "folder"
                inside(target, "touch", "/root/project-check")
            finally:
                close(proc)
            proc, reopened = open_lab(key, "--mount", folder, "--no-network")
            try:
                assert reopened == target
                inside(target, "test", "-f", "/root/project-check")
                print("Mounted project reopened in its own persistent lab")
            finally:
                close(proc)
        finally:
            pod("rm", "--force", "--time=1", target)
        assert sp.run(["podman", "container", "exists", target]).returncode == 1
    assert sp.run(["podman", "container", "exists", lab]).returncode == 1
    assert sp.run(["podman", "volume", "exists", volume]).returncode == 1
    try:
        proc, target = open_lab(key, "--no-mount", "--no-network")
        assert target == lab
        try:
            inside(lab, "test", "!", "-e", "/root/project-check")
            inside(lab, "sh", "-c", "echo persists >/work/check; tmux -L llama new -d -s sample")
            tmux = inside(lab, "tmux", "-L", "llama", "display", "-p", "#{pid} #{pane_pid}")
        finally:
            close(proc)
        print("Disconnected", lab)
        proc, target = open_lab(key, "--no-network")
        try:
            assert inside(lab, "cat", "/work/check") == "persists"
            assert inside(lab, "tmux", "-L", "llama", "display", "-p", "#{pid} #{pane_pid}") == tmux
            print("Reattached with /work and tmux intact")
        finally:
            close(proc)
        assert not inside(lab, "sh", "-c", "ls -d /var/tmp/oc-fedlab-* 2>/dev/null || true")
        print("Session-only files removed")
    finally:
        sp.run(["podman", "rm", "--ignore", "--force", "--time=1", lab])
        if sp.run(["podman", "volume", "exists", volume]).returncode == 0:
            pod("volume", "rm", volume)


if __name__ == "__main__":
    check()
