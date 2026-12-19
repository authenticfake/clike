'use strict';
// A local-agent result the orchestrator rejects: the chat shows the error codes and their detail (the
// outputs missing), not only "finalize_required_outputs_missing" (live /finalize with Claude Code, 18/12).
const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('module');

// ext-phases loads the telemetry module, which needs the editor API: a minimal stand-in
const originalLoad = Module._load;
Module._load = function (request, ...rest) {
  if (request === 'vscode') {
    return { workspace: { getConfiguration: () => ({ get: (_k, d) => d }) }, window: { createOutputChannel: () => ({ appendLine() {} }) }, Uri: {} };
  }
  return originalLoad.call(this, request, ...rest);
};
const { rejectedAgentResultMessage } = require('../ext-phases');
Module._load = originalLoad;

test('the rejection names what is missing', () => {
  const msg = rejectedAgentResultMessage({
    ok: false,
    errors: ['finalize_required_outputs_missing'],
    warnings: ['execution_selected:local_agent', 'local_agent_result:normalized_by_orchestrator',
      'missing_finalize_outputs:docs/harper/HOWTO_RUN.md,docs/harper/PR_BODY.md'],
  });
  assert.match(msg, /^Orchestrator rejected local-agent result: finalize_required_outputs_missing — /);
  assert.match(msg, /missing_finalize_outputs:docs\/harper\/HOWTO_RUN\.md,docs\/harper\/PR_BODY\.md/);
  assert.doesNotMatch(msg, /execution_selected|normalized_by_orchestrator/, 'routine warnings stay out');
});

test('no detail, no dash; no errors, unknown error', () => {
  assert.equal(rejectedAgentResultMessage({ errors: ['x'], warnings: ['execution_selected:local_agent'] }),
    'Orchestrator rejected local-agent result: x');
  assert.equal(rejectedAgentResultMessage(null), 'Orchestrator rejected local-agent result: unknown error');
});

test('the files Claude Code was not allowed to write are named, with the way out', () => {
  const { deniedFileWrites } = require('../local-agent-executors');
  const denied = deniedFileWrites([
    { tool_name: 'Write', tool_input: { file_path: '/p/scripts/setup_local.sh' } },
    { tool_name: 'Write', tool_input: { file_path: '/p/scripts/setup_local.sh' } },
    { tool_name: 'Edit', tool_input: { file_path: 'C:\\p\\scripts\\a.ps1' } },
    { tool_name: 'Bash', tool_input: { command: 'rm -rf /' } },
  ]);
  assert.deepEqual(denied, ['/p/scripts/setup_local.sh', 'C:\\p\\scripts\\a.ps1'], 'file writes only, once each');
  const { deniedWritesMessage } = require('../ext-phases');
  assert.equal(deniedWritesMessage([], '/p'), '');
  const unix = deniedWritesMessage(['/p/scripts/setup_local.sh'], '/p');
  assert.match(unix, /not allowed to write 1 file\(s\): scripts\/setup_local\.sh\. .*run this phase with Codex/);
  assert.match(deniedWritesMessage(['C:\\p\\scripts\\a.ps1'], 'C:\\p'), /: scripts\/a\.ps1\./, 'Windows paths');
  const msg = rejectedAgentResultMessage({ errors: ['finalize_required_outputs_missing'], warnings: [] }, ['/p/scripts/a.sh'], '/p');
  assert.match(msg, /^Orchestrator rejected local-agent result: finalize_required_outputs_missing\. Claude Code was not allowed to write 1 file\(s\): scripts\/a\.sh/);
});
