import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from topology.generate_topology import load_topology, neighbors_of, render_compose

MAP = Path(__file__).resolve().parents[1] / "topology" / "topology.json"


def _is_connected(topology: dict) -> bool:
    adj = neighbors_of(topology)
    ids = list(adj.keys())
    seen = {ids[0]}
    stack = [ids[0]]
    while stack:
        cur = stack.pop()
        for nxt in adj[cur]:
            if nxt not in seen:
                seen.add(nxt)
                stack.append(nxt)
    return seen == set(ids)


def test_node_image_is_built_by_one_service_only():
    # Every node shares the contagion-node image. If each node service had its
    # own build section, `docker compose up --build` would build the same tag
    # in parallel and fail with "image already exists".
    compose = render_compose(load_topology(MAP))
    services = compose.split("\nservices:\n", 1)[1]
    blocks = services.split("\n\n")
    with_build = [b.split(":", 1)[0].strip() for b in blocks if "build:" in b]
    assert with_build == ["aggregator", "node-00"]
    assert "build:" not in compose.split("\nservices:\n", 1)[0]


def test_handmade_map_is_connected_with_positions():
    topo = load_topology(MAP)
    assert len(topo["nodes"]) == 25
    assert _is_connected(topo)
    assert all(0 <= n["x"] <= 1 and 0 <= n["y"] <= 1 for n in topo["nodes"])
    ids = {n["id"] for n in topo["nodes"]}
    assert all(a in ids and b in ids and a != b for a, b in topo["edges"])
    assert topo["patient_zero"] in ids


def test_compose_peers_match_the_map():
    topo = load_topology(MAP)
    compose = render_compose(topo)
    adj = neighbors_of(topo)
    for nid, peers in adj.items():
        assert f'  {nid}:\n' in compose
        assert f'      PEERS: "{",".join(peers)}"' in compose
