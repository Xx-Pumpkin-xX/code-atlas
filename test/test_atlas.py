"""Tests for python/atlas.py on the small fixture project in test/fixture."""
import copy
import json
import sys
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / "python"))
import atlas  # noqa: E402

FIX = HERE / "fixture"


class AnalyseTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.a = atlas.analyse(FIX, [])
        cls.files = {f["path"]: f for f in cls.a["files"]}

    def test_files_found(self):
        self.assertEqual(set(self.files), {"pkg/__init__.py", "pkg/core.py", "train.py", "scripts/run_all.sh"})

    def test_symbols_and_lines(self):
        syms = {s["qualname"]: s for s in self.files["pkg/core.py"]["symbols"]}
        self.assertEqual((syms["load_table"]["start"], syms["load_table"]["end"]), (6, 9))
        self.assertEqual(syms["Model.fit"]["kind"], "method")
        self.assertEqual((syms["Model"]["start"], syms["Model"]["end"]), (12, 20))

    def test_imports_resolved_next_to_script(self):
        imp = self.files["train.py"]["imports"]
        core = [i for i in imp if i["module"] == "pkg.core"][0]
        self.assertEqual(core["resolved"], "pkg/core.py")

    def test_calls_resolved_across_files(self):
        run = [s for s in self.files["train.py"]["symbols"] if s["name"] == "run"][0]
        self.assertIn("pkg/core.py::load_table", run["calls_resolved"])
        self.assertIn("pkg/core.py::Model", run["calls_resolved"])

    def test_argparse(self):
        e = self.files["train.py"]["entry"]
        self.assertTrue(e["is_main"])
        opts = {o["dest"]: o for o in e["argparse"]}
        self.assertEqual(opts["data"]["default"], "data/table.json")
        self.assertTrue(opts["out"]["required"])
        self.assertTrue(opts["out"]["path_like"])
        self.assertFalse(opts["verbose"]["path_like"])

    def test_io(self):
        core = self.files["pkg/core.py"]["io"]
        kinds = {(i["api"], i["kind"]) for i in core}
        self.assertIn(("open", "read"), kinds)
        self.assertIn(("json.load", "read"), kinds)
        self.assertIn(("np.save", "write"), kinds)
        save = [i for i in core if i["api"] == "np.save"][0]
        self.assertEqual(save["target"], "out")
        self.assertEqual(save["symbol"], "Model.save")
        tr = self.files["train.py"]["io"]
        self.assertTrue(any(i["api"] == "Path.write_text" and i["kind"] == "write" for i in tr))
        self.assertTrue(any(i["dir_only"] for i in tr))

    def test_shell(self):
        sh = self.files["scripts/run_all.sh"]
        self.assertEqual([s["name"] for s in sh["symbols"]], ["do_train"])
        self.assertEqual((sh["symbols"][0]["start"], sh["symbols"][0]["end"]), (7, 10))
        run = sh["runs"][0]
        self.assertEqual(run["target"], "train.py")
        self.assertEqual(run["line"], 8)
        self.assertEqual(run["symbol"], "do_train")
        flags = {a["flag"]: a["value"] for a in run["args"]}
        self.assertEqual(flags["--out"], '$OUT/model.npy')
        self.assertEqual(sh["settings"][0]["name"], "OUT")
        self.assertTrue(any(i["target"] == "logs/train.log" for i in sh["io"]))

    def test_entrypoint_invoked_by(self):
        ep = {e["file"]: e for e in self.a["entrypoints"]}
        self.assertEqual(ep["train.py"]["invoked_by"][0]["file"], "scripts/run_all.sh")

    def test_data_refs(self):
        names = {d["name"] for d in self.a["data_refs"]}
        self.assertIn("data/table.json", names)


class CheckTest(unittest.TestCase):
    def setUp(self):
        self.a = atlas.analyse(FIX, [])

    def test_symbol_ref_gets_real_lines(self):
        nar = {"components": [{"id": "c", "steps": [{"id": "s", "code": [
            {"file": "pkg/core.py", "symbol": "load_table", "start": 1, "end": 3}]}]}], "flows": []}
        rep = atlas.check(FIX, self.a, nar)
        ref = nar["components"][0]["steps"][0]["code"][0]
        self.assertEqual((ref["start"], ref["end"], ref["status"]), (6, 9, "fixed"))
        self.assertEqual(rep["refs_fixed"], 1)

    def test_bad_refs_reported(self):
        nar = {"components": [{"id": "c", "steps": [{"id": "s", "next": ["zzz"], "code": [
            {"file": "pkg/nope.py", "symbol": "f"},
            {"file": "pkg/core.py", "symbol": "does_not_exist"},
            {"file": "pkg/core.py", "start": 5, "end": 999}]}]}],
            "flows": [{"from": "c", "to": "ghost"}]}
        rep = atlas.check(FIX, self.a, nar)
        probs = [p["problem"] for p in rep["problems"]]
        self.assertEqual(len(probs), 5, probs)
        self.assertTrue(all(r["status"] == "bad" for r in nar["components"][0]["steps"][0]["code"]))

    def test_subrange_inside_symbol_kept(self):
        nar = {"components": [{"id": "c", "code": [{"file": "train.py", "symbol": "run", "start": 15, "end": 17}],
                               "steps": []}], "flows": []}
        atlas.check(FIX, self.a, nar)
        ref = nar["components"][0]["code"][0]
        self.assertEqual((ref["start"], ref["end"], ref["status"]), (15, 17, "ok"))


class CliTest(unittest.TestCase):
    def test_cli_roundtrip(self):
        import tempfile
        with tempfile.TemporaryDirectory() as d:
            out = Path(d) / "atlas.json"
            atlas.main(["analyze", str(FIX), "-o", str(out)])
            nar = Path(d) / "narrative.json"
            nar.write_text(json.dumps({"components": [{"id": "x", "steps": [], "code": [
                {"file": "train.py", "symbol": "main"}]}], "flows": []}))
            atlas.main(["check", str(FIX), "--atlas", str(out), "--narrative", str(nar)])
            got = json.loads(nar.read_text())
            self.assertEqual(got["check"]["refs_ok"] + got["check"]["refs_fixed"], 1)


if __name__ == "__main__":
    unittest.main()
