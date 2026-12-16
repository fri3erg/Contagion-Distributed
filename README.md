# Contagion Protocol

Project for the Distributed Systems course (UniBo, A.Y. 2025/2026).

A zombie-outbreak game where every node of the network is a separate
process in its own Docker container. Nodes talk to their neighbours only
over the network (UDP heartbeats, TCP for trusted syncs), and the
infection, the cure relay and the alerts all spread node to node. There
is no central game server: a small aggregator only collects events for
the dashboard and forwards the player's commands.

The full project description is in [docs/SPEC.md](docs/SPEC.md).

## Running it

You need Docker with Docker Compose (Docker Desktop works).

```
git clone <repo-url>
cd Contagion-Distributed
docker compose up --build
```

The first build takes a minute or two. Then open http://localhost:8000,
choose a trust threshold and press **Start game**.

To stop everything:

```
docker compose down
```

## Playing

One node starts secretly infected. After a while infected nodes turn
into zombies, which you can see on the map. Hidden infections you have to
guess from the evidence on each node:

- ✗ cure runs that got lost at that node
- ! alerts its neighbours raised about it

Healthy nodes also pick up some evidence from normal packet loss, so
nothing is certain. Drag the **snipe** tool onto a node to shoot it (it
dies either way). The **cure** tool fills up as research progresses;
once it's ready, drag it onto a node to cure it (it kills the node if it
was healthy). There's no limit on either, but every mistake costs a
survivor. The trust threshold decides which links use the reliable TCP
channel (shown as moving blue dashes, the only way cure couriers travel): more trust makes the cure
faster but helps zombies spread.

The game ends when the infection is gone or when every node left has
turned. You can pause, change speed (1× is 5 seconds per tick) and
restart from the toolbar. Drag the red pin on the bulletin to make it
taller or shorter.

The **admin view** checkbox also shows which nodes are secretly infected,
and opens the details of a node you click (its trust in each neighbour, its
counters, what others observed about it) in a strip under the map.

## Configuration

The map is hand-made: `topology/topology.json` lists the 25 nodes, where
each one sits on the map, and the links between them. After editing it, or
the balance values in `TUNABLES` at the top of the script below, regenerate
`docker-compose.yml`:

```
python topology/generate_topology.py
```

For experiments, `--random --nodes 40` generates a random network of any
size into separate files (`topology/random_topology.json`,
`docker-compose.random.yml`), leaving the map alone.

## Tests

```
pip install -r requirements.txt pytest
python -m pytest tests
```

## Layout

```
node/        the node process (one per container)
aggregator/  event collector, command proxy, serves the dashboard
dashboard/   the web page
topology/    topology and docker-compose generator
tests/       unit tests
docs/        project spec
```
