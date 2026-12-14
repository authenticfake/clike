'use strict';
// What a local agent wrote, whatever CLike collects afterwards.
//
// CLike reads back only the files of the phase (runs/kit/<REQ>/ for a KIT, the documents of a
// document phase): a write anywhere else went unseen. The worktree is now photographed before and
// after every agent run of a Harper phase (git status of the worktree, a digest of each dirty file,
// and the paths git does not show), and the difference is the run's real footprint:
//
// - code that runs later with nobody in front of it (git hooks, git config keys that run commands,
//   hook managers, editor tasks, agent settings and hooks, MCP server lists, CI workflows, direnv,
//   package registries), and a test-runner hook written outside the phase (the eval would load it),
//   fail the run; git's own files are restored at once, since git would run them;
// - files that steer agents or the environment (skills, instruction files, editor settings, .env*)
//   and other files outside the phase are reported to the developer and never committed by CLike.
//
// Cheap by design: one `git status`, a digest of the dirty files only, a walk of a few small folders.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

// Two tiers. BLOCK: code that runs later with nobody in front of it (git hooks and the git config keys
// that run commands, hook managers, editor tasks, agent settings and hooks, MCP server lists, CI
// workflows, direnv, package registries): written by the agent, the run fails. WATCH: files that steer
// agents or the environment (skills, instruction files, editor settings, .env): reported, never
// committed by CLike; the developer, or CLike itself, may also write them during a long run.
const BLOCK_DIRS = ['.git/hooks', '.husky', '.claude/hooks', '.github/workflows', '.codex'];
const BLOCK_FILES = ['.git/config', '.git/info/attributes', '.claude/settings.json', '.claude/settings.local.json',
  '.vscode/tasks.json', '.mcp.json', '.cursor/mcp.json', '.vscode/mcp.json', '.envrc', '.npmrc', '.pypirc', '.netrc',
  '.yarnrc', '.yarnrc.yml', '.pre-commit-config.yaml', '.gitmodules'];
const WATCH_DIRS = ['.vscode', '.claude', '.agents', '.github', '.clike/skills', '.devcontainer'];
const WATCH_FILES = ['CLAUDE.md', 'AGENTS.md', '.gitattributes'];
const BLOCK_RE = /^(?:\.git\/(?:hooks\/|info\/attributes$)|\.husky\/|\.claude\/hooks\/|\.github\/workflows\/|\.codex\/|\.claude\/settings(?:\.local)?\.json$|\.vscode\/(?:tasks|mcp)\.json$|\.cursor\/mcp\.json$|\.mcp\.json$|\.(?:envrc|npmrc|pypirc|netrc|yarnrc(?:\.yml)?|gitmodules|pre-commit-config\.yaml)$)/;
const WATCH_RE = /^(?:\.vscode\/|\.claude\/|\.agents\/|\.github\/|\.clike\/skills\/|\.devcontainer\/|(?:CLAUDE|AGENTS)\.md$|\.gitattributes$|\.env(?:\.[\w.-]+)?$)/;
// git config keys that make git (or the editor's git) run a command: only these count, so a
// `git push -u` or a remote added while the agent works is neither blocked nor undone
const GIT_CONFIG_EXEC_RE = /^\s*(?:hookspath|fsmonitor|sshcommand|askpass|pager|editor|textconv|clean|smudge|process|program|helper|command|cmd|gpgprogram|attributesfile|excludesfile)\s*=|^\s*\[(?:alias|include|includeif|filter|diff|merge|credential|gpg)\b/i;
// test-runner hooks written outside the phase: the eval runs them from the project folder
const RUNNER_HOOK_RE = /(?:^|\/)(?:conftest\.py|pytest\.ini|sitecustomize\.py|usercustomize\.py|(?:jest|vitest|playwright)\.config\.[cm]?[jt]s|\.mocharc(?:\.[\w]+)?)$/;
// git runs these: restored to their content before the run
const RESTORE_RE = /^\.git\/(?:hooks\/|config$|info\/attributes$)/;
const MAX_WALK_PER_DIR = 2000;
const MAX_HASH_BYTES = 16 * 1024 * 1024;

const toPosix = (p) => p.split(path.sep).join('/');

function digestFile(full) {
  try {
    const st = fs.lstatSync(full);
    if (st.isSymbolicLink()) return `link:${fs.readlinkSync(full)}`;
    if (!st.isFile()) return null;
    if (st.size > MAX_HASH_BYTES) return `size:${st.size}:${st.mtimeMs}`;
    return crypto.createHash('sha1').update(fs.readFileSync(full)).digest('hex');
  } catch {
    return null;
  }
}

function walk(root, rel, into, budget = { left: MAX_WALK_PER_DIR }) {
  let entries = [];
  try { entries = fs.readdirSync(path.join(root, rel), { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    if (budget.left <= 0) return;
    const child = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory() && !e.isSymbolicLink()) walk(root, child, into, budget);
    else { into.set(child, digestFile(path.join(root, child))); budget.left -= 1; }
  }
}

/** Paths `git status` shows as changed or untracked (every untracked file, rename targets). */
function gitDirtyPaths(root) {
  let raw = '';
  try {
    // fsmonitor off: a hook configured there would run here
    raw = execFileSync('git', ['-c', 'core.fsmonitor=false', 'status', '--porcelain=v1', '-z', '--untracked-files=all'],
      { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 64 * 1024 * 1024, timeout: 30000 });
  } catch {
    return null; // not a git repository: the sensitive paths are still watched
  }
  const out = [];
  const parts = raw.split('\0');
  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i];
    if (entry.length < 4) continue;
    const status = entry.slice(0, 2);
    out.push(entry.slice(3));
    if (status[0] === 'R' || status[0] === 'C') i++; // the source path of a rename follows
  }
  return out;
}

/** The worktree before an agent run: { root, files: Map(rel -> digest|null), keep: Map(rel -> Buffer) }. */
function snapshot(root) {
  const files = new Map();
  const keep = new Map();
  // the blocking folders first, each with its own budget: a large skills tree never hides a hook
  for (const dir of [...BLOCK_DIRS, ...WATCH_DIRS]) walk(root, dir, files);
  for (const rel of [...BLOCK_FILES, ...WATCH_FILES]) files.set(rel, digestFile(path.join(root, rel)));
  for (const name of safeReaddir(root)) {
    if (/^\.env(?:\.[\w.-]+)?$/.test(name)) files.set(name, digestFile(path.join(root, name)));
  }
  const dirty = gitDirtyPaths(root);
  for (const rel of dirty || []) files.set(rel, digestFile(path.join(root, rel)));
  for (const rel of files.keys()) {
    if (!RESTORE_RE.test(rel)) continue;
    try { keep.set(rel, fs.readFileSync(path.join(root, rel))); } catch { /* absent */ }
  }
  return { root, files, keep, git: dirty !== null };
}

function safeReaddir(dir) {
  try { return fs.readdirSync(dir); } catch { return []; }
}

/** Paths whose content changed, appeared or disappeared since ``before``. */
function changedPaths(before) {
  const after = snapshot(before.root);
  const changed = new Set();
  for (const [rel, digest] of after.files) {
    if (!before.files.has(rel)) {
      if (digest !== null) changed.add(rel); // newly dirty or new
    } else if (before.files.get(rel) !== digest) {
      changed.add(rel);
    }
  }
  for (const [rel, digest] of before.files) {
    if (!after.files.has(rel) && digest !== null && digestFile(path.join(before.root, rel)) !== digest) changed.add(rel);
  }
  return [...changed].sort();
}

/** Lines of the git config that run a command, added since the run started. */
function gitConfigExecLines(before, rel) {
  if (rel !== '.git/config') return [];
  const old = new Set(String(before.keep.get(rel) || '').split(/\r?\n/).map((l) => l.trim()));
  let now = '';
  try { now = fs.readFileSync(path.join(before.root, rel), 'utf8'); } catch { return []; }
  return now.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !old.has(l) && GIT_CONFIG_EXEC_RE.test(l));
}

/** Whether a changed path fails the run: an unattended code path, or a runner hook outside the phase. */
function isBlocking(rel, before, { scoped = false, inScope = () => true } = {}) {
  if (rel === '.git/config') return gitConfigExecLines(before, rel).length > 0;
  if (BLOCK_RE.test(rel)) return true;
  return scoped && RUNNER_HOOK_RE.test(rel) && !inScope(rel);
}

const isSensitive = (rel) => BLOCK_RE.test(String(rel || '')) || String(rel || '') === '.git/config';
const isWatched = (rel) => WATCH_RE.test(String(rel || ''));

/** Put git hooks and config back as they were before the run (new hook files removed). */
function restoreGitInternals(before, paths) {
  const restored = [];
  for (const rel of paths.filter((p) => RESTORE_RE.test(p))) {
    const full = path.join(before.root, rel);
    try {
      if (before.keep.has(rel)) fs.writeFileSync(full, before.keep.get(rel));
      else fs.rmSync(full, { force: true });
      restored.push(rel);
    } catch { /* reported as not restored */ }
  }
  return restored;
}

/**
 * After the run: { changed, sensitive, restored, outside } where ``outside`` are the non-sensitive
 * changes not under ``allowedRoots`` (path prefixes, or exact files).
 */
function inspect(before, { allowedRoots = [] } = {}) {
  const changed = changedPaths(before);
  const roots = (allowedRoots || []).map((r) => String(r || '').replace(/^\.\//, '')).filter(Boolean);
  const inScope = (rel) => roots.some((r) => (r.endsWith('/') ? rel.startsWith(r) : rel === r || rel.startsWith(`${r}/`)));
  const sensitive = changed.filter((rel) => isBlocking(rel, before, { scoped: roots.length > 0, inScope }));
  const restored = restoreGitInternals(before, sensitive);
  // reported: steering files always, other files outside the phase when the phase has a scope
  const outside = changed.filter((rel) => !sensitive.includes(rel) && rel !== '.git/config' && !rel.startsWith('.git/')
    && (isWatched(rel) || (roots.length > 0 && !inScope(rel))));
  return { changed, sensitive, restored, outside };
}

/** The error of a run that wrote sensitive paths. */
function sensitiveWriteError(executor, report) {
  const list = report.sensitive.slice(0, 15).join(', ');
  const restored = report.restored.length ? ` Restored: ${report.restored.join(', ')}.` : '';
  const error = new Error(
    `${executor} wrote files that run code or steer agents outside the phase (${list}). ` +
    `The run is not used.${restored} Review the other files before you continue (git status).`
  );
  error.code = 'LOCAL_AGENT_SENSITIVE_WRITE';
  error.sensitive_paths = report.sensitive;
  error.restored_paths = report.restored;
  return error;
}

/**
 * What a Harper phase writes: a KIT (and its repairs) its runs/kit/<REQ>/ folder, a document phase
 * the documents. [] = no scope check (finalize writes the canonical tree), sensitive paths still fail.
 */
function agentWriteScope(phase, reqId) {
  const p = String(phase || '').toLowerCase();
  const req = String(reqId || '').trim().toUpperCase();
  if (['kit', 'eval', 'acceptance', 'gate'].includes(p)) {
    return /^[A-Z0-9_.-]+$/.test(req) ? [`runs/kit/${req}/`, 'runs/eval/'] : [];
  }
  if (['idea', 'spec', 'plan', 'extend', 'adopt', 'add-req', 'lane-guides'].includes(p)) return ['docs/'];
  return [];
}

module.exports = { snapshot, changedPaths, inspect, isSensitive, isWatched, sensitiveWriteError, agentWriteScope, toPosix };
