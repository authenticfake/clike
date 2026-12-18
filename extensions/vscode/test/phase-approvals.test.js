'use strict';
// The approvals of a Harper phase run by Claude Code (agent-approvals.js createPhaseApprovalGate): what an `ask`
// permission rule sends to a person (an organisation's policy on scripts, Dockerfile, lockfiles) is answered by
// CLike. Live /finalize 18/12: unanswered, scripts/setup_local.sh was denied and the phase fell short.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { createPhaseApprovalGate } = require('../agent-approvals');
const { isSensitive } = require('../agent-write-guard');

const ws = path.resolve('/w/proj');
const roots = ['src', 'scripts', 'docs/harper', 'README.md', 'Dockerfile', '.github'];
const gate = (mode, answers = []) => {
  const asked = []; const said = [];
  const decide = createPhaseApprovalGate({
    mode, workspaceRoot: ws, writeRoots: roots, isSensitive, onEvent: (t, r) => { assert.ok(r && r.kind); said.push(t); },
    ask: async (r) => { asked.push(r.paths); return answers.shift() || 'deny'; },
  });
  return { decide, asked, said };
};
const edit = (...files) => ({ kind: 'edit', summary: `Write ${files[0]}`, paths: files });

test('auto (the default) allows a write inside the phase roots without asking, and says so', async () => {
  const g = gate('auto');
  const d = await g.decide(edit(path.join(ws, 'scripts/setup_local.sh')));
  assert.equal(d.allow, true);
  assert.deepEqual(g.asked, []);
  assert.match(g.said[0], /^✔ allowed writing scripts\/setup_local\.sh — clike\.agentChat\.approvals = auto$/);
  assert.equal((await g.decide(edit('Dockerfile'))).allow, true, 'a root file named in the roots, relative path');
  assert.equal((await g.decide(edit(path.join(ws, 'README.md')))).allow, true);
});

test('ask asks the developer: allow, deny, allow all this run', async () => {
  const g = gate('ask', ['allow', 'deny', 'allowAll']);
  assert.equal((await g.decide(edit(path.join(ws, 'scripts/a.sh')))).allow, true);
  const denied = await g.decide(edit(path.join(ws, 'scripts/b.ps1')));
  assert.equal(denied.allow, false);
  assert.match(g.said[1], /denied by the developer/);
  assert.equal((await g.decide(edit(path.join(ws, 'scripts/c.sh')))).allow, true);
  assert.equal((await g.decide(edit(path.join(ws, 'scripts/d.sh')))).allow, true, 'allowed for the rest of the run');
  assert.deepEqual(g.asked, [['scripts/a.sh'], ['scripts/b.ps1'], ['scripts/c.sh']], 'paths shown relative; asked three times');
  assert.match(g.said[3], /allowed for this run/);
});

test('outside the phase roots, sensitive, commands, no file: denied in both modes, nobody asked', async () => {
  for (const mode of ['auto', 'ask']) {
    const g = gate(mode, ['allow', 'allow', 'allow', 'allow']);
    assert.match((await g.decide(edit(path.join(ws, 'tools/x.sh')))).reason, /outside what this phase writes: tools\/x\.sh/);
    assert.equal((await g.decide(edit(path.join(ws, '../other/x.sh')))).allow, false, 'outside the project');
    assert.equal((await g.decide(edit(path.join(ws, 'scriptsX/x.sh')))).allow, false, 'a sibling with the same prefix is not inside');
    assert.equal((await g.decide(edit(path.join(ws, 'scripts/a.sh'), path.join(ws, 'tools/b.sh')))).allow, false, 'one file outside: the whole edit');
    assert.match((await g.decide(edit(path.join(ws, '.github/workflows/ci.yml')))).reason, /sensitive/, 'CI inside the roots is still sensitive');
    assert.match((await g.decide({ kind: 'command', summary: 'rm -rf build', paths: [] })).reason, /runs no command/);
    assert.equal((await g.decide({ kind: 'tool', summary: 'mcp__x__y {}', paths: [] })).allow, false);
    assert.match((await g.decide({ kind: 'edit', summary: 'Write', paths: [] })).reason, /no file named/);
    assert.deepEqual(g.asked, [], `${mode}: never asked`);
  }
});

test('no roots: every write that reaches the gate is denied', async () => {
  const decide = createPhaseApprovalGate({ mode: 'auto', workspaceRoot: ws, writeRoots: [], ask: async () => 'allow' });
  assert.equal((await decide(edit(path.join(ws, 'scripts/a.sh')))).allow, false);
});

test('Harper phases with Claude Code answer through the gate, after the MCP isolation', () => {
  const src = require('fs').readFileSync(path.join(__dirname, '..', 'extension.js'), 'utf8');
  const fn = src.slice(src.indexOf('async function executeLocalAgentPackage('), src.indexOf('async function askAgentChatApproval('));
  assert.match(fn, /if \(selectedExecutor === 'claude_code'\) \{[\s\S]*?startClaudeApprovalServer\(createPhaseApprovalGate\(\{\s*mode: settings\.agentChatApprovals,/);
  assert.match(fn, /mcpIsolation\)\.concat\(approvalServer \? approvalServer\.args : \[\]\)/, 'after withIsolatedMcp, which skips a list with --mcp-config');
  assert.match(fn, /if \(request\.kind === 'edit'\) panel\.webview\.postMessage/, 'only file decisions reach the chat');
  assert.match(fn, /finally \{[\s\S]*?if \(approvalServer\) await approvalServer\.close\(\);/);
});
