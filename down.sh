#!/usr/bin/env bash
# Tear everything down and free all RAM (deletes the whole cluster).
set -euo pipefail
echo "==> Deleting k3d cluster 'r2r'..."
k3d cluster delete r2r
echo "Done. Nothing from this lab is left running."
