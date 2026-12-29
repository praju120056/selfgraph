from __future__ import annotations

import pytest
from helpers import cli, make_store, mcp_session, run, unique_ns

from selfgraph import Extraction, SelfGraph, _ops
from selfgraph.cli import build_parser, dispatch
from selfgraph.errors import ExtractionError, ValidationError


class Links:
    broken = False

    async def extract(self, document):
        if self.broken:
            raise ExtractionError("model is down")
        name = document.text.split()[0]
        ends = [{"type": "Tool", "name": name}, {"type": "City", "name": "Oslo"}]
        link = {"from_entity": f"tool:{name}", "type": "RUNS_IN", "to_entity": "city:oslo"}
        return Extraction.model_validate({"entities": ends, "relations": [link]})


def graph(extractor=None) -> SelfGraph:
    return SelfGraph(make_store(), namespace=unique_ns("later-cli"), extractor=extractor or Links())


def tools(g: SelfGraph) -> list[str]:
    return sorted(r.from_entity for r in run(g.relations.list()).items)


def lint(g: SelfGraph) -> dict[str, list[str]]:
    return {issue.code: issue.sample for issue in run(g.readiness()).lint if issue.code.startswith("facts_")}


def test_sync_saves_every_file_first_and_then_builds_their_facts(tmp_path, capsys):
    folder = tmp_path / "notes"
    folder.mkdir()
    for name in ("Alpha", "Beta"):
        (folder / f"{name}.md").write_text(f"{name} runs in Oslo")
    extractor = Links()
    g = graph(extractor)
    argv = ["sync", str(folder), "--facts-later", "--at-once", "2"]
    out = cli(g, argv, capsys)
    assert [(s["status"], s["result"]["counts"]["relations"]) for s in out["sources"]] == [("added", 1), ("added", 1)]
    assert tools(g) == ["tool:alpha", "tool:beta"] and lint(g) == {}
    again = cli(g, argv, capsys)
    assert again["sources"] == [] and again["counts"]["unchanged"] == 2
    (folder / "Beta.md").write_text("Gamma runs in Oslo")
    assert [s["status"] for s in cli(g, [*argv, "--dry-run"], capsys)["sources"]] == ["updated"]
    assert tools(g) == ["tool:alpha", "tool:beta"] and lint(g) == {}
    extractor.broken = True
    args = build_parser().parse_args(argv)
    run(dispatch(g, args))
    assert '"failed"' in capsys.readouterr().out
    assert tools(g) == ["tool:alpha"] and lint(g) == {"facts_failed": ["notes/Beta.md"]}
    extractor.broken = False
    assert cli(g, ["build-facts"], capsys)["sources"] == []
    out = cli(g, ["build-facts", "--retry-failed", "--limit", "1"], capsys)
    assert [s["status"] for s in out["sources"]] == ["added"] and tools(g) == ["tool:alpha", "tool:gamma"]


def test_a_renamed_file_moves_with_its_facts_and_a_waiting_one_is_saved_again():
    g = graph(broken := Links())
    text, sync = "Alpha runs in Oslo", {"folder": "notes", "remove_missing": True, "facts": "later"}
    run(g.insert.sync({"a": text}, **sync))
    assert [(s.source_id, s.status) for s in run(g.insert.sync({"b": text}, **sync)).sources] == [
        ("a", "removed"),
        ("b", "added"),
    ]
    assert lint(g) == {"facts_waiting": ["b"]}
    assert len(run(g.insert.build_facts()).sources) == 1 and tools(g) == ["tool:alpha"]
    broken.broken = True
    assert [(s.source_id, s.status) for s in run(g.insert.sync({"c": text}, **sync)).sources] == [("c", "moved")]
    assert tools(g) == ["tool:alpha"] and lint(g) == {}


def test_sync_later_leaves_given_facts_alone_and_brings_a_retired_file_back():
    g, text = graph(), "Alpha runs in Oslo"
    given = {"entities": [{"type": "Tool", "name": "Hand"}, {"type": "City", "name": "Oslo"}]}
    given["relations"] = [{"from_entity": "tool:hand", "type": "RUNS_IN", "to_entity": "city:oslo"}]
    run(g.insert.text(text, source_id="a", facts=given))
    run(g.insert.text(text, source_id="b"))
    run(g.sources.retire("b"))
    done = run(g.insert.sync({"a": text, "b": text}, facts="later")).sources
    assert [(s.source_id, s.status) for s in done] == [("a", "unchanged"), ("b", "added")]
    assert lint(g) == {"facts_waiting": ["b"]} and tools(g) == ["tool:hand"]
    run(g.insert.build_facts())
    assert tools(g) == ["tool:alpha", "tool:hand"]


def test_insert_text_facts_later_waits_for_build_facts(capsys):
    g = graph()
    cli(g, ["insert", "text", "Alpha runs in Oslo", "--source-id", "a", "--facts-later"], capsys)
    assert tools(g) == [] and lint(g) == {"facts_waiting": ["a"]}
    assert len(cli(g, ["build-facts"], capsys)["sources"]) == 1 and tools(g) == ["tool:alpha"]


@pytest.mark.parametrize("command", ["build-facts", "sync"])
def test_a_build_after_a_crash_says_what_it_skipped(command, tmp_path, capsys, caplog):
    (tmp_path / "Beta.md").write_text("Beta runs in Oslo")
    g = graph()
    run(g.insert.text("Alpha runs in Oslo", source_id="a", facts="later"))
    run(g.insert._claim(iter(run(_ops.waiting_versions(g.store, g.namespace))), []))
    argv = ["build-facts"] if command == "build-facts" else ["sync", str(tmp_path), "--facts-later"]
    run(dispatch(g, build_parser().parse_args(argv)))
    assert '"facts_claimed"' in capsys.readouterr().out
    assert any(m.startswith("facts_claimed: 1 waiting source(s) skipped") for m in caplog.messages)
    assert lint(g) == {"facts_waiting": ["a"]}


def test_sync_shows_what_the_build_added_and_what_an_earlier_run_left(tmp_path, capsys):
    argv = ["sync", str(tmp_path), "--facts-later"]
    g, normal = graph(), graph()
    seen = []
    for name in ("Alpha", "Beta"):
        (tmp_path / "a.md").write_text(f"{name} runs in Oslo")
        [ours], [theirs] = (cli(one, args, capsys)["sources"] for one, args in ((g, argv), (normal, argv[:2])))
        assert ours["source_diff"] == theirs["source_diff"] and ours["status"] == theirs["status"]
        seen.append([len(ours["source_diff"][k]) for k in ("added", "retired")])
    assert seen == [[1, 0], [1, 1]]
    (tmp_path / "a.md").write_text("Gamma runs in Oslo")
    saved = {"source_id": f"{tmp_path.name}/a.md", "replace_source": True, "facts": "later"}
    run(g.insert.text("Gamma runs in Oslo", **saved))
    [left] = cli(g, argv, capsys)["sources"]
    assert left["status"] == "updated" and len(left["source_diff"]["added"]) == 1


@pytest.mark.parametrize(
    "flags",
    [
        ["--at-once", "2"],
        ["--facts-later", "--resolver", "exact"],
        ["--facts-later", "--at-once", "0"],
        ["--facts-later", "--at-once", "0", "--dry-run"],
    ],
)
def test_sync_refuses_flags_that_do_not_fit(tmp_path, flags):
    (tmp_path / "a.md").write_text("Alpha runs in Oslo")
    g = graph()
    with pytest.raises(ValidationError, match="needs --facts-later|settings of the graph that builds|at least 1"):
        run(dispatch(g, build_parser().parse_args(["sync", str(tmp_path), *flags])))
    assert run(g.insert.waiting()) == []


def test_insert_text_refuses_facts_with_facts_later(tmp_path):
    (tmp_path / "facts.json").write_text('{"entities": []}')
    argv = ["insert", "text", "Alpha", "--facts-later", "--facts", str(tmp_path / "facts.json")]
    with pytest.raises(ValidationError, match="saves a text without facts"):
        run(dispatch(graph(), build_parser().parse_args(argv)))


def test_mcp_saves_a_text_and_builds_its_facts():
    async def main(srv):
        saved = await srv.insert_text("Mara Lind owns the Billing Service.", source_id="a", facts_later=True)
        assert saved["relations"] == []
        issues = {issue["code"]: issue for issue in (await srv.check_readiness())["lint"]}
        assert issues["facts_waiting"]["sample"] == ["a"]
        built = await srv.build_facts(at_once=2)
        assert [s["status"] for s in built["sources"]] == ["added"] and built["sources"][0]["result"]["relations"]
        assert "facts_waiting" not in {issue["code"] for issue in (await srv.check_readiness())["lint"]}
        with pytest.raises(ValidationError) as caught:
            await srv.insert_text("a", facts={"entities": []}, facts_later=True)
        assert caught.value.field == "facts_later"

    with mcp_session("later-mcp", tools="core") as srv:
        run(main(srv))
