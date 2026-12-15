const cp = require('child_process');
const fs = require('fs');

function normalizeExecutionPreference(value) {
  const raw = String(value || '').trim().toLowerCase();

  // Backward compatibility. Canonical modes are cloud_only, prefer_local_agent
  // and local_agent_only. Legacy values are mapped deterministically so old
  // persisted settings keep working without exposing ambiguous modes.
  if (raw === 'prefer_claude_code') return 'prefer_local_agent';
  if (raw === 'claude_code_only') return 'local_agent_only';
  if (raw === 'auto') return 'cloud_only';
  if (raw === 'hybrid') return 'prefer_local_agent';

  const allowed = new Set([
    'cloud_only',
    'prefer_local_agent',
    'local_agent_only',
  ]);

  return allowed.has(raw) ? raw : 'cloud_only';
}

function normalizeLocalAgentExecutor(value) {
  const raw = String(value || '').trim().toLowerCase();

  if (raw === 'claude') return 'claude_code';
  if (raw === 'codex') return 'gpt_codex';

  const allowed = new Set([
    'auto',
    'claude_code',
    'gpt_codex',
    'opencode',
  ]);

  return allowed.has(raw) ? raw : 'auto';
}

// Reconcile a persisted execution preference against the canonical set. Canonical
// values are kept; legacy backward-compat values are mapped; anything else
// (removed modes like auto/hybrid, empty, unknown) falls back to the default.
// Used when seeding the saved UI state so the value used at runtime matches the
// value shown in the selector.
function reconcileExecutionPreference(raw, defaultPreference) {
  const r = String(raw || '').trim().toLowerCase();
  if (r === 'claude_code_only') return 'local_agent_only';
  if (r === 'prefer_claude_code') return 'prefer_local_agent';
  const canonical = new Set(['cloud_only', 'prefer_local_agent', 'local_agent_only']);
  if (canonical.has(r)) return r;
  return normalizeExecutionPreference(defaultPreference);
}

function executionPreferenceRequestsLocalAgent(pref) {
  return new Set([
    'prefer_local_agent',
    'local_agent_only',
    'hybrid',
  ]).has(normalizeExecutionPreference(pref));
}

// The local agents CLike runs for the Harper phases. Each one is an entry of the same contract:
// a package in, files written in the workspace, a machine-readable run out (getExecutorConfig,
// withMachineReadableOutput, parseLocalAgentRun).
const HARPER_EXECUTORS = ['claude_code', 'gpt_codex', 'opencode'];
// The free and coding chat use each agent's own protocol (agent-chat.js).
const CHAT_EXECUTORS = ['claude_code', 'gpt_codex', 'opencode'];

function localAgentSupportsPhase(executorId, phase, settings) {
  const normalized = normalizeLocalAgentExecutor(executorId);
  const p = String(phase || '').trim().toLowerCase();

  if (p === 'free' || p === 'chat' || p === 'coding') {
    // Standalone chat (Q&A) and coding generation are not part of the Harper
    // REQ pipeline: any installed local agent with a chat protocol can serve them.
    return CHAT_EXECUTORS.includes(normalized);
  }

  if (p === 'idea' || p === 'spec' || p === 'plan') {
    // Early Harper document phases use the local agent as a bounded document
    // actuator. CLike owns canonical validation; the agent only writes the
    // phase-owned Harper artifacts.
    return HARPER_EXECUTORS.includes(normalized);
  }

  if (p === 'kit') {
    return HARPER_EXECUTORS.includes(normalized);
  }

  if (p === 'eval') {
    // /eval uses the local agent only as a pre-pass hardener/diagnostic runner.
    // The canonical CLike EvalRunner remains the final evidence-based judge.
    return HARPER_EXECUTORS.includes(normalized);
  }

  if (p === 'finalize') {
    // /finalize uses the local agent as the solution integration actuator.
    // The orchestrator owns the contract; the agent may patch the real workspace
    // only inside explicit solution write roots.
    return HARPER_EXECUTORS.includes(normalized);
  }

  if (p === 'extend') {
    // /extend uses the local agent as a Harper documentation actuator.
    // It may patch only docs/harper planning artifacts, preserving existing REQs.
    return HARPER_EXECUTORS.includes(normalized);
  }

  return false;
}

// Agent run timeout in minutes: the executor's own setting (clike.claudeCode.timeoutMinutes,
// clike.localAgent.codex.timeoutMinutes) when the user set it, else clike.localAgent.timeoutMinutes.
// 'auto' resolves to the preferred executor.
function resolveLocalAgentTimeoutMinutes(executorId, settings = {}) {
  let normalized = normalizeLocalAgentExecutor(executorId);
  if (normalized === 'auto') normalized = normalizeLocalAgentExecutor(settings.localAgentPreferredExecutor);
  const own = normalized === 'claude_code'
    ? settings.claudeCodeTimeoutMinutes
    : normalized === 'gpt_codex' ? settings.codexTimeoutMinutes
      : normalized === 'opencode' ? settings.opencodeTimeoutMinutes : null;
  const minutes = Number(own || settings.localAgentTimeoutMinutes || 30);
  return Number.isFinite(minutes) && minutes > 0 ? minutes : 30;
}

// The setting a user raises when this executor's runs time out.
function timeoutSettingKey(executorId) {
  const normalized = normalizeLocalAgentExecutor(executorId);
  if (normalized === 'claude_code') return 'clike.claudeCode.timeoutMinutes';
  if (normalized === 'gpt_codex') return 'clike.localAgent.codex.timeoutMinutes';
  if (normalized === 'opencode') return 'clike.opencode.timeoutMinutes';
  return 'clike.localAgent.timeoutMinutes';
}

function getExecutorConfig(executorId, settings) {
  const normalized = normalizeLocalAgentExecutor(executorId);

  if (normalized === 'claude_code') {
    return {
      executorId: 'claude_code',
      enabled: !!settings.localAgentEnabled && !!settings.claudeCodeEnabled,
      label: 'Claude Code',
      command: settings.claudeCodeCommand,
      model: String(settings.claudeCodeModel || '').trim(),
      effort: String(settings.claudeCodeEffort || '').trim(),
      argsBeforePrompt: [],
      printModeFlag: settings.claudeCodePrintModeFlag || '-p',
      permissionMode: settings.claudeCodePermissionMode || 'acceptEdits',
      timeoutMinutes: resolveLocalAgentTimeoutMinutes('claude_code', settings),
      supports: {
        idea: true,
        spec: true,
        plan: true,
        kit: true,
        eval: true,
        finalize: true,
        extend: true,
        followUpKitPhases: false,
        nonInteractive: true,
        permissionMode: true,
        structuredSummary: false,
      },
    };
  }

  if (normalized === 'gpt_codex') {
    return {
      executorId: 'gpt_codex',
      enabled: !!settings.localAgentEnabled && !!settings.codexEnabled,
      label: 'GPT Codex',
      command: settings.codexCommand || 'codex',
      model: String(settings.codexModel || '').trim(),
      effort: String(settings.codexReasoningEffort || '').trim(),
      // Codex CLI non-interactive mode.
      argsBeforePrompt: ['exec'],
      printModeFlag: '',
      permissionMode: '',
      timeoutMinutes: resolveLocalAgentTimeoutMinutes('gpt_codex', settings),
      supports: {
        idea: true,
        spec: true,
        plan: true,
        kit: true,
        eval: true,
        finalize: true,
        extend: true,
        followUpKitPhases: false,
        nonInteractive: true,
        permissionMode: false,
        structuredSummary: false,
      },
    };
  }

  if (normalized === 'opencode') {
    return {
      executorId: 'opencode',
      enabled: !!settings.localAgentEnabled && !!settings.opencodeEnabled,
      label: 'OpenCode',
      command: settings.opencodeCommand || 'opencode',
      // provider/model as `opencode models` lists them (e.g. a local OpenAI-compatible server)
      model: String(settings.opencodeModel || '').trim(),
      effort: String(settings.opencodeVariant || '').trim(),
      // non-interactive run; the prompt goes on stdin
      argsBeforePrompt: ['run'],
      printModeFlag: '',
      permissionMode: '',
      timeoutMinutes: resolveLocalAgentTimeoutMinutes('opencode', settings),
      supports: {
        idea: true,
        spec: true,
        plan: true,
        kit: true,
        eval: true,
        finalize: true,
        extend: true,
        followUpKitPhases: false,
        nonInteractive: true,
        permissionMode: false,
        structuredSummary: false,
      },
    };
  }

  return {
    executorId: 'auto',
    enabled: false,
    label: 'auto',
    command: '',
    argsBeforePrompt: [],
    printModeFlag: '',
    permissionMode: '',
    timeoutMinutes: 20,
    supports: {
      kit: false,
      eval: false,
      followUpKitPhases: false,
      nonInteractive: false,
      permissionMode: false,
      structuredSummary: false,
    },
  };
}

// ---------------------------------------------------------------------------
// Cross-platform local-agent command resolution & execution.
//
// On Windows, npm-installed CLIs expose `<name>.cmd` / `<name>.ps1` (and
// sometimes `<name>.exe`). `<name>.cmd` cannot be launched with `spawn(..., {
// shell:false })` directly, and `<name>.ps1` is frequently blocked by the
// PowerShell ExecutionPolicy. We therefore resolve a concrete executable
// (preferring `.cmd` > `.exe` > `.bat`, never `.ps1`) and run `.cmd`/`.bat`
// through `cmd.exe /d /s /c`. On macOS/Linux the command runs directly.
// ---------------------------------------------------------------------------

const WINDOWS_EXECUTABLE_PREFERENCE = ['.cmd', '.exe', '.bat'];
const VERSION_CHECK_TTL_MS = 15000;
const _versionCheckCache = new Map();

function isWindowsPlatform(platform) {
  return String(platform || process.platform) === 'win32';
}

function _defaultLocalAgentLog(line) {
  try { console.log(`[CLike][local-agent] ${line}`); } catch { /* noop */ }
}

function getCommandExtension(command) {
  const m = String(command || '').toLowerCase().match(/\.(cmd|bat|exe|ps1)$/);
  return m ? `.${m[1]}` : '';
}

// Pure: pick the safest candidate from raw `where <cmd>` output, preferring
// .cmd > .exe > .bat and never .ps1. Returns '' when no acceptable match.
function pickWindowsPathCandidate(whereOutput) {
  const lines = String(whereOutput || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  for (const ext of WINDOWS_EXECUTABLE_PREFERENCE) {
    const hit = lines.find((l) => l.toLowerCase().endsWith(ext));
    if (hit) return hit;
  }
  return '';
}

// Pure: decide how to spawn an already-resolved command on a given platform.
// Windows .cmd/.bat are executed through cmd.exe; .exe and POSIX commands run
// directly. Returns { file, args } to pass to child_process.spawn.
function buildLocalAgentSpawn(command, args, platform) {
  const cmd = String(command || '');
  const extraArgs = Array.isArray(args) ? args.slice() : [];

  if (isWindowsPlatform(platform)) {
    const ext = getCommandExtension(cmd);
    if (ext === '.cmd' || ext === '.bat') {
      return { file: 'cmd.exe', args: ['/d', '/s', '/c', cmd, ...extraArgs] };
    }
    return { file: cmd, args: extraArgs };
  }

  return { file: cmd, args: extraArgs };
}

// Resolve the concrete command to spawn. On POSIX the command is used as-is
// (PATH resolution happens at spawn time). On Windows we resolve to a concrete
// executable, never returning a `.ps1` (returns '' when only `.ps1` exists).
function resolveLocalAgentCommandPath(command, options = {}) {
  const platform = options.platform || process.platform;
  const log = typeof options.log === 'function' ? options.log : _defaultLocalAgentLog;
  const raw = String(command || '').trim();
  if (!raw || !isWindowsPlatform(platform)) return raw;

  const ext = getCommandExtension(raw);
  const looksAbsolute = /[\\/]/.test(raw) || /^[a-zA-Z]:/.test(raw);

  // Explicit .ps1 → never run it; redirect to a sibling .cmd/.exe/.bat.
  if (ext === '.ps1') {
    const base = raw.slice(0, -'.ps1'.length);
    for (const e of WINDOWS_EXECUTABLE_PREFERENCE) {
      const candidate = base + e;
      try { if (fs.existsSync(candidate)) { log(`resolved ${raw} -> ${candidate}`); return candidate; } } catch { /* ignore */ }
    }
    log(`refusing .ps1 (ExecutionPolicy risk) and no sibling .cmd/.exe/.bat for ${raw}`);
    return '';
  }

  // Explicit executable extension → validate (for absolute) and use as-is.
  if (ext) {
    if (looksAbsolute) {
      try { if (!fs.existsSync(raw)) log(`configured path does not exist: ${raw}`); } catch { /* ignore */ }
    }
    return raw;
  }

  // Absolute path without extension → try known executable extensions.
  if (looksAbsolute) {
    for (const e of WINDOWS_EXECUTABLE_PREFERENCE) {
      const candidate = raw + e;
      try { if (fs.existsSync(candidate)) { log(`resolved ${raw} -> ${candidate}`); return candidate; } } catch { /* ignore */ }
    }
    log(`no executable extension found for absolute path ${raw}`);
    return raw;
  }

  // Bare command name → resolve from PATH preferring .cmd.
  try {
    const out = cp.execFileSync('where', [raw], { stdio: ['ignore', 'pipe', 'ignore'] }).toString();
    const picked = pickWindowsPathCandidate(out);
    if (picked) {
      log(`PATH candidates for "${raw}": [${out.trim().split(/\r?\n/).map((s) => s.trim()).filter(Boolean).join(', ')}] -> ${picked}`);
      return picked;
    }
    log(`no acceptable PATH candidate for "${raw}" (output: ${out.trim() || 'empty'})`);
  } catch {
    log(`'where ${raw}' found no candidates`);
  }
  return raw;
}

// Verify availability by actually running `<command> --version` through the
// same resolution/wrapper that real execution will use. Results are cached
// briefly to avoid repeated process spawns within a single request.
function runLocalAgentVersionCheck(command, options = {}) {
  const platform = options.platform || process.platform;
  const log = typeof options.log === 'function' ? options.log : _defaultLocalAgentLog;
  const timeout = Number(options.timeoutMs || 7000);
  const raw = String(command || '').trim();

  const cacheKey = `${platform}::${raw}`;
  const cached = _versionCheckCache.get(cacheKey);
  if (cached && (Date.now() - cached.ts) < VERSION_CHECK_TTL_MS) {
    return cached.result;
  }

  const resolved = resolveLocalAgentCommandPath(raw, { platform, log });
  if (!resolved) {
    const result = { ok: false, resolved: '', exitCode: null, stderr: '', file: '', args: [] };
    _versionCheckCache.set(cacheKey, { ts: Date.now(), result });
    return result;
  }

  const { file, args } = buildLocalAgentSpawn(resolved, ['--version'], platform);

  let result;
  try {
    const res = cp.spawnSync(file, args, { timeout, encoding: 'utf8', windowsHide: true });
    const exitCode = res.status;
    const stderrHead = String(res.stderr || '')
      .split(/\r?\n/).filter(Boolean).slice(0, 3).join(' | ');
    const ok = !res.error && exitCode === 0;
    log(
      `version-check platform=${platform} invoked="${file} ${args.join(' ')}" ` +
      `exit=${exitCode == null ? 'null' : exitCode} ok=${ok}` +
      `${stderrHead ? ` stderr="${stderrHead}"` : ''}` +
      `${res.error ? ` error=${res.error.code || res.error.message}` : ''}`
    );
    result = { ok, resolved, exitCode, stderr: stderrHead, file, args };
  } catch (e) {
    log(`version-check failed for "${raw}": ${e && e.message}`);
    result = { ok: false, resolved, exitCode: null, stderr: '', file, args };
  }

  _versionCheckCache.set(cacheKey, { ts: Date.now(), result });
  return result;
}

function commandExists(command, options = {}) {
  const cmd = String(command || '').trim();
  if (!cmd) return false;
  const platform = options.platform || process.platform;

  // Windows: existence (`where`) is not enough — a `.cmd` cannot be spawned
  // directly and `.ps1` is often blocked. Verify by actually running --version
  // through the resolution/wrapper used for real execution.
  if (isWindowsPlatform(platform)) {
    return runLocalAgentVersionCheck(cmd, options).ok;
  }

  // POSIX: PATH resolution via `command -v` (fast, preserves prior behavior).
  try {
    // `command -v` is a shell builtin: pass the name as a positional parameter, never inside the script.
    cp.execFileSync('/bin/sh', ['-c', 'command -v -- "$1"', 'sh', String(cmd)], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

function detectLocalAgentAvailability(settings, log) {
  const platform = process.platform;
  const logFn = typeof log === 'function' ? log : _defaultLocalAgentLog;

  function probe(cfg) {
    if (!cfg.enabled) return { resolved: '', ok: false };
    if (isWindowsPlatform(platform)) {
      const r = runLocalAgentVersionCheck(cfg.command, { platform, log: logFn });
      return { resolved: r.resolved, ok: r.ok };
    }
    return { resolved: cfg.command, ok: commandExists(cfg.command, { platform }) };
  }

  const out = {};
  const parts = [];
  for (const id of HARPER_EXECUTORS) {
    const cfg = getExecutorConfig(id, settings);
    const found = probe(cfg);
    out[id] = {
      enabled: cfg.enabled,
      configured_command: cfg.command,
      resolved_command: found.resolved,
      command_found: found.ok,
      available: found.ok,
    };
    parts.push(`${id}(enabled=${cfg.enabled} cmd="${cfg.command}" resolved="${found.resolved}" available=${found.ok})`);
  }
  logFn(`availability platform=${platform} ${parts.join(' ')}`);
  return out;
}

function resolveSelectedLocalAgentExecutor(settings, requestedExecutor, phase) {
  const explicit = normalizeLocalAgentExecutor(requestedExecutor);
  const preferred = normalizeLocalAgentExecutor(settings.localAgentPreferredExecutor);
  const availability = detectLocalAgentAvailability(settings);

  const order = [];

  if (explicit !== 'auto') order.push(explicit);
  if (preferred !== 'auto' && !order.includes(preferred)) order.push(preferred);

  // Preserve old Claude path as the first auto fallback.
  if (!order.includes('claude_code')) order.push('claude_code');
  if (!order.includes('gpt_codex')) order.push('gpt_codex');
  if (!order.includes('opencode')) order.push('opencode');

  for (const candidate of order) {
    const cfg = getExecutorConfig(candidate, settings);
    const available = !!availability?.[candidate]?.available;
    if (!cfg.enabled) continue;
    if (!available) continue;
    if (!localAgentSupportsPhase(candidate, phase, settings)) continue;
    return candidate;
  }

  return null;
}

/**
 * Why no local agent can serve this phase, naming every agent: off in the settings, not on the PATH, or
 * not an agent of this phase (OpenCode and the Free/Coding chat).
 */
function describeLocalAgentUnavailability(settings, phase) {
  const availability = detectLocalAgentAvailability(settings);
  const reasons = HARPER_EXECUTORS.map((id) => {
    const cfg = getExecutorConfig(id, settings);
    const why = !localAgentSupportsPhase(id, phase, settings) ? 'runs only the Harper phases'
      : !cfg.enabled ? 'turned off in the settings'
        : !availability?.[id]?.available ? `${cfg.command} not found` : 'available';
    return `${buildLocalAgentDisplayLabel(id)}: ${why}`;
  });
  return `No local agent can answer here (${reasons.join('; ')}). Install or enable Claude Code, Codex or OpenCode, ` +
    'or switch Execution away from "agent only".';
}

// Cloud/gateway provider keys. Local agents authenticate via their own CLI
// login/session (e.g. the Claude subscription), so by default we do NOT forward
// these into the agent process: Claude Code prefers ANTHROPIC_API_KEY and
// ANTHROPIC_AUTH_TOKEN over the subscription login when they are set.
const CLOUD_PROVIDER_ENV_KEYS = [
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'OPENAI_PROJECT_ID',
  'OPENAI_ORG_ID',
];

function isTruthyEnvFlag(value) {
  const s = String(value == null ? '' : value).trim().toLowerCase();
  return s === '1' || s === 'true' || s === 'yes' || s === 'on';
}

// Build the environment for a spawned local agent. Inherits the standard shell
// environment (PATH, HOME, USER, SHELL, TMPDIR, TERM, XDG_*, etc.) so the CLI
// can find its own auth/session, but strips cloud provider API keys by default
// so local-agent execution never depends on (nor leaks) gateway cloud keys.
// Set CLIKE_LOCAL_AGENT_INHERIT_PROVIDER_ENV=true to opt back in.
function buildLocalAgentEnv(baseEnv, overrides = {}) {
  const source = baseEnv && typeof baseEnv === 'object' ? baseEnv : {};
  const env = { ...source };

  const inheritProviderEnv = isTruthyEnvFlag(
    source.CLIKE_LOCAL_AGENT_INHERIT_PROVIDER_ENV
  );
  if (!inheritProviderEnv) {
    for (const key of CLOUD_PROVIDER_ENV_KEYS) {
      delete env[key];
    }
  }

  // Keep CLI output machine-readable / non-interactive friendly.
  env.CLICOLOR = '0';
  env.NO_COLOR = '1';

  return { ...env, ...overrides };
}

// Build the CLI args that pin the model for a local-agent invocation. Returns
// an empty array when no model is configured (the CLI then uses its own default).
// Claude, Codex and OpenCode all accept `--model <id>` (Codex also `-m`; OpenCode provider/model). For Claude an
// alias like 'opus'/'sonnet' resolves to the latest model of that tier.
function buildLocalAgentModelArgs(executorId, executorConfig) {
  const model = String((executorConfig && executorConfig.model) || '').trim();
  if (!model) return [];

  const normalized = normalizeLocalAgentExecutor(executorId);
  if (normalized === 'claude_code' || normalized === 'gpt_codex') {
    return ['--model', model];
  }
  if (normalized === 'opencode') return ['--model', model];
  return [];
}

// The reasoning-effort arguments of a Harper agent run: Codex `-c model_reasoning_effort="<level>"`,
// Claude Code `--effort <level>`; none when unset (the CLI default) or already given.
const EFFORT_LEVELS = new Set(['low', 'medium', 'high', 'xhigh', 'max']);
function buildLocalAgentEffortArgs(executorId, executorConfig, existingArgs = []) {
  const effort = String((executorConfig && executorConfig.effort) || '').trim().toLowerCase();
  if (!EFFORT_LEVELS.has(effort)) return [];
  const args = Array.isArray(existingArgs) ? existingArgs.map(String) : [];
  const normalized = normalizeLocalAgentExecutor(executorId);
  if (normalized === 'gpt_codex') {
    if (args.some((a) => a.includes('model_reasoning_effort'))) return [];
    return ['-c', `model_reasoning_effort="${effort === 'max' ? 'xhigh' : effort}"`];
  }
  if (normalized === 'claude_code') {
    if (args.includes('--effort')) return [];
    return ['--effort', effort];
  }
  if (normalized === 'opencode') {
    // the provider's reasoning variant (high, max, minimal…)
    if (args.includes('--variant')) return [];
    return ['--variant', effort];
  }
  return [];
}

// Parse the single-result JSON envelope emitted by `claude -p --output-format json`.
// Returns the parsed object (which exposes `result`, `model`, `usage`, ...) or
// null when stdout is not a JSON object, so callers can fall back to raw stdout.
function parseClaudeResultEnvelope(stdout) {
  const text = String(stdout || '').trim();
  if (!text.startsWith('{')) return null;
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

// Harper agent runs ask for machine-readable output so CLike can record usage and cost and show
// what the agent is doing while it runs: both print JSONL events (Claude's stream ends with the
// same result envelope `--output-format json` prints; normalizeAgentStdout keeps only that).
function withMachineReadableOutput(executorId, args) {
  const list = Array.isArray(args) ? [...args] : [];
  const normalized = normalizeLocalAgentExecutor(executorId);
  if (normalized === 'claude_code' && !list.includes('--output-format')) {
    list.push('--output-format', 'stream-json', '--verbose');
  } else if (normalized === 'gpt_codex' && !list.includes('--json')) {
    const at = list.indexOf('exec');
    list.splice(at >= 0 ? at + 1 : list.length, 0, '--json');
  } else if (normalized === 'opencode' && !list.includes('--format')) {
    const at = list.indexOf('run');
    list.splice(at >= 0 ? at + 1 : list.length, 0, '--format', 'json');
  }
  return list;
}

// Harper phase runs use no MCP server (eval checks go through the file bridge): Claude is started
// with --strict-mcp-config so the servers of the user/project config (a broken or slow one
// included) are not loaded into a non-interactive run whose tools could not be approved anyway.
function withIsolatedMcp(executorId, args) {
  const list = Array.isArray(args) ? [...args] : [];
  if (normalizeLocalAgentExecutor(executorId) === 'claude_code' && !list.includes('--strict-mcp-config') && !list.includes('--mcp-config')) {
    list.push('--strict-mcp-config');
  }
  return list;
}

/**
 * The stdout of a Claude run as `--output-format json` prints it: from a stream-json run, the
 * final `result` event (the same envelope); the lines that are not JSON (a CLI error) when there
 * is none. Everything downstream (blocked / failed / interrupted detection, usage, cost) reads
 * the envelope, never the tool outputs of the stream. Other executors: unchanged.
 */
function normalizeAgentStdout(executorId, stdout) {
  const raw = String(stdout || '');
  if (normalizeLocalAgentExecutor(executorId) !== 'claude_code') return raw;
  const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines.length <= 1) return raw;
  const plain = [];
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i];
    if (!line.startsWith('{')) { plain.unshift(line); continue; }
    try {
      const event = JSON.parse(line);
      if (event && event.type === 'result') return line;
    } catch { plain.unshift(line); }
  }
  return plain.join('\n');
}

function addTokens(total, key, value) {
  const n = Number(value);
  if (Number.isFinite(n)) total[key] = (total[key] || 0) + n;
}

/**
 * Text and telemetry of a local-agent run from its machine-readable stdout. `text` replaces
 * stdout downstream (blocked-output detection, the orchestrator's echo); when stdout is not
 * machine-readable it is returned unchanged with no usage.
 */
function parseLocalAgentRun(executorId, stdout, { durationMs = null, fallbackModel = '' } = {}) {
  const raw = String(stdout || '');
  const normalized = normalizeLocalAgentExecutor(executorId);
  const telemetry = {
    provider: normalized,
    executor: normalized,
    execution: 'local_agent',
    model: fallbackModel || '',
    usage: {},
    pricing: {},
    duration_ms: durationMs,
  };
  if (normalized === 'claude_code') {
    const envelope = parseClaudeResultEnvelope(raw);
    if (!envelope) return { text: raw, telemetry };
    const u = envelope.usage || {};
    telemetry.usage = {
      input_tokens: u.input_tokens || 0,
      output_tokens: u.output_tokens || 0,
      cache_read_input_tokens: u.cache_read_input_tokens || 0,
      cache_creation_input_tokens: u.cache_creation_input_tokens || 0,
    };
    const models = Object.keys(envelope.modelUsage || {});
    if (models.length) telemetry.model = models.join(',');
    if (Number.isFinite(Number(envelope.total_cost_usd))) {
      // Subscription runs report the API-equivalent cost.
      telemetry.pricing = { total_cost: Number(envelope.total_cost_usd), unit: 'usd_api_equivalent' };
    }
    if (Number.isFinite(Number(envelope.duration_ms))) telemetry.duration_ms = Number(envelope.duration_ms);
    telemetry.num_turns = envelope.num_turns;
    return { text: String(envelope.result || ''), telemetry, isError: envelope.is_error === true };
  }
  if (normalized === 'gpt_codex') {
    const lines = raw.split(/\r?\n/).filter((l) => l.trim().startsWith('{'));
    if (!lines.length) return { text: raw, telemetry };
    const texts = [];
    const usage = {};
    for (const line of lines) {
      let event = null;
      try { event = JSON.parse(line); } catch { continue; }
      if (!event || typeof event !== 'object') continue;
      const item = event.item || {};
      if (event.type === 'item.completed' && (item.type === 'agent_message' || item.type === 'error')) {
        texts.push(String(item.text || item.message || ''));
      } else if (event.type === 'error' || event.type === 'turn.failed') {
        texts.push(String(event.message || event.error?.message || ''));
      } else if (event.type === 'turn.completed' && event.usage) {
        addTokens(usage, 'input_tokens', event.usage.input_tokens);
        addTokens(usage, 'cache_read_input_tokens', event.usage.cached_input_tokens);
        addTokens(usage, 'output_tokens', event.usage.output_tokens);
      }
    }
    telemetry.usage = usage;
    return { text: texts.filter(Boolean).join('\n'), telemetry };
  }
  if (normalized === 'opencode') {
    // `opencode run --format json`: one event per line; text parts are the answer, step_finish carries
    // the tokens and the cost of each step
    const lines = raw.split(/\r?\n/).filter((l) => l.trim().startsWith('{'));
    if (!lines.length) return { text: raw, telemetry };
    const texts = [];
    const usage = {};
    let cost = 0;
    let isError = false;
    for (const line of lines) {
      let event = null;
      try { event = JSON.parse(line); } catch { continue; }
      if (!event || typeof event !== 'object') continue;
      const part = event.part || {};
      if (event.type === 'text' && typeof part.text === 'string') {
        texts.push(part.text);
      } else if (event.type === 'error') {
        isError = true;
        texts.push(String(event.error?.data?.message || event.error?.message || event.message || 'OpenCode error'));
      } else if (event.type === 'step_finish' && part.tokens) {
        addTokens(usage, 'input_tokens', part.tokens.input);
        addTokens(usage, 'output_tokens', (Number(part.tokens.output) || 0) + (Number(part.tokens.reasoning) || 0));
        addTokens(usage, 'cache_read_input_tokens', part.tokens.cache?.read);
        addTokens(usage, 'cache_creation_input_tokens', part.tokens.cache?.write);
        if (Number.isFinite(Number(part.cost))) cost += Number(part.cost);
      }
    }
    telemetry.usage = usage;
    if (cost > 0) telemetry.pricing = { total_cost: cost, unit: 'usd' };
    return { text: texts.filter(Boolean).join('\n'), telemetry, ...(isError ? { isError } : {}) };
  }
  return { text: raw, telemetry };
}

function buildLocalAgentDisplayLabel(executorId) {
  const normalized = normalizeLocalAgentExecutor(executorId);
  if (normalized === 'claude_code') return 'Claude Code';
  if (normalized === 'gpt_codex') return 'GPT Codex';
  if (normalized === 'opencode') return 'OpenCode';
  return 'Local Agent';
}

// Terminate an agent and everything it spawned (7.17). On POSIX the agent runs
// in its own process group (spawn detached): SIGTERM the group, then SIGKILL
// after a grace period. On Windows `taskkill /T /F` kills the whole tree
// (the agent usually runs under a cmd.exe wrapper).
function terminateProcessTree(child, { platform = process.platform, graceMs = 5000, spawnSync = cp.spawnSync } = {}) {
  if (!child || !child.pid || child.exitCode !== null) return;
  const pid = child.pid;
  if (isWindowsPlatform(platform)) {
    try { spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore' }); } catch { /* already gone */ }
    return;
  }
  const signal = (sig) => {
    try { process.kill(-pid, sig); } catch {
      try { child.kill(sig); } catch { /* already gone */ }
    }
  };
  if (!graceMs) {
    signal('SIGKILL'); // e.g. host exit: timers would never run
    return;
  }
  signal('SIGTERM');
  // Children may outlive the group leader: always follow up with SIGKILL.
  const timer = setTimeout(() => signal('SIGKILL'), graceMs);
  if (timer.unref) timer.unref();
}

// How the prompt reaches the agent CLI. On Windows .cmd shims run through
// `cmd.exe /c`, where a prompt passed as an argument could be interpreted by the
// shell (metacharacters in LLM/user text): there the prompt always goes on stdin.
// Elsewhere the spawn has no shell, so the requested transport is kept.
function resolvePromptTransport(executorId, requested, platform = process.platform) {
  const base = String(requested || '').trim() || (['gpt_codex', 'opencode'].includes(String(executorId || '').trim()) ? 'stdin' : 'argv_last');
  if (base === 'argv_last' && isWindowsPlatform(platform)) return 'stdin';
  return base;
}

// Test hook: forget cached CLI probes.
function resetLocalAgentProbeCache() {
  _versionCheckCache.clear();
}

module.exports = {
  HARPER_EXECUTORS,
  CHAT_EXECUTORS,
  resetLocalAgentProbeCache,
  terminateProcessTree,
  resolvePromptTransport,
  normalizeExecutionPreference,
  reconcileExecutionPreference,
  normalizeLocalAgentExecutor,
  executionPreferenceRequestsLocalAgent,
  resolveSelectedLocalAgentExecutor,
  describeLocalAgentUnavailability,
  getExecutorConfig,
  resolveLocalAgentTimeoutMinutes,
  timeoutSettingKey,
  buildLocalAgentModelArgs,
  parseClaudeResultEnvelope,
  parseLocalAgentRun,
  normalizeAgentStdout,
  withMachineReadableOutput,
  withIsolatedMcp,
  buildLocalAgentDisplayLabel,
  buildLocalAgentEnv,
  buildLocalAgentEffortArgs,
  localAgentSupportsPhase,
  detectLocalAgentAvailability,
  commandExists,
  buildLocalAgentSpawn,
  pickWindowsPathCandidate,
  resolveLocalAgentCommandPath,
  runLocalAgentVersionCheck,
  CLOUD_PROVIDER_ENV_KEYS,
};