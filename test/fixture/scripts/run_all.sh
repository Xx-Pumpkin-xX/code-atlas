#!/usr/bin/env bash
# Run the whole fixture pipeline.
#   bash scripts/run_all.sh
set -euo pipefail
OUT="${OUT:-outputs}"

do_train() {
  python train.py --data data/table.json \
    --out "$OUT/model.npy" > logs/train.log 2>&1
}

do_train
echo done
