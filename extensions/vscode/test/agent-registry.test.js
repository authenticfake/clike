'use strict';
// The local agents are declared once (agent-registry.js). These checks fail when a list, a setting or another
// component drifts from it — the way agents were forgotten in messages, menus and completions before.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const reg = require('../agent-registry');
const ex = require('../local-agent-executors');

const ROOT = path.join(__dirname, '..');
const REPO = path.join(ROOT, '..', '..');
const read = (p) => fs.readFileSync(p, 'utf8');

test('every agent declares what the rest of CLike reads', () => {
  for (const a of reg.AGENTS) {
    for (const k of ['id', 'alias', 'label', 'badge', 'install', 'login']) assert.ok(a[k], `${a.id}.${k}`);
    for (const k of ['enabled', 'command', 'model', 'effort', 'timeout']) {
      assert.ok(a.settings[k], `${a.id}.settings.${k}`);
      assert.ok(a.snapshot[k], `${a.id}.snapshot.${k}`);
    }
  }
  assert.equal(new Set(reg.AGENT_IDS).size, reg.AGENTS.length);
  assert.equal(new Set(reg.AGENT_ALIASES).size, reg.AGENTS.length);
});

test('its settings exist in package.json and the settings snapshot reads them by those keys', () => {
  const props = JSON.parse(read(path.join(ROOT, 'package.json'))).contributes.configuration.properties;
  // cfg() lives in ext-settings.js (split out of extension.js)
  const ext = ['extension.js', ...fs.readdirSync(ROOT).filter((f) => /^ext-.*\.js$/.test(f)).sort()]
    .map((f) => read(path.join(ROOT, f))).join('\n');
  for (const a of reg.AGENTS) {
    for (const [field, key] of Object.entries(a.settings)) {
      assert.ok(props[`clike.${key}`], `package.json lacks clike.${key} (${a.id}.${field})`);
      const snap = a.snapshot[field];
      const read1 = new RegExp(`${snap}: (c\\.get|explicitSetting\\(c,) ?\\(?'${key.replace(/\./g, '\\.')}'`);
      assert.match(ext, read1, `cfg() must read ${snap} from clike.${key}`);
    }
  }
});

test('ids and aliases normalize to the id, anything else to auto', () => {
  for (const a of reg.AGENTS) {
    assert.equal(ex.normalizeLocalAgentExecutor(a.id), a.id);
    assert.equal(ex.normalizeLocalAgentExecutor(a.alias.toUpperCase()), a.id);
    assert.equal(ex.buildLocalAgentDisplayLabel(a.alias), a.label);
    assert.equal(ex.timeoutSettingKey(a.id), `clike.${a.settings.timeout}`);
    assert.equal(ex.enabledSettingKey(a.id, { localAgentEnabled: true }), `clike.${a.settings.enabled}`);
    assert.equal(ex.getExecutorConfig(a.id, {}).command, a.defaults.command, 'the default command when unset');
  }
  assert.equal(ex.normalizeLocalAgentExecutor('gemini'), 'auto');
  assert.equal(ex.enabledSettingKey('opencode', { localAgentEnabled: false }), 'clike.localAgent.enabled');
  assert.deepEqual([...ex.HARPER_EXECUTORS], reg.AGENT_IDS);
  assert.deepEqual([...ex.CHAT_EXECUTORS], reg.AGENTS.filter((a) => a.chat).map((a) => a.id));
});

test('the chat commands, their completion and the Cockpit offer exactly the registry agents', () => {
  const { completeSlash } = require('../slash-complete');
  const labels = (r) => r.items.map((i) => i.label);
  assert.deepEqual(labels(completeSlash('/agent-default ')), [...reg.AGENT_ALIASES, 'auto']);
  assert.deepEqual(labels(completeSlash('/agent-model ')), ['list', ...reg.AGENT_ALIASES]);
  assert.deepEqual(labels(completeSlash('/autopilot --executor ')), ['cloud', ...reg.AGENT_ALIASES]);
  const { buildBrowserSlashCompleteSource } = require('../slash-complete');
  assert.ok(buildBrowserSlashCompleteSource().includes(JSON.stringify(reg.agentChoices())));
  assert.match(read(path.join(ROOT, 'chat-ui.js')), /var CLIKE_AGENTS = \$\{JSON\.stringify\(agentChoices\(\)\)\};/);
  const { executorState } = require('../autopilot');
  for (const a of reg.AGENTS) assert.equal(executorState(a.alias).localAgentExecutor, a.id);
});

test('the orchestrator, the benchmark and the autopilot scripts know the same agents', () => {
  const common = read(path.join(REPO, 'orchestrator/services/local_agent/common.py'));
  const tuple = /LOCAL_EXECUTORS = \(([^)]*)\)/.exec(common)[1].match(/"([a-z_]+)"/g).map((x) => x.slice(1, -1));
  assert.deepEqual(tuple, reg.AGENT_IDS, 'orchestrator LOCAL_EXECUTORS');
  for (const id of reg.AGENT_IDS) assert.match(common, new RegExp(`"${id}": \\[`), `orchestrator _INVOCATION_ARGS lacks ${id}`);
  const bench = /"--executor", choices=\[([^\]]*)\]/.exec(read(path.join(REPO, 'benchmark/run_benchmark.py')))[1];
  assert.deepEqual(bench.match(/"([a-z_]+)"/g).map((x) => x.slice(1, -1)), reg.AGENT_IDS, 'benchmark --executor choices');
  const sh = /case "\$EXECUTOR" in ([^)]*)\)/.exec(read(path.join(REPO, 'scripts/clike-autopilot.sh')))[1].split('|');
  for (const alias of reg.AGENT_ALIASES) assert.ok(sh.includes(alias), `clike-autopilot.sh lacks ${alias}`);
  const ps = read(path.join(REPO, 'scripts/clike-autopilot.ps1'));
  for (const alias of reg.AGENT_ALIASES) assert.match(ps, new RegExp(`'${alias}'`), `clike-autopilot.ps1 lacks ${alias}`);
});
