"""Train the fixture model.

    python train.py --data data/table.json --out outputs/model.npy
"""
import argparse
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from pkg.core import Model, load_table  # noqa: E402


def run(data, out):
    rows = load_table(data)
    m = Model().fit([r["x"] for r in rows])
    Path(out).parent.mkdir(parents=True, exist_ok=True)
    m.save(out)
    Path(out).with_suffix(".txt").write_text(str(m.mean))
    return m


def main():
    p = argparse.ArgumentParser()
    p.add_argument("--data", default="data/table.json", help="input table")
    p.add_argument("--out", required=True, help="output model file")
    p.add_argument("--verbose", action="store_true")
    a = p.parse_args()
    run(a.data, a.out)


if __name__ == "__main__":
    main()
