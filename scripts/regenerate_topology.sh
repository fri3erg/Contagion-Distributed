#!/usr/bin/env bash
# Regenerate docker-compose.yml from the hand-made map (topology/topology.json).
set -euo pipefail
cd "$(dirname "$0")/.."
python3 topology/generate_topology.py "$@"
