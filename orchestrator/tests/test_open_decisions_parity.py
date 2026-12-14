"""SPEC decides ordinary choices, PLAN marks only owner questions as blockers, KIT never stops on an open
detail: the same rule for the cloud model and the local agents (ShortLink: 8 open decisions, a KIT
without code)."""

from pathlib import Path

from services.phase_definitions import phase_definition, phase_text

PHASES = Path(__file__).resolve().parents[1] / "phases"


def _cloud(phase: str) -> str:
    return (PHASES / phase / "cloud_system.md").read_text(encoding="utf-8")


def _one(lines, marker):
    [line] = [line for line in lines if marker in line]
    return line


def test_spec_decides_ordinary_choices_for_cloud_and_agent():
    rule = _one(phase_definition("spec")["local_agent"]["hard_rules"], "Decide, do not defer")
    assert rule in _cloud("spec")
    assert "OPEN-01" in rule and "Assumptions" in rule


def test_plan_marks_only_owner_questions_as_blockers_for_cloud_and_agent():
    line = _one(phase_definition("plan")["local_agent"]["prompt_lines"], "kit_ready")
    rule = line.split("reqs[].blockers. ", 1)[1]
    assert rule in _cloud("plan")
    assert '"kit_ready": true' in _cloud("plan") and '"blockers": []' in _cloud("plan")


def test_kit_never_stops_on_an_open_detail_for_cloud_and_agent():
    line = _one(phase_text("_shared")["render_compact_local_agent_prompt.kit_rules"], "not a reason to stop")
    assert line.removeprefix("- ") in _cloud("kit")


def test_kit_checks_never_wait_for_a_person_nor_reach_reserved_hosts_for_cloud_and_agent():
    line = _one(phase_text("_shared")["render_compact_local_agent_prompt.kit_rules"], "waits for a person")
    assert line.removeprefix("- ") in _cloud("kit")
    assert "reserved hosts" in line


def test_kit_tests_intercept_network_calls_scoped_for_cloud_and_agent():
    line = _one(phase_text("_shared")["render_compact_local_agent_prompt.kit_rules"], "hold, delay or fail a network call")
    assert line.removeprefix("- ") in _cloud("kit")


def _decoded_text(value) -> str:
    """Every string of a snapshot, JSON documents embedded as strings decoded too."""
    import json

    out = []

    def walk(v):
        if isinstance(v, dict):
            for x in v.values():
                walk(x)
        elif isinstance(v, list):
            for x in v:
                walk(x)
        elif isinstance(v, str):
            out.append(v)
            if v.lstrip()[:1] in "{[":
                try:
                    walk(json.loads(v))
                except ValueError:
                    pass

    walk(value)
    return "\n".join(out)


def test_the_kit_rules_reach_the_cloud_model_and_the_local_agents_alike():
    """P1: the rules that decide a KIT's verdict (ACCEPTANCE.json, MODIFIED/supersedes, test support,
    free ports, runtimes, the sandbox) reached only the local agents; the cloud KIT wrote ACCEPTANCE.json
    without its format. One text now, kit/text.yaml kit.shared_rules, in both."""
    import json

    from services.kit_repair import kit_shared_rules, kit_shared_rules_section

    golden = Path(__file__).resolve().parent / "golden" / "snapshots"
    cloud = _decoded_text(json.loads((golden / "kit__cloud__native.json").read_text(encoding="utf-8")))
    agent = _decoded_text(json.loads((golden / "kit__local__native.json").read_text(encoding="utf-8")))
    shared = phase_text("kit")["kit.shared_rules"]
    assert shared and any("ACCEPTANCE.json" in r for r in shared) and any("supersedes" in r for r in shared)
    for rule, rendered in zip(shared, kit_shared_rules("REQ-001")):
        assert rendered in cloud, rendered[:80]
        assert rule in agent, rule[:80]
    assert kit_shared_rules_section("REQ-001").startswith("## KIT rules (the same for every executor)")


def test_the_cloud_kit_asks_for_one_output_format():
    """P2: the system prompt asked for `file:/runs/kit/...` blocks, the user message for BEGIN_FILE."""
    import json

    golden = Path(__file__).resolve().parent / "golden" / "snapshots"
    cloud = json.dumps(json.loads((golden / "kit__cloud__native.json").read_text(encoding="utf-8")))
    assert "file:/runs/kit" not in cloud and "BEGIN_FILE runs/kit/" in cloud


def test_a_cloud_repair_ends_with_the_failures():
    """P5: the failed checks are the last thing the model reads before it answers."""
    from services.cloud_prompt.messages import _kit_repair_section  # noqa: F401  (the section exists)

    source = (Path(__file__).resolve().parents[1] / "services" / "cloud_prompt" / "messages.py").read_text(encoding="utf-8")
    tail = source[source.index("def build_"):] if "def build_" in source else source
    assert tail.rindex("_kit_repair_section(repair") > tail.rindex("kit_self_check_section(str(targets[0]))")
