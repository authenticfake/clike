'use strict';
// A Harper phase run loads only the MCP servers of clike.localAgent.phaseMcpServers (Figma by default), with
// every agent: Claude Code (--strict-mcp-config + --mcp-config), Codex (-c mcp_servers.<n>.enabled=false),
// OpenCode (mcp.<n>.enabled=false in OPENCODE_CONFIG_CONTENT). Before, only Claude Code was isolated, and with
// no server at all (Figma's mcp mode did not work with it).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { claudeServers, isAllowedServer, opencodeServers, phaseMcpIsolation } = require('../agent-mcp-isolation');
const { withIsolatedMcp } = require('../local-agent-executors');
const { opencodeEnv } = require('../opencode-catalog');

const FIGMA = { name: 'figma', url: 'https://mcp.figma.com/mcp', config: { type: 'http', url: 'https://mcp.figma.com/mcp' } };
const DESIGN = { name: 'design', url: 'https://mcp.figma.com/mcp', config: { type: 'http', url: 'https://mcp.figma.com/mcp' } };
const CLIKE = { name: 'clike', url: 'http://localhost:8080/mcp/', config: { type: 'http', url: 'http://localhost:8080/mcp/' } };
const DOCS = { name: 'docs.internal', url: '', config: { command: 'docs-mcp' } };

test('a server is allowed by its name or by a word of its host', () => {
  assert.equal(isAllowedServer(FIGMA, ['figma']), true);
  assert.equal(isAllowedServer(DESIGN, ['figma']), true, 'mcp.figma.com under another name');
  assert.equal(isAllowedServer(CLIKE, ['figma']), false, "CLike's own server is never loaded into a phase");
  assert.equal(isAllowedServer(DOCS, ['Docs.Internal']), true);
  assert.equal(isAllowedServer(FIGMA, []), false, 'an empty list leaves every server out');
  assert.equal(isAllowedServer(FIGMA, undefined), true, 'no setting: the default (figma)');
});

test('each agent leaves out the servers not allowed, in its own terms', () => {
  const servers = [FIGMA, CLIKE, DOCS];
  const claude = phaseMcpIsolation('claude_code', servers, ['figma']);
  // the strict flag after the config value: --mcp-config takes several values and would take the prompt too
  assert.equal(claude.args[0], '--mcp-config');
  assert.deepEqual(JSON.parse(claude.args[1]), { mcpServers: { figma: FIGMA.config } });
  assert.equal(claude.args[2], '--strict-mcp-config');
  assert.deepEqual(phaseMcpIsolation('claude_code', [CLIKE], ['figma']).args, ['--strict-mcp-config']);

  const codex = phaseMcpIsolation('gpt_codex', servers, ['figma']);
  assert.deepEqual(codex.args, ['-c', 'mcp_servers.clike.enabled=false', '-c', 'mcp_servers."docs.internal".enabled=false']);
  assert.deepEqual(codex.kept, ['figma']);

  const oc = phaseMcpIsolation('opencode', servers, ['figma']);
  assert.deepEqual(oc.args, []);
  assert.deepEqual(oc.opencodeMcp, { clike: { enabled: false }, 'docs.internal': { enabled: false } });
  assert.equal(phaseMcpIsolation('opencode', [FIGMA], ['figma']).opencodeMcp, null);
});

test('the isolation args join the phase args; MCP flags of the launcher are kept as they are', () => {
  const iso = phaseMcpIsolation('gpt_codex', [CLIKE], ['figma']);
  assert.deepEqual(withIsolatedMcp('gpt_codex', ['exec', '--json'], iso), ['exec', '--json', '-c', 'mcp_servers.clike.enabled=false']);
  assert.deepEqual(withIsolatedMcp('claude_code', ['-p', '--mcp-config', '{}'], phaseMcpIsolation('claude_code', [FIGMA], ['figma'])), ['-p', '--mcp-config', '{}']);
  assert.deepEqual(withIsolatedMcp('claude_code', ['-p']), ['-p', '--strict-mcp-config']);
});

test('OpenCode: the servers left out win over the user\'s own entries', () => {
  const env = opencodeEnv(null, { OPENCODE_CONFIG_CONTENT: JSON.stringify({ mcp: { clike: { type: 'remote', url: 'x' }, figma: { type: 'remote', url: 'y' } } }) },
    { mcp: { clike: { enabled: false } } });
  const merged = JSON.parse(env.OPENCODE_CONFIG_CONTENT);
  assert.deepEqual(merged.mcp, { clike: { enabled: false }, figma: { type: 'remote', url: 'y' } });
  assert.deepEqual(opencodeEnv(null, {}, {}), {}, 'nothing to pass: nothing set');
});

test('the configured servers are read from Claude Code\'s and OpenCode\'s files', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'clike-mcp-home-'));
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'clike-mcp-ws-'));
  fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({ mcpServers: { a: { command: 'a' } }, projects: { [ws]: { mcpServers: { b: { url: 'https://b.example/mcp' } } } } }));
  fs.writeFileSync(path.join(ws, '.mcp.json'), JSON.stringify({ mcpServers: { clike: CLIKE.config } }));
  assert.deepEqual(claudeServers(ws, home).map((s) => [s.name, s.url]), [['a', ''], ['b', 'https://b.example/mcp'], ['clike', CLIKE.url]]);
  fs.mkdirSync(path.join(home, '.config', 'opencode'), { recursive: true });
  fs.writeFileSync(path.join(home, '.config', 'opencode', 'opencode.jsonc'), '{\n  // mine\n  "mcp": { "figma": { "type": "remote", "url": "https://mcp.figma.com/mcp" }, },\n}');
  fs.writeFileSync(path.join(ws, 'opencode.json'), JSON.stringify({ mcp: { off: { type: 'local', command: ['x'], enabled: false }, jira: { type: 'local', command: ['jira'] } } }));
  assert.deepEqual(opencodeServers(ws, {}, home).map((s) => s.name), ['figma', 'jira'], 'a server already off is not listed');
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(ws, { recursive: true, force: true });
});
