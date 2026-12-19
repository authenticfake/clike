const assert = require('assert');
const test = require('node:test');

const {
  localAgentSupportsPhase,
  getExecutorConfig,
  resolveLocalAgentTimeoutMinutes,
  timeoutSettingKey,
} = require('../local-agent-executors');

const DOCUMENT_PHASES = ['idea', 'spec', 'plan'];
const ACTUATOR_PHASES = ['kit', 'eval', 'finalize', 'extend'];

test('local agent supports early document phases for both executors', () => {
  for (const phase of DOCUMENT_PHASES) {
    assert.strictEqual(localAgentSupportsPhase('claude_code', phase), true, `claude ${phase}`);
    assert.strictEqual(localAgentSupportsPhase('gpt_codex', phase), true, `codex ${phase}`);
  }
});

test('local agent still supports existing actuator phases', () => {
  for (const phase of ACTUATOR_PHASES) {
    assert.strictEqual(localAgentSupportsPhase('claude_code', phase), true, `claude ${phase}`);
    assert.strictEqual(localAgentSupportsPhase('gpt_codex', phase), true, `codex ${phase}`);
  }
});

test('local agent does not support unrelated phases like gate', () => {
  assert.strictEqual(localAgentSupportsPhase('claude_code', 'gate'), false);
  assert.strictEqual(localAgentSupportsPhase('gpt_codex', 'gate'), false);
});

test('executor capability maps advertise document phases', () => {
  const settings = {
    localAgentEnabled: true,
    claudeCodeEnabled: true,
    codexEnabled: true,
  };
  for (const executor of ['claude_code', 'gpt_codex']) {
    const cfg = getExecutorConfig(executor, settings);
    for (const phase of DOCUMENT_PHASES) {
      assert.strictEqual(cfg.supports[phase], true, `${executor} supports ${phase}`);
    }
    assert.strictEqual(cfg.supports.kit, true);
  }
});

test('Windows never passes the prompt as a cmd.exe argument (WP4.8)', () => {
  const { resolvePromptTransport } = require('../local-agent-executors');
  assert.equal(resolvePromptTransport('claude_code', 'argv_last', 'win32'), 'stdin');
  assert.equal(resolvePromptTransport('claude_code', '', 'win32'), 'stdin');
  assert.equal(resolvePromptTransport('claude_code', 'argv_last', 'darwin'), 'argv_last');
  assert.equal(resolvePromptTransport('claude_code', '', 'linux'), 'argv_last');
  assert.equal(resolvePromptTransport('gpt_codex', '', 'darwin'), 'stdin');
  assert.equal(resolvePromptTransport('gpt_codex', 'stdin', 'win32'), 'stdin');
});

test('an executor timeout set by the user wins over the common local-agent timeout', () => {
  const settings = { localAgentTimeoutMinutes: 30, codexTimeoutMinutes: 60 };
  assert.strictEqual(resolveLocalAgentTimeoutMinutes('gpt_codex', settings), 60);
  assert.strictEqual(getExecutorConfig('gpt_codex', settings).timeoutMinutes, 60);
  // Claude Code has no own timeout set: the common one applies
  assert.strictEqual(getExecutorConfig('claude_code', settings).timeoutMinutes, 30);
  assert.strictEqual(resolveLocalAgentTimeoutMinutes('claude_code', { claudeCodeTimeoutMinutes: 45 }), 45);
});

test('auto resolves the timeout of the preferred executor, with 30 minutes as the fallback', () => {
  const settings = { localAgentPreferredExecutor: 'gpt_codex', codexTimeoutMinutes: 50 };
  assert.strictEqual(resolveLocalAgentTimeoutMinutes('auto', settings), 50);
  assert.strictEqual(resolveLocalAgentTimeoutMinutes('auto', {}), 30);
});

test('a timeout names the setting of the executor that timed out', () => {
  assert.strictEqual(timeoutSettingKey('gpt_codex'), 'clike.localAgent.codex.timeoutMinutes');
  assert.strictEqual(timeoutSettingKey('claude_code'), 'clike.claudeCode.timeoutMinutes');
  assert.strictEqual(timeoutSettingKey('auto'), 'clike.localAgent.timeoutMinutes');
});

test('Harper agent runs carry the reasoning effort: Codex high by default, Claude Code only when set', () => {
  const { buildLocalAgentEffortArgs, getExecutorConfig } = require('../local-agent-executors');
  const settings = { localAgentEnabled: true, codexEnabled: true, claudeCodeEnabled: true, codexReasoningEffort: 'high', claudeCodeEffort: '' };
  assert.deepEqual(buildLocalAgentEffortArgs('gpt_codex', getExecutorConfig('gpt_codex', settings)), ['-c', 'model_reasoning_effort="high"']);
  assert.deepEqual(buildLocalAgentEffortArgs('claude_code', getExecutorConfig('claude_code', settings)), []);
  assert.deepEqual(buildLocalAgentEffortArgs('claude_code', { effort: 'xhigh' }), ['--effort', 'xhigh']);
  assert.deepEqual(buildLocalAgentEffortArgs('gpt_codex', { effort: 'max' }), ['-c', 'model_reasoning_effort="xhigh"']);
  assert.deepEqual(buildLocalAgentEffortArgs('gpt_codex', { effort: 'high' }, ['-c', 'model_reasoning_effort="low"']), []);
  assert.deepEqual(buildLocalAgentEffortArgs('gpt_codex', { effort: 'bogus' }), []);
});

test('an OpenCode variant is the model provider\'s own name: any single word goes through, nothing else', () => {
  const { buildLocalAgentEffortArgs } = require('../local-agent-executors');
  assert.deepEqual(buildLocalAgentEffortArgs('opencode', { effort: 'minimal' }), ['--variant', 'minimal']);
  assert.deepEqual(buildLocalAgentEffortArgs('opencode', { effort: 'High' }), ['--variant', 'high']);
  assert.deepEqual(buildLocalAgentEffortArgs('opencode', { effort: 'thinking-16k' }), ['--variant', 'thinking-16k']);
  assert.deepEqual(buildLocalAgentEffortArgs('opencode', { effort: '' }), []);
  assert.deepEqual(buildLocalAgentEffortArgs('opencode', { effort: 'high --yolo' }), []);
  assert.deepEqual(buildLocalAgentEffortArgs('opencode', { effort: '-x' }), []);
  assert.deepEqual(buildLocalAgentEffortArgs('opencode', { effort: 'max' }, ['--variant', 'low']), []);
  // the fixed levels stay fixed for the other two agents
  assert.deepEqual(buildLocalAgentEffortArgs('claude_code', { effort: 'minimal' }), []);
  assert.deepEqual(buildLocalAgentEffortArgs('gpt_codex', { effort: 'minimal' }), []);
});
