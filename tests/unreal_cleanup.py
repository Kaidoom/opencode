"""Check managed disposal without starting any containers or touching real trial files."""

from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path[:0] = [str(Path(__file__).resolve().parents[1]), str(Path.home() / ".local/lib/llama-tools")]
import unreal


class Disposal(unittest.TestCase):
    def setUp(self):
        base = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.enterContext(patch.object(unreal, "STATE", base))
        self.t = unreal.Trial()
        self.t.root = base / "unreal-benchmark.12345678"
        self.t.root.mkdir()
        self.t.cid = "a" * 64
        self.t.blender = "b" * 64
        (self.t.root / ".fedlab-owner").write_text(self.t.cid)
        self.ids = {self.t.cid, self.t.blender}
        self.labels = {self.t.cid: {"local.unreal.fedlab": str(self.t.root)},
                       self.t.blender: {"local.unreal.work": str(self.t.root / "work")}}
        self.enterContext(patch.object(unreal, "active", side_effect=self.ids.__contains__))
        self.enterContext(patch.object(unreal.projects, "container_info", side_effect=self.info))
        self.run_cmd = self.enterContext(patch.object(unreal.subprocess, "run", side_effect=self.command))
        self.enterContext(patch.object(unreal.time, "sleep"))

    def info(self, cid):
        return {"Id": cid, "Config": {"Labels": self.labels[cid]}, "HostConfig": {"NetworkMode": "none"}}

    def command(self, cmd, **kwargs):
        if cmd[:2] == [unreal.POD, "exec"]:
            raise subprocess.TimeoutExpired(cmd, 3)
        if cmd[:2] == [unreal.POD, "rm"]:
            self.assertIn("--force", cmd)
            self.ids.remove(cmd[-1])
        return subprocess.CompletedProcess(cmd, 1)

    def test_both_apps_hung(self):
        self.t.stop()
        self.assertFalse(self.ids)
        self.assertFalse(self.t.root.exists())

    def test_wrong_owner_never_touches_containers(self):
        (self.t.root / ".fedlab-owner").write_text("other")
        with self.assertRaises(RuntimeError):
            self.t.stop()
        self.run_cmd.assert_not_called()
        self.assertTrue(self.t.root.exists())

    def test_mismatched_blender_does_not_block_unreal_or_delete_files(self):
        self.labels[self.t.blender]["local.unreal.work"] = "/other/work"
        with self.assertRaises(RuntimeError):
            self.t.stop()
        self.assertEqual(self.ids, {self.t.blender})
        self.assertTrue(self.t.root.exists())

    def test_missing_containers_still_remove_private_files(self):
        self.ids.clear()
        self.t.stop()
        self.assertFalse(self.t.root.exists())

    def test_only_own_display_can_be_stopped(self):
        def unit(cmd, **kwargs):
            cwd = self.t.root if cmd[-1].endswith("-display.service") else "/other"
            return subprocess.CompletedProcess(cmd, 0, stdout=str(cwd))

        self.run_cmd.side_effect = unit
        self.t.finish_display()
        stopped = [c.args[0][-1] for c in self.run_cmd.call_args_list if "stop" in c.args[0]]
        self.assertEqual(stopped, ["unreal-benchmark-display.service"])


if __name__ == "__main__":
    unittest.main()
