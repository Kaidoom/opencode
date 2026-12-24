"""Exercise the managed Unreal sandbox on a KDE desktop. Starts and discards a real trial."""
import argparse
import base64
import json
from pathlib import Path
import subprocess as sp
import sys
import time
import urllib.request

name = "unreal-benchmark"


def pod(*args):
    return sp.check_output(["podman", *args], text=True, timeout=15).strip()


def dirty_trial(root):
    """Create disposable, unsaved work through the private MCP endpoints."""
    blender = """
from blmcp.tools_helpers.connection import send_code
resp=send_code('''
import bpy
bpy.ops.mesh.primitive_cube_add()
bpy.ops.export_scene.fbx(filepath="/work/Temp/StopTest.fbx",use_selection=True,object_types={"MESH"},bake_anim=False)
bpy.ops.ed.undo_push(message="Unsaved test change")
result={"dirty":bpy.data.is_dirty}
''', True)
assert resp["status"] == "ok" and resp["result"]["dirty"], resp
"""
    pod("exec", "blender-benchmark", "/opt/venv/bin/python", "-IB", "-c", blender)
    status = (root / "status.py").read_text()
    cmd = ["podman", "exec", "-i", name, "python3", "-IB", "-"]
    sp.run(cmd, input=status+'''
assert status["dirty"]==[] and not status["pie"]
print(tool(7,"call_tool",toolset_name="editor_toolset.toolsets.static_mesh.StaticMeshTools",tool_name="import_file",
           arguments=dict(folder_path="/Game/Cloudburst/StopTest",asset_name="SM_StopTest",source_file="/work/Temp/StopTest.fbx")))
''',text=True,check=True)
    before=pod("exec",name,"pgrep","-x","UnrealEditor")
    guard=sp.run(cmd+["--close"],input=status,text=True,capture_output=True)
    assert guard.returncode and "save changes" in guard.stderr,guard
    assert "/Game/Cloudburst/StopTest" in guard.stdout
    time.sleep(1)
    assert pod("exec",name,"pgrep","-x","UnrealEditor")==before
    print("Unsaved UE changes blocked ordinary close as expected", flush=True)


def run():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("helper", nargs="?", type=Path, default=Path(__file__).resolve().parents[1] / "helper.py")
    parser.add_argument("--dirty", action="store_true", help="Check unsaved changes in both editors")
    parser.add_argument("--quit", action="store_true", help="Simulate Rune closing its pipes and terminating the launcher")
    args = parser.parse_args()
    started = time.monotonic()
    proc = sp.Popen(
        [sys.executable, "-I", str(args.helper), "serve", name, "--expect-mode", "temp", "--no-network", "--no-mount"],
        stdin=sp.PIPE, stdout=sp.PIPE, text=True)
    try:
        for line in proc.stdout:
            msg = json.loads(line)
            print(round(time.monotonic()-started, 1), msg["event"], msg.get("message", ""), flush=True)
            if msg["event"] != "progress":
                break
        assert msg["event"] == "ready"
        assert msg["path"] == "/work" and msg["container"] == name
        info = json.loads(pod("inspect", name))[0]
        root = Path(info["Config"]["Labels"]["local.unreal.fedlab"])
        assert info["HostConfig"]["NetworkMode"] == "none"
        assert not next(m for m in info["Mounts"] if m["Destination"] == "/mnt/LinuxData/Games/UnrealEngine")["RW"]
        uht = Path("/mnt/LinuxData/Games/UnrealEngine/Engine/Programs/UnrealHeaderTool")
        ini = uht / "Config/DefaultEngine.ini"
        assert sp.check_output(["podman", "exec", name, "cat", str(ini)]) == ini.read_bytes()
        pod("exec", name, "test", "!", "-w", str(ini))
        pod("exec", name, "test", "-w", str(uht / "Saved"))
        assert pod("exec",name,"pwd") == "/work"
        assert pod("exec",name,"id","-u") != "0"
        assert not (root / "work/Temp/fedlab-test").exists()
        pod("exec",name,"sh","-c","mkdir -p Temp && echo check > Temp/fedlab-test")
        auth = "Basic " + base64.b64encode(("opencode:"+msg["password"]).encode()).decode()
        req = urllib.request.Request(msg["url"]+"/api/mcp?location[directory]=%2Fwork", headers={"Authorization":auth})
        with urllib.request.urlopen(req,timeout=15) as resp:
            states = {s["name"]:s["status"]["status"] for s in json.load(resp)["data"]}
        print(states, flush=True)
        assert states["ue5"] == "connected"
        if "blender" in states:
            assert states["blender"] == "connected"
            assert pod("exec","blender-benchmark","cat","/work/Temp/fedlab-test")=="check"
        if args.dirty:
            assert "blender" in states, "Enable Blender for this test"
            dirty_trial(root)
    finally:
        proc.stdin.write("\n")
        proc.stdin.close()
        if args.quit:
            proc.stdout.close()
            proc.terminate()
            proc.wait(timeout=40)
        else:
            assert proc.wait(timeout=140)==0
    if args.quit:
        for _ in range(240):
            if not root.exists():
                break
            time.sleep(.25)
    assert not root.exists()
    for container in (name, "blender-benchmark"):
        assert sp.run(["podman", "container", "exists", container]).returncode == 1
    print("Trial removed",root.name,round(time.monotonic()-started,1),flush=True)


if __name__ == "__main__":
    run()
