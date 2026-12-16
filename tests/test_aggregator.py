"""Tests for the aggregator's derived, display-only data: the infection
curve (one point per new median tick) and the per-game reset of it."""
import asyncio
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from aggregator.main import Aggregator

TOPOLOGY = {
    "nodes": [{"id": "node-00"}, {"id": "node-01"}, {"id": "node-02"}],
    "edges": [["node-00", "node-01"], ["node-01", "node-02"]],
    "patient_zero": "node-01",
}


def make_agg():
    return Aggregator(dict(TOPOLOGY), cure_runs_for_100=30, snipe_budget=6, cure_budget=6)


def status(agg, node, tick, state="HEALTHY", epoch=None):
    return {"type": "node_status", "node": node, "tick": tick, "state": state,
            "epoch": agg.epoch if epoch is None else epoch, "ts": 0,
            "tick_ms": agg.speed["tick_ms"], "paused": agg.speed["paused"]}


def feed(agg, events):
    async def go():
        for ev in events:
            await agg.ingest(ev)
    asyncio.run(go())


def test_series_appends_once_per_median_tick():
    agg = make_agg()
    feed(agg, [status(agg, n, 1) for n in ("node-00", "node-01", "node-02")])
    assert [p["tick"] for p in agg.series] == [1]
    feed(agg, [status(agg, n, 2) for n in ("node-00", "node-01", "node-02")])
    assert [p["tick"] for p in agg.series] == [1, 2]
    assert agg.series[-1]["HEALTHY"] == 3


def test_new_game_clears_series():
    agg = make_agg()
    feed(agg, [status(agg, n, 5) for n in ("node-00", "node-01", "node-02")])
    assert agg.series
    agg._clear_game()
    assert agg.series == []


def test_events_from_old_epoch_ignored():
    agg = make_agg()
    feed(agg, [status(agg, "node-00", 7, state="OVERT", epoch=agg.epoch + 1)])
    assert agg.node_states["node-00"]["state"] == "HEALTHY"
    assert agg.series == []


def test_runs_lost_in_a_dead_node_are_not_evidence_against_it():
    agg = make_agg()
    feed(agg, [
        {"type": "cure_run_result", "node": "node-00", "run_id": "a", "success": False,
         "died_at": "node-00", "reason": "dead_node", "epoch": agg.epoch},
        {"type": "cure_run_result", "node": "node-01", "run_id": "b", "success": False,
         "died_at": "node-01", "reason": "relay_drop", "epoch": agg.epoch},
    ])
    assert agg.death_point_counts == {"node-01": 1}


def test_negative_budget_means_unlimited_actions():
    agg = Aggregator(dict(TOPOLOGY), cure_runs_for_100=30, snipe_budget=-1, cure_budget=-1)
    for _ in range(50):
        assert agg.has_budget("snipe")
        agg.spend("snipe")
    assert agg.game_status()["snipe_remaining"] is None


def test_limited_budget_runs_out():
    agg = make_agg()  # 6 snipes
    for _ in range(6):
        agg.spend("snipe")
    assert not agg.has_budget("snipe")
    assert agg.has_budget("cure")


def test_actions_recharge_for_a_couple_of_days():
    agg = make_agg()
    feed(agg, [status(agg, n, 10) for n in ("node-00", "node-01", "node-02")])
    assert agg.cooldown_left("cure") == 0
    agg.spend("cure")
    assert agg.cooldown_left("cure") == agg.cooldown["cure"] == 2
    feed(agg, [status(agg, n, 11) for n in ("node-00", "node-01", "node-02")])
    assert agg.cooldown_left("cure") == 1
    feed(agg, [status(agg, n, 12) for n in ("node-00", "node-01", "node-02")])
    assert agg.cooldown_left("cure") == 0


def test_snipe_and_cure_recharge_separately():
    agg = make_agg()
    agg.spend("snipe")
    assert agg.cooldown_left("snipe") == 2
    assert agg.cooldown_left("cure") == 0


def test_shooting_a_node_does_not_raise_its_suspicion():
    agg = make_agg()
    feed(agg, [
        {"type": "alert_raised", "node": "node-00", "about": "node-01", "reason": "unresponsive", "epoch": agg.epoch},
        {"type": "state_change", "node": "node-01", "from_state": "HEALTHY", "to": "DEAD", "cause": "snipe", "epoch": agg.epoch},
        {"type": "alert_raised", "node": "node-02", "about": "node-01", "reason": "unresponsive", "epoch": agg.epoch},
    ])
    assert agg.alerts_about == {"node-01": 1}  # only the one from before the shot


def _everyone(agg, states):
    for nid, s in zip(("node-00", "node-01", "node-02"), states):
        agg.node_states[nid] = {"state": s, "ts": 0}
    agg.started = True


def test_lost_when_nobody_healthy_is_left_even_if_some_are_still_covert():
    agg = make_agg()
    _everyone(agg, ["INCUBATING", "OVERT", "DEAD"])
    assert agg.game_status()["loss"] is True


def test_not_lost_while_the_cure_can_still_save_them():
    agg = make_agg()
    _everyone(agg, ["INCUBATING", "OVERT", "DEAD"])
    agg.successful_run_ids = {str(i) for i in range(agg.cure_runs_for_100)}
    assert agg.game_status()["loss"] is False


def test_not_lost_while_someone_healthy_remains():
    agg = make_agg()
    _everyone(agg, ["INCUBATING", "OVERT", "HEALTHY"])
    assert agg.game_status()["loss"] is False


def test_new_game_starts_at_normal_speed():
    agg = make_agg()
    normal = agg.speed["tick_ms"]
    agg.speed["tick_ms"] = 400  # an odd speed, matching no speed button
    agg.send_to_all = lambda *_args, **_kw: asyncio.sleep(0)  # no network here
    asyncio.run(agg.new_game())
    assert agg.speed == {"tick_ms": normal, "paused": True}
