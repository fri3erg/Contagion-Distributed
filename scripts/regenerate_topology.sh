#!/usr/bin/env bash
# Regenerate docker-compose.yml from the hand-made map (topology/topology.json).
# Pass through any flags topology/generate_topology.py accepts, e.g. a random
# network for experiments:
#   ./scripts/regenerate_topology.sh --random --nodes 40 --seed 7
set -euo pipefail
cd "$(dirname "$0")/.."
python3 topology/generate_topology.py "$@"
