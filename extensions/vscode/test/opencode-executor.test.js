'use strict';
// OpenCode, the third local executor of the Harper phases: the same contract as Claude Code and Codex
// (package in, files in the workspace, machine-readable run out). The events below were captured
// from `opencode run --format json` 1.19.6.
const test = require('node:test');
const assert = require('node:assert/strict');

const ex = require('../local-agent-executors');
const { createAgentStreamParser } = require('../agent-chat');
const { extractSessionId, resumeArgs } = require('../agent-sessions');
const { sanitizeInvocationArgs } = require('../local-agent-write-policy');
const { validateAgentModel } = require('../agent-model-validation');

const RUN = [
  '{"type":"step_start","timestamp":1,"sessionID":"ses_abc","part":{"type":"step-start"}}',
  '{"type":"tool_use","timestamp":2,"sessionID":"ses_abc","part":{"type":"tool","tool":"write","state":{"status":"completed","input":{"content":"print(1)\\n","filePath":"/w/hello.py"}}}}',
  '{"type":"step_finish","timestamp":3,"sessionID":"ses_abc","part":{"reason":"tool-calls","type":"step-finish","tokens":{"total":11409,"input":9651,"output":71,"reasoning":23,"cache":{"write":0,"read":1664}},"cost":0.002}}',
  '{"type":"text","timestamp":4,"sessionID":"ses_abc","part":{"type":"text","text":"DONE"}}',
  '{"type":"step_finish","timestamp":5,"sessionID":"ses_abc","part":{"reason":"stop","type":"step-finish","tokens":{"total":11428,"input":9761,"output":3,"reasoning":0,"cache":{"write":0,"read":1664}},"cost":0.001}}',
].join('\n');

const SETTINGS = { localAgentEnabled: true, opencodeEnabled: true, opencodeModel: 'local/qwen3-coder', opencodeVariant: 'high' };

test('OpenCode runs every Harper phase and the Free and Coding chat, as the other agents', () => {
  for (const phase of ['idea', 'spec', 'plan', 'kit', 'eval', 'finalize', 'extend', 'free', 'coding']) {
    assert.equal(ex.localAgentSupportsPhase('opencode', phase), true, phase);
  }
  assert.deepEqual(ex.CHAT_EXECUTORS, ['claude_code', 'gpt_codex', 'opencode']);
  assert.equal(ex.normalizeLocalAgentExecutor('OpenCode'), 'opencode');
  assert.deepEqual(ex.HARPER_EXECUTORS, ['claude_code', 'gpt_codex', 'opencode']);
});

test('the OpenCode command line: run, JSON events, model and variant, prompt on stdin', () => {
  const cfg = ex.getExecutorConfig('opencode', SETTINGS);
  assert.equal(cfg.command, 'opencode');
  assert.equal(cfg.label, 'OpenCode');
  const args = ex.withMachineReadableOutput('opencode', [
    ...cfg.argsBeforePrompt, ...ex.buildLocalAgentModelArgs('opencode', cfg), ...ex.buildLocalAgentEffortArgs('opencode', cfg),
  ]);
  assert.deepEqual(args, ['run', '--format', 'json', '--model', 'local/qwen3-coder', '--variant', 'high']);
  assert.equal(ex.resolvePromptTransport('opencode', '', 'darwin'), 'stdin');
  assert.equal(ex.timeoutSettingKey('opencode'), 'clike.opencode.timeoutMinutes');
  assert.equal(ex.getExecutorConfig('opencode', { ...SETTINGS, opencodeEnabled: false }).enabled, false);
});

test('a run of OpenCode gives its answer, tokens and cost', () => {
  const run = ex.parseLocalAgentRun('opencode', RUN, { durationMs: 1200 });
  assert.equal(run.text, 'DONE');
  assert.deepEqual(run.telemetry.usage, {
    input_tokens: 9651 + 9761, output_tokens: 71 + 23 + 3, cache_read_input_tokens: 1664 * 2, cache_creation_input_tokens: 0,
  });
  assert.equal(run.telemetry.pricing.total_cost, 0.003);
  assert.equal(run.telemetry.executor, 'opencode');
  const failed = ex.parseLocalAgentRun('opencode', '{"type":"error","error":{"name":"ProviderError","data":{"message":"model not found"}}}');
  assert.equal(failed.isError, true);
  assert.equal(failed.text, 'model not found');
});

test('the run card shows what OpenCode does while it works', () => {
  const parser = createAgentStreamParser('opencode');
  const events = RUN.split('\n').flatMap((line) => parser.feed(line));
  assert.deepEqual(events.find((e) => e.kind === 'session'), { kind: 'session', id: 'ses_abc' });
  assert.equal(events.find((e) => e.kind === 'tool').label, 'write /w/hello.py');
  assert.equal(events.find((e) => e.kind === 'result').text, 'DONE');
});

test('a repair resumes the KIT session of OpenCode, forked', () => {
  assert.equal(extractSessionId('opencode', RUN), 'ses_abc');
  assert.deepEqual(resumeArgs('opencode', ['run', '--format', 'json'], 'ses_abc'), ['run', '--format', 'json', '--session', 'ses_abc', '--fork']);
});

test('only run passes from the package for OpenCode; models are provider/model', () => {
  assert.deepEqual(sanitizeInvocationArgs('opencode', ['run', '--auto', '--dir', '/'], {}), { args: ['run'], dropped: ['--auto', '--dir', '/'] });
  assert.equal(validateAgentModel({ executorId: 'opencode', model: 'local/qwen3-coder-30b' }).ok, true);
  assert.equal(validateAgentModel({ executorId: 'opencode', model: 'opencode/deepseek-v4.1-flash-free' }).ok, true);
  assert.equal(validateAgentModel({ executorId: 'opencode', model: 'qwen3' }).ok, false);
});
