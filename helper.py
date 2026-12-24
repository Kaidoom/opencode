#!/usr/bin/python3 -I
"""Launch a private OpenCode instance for one explicitly selected Fedora lab."""

import argparse
import asyncio as aio
import fcntl
import json
import os
from pathlib import Path
import signal
import stat
import sys
import subprocess
from contextlib import suppress, redirect_stdout

HERE = Path(__file__).resolve().parent
HOME = Path.home()
TOOLS = HOME / ".local/lib/llama-tools"
sys.path[:0] = [str(HERE), str(TOOLS)]
import policy
import projects
import unreal
from bridge import Bridge, Namespace, CLI, CONFIG

PODMAN = "/usr/bin/podman"
RUNTIME = Path(os.environ.get("XDG_RUNTIME_DIR", f"/run/user/{os.getuid()}")) / "opencode-fedlab"


# OpenCode's session instruction reader skips files larger than 512 KiB.
MAX_AGENTS_BYTES = 512 * 1024


def agents_text(profile):
    spec = policy.runtime("local", profile)["opencode_agents"]
    if spec["mode"] == "disabled":
        return None
    path = CONFIG.with_name("AGENTS.md") if spec["mode"] == "inherit" else Path(spec["path"]).expanduser()
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW)
        with os.fdopen(fd, "rb") as f:
            if not stat.S_ISREG(os.fstat(f.fileno()).st_mode):
                raise ValueError(f"Expected a regular file for OpenCode instructions: {path}")
            data = f.read(MAX_AGENTS_BYTES + 1)
    except OSError as exc:
        raise ValueError(f"Cannot read OpenCode instructions for {profile}: {path} ({exc.strerror})") from None
    if len(data) > MAX_AGENTS_BYTES:
        raise ValueError(f"OpenCode instructions exceed 512 KiB: {path}")
    try:
        return data.decode("utf-8")
    except UnicodeDecodeError:
        raise ValueError(f"OpenCode instructions must be UTF-8: {path}") from None


def profiles():
    for key in policy.sandbox_config("local")[2]:
        if key == unreal.KEY:
            continue
        web = policy.defaults("local", key)
        if not web["sandbox"]:
            continue
        kind = web["kind"]
        box = policy.runtime("local", key)
        yield dict(
            id=key,
            title=key.replace("-", " ").title(),
            kind=box["mode"],
            directory=web["directory"] if kind in policy.FOLDERS else None,
            lab=box["lab"],
            network=web["network"],
            access="ro" if box["read_only"] else "rw",
            temporary=kind not in projects.PERSISTENT,
            image=box["image"],
            opencode_agents=box["opencode_agents"]["mode"],
        )
    if (unreal.ROOT / "preferences.json").is_file():
        yield unreal.profile()


def protect(path):
    for item in (
        HERE,
        HOME / ".local/share/rune-opencode.stable",
        HOME / ".config/opencode",
        HOME / ".local/lib/opencode-fedlab",
        RUNTIME,
    ):
        if projects.within(path, item.resolve()) or projects.within(item.resolve(), path):
            raise ValueError("This directory overlaps OpenCode's host configuration or a runtime directory")


def prepare(key, network=None, directory=None):
    if key not in {item["id"] for item in profiles()}:
        raise ValueError("Choose an enabled sandbox in llama-tools/config.json")
    projects.rootless()
    cfg = json.loads((projects.ROOT / "config.json").read_text())
    web = policy.defaults("local", key)
    if network is not None:
        web["network"] = network
    if directory is not None:
        policy.set_directory(web, "local", directory)
        policy.validate(web)
    path = "/work"
    if web["kind"] in policy.FOLDERS:
        path = projects.project_path(web["directory"], web["access"], cfg)
        protect(Path(path))
    if web["kind"] in projects.PERSISTENT:
        with (policy.ROOT / ".project.lock").open("a") as guard:
            fcntl.flock(guard, fcntl.LOCK_EX)
            box = projects.plan(cfg, web, None, owner="opencode")
            if box["container_id"]:
                info = projects.container_info(box["container_id"])
                if bool(projects.networks(info)) != web["network"]:
                    raise ValueError(
                        "That persistent lab uses different networking. Match its network setting or choose another lab."
                    )
                projects.ensure_sandbox(cfg, box, web)
            else:
                box = projects.create_sandbox(box, web)
            return (
                projects.name(box),
                path,
                True,
                ["exec", "-i", "--user", "0", "--workdir", path, box["container_id"]],
            )
    role = f"opencode-{key.removeprefix('fedora-')}_temp"
    name = "fedora-" + role
    image, size = projects.sandbox_settings(cfg, web)
    args = [
        "run",
        "--rm",
        "-i",
        *projects.sandbox_options(name, "/work"),
        *projects.source_labels(web),
        "--network=pasta" if web["network"] else "--network=none",
        "--log-driver=none",
        "--label",
        "local.fedora-lab.temporary=" + role,
        "--volume",
        f"{CLI}:/usr/local/bin/opencode:ro",
    ]
    args += projects.scratch_options(size)
    if web["kind"] in policy.FOLDERS:
        args += [
            "--security-opt=label=disable",
            "--mount",
            f"type=bind,source={path},target=/work,ro={str(web['access'] == 'ro').lower()},bind-nonrecursive",
        ]
    command = projects.tmp_command(projects.runtime_settings(web), size)
    return name, "/work", False, [*args, image, *command]


def emit(**fields):
    # The desktop can close its output reader before the managed trial finishes disposal.
    with suppress(BrokenPipeError):
        print(json.dumps(fields, separators=(",", ":")), flush=True)


async def send_boot(proc, bridge, config, persistent, agents):
    size = CLI.stat().st_size if persistent else 0
    boot = dict(password=bridge.password, bytes=size, config=config, agents=agents)
    proc.stdin.write(json.dumps(boot, ensure_ascii=False).encode() + b"\n")
    if size:
        with CLI.open("rb") as binary:
            while data := binary.read(256 * 1024):
                proc.stdin.write(data)
                await proc.stdin.drain()
    await proc.stdin.drain()


async def drain(reader):
    while await reader.read(4096):
        pass


async def serve(args):
    loop = aio.get_running_loop()
    quit_event = aio.Event()
    for sig in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP):
        loop.add_signal_handler(sig, quit_event.set)
    if not sys.stdin.isatty():
        with suppress(PermissionError):
            loop.add_reader(0, lambda: (loop.remove_reader(0), quit_event.set()))
    if not CLI.is_file():
        raise ValueError("Missing Rune companion CLI")
    RUNTIME.mkdir(mode=0o700, exist_ok=True)
    profile = next((p for p in profiles() if p["id"] == args.profile), None)
    if profile is None:
        raise ValueError("Unknown or disabled sandbox")
    if args.expect_mode is not None and args.expect_mode != profile["kind"]:
        raise ValueError("Sandbox mode changed. Refresh profiles before starting this lab.")
    lock = (RUNTIME / (args.profile + ".lock")).open("a")
    try:
        fcntl.flock(lock, fcntl.LOCK_NB | fcntl.LOCK_EX)
    except BlockingIOError:
        raise ValueError("This sandbox is already connected to Rune.") from None
    trial = None
    try:
        if profile.get("managed"):
            if args.network or args.directory:
                raise ValueError("The Unreal trial uses a private project and no direct network.")
            trial = unreal.Trial()
            await trial.start(emit, quit_event)
        if not quit_event.is_set():
            await run_guest(args, quit_event, trial)
    finally:
        if trial:
            await aio.to_thread(trial.stop)
        lock.close()


async def run_guest(args, quit_event, trial):
    agents = None if trial else agents_text(args.profile)
    permissions = policy.runtime("local", None if trial else args.profile).get("opencode_permissions", [])
    if trial:
        name, path, persistent = unreal.KEY, "/work", False
        cmd = ["exec", "-i", "--workdir", path, trial.cid]
    else:
        with redirect_stdout(sys.stderr):
            name, path, persistent, cmd = prepare(args.profile, args.network, args.directory)
    lease = projects.opencode_lock(cmd[-1]) if persistent else None
    proc = await aio.create_subprocess_exec(
        PODMAN,
        *cmd,
        "/usr/bin/python3",
        "-u",
        "-I",
        "-c",
        (HERE / "guest.py").read_text(),
        stdin=aio.subprocess.PIPE,
        stdout=aio.subprocess.PIPE,
        stderr=aio.subprocess.PIPE,
    )
    bridge = None
    errors = []

    async def collect():
        while chunk := await proc.stderr.read(2048):
            if len(errors) < 3:
                errors.append(chunk.decode(errors="replace"))

    err = aio.create_task(collect())
    tasks = []
    try:
        async with aio.timeout(70):
            if await proc.stdout.readline() != b"bootstrap\n":
                await aio.sleep(0.1)
                raise ValueError("Cannot enter Fedora. " + "".join(errors)[:300])
            info = projects.container_info(cmd[-1] if persistent or trial else name)
            if info["Name"].lstrip("/") != name or not info["State"]["Running"]:
                raise ValueError("Unexpected lab identity")
            bridge = Bridge(Namespace(info["State"]["Pid"]), permission_overrides=permissions)
            config = await bridge.start()
            if trial:
                await trial.configure(bridge, config)
            await send_boot(proc, bridge, config, persistent, agents)
            while line := await proc.stdout.readline():
                try:
                    entry = json.loads(line)
                except ValueError:
                    continue
                if isinstance(entry, dict) and entry.get("url"):
                    break
            else:
                raise RuntimeError("OpenCode stopped before reporting its URL")
            url = await bridge.endpoint(entry)
            if trial:
                await trial.check_connections(bridge, url)
            emit(
                event="ready",
                url=url,
                password=bridge.password,
                container=name,
                path=path,
                models=bridge.aliases,
            )
        tasks = [
            aio.create_task(drain(proc.stdout)),
            aio.create_task(proc.wait()),
            aio.create_task(quit_event.wait()),
        ]
        await aio.wait(tasks[1:], return_when=aio.FIRST_COMPLETED)
        if not quit_event.is_set():
            raise RuntimeError("The OpenCode server exited")
    finally:
        proc.stdin.close()
        if bridge:
            await bridge.close()
        try:
            await aio.wait_for(proc.wait(), 13)
        except TimeoutError:
            proc.kill()
            await proc.wait()
        for t in [err, *tasks]:
            t.cancel()
        await aio.gather(err, *tasks, return_exceptions=True)
        if lease:
            lease.close()


def main():
    os.umask(0o077)
    os.environ["PATH"] = "/usr/bin:/usr/sbin"
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(required=True, dest="action")
    sub.add_parser("list")
    sub.add_parser("discard-unreal")
    cmd = sub.add_parser("serve")
    cmd.add_argument("--managed-worker", action="store_true", help=argparse.SUPPRESS)
    cmd.add_argument("profile")
    cmd.add_argument("--expect-mode", choices=("temp", "persistent"))
    cmd.add_argument("--network", action=argparse.BooleanOptionalAction, default=None)
    directory = cmd.add_mutually_exclusive_group()
    directory.add_argument("--directory", "--mount")
    directory.add_argument("--no-mount", action="store_const", const=False, dest="directory")
    args = parser.parse_args()
    if args.action == "list":
        emit(profiles=list(profiles()))
    elif args.action == "discard-unreal":
        with (RUNTIME / (unreal.KEY + ".lock")).open("a") as lock:
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                raise ValueError("Disconnect the active Unreal lab in OpenCode first.") from None
            unreal.retry_cleanup()
    elif args.profile == unreal.KEY and not args.managed_worker:
        # Keep the worker alive through desktop teardown. Its input pipe still signals quit.
        os.execv("/usr/bin/systemd-run", [
            "systemd-run", "--user", "--quiet", "--wait", "--collect", "--pipe",
            "--setenv=WAYLAND_DISPLAY=" + os.environ.get("WAYLAND_DISPLAY", "wayland-0"),
            sys.executable, "-I", str(HERE / "helper.py"), *sys.argv[1:], "--managed-worker",
        ])
    else:
        aio.run(serve(args))


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, RuntimeError, KeyError, subprocess.CalledProcessError) as exc:
        emit(event="error", message=str(exc)[:400] or type(exc).__name__)
        sys.exit(1)
