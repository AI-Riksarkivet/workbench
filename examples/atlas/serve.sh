#!/usr/bin/env bash
# Write the example's tables into a folder and serve the atlas of them: serve.sh <folder> <port> [app.py's options]
set -euo pipefail
cd "$(dirname "$0")/../.."
folder=$1 port=$2
shift 2
uv run --frozen --all-packages python -m examples.atlas.seed "$folder"
exec uv run --frozen --all-packages python -m examples.atlas.app "$folder/recordings.lance" --x x --y y --document recording --key part \
	--cluster cluster --channel topic --channel language --number seconds --number year \
	--pictures "$folder/pictures.lance" --port "$port" "$@"
