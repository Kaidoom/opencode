"""Verify sandbox permission inheritance and actual Rune decisions in disposable offline labs."""

import copy
import json
from pathlib import Path
import secrets
import select
import subprocess as sp
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

import smoke

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
import helper

policy = helper.policy


def directory(resource, effect):
    return {"action": "external_directory", "resource": resource, "effect": effect}


class Permissions(unittest.TestCase):
    def test_defaults_and_overrides(self):
        cfg = copy.deepcopy(policy.CONFIG)
        cfg["tools"]["llama-local"] = {}
        box = cfg["tools"]["sandbox"] = {"sandboxes": {"probe": {"mode": "temp"}}}
        with patch.object(policy, "CONFIG", cfg):

            def rules():
                return policy.runtime("local", "probe")["opencode_permissions"]

            self.assertEqual(rules(), [])
            box["opencode_permissions"] = [directory("*", "allow")]
            self.assertEqual(rules(), box["opencode_permissions"])
            profile = box["sandboxes"]["probe"]
            profile["opencode_permissions"] = []
            self.assertEqual(rules(), [])
            for bad in [None, "allow", {}, [{}], [directory("", "allow")], [directory("*", "skip")]]:
                profile["opencode_permissions"] = bad
                with self.assertRaises(ValueError):
                    rules()

    def test_effective_permissions(self):
        for override, tmp, other in [
            (None, "allow", "allow"),
            ([], "ask", "ask"),
            ([directory("/tmp/**", "allow")], "allow", "ask"),
        ]:
            with self.subTest(override=override), tempfile.TemporaryDirectory() as folder:
                path = Path(folder) / "opencode.json"
                data = json.dumps(
                    {
                        "providers": {"llama.cpp": {"models": {}}},
                        "model": "llama.cpp/fixture",
                        "permissions": [
                            directory("*", "ask"),
                            {"action": "webfetch", "resource": "*", "effect": "deny"},
                        ],
                    }
                )
                path.write_text(data)
                name = "permission-test-" + secrets.token_hex(5)
                child = sp.Popen(
                    [sys.executable, "-B", __file__, "serve", name, str(path), json.dumps(override)],
                    stdin=sp.PIPE,
                    stdout=sp.PIPE,
                    text=True,
                )
                try:
                    self.assertTrue(select.select([child.stdout], [], [], 35)[0])
                    lab = smoke.lab = json.loads(child.stdout.readline())
                    self.assertEqual(lab["event"], "ready", lab.get("message"))
                    self.assertEqual(lab["container"], f"fedora-opencode-{name}_temp")
                    # Wait for config plugins to overlay the initial built-in agent policy.
                    smoke.call("config?location[directory]=%2Fwork")
                    for _ in range(60):
                        agents = smoke.call("agent?location[directory]=%2Fwork")["data"]
                        rules = next((a["permissions"] for a in agents if a["id"] == "build"), [])
                        if directory("*", "ask") in rules:
                            break
                        time.sleep(0.1)
                    self.assertIn(directory("*", "ask"), rules)
                    session = smoke.call("session", {"location": {"directory": "/work"}, "agent": "build"})
                    endpoint = "session/" + session["data"]["id"] + "/permission"
                    for action, resource, want in [
                        ("external_directory", "/tmp/*", tmp),
                        ("external_directory", "/tmp/build/*", tmp),
                        ("external_directory", "/usr/share/*", other),
                        ("webfetch", "*", "deny"),
                    ]:
                        result = smoke.call(
                            endpoint, {"action": action, "resources": [resource], "agent": "build"}
                        )["data"]
                        if result["effect"] == "ask":
                            smoke.call(endpoint + "/" + result["id"] + "/reply", {"decision": "reject"})
                        self.assertEqual(result["effect"], want, resource)
                finally:
                    child.stdin.close()
                    child.wait(timeout=25)
                    child.stdout.close()
                self.assertEqual(path.read_text(), data)


def serve(name, path, overrides):
    import bridge

    helper.CONFIG = bridge.CONFIG = Path(path)
    profile = {"mode": "temp", "network": False, "opencode_agents": {"mode": "disabled"}}
    if overrides != "null":
        profile["opencode_permissions"] = json.loads(overrides)
    policy.CONFIG["tools"]["llama-local"] = {}
    policy.CONFIG["tools"]["sandbox"] = {
        "default": name,
        "sandboxes": {name: profile},
        "opencode_permissions": [directory("*", "allow")],
    }
    sys.argv = ["probe", "serve", name, "--no-network"]
    helper.main()


if __name__ == "__main__":
    if sys.argv[1:2] == ["serve"]:
        serve(*sys.argv[2:])
    else:
        unittest.main(verbosity=2)
