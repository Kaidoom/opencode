"""Loopback-only routes between Rune, a single Fedora network namespace and selected desktop tools."""

import asyncio as aio
from contextlib import suppress
import copy
import errno
import json
import os
from pathlib import Path
import re
import secrets
import socket
import subprocess
from urllib.parse import urlsplit

import aiohttp
from aiohttp import web

import policy

LOOP = "127.0.0.1"
MODELS = {"desktop": 1234, "flap": 8081}
CONFIG = Path.home() / ".config/opencode/opencode.json"
CLI = Path("/usr/share/opencode/opencode-cli")
# Only portable, non-executable settings belong in the guest's global config.
LAB_SETTINGS = ("snapshots", "compaction", "media", "tool_output", "timezone")


class Namespace:
    """The subprocess retains only a lab network namespace, never a container filesystem."""

    def __init__(self, pid):
        path = f"/proc/{pid}/ns/net"
        identity = os.stat(path).st_ino
        if identity == os.stat("/proc/self/ns/net").st_ino:
            raise RuntimeError("Refusing a shared host network")
        self.ctrl, peer = socket.socketpair(socket.AF_UNIX, socket.SOCK_SEQPACKET)
        with peer:
            self.child = subprocess.Popen(
                [
                    "/usr/bin/podman",
                    "unshare",
                    "/usr/bin/python3",
                    "-I",
                    str(Path(__file__).with_name("sockets_in_lab.py")),
                    path,
                    str(identity),
                ],
                stdin=peer,
                stdout=subprocess.DEVNULL,
            )
        self.ctrl.settimeout(4)

    def socket(self):
        self.ctrl.sendall(b"+")
        msg, fds, _, _ = socket.recv_fds(self.ctrl, 1, 1, socket.MSG_CMSG_CLOEXEC)
        if msg != b"+" or len(fds) != 1:
            raise RuntimeError("Lab network unavailable")
        s = socket.socket(fileno=fds[0])
        s.setblocking(False)
        return s

    def close(self):
        self.ctrl.close()
        with suppress(subprocess.TimeoutExpired):
            self.child.wait(timeout=2)
        if self.child.poll() is None:
            self.child.kill()
            self.child.wait()


async def pump(reader, writer):
    while data := await reader.read(65536):
        writer.write(data)
        await writer.drain()


async def forward(namespace, port, reader, writer):
    jobs = []
    other = None
    try:
        s = namespace.socket()
        try:
            await aio.wait_for(aio.get_running_loop().sock_connect(s, (LOOP, port)), 5)
            incoming, other = await aio.open_connection(sock=s)
        except BaseException:
            s.close()
            raise
        jobs = [aio.create_task(pump(reader, other)), aio.create_task(pump(incoming, writer))]
        await aio.wait(jobs, return_when=aio.FIRST_COMPLETED)
    except (OSError, TimeoutError):
        pass
    finally:
        for j in jobs:
            j.cancel()
        await aio.gather(*jobs, return_exceptions=True)
        if other:
            other.close()
        writer.close()


def model_key(models, alias):
    """Map an inference server ID to the key used by OpenCode's model picker."""
    if alias in models and models[alias].get("modelID", alias) == alias:
        return alias
    return next((key for key, entry in models.items() if entry.get("modelID") == alias), None)


async def discover(client, backend, known, *, catalog=None):
    origin = f"http://{LOOP}:{MODELS[backend]}"
    try:
        async with client.get(origin + "/v1/models", timeout=2, allow_redirects=False) as response:
            alias = (await response.json())["data"][0]["id"]
        if not isinstance(alias, str) or not re.fullmatch(r"[\w.-]{1,160}", alias):
            return None
        # A server may list the model before its runtime properties are ready.
        info = {}
        with suppress(aiohttp.ClientError, OSError, ValueError, TimeoutError):
            async with client.get(origin + "/props", timeout=2, allow_redirects=False) as response:
                props = await response.json()
                if isinstance(props, dict):
                    info = props
        context = info.get("default_generation_settings", {}).get("n_ctx")
        # The provider key selects the model in Rune. modelID is sent on the wire.
        source = known if catalog is None else catalog
        key = model_key(source, alias)
        if key is not None:
            entry = copy.deepcopy(source[key])
            if source is not known and key != alias:
                known.pop(alias, None)
        elif alias in known and known[alias].get("modelID", alias) != alias:
            # A configured key for another server ID must not be overwritten.
            return None
        else:
            key = alias
            entry = copy.deepcopy(known.get(key, {}))
        if not entry:
            entry = {
                "name": alias,
                "limit": {"context": 32768, "output": 8192},
                "capabilities": {
                    "tools": True,
                    "input": ["text", "image"] if info.get("modalities", {}).get("vision") else ["text"],
                    "output": ["text"],
                },
            }
        if type(context) is int and context >= 1024:
            limit = entry.setdefault("limit", {})
            limit.update(context=context, output=min(limit.get("output", 8192), context // 2))
        known[key] = entry
        return key
    except (aiohttp.ClientError, OSError, ValueError, KeyError, IndexError, TypeError, TimeoutError):
        return None


class Bridge:
    def __init__(self, ns, *, permission_overrides=()):
        self.ns = ns
        self.permission_overrides = permission_overrides
        self.servers = []
        self.token = secrets.token_urlsafe(32)
        self.password = secrets.token_urlsafe(36)
        self.session = secrets.token_hex(16)
        self.runner = None
        self.client = None
        self.tools = {}
        self.devport = None
        self.binding = aio.Lock()

    async def listen(self, port):
        server = await aio.start_server(lambda r, w: forward(self.ns, port, r, w), LOOP, 0)
        self.servers.append(server)
        return server.sockets[0].getsockname()[1]

    async def start(self):
        self.client = aiohttp.ClientSession(
            timeout=aiohttp.ClientTimeout(total=None, sock_connect=5, sock_read=900),
            cookie_jar=aiohttp.DummyCookieJar(),
        )
        app = web.Application(client_max_size=64 * 1024**2)
        app.router.add_get("/v1/models", self.infer, allow_head=False)
        app.router.add_post("/v1/chat/completions", self.infer)
        app.router.add_post("/mcp/{group}", self.mcp)
        self.runner = web.AppRunner(app, access_log=None, shutdown_timeout=2)
        await self.runner.setup()
        # Match desktop ports inside the lab so Rune's Inference plugin can resolve its own /slots URL.
        self.routes = {}
        for name, preferred in [*MODELS.items(), ("mcp", 0)]:
            sock = self.ns.socket()
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            try:
                sock.bind((LOOP, preferred))
            except OSError as exc:
                if exc.errno != errno.EADDRINUSE:
                    raise
                sock.bind((LOOP, 0))
            await web.SockSite(self.runner, sock).start()
            self.routes[name] = sock.getsockname()[1]
        self.base = f"http://{LOOP}:{self.routes['mcp']}"
        return await self.config()

    async def config(self):
        original = json.loads(CONFIG.read_text())
        template = original["providers"]["llama.cpp"]
        # Exclude host credentials, commands, environment and per-model transport options.
        keys = {"name", "modelID", "limit", "capabilities", "compatibility"}
        catalog = {
            name: {k: v for k, v in val.items() if k in keys} for name, val in template["models"].items()
        }
        local = catalog.copy()
        # Keep the configured laptop variant available when the tunnel is offline.
        laptop = model_key(catalog, "laptop-qwen4")
        if laptop is not None:
            flap = {laptop: copy.deepcopy(catalog[laptop])}
        else:
            flap = {
                "laptop-qwen4": {
                    "name": "Qwen4",
                    "capabilities": {"tools": True, "input": ["text", "image"], "output": ["text"]},
                    "limit": {"context": 32768, "output": 8192},
                }
            }
        desktop_key, flap_key = await aio.gather(
            discover(self.client, "desktop", local),
            discover(self.client, "flap", flap, catalog=catalog),
        )
        self.aliases = [
            models[key].get("modelID", key) if key else None
            for models, key in ((local, desktop_key), (flap, flap_key))
        ]
        config = {
            "providers": {},
            "mcp": {"servers": {}},
            "permissions": [
                x
                for x in original.get("permissions", [])
                if x["action"]
                in (
                    "shell",
                    "edit",
                    "read",
                    "glob",
                    "grep",
                    "external_directory",
                    "skill",
                    "subagent",
                    "websearch",
                    "webfetch",
                    "question",
                    "searxng_*",
                )
            ],
        }
        # OpenCode uses the last matching rule. Only the guest receives these overrides.
        config["permissions"].extend(self.permission_overrides)
        # An explicit false overrides OpenCode defaults, notably for snapshots.
        config.update({key: original[key] for key in LAB_SETTINGS if key in original})
        for backend, models, key in (("desktop", local, "llama.cpp"), ("flap", flap, "flap")):
            config["providers"][key] = {
                "name": "Fedlab · " + backend,
                "package": "aisdk:@ai-sdk/openai-compatible",
                "models": models,
                "settings": {"baseURL": f"http://{LOOP}:{self.routes[backend]}/v1", "apiKey": self.token},
            }
        config["model"] = (
            "llama.cpp/" + desktop_key
            if desktop_key
            else ("flap/" + flap_key if flap_key else original["model"])
        )
        for group in policy.GROUPS:
            desc = original.get("mcp", {}).get("servers", {}).get(group)
            if not desc:
                continue
            self.tools[group] = dict(
                policy.defaults(),
                owner="local",
                sandbox=False,
                web=True,
                terminal=False,
                exec_shell_command=False,
                enabled=[group],
                session=self.session,
            )
            if group == "playwright-local":
                args = desc.get("command", [])
                port = self.tools[group]["port"]
                if "--local-port" in args:
                    port = int(args[args.index("--local-port") + 1])
                if not 1024 <= port <= 65535:
                    raise ValueError("Invalid Playwright project port")
                self.devport = port
            config["mcp"]["servers"][group] = {
                "type": "local",
                "disabled": desc.get("disabled", group != "searxng"),
                "protocol": "legacy",
                "codemode": False,
                "timeout": desc.get("timeout", {"execution": 75000}),
                "endpoint": self.base + "/mcp/" + group + "?token=" + self.token,
            }
        return config

    async def infer(self, req):
        if not secrets.compare_digest(
            req.headers.get("Authorization", "").encode(), ("Bearer " + self.token).encode()
        ):
            raise web.HTTPUnauthorized()
        port = req.transport.get_extra_info("sockname")[1]
        backend = next((key for key in MODELS if self.routes[key] == port), None)
        if backend is None:
            raise web.HTTPNotFound()
        path = "chat/completions" if req.method == "POST" else "models"
        origin = f"http://{LOOP}:{MODELS[backend]}/v1/{path}"
        data = None
        if req.method == "POST":
            try:
                data = json.loads(await req.read())
            except ValueError:
                raise web.HTTPBadRequest() from None
            if not isinstance(data, dict):
                raise web.HTTPBadRequest()
        try:
            async with self.client.request(req.method, origin, json=data, allow_redirects=False) as src:
                if 300 <= src.status < 400:
                    raise web.HTTPBadGateway()
                response = web.StreamResponse(
                    status=src.status,
                    headers={"Content-Type": src.headers.get("Content-Type", "application/json")},
                )
                await response.prepare(req)
                async for chunk in src.content.iter_any():
                    await response.write(chunk)
                return response
        except (aiohttp.ClientError, TimeoutError):
            raise web.HTTPBadGateway(text=f"{backend} inference is unavailable") from None

    async def mcp(self, req):
        if req.transport.get_extra_info("sockname")[1] != self.routes["mcp"]:
            raise web.HTTPNotFound()
        group = req.match_info["group"]
        if group not in self.tools or not secrets.compare_digest(
            req.query.get("token", "").encode(), self.token.encode()
        ):
            raise web.HTTPForbidden()
        msg = await req.json()
        if not isinstance(msg, dict) or msg.get("method") not in (
            "initialize",
            "ping",
            "tools/list",
            "tools/call",
        ):
            raise web.HTTPBadRequest()
        state = self.tools[group]
        if group == "playwright-local":
            if msg["method"] == "tools/call":
                async with self.binding:
                    if "bound" not in state:
                        state["port"] = await self.listen(self.devport)
                        state["bound"] = True
            elif "bound" not in state:
                state = dict(state, port=self.devport)
            args = msg.get("params", {}).get("arguments", {})
            if isinstance(args.get("url"), str):
                for host in ("localhost", "127.0.0.1"):
                    args["url"] = args["url"].replace(
                        f"http://{host}:{self.devport}", f"http://127.0.0.1:{state['port']}", 1
                    )
        try:
            resp = await aio.to_thread(policy.request, "/opencode/" + group, msg, self.session, state)
            if group == "playwright-local":
                return web.Response(
                    text=json.dumps(resp).replace(
                        f"127.0.0.1:{state['port']}", f"127.0.0.1:{self.devport}"
                    ),
                    content_type="application/json",
                )
            return web.json_response(resp)
        except (ValueError, OSError) as exc:
            return web.json_response(
                {"jsonrpc": "2.0", "id": msg.get("id"), "error": {"code": -32603, "message": str(exc)}}
            )

    async def endpoint(self, entry):
        url = urlsplit(entry["url"])
        if url.scheme != "http" or url.hostname != LOOP or not url.port or url.port < 1024:
            raise RuntimeError("Unexpected lab endpoint")
        port = await self.listen(url.port)
        base = f"http://{LOOP}:{port}"
        async with self.client.get(
            base + "/api/info",
            auth=aiohttp.BasicAuth("opencode", self.password),
            timeout=8,
            allow_redirects=False,
        ) as r:
            if r.status != 200 or "version" not in await r.json():
                raise RuntimeError(f"OpenCode did not authenticate (HTTP {r.status})")
        return base

    async def close(self):
        for server in self.servers:
            server.close()
        if self.runner:
            await self.runner.cleanup()
        if self.client:
            await self.client.close()
        self.ns.close()
