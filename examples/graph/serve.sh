#!/usr/bin/env bash
# Write the example's tables into a folder and serve the graph of them: serve.sh <folder> <port> [app.py's options]
set -euo pipefail
cd "$(dirname "$0")/../.."
folder=$1 port=$2
shift 2
uv run --frozen --all-packages python -m examples.graph.seed "$folder"
exec uv run --frozen --all-packages python -m examples.graph.app "$folder" --port "$port" "$@"
