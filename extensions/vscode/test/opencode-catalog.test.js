'use strict';
// OpenCode and CLike's catalog (opencode-catalog.js): the catalog's local models reach OpenCode through
// OPENCODE_CONFIG_CONTENT, the model menu is what `opencode models` lists, and a model OpenCode does
// not know is refused before the run, as for Codex.
const test = require('node:test');
const assert = require('node:assert/strict');

const oc = require('../opencode-catalog');
const { validateAgentModel, agentModelListMessage } = require('../agent-model-validation');

const PROVIDER = {
  clike: {
    npm: '@ai-sdk/openai-compatible', name: 'CLike catalog',
    options: { baseURL: 'http://127.0.0.1:8100/v1', apiKey: 'EMPTY' },
    models: { 'local-coder': { id: 'default_model', name: 'local-coder (CLike catalog)', options: { top_k: 20 } } },
  },
};
const DOC = { schema_version: 'clike.opencode_config.v1', config: { provider: PROVIDER }, models: ['clike/local-coder'] };

test.beforeEach(() => oc._resetForTests());

test('the catalog providers go in OPENCODE_CONFIG_CONTENT', () => {
  const env = oc.opencodeEnv(DOC, {});
  assert.deepEqual(JSON.parse(env.OPENCODE_CONFIG_CONTENT), { provider: PROVIDER });
});

test('a value the user exports is kept and wins on a clash; one that is not JSON is left alone', () => {
  const theirs = { theme: 'x', provider: { clike: { options: { baseURL: 'http://mine' } }, mine: { npm: 'p' } } };
  const merged = JSON.parse(oc.opencodeEnv(DOC, { OPENCODE_CONFIG_CONTENT: JSON.stringify(theirs) }).OPENCODE_CONFIG_CONTENT);
  assert.equal(merged.theme, 'x');
  assert.deepEqual(merged.provider.clike, theirs.provider.clike);
  assert.deepEqual(merged.provider.mine, theirs.provider.mine);
  assert.deepEqual(oc.opencodeEnv(DOC, { OPENCODE_CONFIG_CONTENT: '{not json' }), {});
  assert.deepEqual(oc.opencodeEnv(DOC, { OPENCODE_CONFIG_CONTENT: '[1]' }), {});
});

test('no catalog model, no variable', () => {
  assert.deepEqual(oc.opencodeEnv(null, {}), {});
  assert.deepEqual(oc.opencodeEnv({ ...DOC, config: {} }, {}), {});
});

test('the configuration is fetched once a minute and survives the services going down', async () => {
  let calls = 0;
  const fetchJson = async () => { calls += 1; if (calls > 1) throw new Error('down'); return DOC; };
  assert.equal(await oc.fetchOpencodeConfig(fetchJson, 'http://o'), DOC);
  assert.equal(await oc.fetchOpencodeConfig(fetchJson, 'http://o'), DOC);
  assert.equal(calls, 1);
  assert.equal(await oc.fetchOpencodeConfig(fetchJson, 'http://o', { force: true }), DOC, 'the last good one');
  oc._resetForTests();
  assert.equal(await oc.fetchOpencodeConfig(async () => ({ detail: 'x' }), 'http://o'), null);
});

test('the models are those OpenCode lists with the same environment, the catalog first', async () => {
  let seen;
  const run = (cmd, args, opts, cb) => { seen = { cmd, args, env: opts.env }; cb(null, 'opencode/big-pickle\nclike/local-coder\nnot a model\n'); };
  const env = oc.opencodeEnv(DOC, {});
  const r = await oc.listOpencodeModels({ command: 'opencode', env, run });
  assert.deepEqual(r, { models: ['clike/local-coder', 'opencode/big-pickle'] });
  assert.deepEqual(seen.args, ['models']);
  assert.equal(seen.env.OPENCODE_CONFIG_CONTENT, env.OPENCODE_CONFIG_CONTENT);
});

test('OpenCode missing or failing says what to do', async () => {
  const missing = await oc.listOpencodeModels({ run: (c, a, o, cb) => cb(Object.assign(new Error('spawn'), { code: 'ENOENT' })) });
  assert.equal(missing.error, 'not_installed');
  assert.match(oc.opencodeProblem(missing), /npm i -g opencode-ai/);
  const failed = await oc.listOpencodeModels({ force: true, run: (c, a, o, cb) => cb(new Error('bad config')) });
  assert.match(oc.opencodeProblem(failed), /opencode models/);
  assert.equal(oc.opencodeProblem({ models: [] }), '');
});

test('a model OpenCode does not list is refused with the closest one', () => {
  const models = ['clike/local-coder', 'opencode/big-pickle'];
  assert.equal(validateAgentModel({ executorId: 'opencode', model: 'clike/local-coder', opencodeModels: models }).ok, true);
  const bad = validateAgentModel({ executorId: 'opencode', model: 'clike/localcoder', opencodeModels: models });
  assert.equal(bad.ok, false);
  assert.equal(bad.suggestion, 'clike/local-coder');
  assert.match(bad.message, /Available: clike\/local-coder, opencode\/big-pickle/);
  assert.equal(validateAgentModel({ executorId: 'opencode', model: 'x/y', opencodeModels: null }).unchecked, true);
});

test('/agent-model list shows the OpenCode models or why there are none', () => {
  assert.match(agentModelListMessage({ opencode: { models: ['clike/local-coder'] } }), /OpenCode: clike\/local-coder/);
  assert.match(agentModelListMessage({ opencode: { models: null, problem: 'OpenCode is not installed' } }), /OpenCode: OpenCode is not installed/);
});

test('no local agent for the chat: every agent is named with its reason', () => {
  const ex = require('../local-agent-executors');
  const settings = {
    localAgentEnabled: true, claudeCodeEnabled: false, claudeCodeCommand: 'claude',
    codexEnabled: true, codexCommand: 'clike-no-such-codex', opencodeEnabled: true, opencodeCommand: 'clike-no-such-opencode',
  };
  const msg = ex.describeLocalAgentUnavailability(settings, 'free');
  assert.match(msg, /Claude Code: turned off in the settings/);
  assert.match(msg, /Codex: clike-no-such-codex not found/);
  assert.match(msg, /OpenCode: clike-no-such-opencode not found/);
  assert.match(ex.describeLocalAgentUnavailability(settings, 'kit'), /OpenCode: clike-no-such-opencode not found/);
});

test('the chat mode decides what OpenCode may do, and the user cannot widen the rule of CLike', () => {
  assert.deepEqual(oc.opencodeModePermission('free', 'generated/x'), { edit: 'deny', bash: 'deny', webfetch: 'deny' });
  // the whole generated area: a conversation goes on with the files of an earlier message's folder
  assert.deepEqual(oc.opencodeModePermission('coding', 'generated/x/').edit, { '*': 'deny', 'generated/**': 'allow' });
  assert.deepEqual(oc.opencodeModePermission('harper', './generated\\h').edit, { '*': 'deny', 'generated/**': 'allow' });
  for (const bad of ['', '../out', 'generated/../..']) assert.equal(oc.opencodeModePermission('coding', bad).edit, 'deny', bad);
  const theirs = { permission: { edit: 'allow', bash: 'allow' }, provider: { mine: { npm: 'p' } } };
  const env = oc.opencodeEnv(DOC, { OPENCODE_CONFIG_CONTENT: JSON.stringify(theirs) }, { permission: oc.opencodeModePermission('free') });
  const merged = JSON.parse(env.OPENCODE_CONFIG_CONTENT);
  assert.equal(merged.permission.edit, 'deny');
  assert.equal(merged.permission.bash, 'deny');
  assert.ok(merged.provider.mine && merged.provider.clike);
  assert.ok(JSON.parse(oc.opencodeEnv(null, {}, { permission: { edit: 'deny' } }).OPENCODE_CONFIG_CONTENT).permission, 'permission even without catalog models');
});

test('OpenCode chat turns: run --format json, then the same session', () => {
  const { buildAgentChatArgs, newSession } = require('../agent-chat');
  const modelArgs = ['--model', 'clike/local-coder'];
  assert.deepEqual(buildAgentChatArgs({ executorId: 'opencode', mode: 'free', modelArgs, session: newSession('opencode') }),
    ['run', '--format', 'json', '--model', 'clike/local-coder']);
  assert.deepEqual(buildAgentChatArgs({ executorId: 'opencode', mode: 'coding', modelArgs, session: { id: 'ses_1', started: true }, approvals: true }),
    ['run', '--format', 'json', '--model', 'clike/local-coder', '--session', 'ses_1']);
  const ex = require('../local-agent-executors');
  for (const phase of ['free', 'coding']) assert.equal(ex.localAgentSupportsPhase('opencode', phase, {}), true, phase);
});
