'use strict';
// The local agents CLike runs, declared once. Every list, alias, label, badge, setting key and hint of an
// agent is read from here (the executor module, the chat commands and their completion, the Cockpit, the
// autopilot, the messages), so an agent added or changed here is right everywhere. What an agent does
// differently stays in its own code: its command line, its output, its sandbox and write policy.
//
// Fields:
//   id          canonical executor id (settings, telemetry, the orchestrator's package)
//   alias       the word of the chat commands (/agent-default <alias>, /agent-model <alias>, --executor <alias>)
//   label       display name
//   badge       the badge of its chat answers
//   settings    its clike.* setting keys (enabled, command, model, effort, timeout)
//   snapshot    the same values' names in the extension's settings snapshot (cfg())
//   defaults    default command and model
//   chat        answers the Free and Coding chat (every agent runs every Harper phase)
//   install     how to install it; login: how to sign it in
const AGENTS = Object.freeze([
  Object.freeze({
    id: 'claude_code', alias: 'claude', label: 'Claude Code', badge: 'agent-claude',
    settings: { enabled: 'claudeCode.enabled', command: 'claudeCode.command', model: 'claudeCode.model', effort: 'claudeCode.effort', timeout: 'claudeCode.timeoutMinutes' },
    snapshot: { enabled: 'claudeCodeEnabled', command: 'claudeCodeCommand', model: 'claudeCodeModel', effort: 'claudeCodeEffort', timeout: 'claudeCodeTimeoutMinutes' },
    defaults: { command: 'claude', model: 'opus' },
    chat: true, install: 'npm i -g @anthropic-ai/claude-code', login: 'claude',
  }),
  Object.freeze({
    id: 'gpt_codex', alias: 'codex', label: 'GPT Codex', badge: 'agent-codex',
    settings: { enabled: 'localAgent.codex.enabled', command: 'localAgent.codex.command', model: 'localAgent.codex.model', effort: 'localAgent.codex.reasoningEffort', timeout: 'localAgent.codex.timeoutMinutes' },
    snapshot: { enabled: 'codexEnabled', command: 'codexCommand', model: 'codexModel', effort: 'codexReasoningEffort', timeout: 'codexTimeoutMinutes' },
    defaults: { command: 'codex', model: 'gpt-5.5' },
    chat: true, install: 'npm i -g @openai/codex', login: 'codex login',
  }),
  Object.freeze({
    id: 'opencode', alias: 'opencode', label: 'OpenCode', badge: 'agent-opencode',
    settings: { enabled: 'opencode.enabled', command: 'opencode.command', model: 'opencode.model', effort: 'opencode.variant', timeout: 'opencode.timeoutMinutes' },
    snapshot: { enabled: 'opencodeEnabled', command: 'opencodeCommand', model: 'opencodeModel', effort: 'opencodeVariant', timeout: 'opencodeTimeoutMinutes' },
    defaults: { command: 'opencode', model: '' },
    chat: true, install: 'npm i -g opencode-ai', login: 'opencode auth login',
  }),
]);

const AGENT_IDS = Object.freeze(AGENTS.map((a) => a.id));
const AGENT_ALIASES = Object.freeze(AGENTS.map((a) => a.alias));

/** The agent for an id or an alias (any case), or null. */
function findAgent(value) {
  const raw = String(value || '').trim().toLowerCase();
  return AGENTS.find((a) => a.id === raw || a.alias === raw) || null;
}

function joinWords(words, conjunction) {
  return words.length < 2 ? words.join('') : `${words.slice(0, -1).join(', ')} ${conjunction} ${words[words.length - 1]}`;
}

/** "Claude Code, GPT Codex or OpenCode" (or "and"). */
function agentLabels(conjunction = 'or') {
  return joinWords(AGENTS.map((a) => a.label), conjunction);
}

/** "claude, codex or opencode", with words before them ("cloud, claude, codex or opencode"). */
function agentAliases(conjunction = 'or', before = []) {
  return joinWords([...before, ...AGENT_ALIASES], conjunction);
}

/** What the webview needs (the Cockpit and the completion run there): plain data, no functions. */
function agentChoices() {
  return AGENTS.map((a) => ({ id: a.id, alias: a.alias, label: a.label }));
}

module.exports = { AGENTS, AGENT_IDS, AGENT_ALIASES, findAgent, agentLabels, agentAliases, agentChoices };
