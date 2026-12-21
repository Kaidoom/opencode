"""Exercise Fedlab model selection without connecting to either inference server."""

import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path[:0] = [str(Path(__file__).resolve().parents[1]), str(Path.home() / ".local/lib/llama-tools")]
import bridge


class Reply:
    def __init__(self, body):
        self.body = body

    async def __aenter__(self):
        return self

    async def __aexit__(self, *_):
        pass

    async def json(self):
        return self.body


class Servers:
    def __init__(self, desktop, flap):
        self.ids = {"desktop": desktop, "flap": flap}

    def get(self, url, **_):
        backend = next(k for k, port in bridge.MODELS.items() if url.startswith(f"http://127.0.0.1:{port}/"))
        alias = self.ids[backend]
        if not alias:
            raise OSError("offline")
        if url.endswith("/models"):
            return Reply({"data": [{"id": alias}]})
        if alias == "loading":
            raise TimeoutError
        return Reply({"default_generation_settings": {"n_ctx": 131072 if backend == "desktop" else 32768}})


class Models(unittest.IsolatedAsyncioTestCase):
    async def config(self, models, desktop=None, flap=None, **settings):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "opencode.json"
            provider = {"models": models, "settings": {"apiKey": "host-key"}}
            path.write_text(json.dumps({"model": "llama.cpp/fallback", "providers": {"llama.cpp": provider}, **settings}))
            lab = bridge.Bridge(None)
            lab.routes = bridge.MODELS
            lab.client = Servers(desktop, flap)
            with patch.object(bridge, "CONFIG", path):
                result = await lab.config()
        self.assertNotIn("host-key", json.dumps(result))
        self.assertEqual(lab.aliases, [desktop, flap])
        return result

    async def test_settings(self):
        safe = {
            "compaction": {"auto": True, "background": False, "buffer": 32768, "keep": {"tokens": 15000}},
            "media": {"image": {"auto_resize": False}},
            "tool_output": {"max_lines": 1500, "max_bytes": 32768},
            "timezone": "Europe/London",
        }
        for snapshots in (False, True):
            cfg = await self.config({}, snapshots=snapshots, plugins=["host-only"], shell="/host/bin/bash",
                                    instructions=["/home/host/AGENTS.md"], **safe)
            self.assertIs(cfg["snapshots"], snapshots)
            for key, value in safe.items():
                self.assertEqual(cfg[key], value)
            for key in ("plugins", "shell", "instructions"):
                self.assertNotIn(key, cfg)
        self.assertNotIn("snapshots", await self.config({}))

    async def test_laptop_alias_settings(self):
        model = {
            "modelID": "laptop-qwen4", "name": "Qwen4 35B",
            "limit": {"context": 32768, "output": 16384},
            "capabilities": {"reasoning": {"supported": True, "effort": ["low", "high", "xhigh"]}},
            "compatibility": {"reasoningField": "reasoning_content"},
        }
        for server in (None, "laptop-qwen4"):
            cfg = await self.config({"laptop-Qwen4-35B": model}, flap=server)
            self.assertEqual(cfg["providers"]["flap"]["models"], {"laptop-Qwen4-35B": model})

    async def test_configured_alias(self):
        muse = {
            "modelID": "local-Muse-Glimmer-1.5",
            "name": "Muse 1.5",
            "capabilities": {"reasoning": {"supported": True, "effort": ["low", "medium", "high", "xhigh"]}},
            "limit": {"context": 131072, "output": 40960},
            "compatibility": {"reasoningField": "reasoning_content"},
        }
        entry = dict(muse, settings={"apiKey": "host-key"}, headers={"secret": "host-key"})
        cfg = await self.config({"Muse": entry}, muse["modelID"], "laptop-qwen4")
        self.assertEqual(cfg["model"], "llama.cpp/Muse")
        self.assertEqual(cfg["providers"]["llama.cpp"]["models"], {"Muse": muse})

    async def test_laptop_only(self):
        cfg = await self.config({"Laptop": {"modelID": "laptop-qwen4", "limit": {"output": 40960}}},
                                flap="laptop-qwen4")
        self.assertEqual(cfg["model"], "flap/Laptop")
        self.assertEqual(list(cfg["providers"]["flap"]["models"]), ["Laptop"])
        self.assertEqual(cfg["providers"]["flap"]["models"]["Laptop"]["limit"], {"context": 32768, "output": 16384})
        self.assertEqual(cfg["providers"]["llama.cpp"]["models"]["Laptop"]["limit"]["output"], 40960)

    async def test_direct_key_and_unknown(self):
        cfg = await self.config({"live": {"name": "Exact"}, "other": {"modelID": "live"}}, "live", "new")
        self.assertEqual(cfg["model"], "llama.cpp/live")
        self.assertEqual(cfg["providers"]["flap"]["models"]["new"]["limit"]["output"], 8192)

    async def test_props_unavailable(self):
        cfg = await self.config({"Selected": {"modelID": "loading", "limit": {"output": 30000}}}, "loading")
        self.assertEqual(cfg["model"], "llama.cpp/Selected")
        self.assertEqual(cfg["providers"]["llama.cpp"]["models"]["Selected"]["limit"]["output"], 30000)

    async def test_offline(self):
        cfg = await self.config({"Original": {"modelID": "alias"}})
        self.assertEqual(cfg["model"], "llama.cpp/fallback")
        self.assertEqual(cfg["providers"]["llama.cpp"]["models"]["Original"]["modelID"], "alias")


if __name__ == "__main__":
    unittest.main(verbosity=2)
