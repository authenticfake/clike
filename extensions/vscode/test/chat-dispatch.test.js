'use strict';
// Golden trace of the chat's message handling. The chat is opened against the stand-in VS Code API, every
// message type the webview sends is delivered, and what the extension does in answer is recorded in order:
// the messages it posts back, the dialogs it opens, the requests it makes, the processes it starts (all
// refused: nothing real runs). Moving the handlers between modules must leave the trace identical; a name
// lost in the move shows up as a ReferenceError or as a different trace.
// Regenerate (only for an intended change of behaviour): CLIKE_DISPATCH_UPDATE=1 node --test test/chat-dispatch.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { fakeVscode, fakeContext, seal, brokenNames } = require('./helpers/fake-vscode');

const FIXTURE = path.join(__dirname, 'fixtures', 'chat-dispatch.json');
const STEP_MS = 10000; // a handler still waiting after this is recorded as waiting (a modal, a long poll); each takes ms

// What the webview sends (chat-ui.js), one per handled type and per Harper command family.
const ATT = [{ name: 'note.md', path: 'docs/note.md', content: '# Note\nhello' }];
const MESSAGES = [
  { type: 'webview_ready', ts: 1 },
  { type: 'echo', message: 'Mode=free | Model=auto | HistoryScope=singleModel' },
  { type: 'where' },
  { type: 'switchProject', name: '' },
  { type: 'switchProject', name: 'other' },
  { type: 'setHistoryScope', value: 'allModels' },
  { type: 'setHistoryScope', value: 'singleModel' },
  { type: 'uiChanged', mode: 'free', model: 'auto' },
  { type: 'uiChanged', mode: 'harper', model: 'auto' },
  { type: 'fetchModels' },
  { type: 'openFile', path: 'docs/note.md' },
  { type: 'openFile' },
  { type: 'deleteBubble', mode: 'free', role: 'user', model: 'auto', content: 'hello' },
  { type: 'clearSession' },
  { type: 'sendChat', mode: 'free', model: 'auto', prompt: 'ciao', attachments: [] },
  { type: 'sendGenerate', mode: 'coding', model: 'auto', prompt: 'write a function', attachments: ATT },
  { type: 'apply' },
  { type: 'cancel' },
  { type: 'pickWorkspaceFiles' },
  { type: 'pickExternalFiles' },
  { type: 'ragIndex', glob: 'docs/**' },
  { type: 'ragSearch', q: 'hello' },
  { type: 'ragSearch', query: 'hello', top_k: 8 },
  { type: 'evalTools', action: 'list', names: [] },
  { type: 'evalTools', action: 'install', names: ['jq'] },
  { type: 'autopilot', action: 'status', max: 0 },
  { type: 'autopilot', action: 'stop', max: 0 },
  { type: 'adopt', area: '', dryRun: true },
  { type: 'harperInit', name: 'demo', path: '', force: false },
  ...['idea', 'spec', 'plan', 'kit', 'finalize', 'extend', 'gh', 'agent-session', 'agent-model', 'agent-default', 'release', 'promote']
    .map((cmd) => ({ type: 'harperRun', cmd, attachments: ATT, rawCommand: `/${cmd}`, targets: null, targetReqId: 'REQ-001', phases: null })),
  { type: 'harperRun', cmd: 'agent-default', value: 'opencode', attachments: [], rawCommand: '/agent-default opencode' },
  { type: 'harperRun', cmd: 'agent-model', agentName: 'opencode', agentModel: 'clike/local-coder', attachments: [] },
  ...['eval', 'gate'].map((cmd) => ({ type: 'harperEDD', cmd, attachments: ATT, argument: 'REQ-001', targets: null, targetReqId: 'REQ-001', running: null, modeContent: null })),
  { type: 'harperEDD', cmd: 'eval', fix: { hint: '' }, attachments: [], argument: 'REQ-001', targetReqId: 'REQ-001' },
  { type: 'unknownType' },
];

function seedProject(dir) {
  const files = {
    'docs/note.md': '# Note\nhello\n',
    'docs/harper/IDEA.md': '# Idea\nA demo.\n',
    'docs/harper/SPEC.md': '# Spec\nREQ-001: hello.\n',
    'docs/harper/PLAN.md': '# Plan\n## REQ-001\nhello\n',
    'docs/harper/plan.json': JSON.stringify({ snapshot: { project: 'demo' }, reqs: [{ id: 'REQ-001', title: 'Hello', status: 'open', lane: 'app', depends_on: [] }] }, null, 2),
  };
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
  }
}

function normalizer(ws) {
  const home = os.homedir();
  const tmp = fs.realpathSync(os.tmpdir());
  // a path reads the same on every platform: URL-decoded, forward slashes, then the workspace as <WS>
  const slash = (s) => s.replace(/\\/g, '/');
  const decode = (s) => s.replace(/(%[0-9A-Fa-f]{2})+/g, (m) => { try { return decodeURIComponent(m); } catch { return m; } });
  const forms = [...new Set([fs.realpathSync(ws), ws, fs.realpathSync.native(ws)].map(slash))].sort((a, b) => b.length - a.length);
  return (s) => forms.reduce((acc, p) => acc.split(p).join('<WS>'), slash(decode(String(s))))
    .split(slash(tmp)).join('<TMP>').split(slash(os.tmpdir())).join('<TMP>').split(slash(home)).join('<HOME>')
    .replace(/\d{4}-\d{2}-\d{2}T[\d:.]+Z?/g, '<TIME>')
    .replace(/\b\d{10,}\b/g, '<N>')
    .replace(/\b\d+(\.\d+)?\s?(ms|s)\b/g, '<DUR>')
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, '<UUID>');
}

// How an agent's CLI is looked for is the platform's business (sh -c 'command -v' on Unix; where and --version,
// cached, on Windows), and OpenCode's model list is asked by the cockpit's debounced timer, which lands in
// whichever step is running: those probes are left out of the trace; what the chat says about the agents stays.
const PROBE = /^process (?:(?:execFileSync (?:where|sh -c command -v -- "\$1" sh)|spawnSync) (?:claude|codex|opencode)(?:\.exe|\.cmd)?(?: --version)?|execFile opencode(?:\.exe|\.cmd)? models)$/;
const collapseProbes = (steps) => steps.filter((line) => !PROBE.test(line));

// the part of a posted message worth comparing: its type and its human text
function postedSummary(m, norm) {
  if (!m || typeof m !== 'object') return `post ${typeof m}`;
  const text = m.message ?? m.text ?? m.content ?? (typeof m.error === 'string' ? m.error : undefined);
  // scalar fields with their value (busy on/off, force), the others by name
  const keys = Object.keys(m).filter((k) => k !== 'type').sort()
    .map((k) => (typeof m[k] === 'boolean' || (typeof m[k] === 'number' && k !== 'ts') ? `${k}=${m[k]}` : k)).join(',');
  return `post ${m.type}{${keys}}${text !== undefined ? ' ' + norm(text).slice(0, 200) : ''}`;
}

async function traceAll() {
  const ws = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'clike-dispatch-')), 'demo-project');
  fs.mkdirSync(ws);
  seedProject(ws);
  const norm = normalizer(ws);
  let current = null;
  // the cockpit posts its state from a debounced timer, after the handler is done: when it lands depends on
  // timing, so it is counted apart from the ordered trace
  let cockpitPosts = 0;
  const log = (kind, detail) => {
    if (kind === 'post' && detail && detail.type === 'cockpitState') { cockpitPosts += 1; return; }
    if (!current) return;
    current.push(kind === 'post' ? postedSummary(detail, norm) : `${kind} ${norm(detail).slice(0, 200)}`);
  };
  const registered = [];
  const commands = new Map();
  const panels = [];
  const vscode = fakeVscode({ workspaceDir: ws, log, registered, commands, panels });
  const errors = [];
  const sealed = seal({ vscode, log, errors });
  const savedCwd = process.cwd();
  const savedRuns = process.env.RUNS_DIR;
  process.env.RUNS_DIR = path.join(ws, '.runs');
  // no agent CLI on any platform: an empty PATH (Windows finds one by scanning PATH, without a process)
  const savedPath = process.env.PATH;
  const emptyBin = path.join(path.dirname(ws), 'bin');
  fs.mkdirSync(emptyBin);
  process.env.PATH = emptyBin;
  const traces = {};
  const quiet = ['log', 'info', 'warn', 'error', 'debug'].map((k) => [k, console[k]]);
  if (!process.env.CLIKE_DISPATCH_VERBOSE) for (const [k] of quiet) console[k] = () => {};
  try {
    const ext = require('../extension');
    ext.activate(fakeContext());
    await new Promise((r) => sealed.realSetTimeout(r, 300));
    current = [];
    await commands.get('clike.openChat')(fakeContext());
    traces['(open chat)'] = collapseProbes(current);
    const panel = panels.find((p) => p.viewType === 'clikeChat');
    assert.ok(panel, 'the chat panel is created');
    const seen = new Map();
    for (const msg of MESSAGES) {
      const n = (seen.get(msg.type) || 0) + 1; seen.set(msg.type, n);
      const label = msg.type === 'harperRun' || msg.type === 'harperEDD' ? `${msg.type} ${msg.cmd}${n > 1 && !['harperRun', 'harperEDD'].includes(msg.type) ? ` #${n}` : ''}` : `${msg.type}${n > 1 ? ` #${n}` : ''}`;
      const key = traces[label] ? `${label} #${n}` : label;
      current = [];
      const steps = current;
      let timer;
      const outcome = await Promise.race([
        panel.receive(JSON.parse(JSON.stringify(msg))).then(() => 'done', (e) => `threw ${e && e.name}: ${norm(e && e.message).slice(0, 120)}`),
        new Promise((r) => { timer = sealed.realSetTimeout(() => r('waiting'), STEP_MS); }),
      ]);
      clearTimeout(timer);
      await new Promise((r) => sealed.realSetTimeout(r, 20)); // late posts of the same step
      steps.push(`= ${outcome}`);
      traces[key] = collapseProbes(steps);
    }
    current = null;
    for (let i = 0; i < 100 && !cockpitPosts; i++) await new Promise((r) => sealed.realSetTimeout(r, 20));
  } finally {
    for (const [k, f] of quiet) console[k] = f;
    sealed.restore();
    process.env.RUNS_DIR = savedRuns;
    process.env.PATH = savedPath;
    process.chdir(savedCwd);
  }
  return { traces, cockpitPosts, broken: brokenNames(errors).map((e) => `${e.name}: ${e.message}`) };
}

test('the chat handles every message type exactly as recorded', { timeout: 180000 }, async () => {
  const { traces, cockpitPosts, broken } = await traceAll();
  assert.deepEqual(broken, [], 'no name went missing while handling the messages');
  assert.ok(cockpitPosts > 0, 'the cockpit posted its state');
  if (process.env.CLIKE_DISPATCH_UPDATE === '1') {
    fs.writeFileSync(FIXTURE, JSON.stringify(traces, null, 1) + '\n');
    return;
  }
  const golden = JSON.parse(fs.readFileSync(FIXTURE, 'utf8'));
  // every differing trace at once, not only the first
  const differ = Object.keys(golden).filter((key) => JSON.stringify(traces[key]) !== JSON.stringify(golden[key]));
  const pick = (all) => Object.fromEntries(differ.map((key) => [key, all[key]]));
  assert.deepEqual(pick(traces), pick(golden), `traces that differ: ${differ.join(', ')}`);
  assert.deepEqual(Object.keys(traces), Object.keys(golden), 'the same messages were traced');
});
