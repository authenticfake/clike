'use strict';
// The MCP servers an agent may load in a Harper phase run (unattended: no one approves a tool, and a slow
// or broken server would stall the run). Only the servers of clike.localAgent.phaseMcpServers (default:
// Figma, for the figma-fidelity and design-tokens-sync skills) stay; every other server of the user's or
// the project's configuration is left out, CLike's own `clike` server included (eval checks go through
// the file bridge). The same rule for the three agents, each in its own terms:
//   Claude Code: --strict-mcp-config, plus --mcp-config with the allowed servers;
//   Codex:       -c mcp_servers.<name>.enabled=false for each server left out (listed by `codex mcp list`);
//   OpenCode:    {"mcp": {"<name>": {"enabled": false}}} merged into OPENCODE_CONFIG_CONTENT.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const DEFAULT_PHASE_MCP_SERVERS = ['figma'];

function readJsonc(file) {
  try {
    const text = fs.readFileSync(file, 'utf8')
      .replace(/("(?:\\.|[^"\\])*")|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (m, str) => str || '')
      .replace(/,(\s*[}\]])/g, '$1');
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function serverUrl(config) {
  return String((config && (config.url || config.serverUrl)) || '');
}

/** Whether a server is allowed: its name is in the list, or its URL's host names an entry (mcp.figma.com). */
function isAllowedServer(server, allowList) {
  const allow = (Array.isArray(allowList) ? allowList : DEFAULT_PHASE_MCP_SERVERS)
    .map((s) => String(s || '').trim().toLowerCase()).filter(Boolean);
  const name = String(server.name || '').toLowerCase();
  let host = '';
  try { host = new URL(server.url || '').hostname.toLowerCase(); } catch { /* not a URL: a local command */ }
  return allow.some((entry) => entry === name || (!!host && host.split('.').includes(entry)));
}

/** Claude Code: the servers of ~/.claude.json (user and this project) and of the project's .mcp.json. */
function claudeServers(workspaceRoot, home = os.homedir()) {
  const user = readJsonc(path.join(home, '.claude.json')) || {};
  const project = (user.projects && user.projects[workspaceRoot]) || {};
  const shared = readJsonc(path.join(workspaceRoot, '.mcp.json')) || {};
  const all = { ...(user.mcpServers || {}), ...(project.mcpServers || {}), ...(shared.mcpServers || {}) };
  return Object.entries(all).map(([name, config]) => ({ name, url: serverUrl(config), config }));
}

/** Codex: the servers it would load here (user config and the project's), as `codex mcp list --json` lists them. */
function codexServers(workspaceRoot, command = 'codex') {
  try {
    const out = execFileSync(command, ['mcp', 'list', '--json'], { cwd: workspaceRoot, timeout: 10000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    const list = JSON.parse(out);
    return (Array.isArray(list) ? list : [])
      .filter((s) => s && s.name && s.enabled !== false)
      .map((s) => ({ name: String(s.name), url: serverUrl(s.transport) }));
  } catch {
    return [];
  }
}

/** OpenCode: the servers of its global, OPENCODE_CONFIG and project configuration files. */
function opencodeServers(workspaceRoot, env = process.env, home = os.homedir()) {
  const files = [
    path.join(home, '.config', 'opencode', 'opencode.json'),
    path.join(home, '.config', 'opencode', 'opencode.jsonc'),
    env.OPENCODE_CONFIG || '',
    path.join(workspaceRoot, 'opencode.json'),
    path.join(workspaceRoot, 'opencode.jsonc'),
    path.join(workspaceRoot, '.opencode', 'opencode.json'),
    path.join(workspaceRoot, '.opencode', 'opencode.jsonc'),
  ].filter(Boolean);
  const all = {};
  for (const file of files) Object.assign(all, (readJsonc(file) || {}).mcp || {});
  try { Object.assign(all, (JSON.parse(env.OPENCODE_CONFIG_CONTENT || '{}') || {}).mcp || {}); } catch { /* not JSON */ }
  return Object.entries(all)
    .filter(([, config]) => !config || config.enabled !== false)
    .map(([name, config]) => ({ name, url: serverUrl(config) }));
}

function codexConfigKey(name) {
  return /^[A-Za-z0-9_-]+$/.test(name) ? name : JSON.stringify(name);
}

/**
 * What isolates an agent's phase run: extra CLI args, and for OpenCode the `mcp` entries to merge into its
 * configuration. `servers` are the agent's configured servers ({name, url, config}).
 */
function phaseMcpIsolation(executorId, servers, allowList) {
  const list = Array.isArray(servers) ? servers : [];
  const kept = list.filter((s) => isAllowedServer(s, allowList));
  const dropped = list.filter((s) => !isAllowedServer(s, allowList));
  if (executorId === 'claude_code') {
    // --mcp-config takes several values: the flag after it ends them, else it would take the prompt too
    const args = kept.length
      ? ['--mcp-config', JSON.stringify({ mcpServers: Object.fromEntries(kept.map((s) => [s.name, s.config])) }), '--strict-mcp-config']
      : ['--strict-mcp-config'];
    return { args, opencodeMcp: null, kept: kept.map((s) => s.name), dropped: dropped.map((s) => s.name) };
  }
  if (executorId === 'gpt_codex') {
    return {
      args: dropped.flatMap((s) => ['-c', `mcp_servers.${codexConfigKey(s.name)}.enabled=false`]),
      opencodeMcp: null, kept: kept.map((s) => s.name), dropped: dropped.map((s) => s.name),
    };
  }
  if (executorId === 'opencode') {
    return {
      args: [],
      opencodeMcp: dropped.length ? Object.fromEntries(dropped.map((s) => [s.name, { enabled: false }])) : null,
      kept: kept.map((s) => s.name), dropped: dropped.map((s) => s.name),
    };
  }
  return { args: [], opencodeMcp: null, kept: [], dropped: [] };
}

/** The agent's configured servers, read from its own configuration (see the functions above). */
function configuredMcpServers(executorId, workspaceRoot, { command, env } = {}) {
  if (executorId === 'claude_code') return claudeServers(workspaceRoot);
  if (executorId === 'gpt_codex') return codexServers(workspaceRoot, command || 'codex');
  if (executorId === 'opencode') return opencodeServers(workspaceRoot, env || process.env);
  return [];
}

module.exports = {
  DEFAULT_PHASE_MCP_SERVERS,
  claudeServers,
  codexServers,
  configuredMcpServers,
  isAllowedServer,
  opencodeServers,
  phaseMcpIsolation,
};
