'use strict';
// A stand-in for the VS Code API and a sealed environment for loading extension.js in a test: service URLs
// point nowhere, fetch and child processes are recorded and refused (no agent, no network), no login shell,
// no long timer. Shared by the activation and chat dispatch tests.
const fs = require('fs');
const Module = require('module');
const path = require('path');
const { EventEmitter } = require('events');

const NOWHERE = 'http://127.0.0.1:9';
const EXT_ROOT = path.join(__dirname, '..', '..');

function deepStub(name = 'stub') {
  // any property is another stub; calling one returns a stub; awaiting one gives the stub itself
  const fn = function () {};
  return new Proxy(fn, {
    get(_t, prop) {
      if (prop === 'then') return undefined;
      if (prop === Symbol.toPrimitive) return () => '';
      if (prop === 'toString' || prop === Symbol.toStringTag) return () => name;
      if (prop === 'dispose') return () => {};
      return deepStub(`${name}.${String(prop)}`);
    },
    apply() { return deepStub(`${name}()`); },
    construct() { return deepStub(`new ${name}`); },
  });
}

const uri = (p) => ({ fsPath: p, path: p, scheme: 'file', toString: () => `file://${p}`, with: () => uri(p) });

function realWorkspaceFs() {
  const wrap = (f) => async (u, ...a) => f(u.fsPath || String(u), ...a);
  return {
    readFile: wrap((p) => fs.promises.readFile(p)),
    writeFile: wrap(async (p, data) => { await fs.promises.mkdir(path.dirname(p), { recursive: true }); return fs.promises.writeFile(p, data); }),
    stat: wrap(async (p) => { const s = await fs.promises.stat(p); return { type: s.isDirectory() ? 2 : 1, size: s.size, mtime: 0, ctime: 0 }; }),
    readDirectory: wrap(async (p) => (await fs.promises.readdir(p, { withFileTypes: true })).map((d) => [d.name, d.isDirectory() ? 2 : 1])),
    createDirectory: wrap((p) => fs.promises.mkdir(p, { recursive: true })),
    delete: wrap((p) => fs.promises.rm(p, { recursive: true, force: true })),
    rename: async (a, b) => fs.promises.rename(a.fsPath, b.fsPath),
    copy: async (a, b) => fs.promises.cp(a.fsPath, b.fsPath, { recursive: true }),
  };
}

/**
 * The fake API. `log(kind, detail)` receives what the extension does outward (dialogs, panels' messages).
 * `registered` collects command ids, `commands` their callbacks.
 */
function fakeVscode({ workspaceDir, log = () => {}, registered = [], commands = new Map(), panels = [] } = {}) {
  const disposable = { dispose() {} };
  const event = () => disposable;
  const config = {
    get: (key, def) => {
      if (/url/i.test(key)) return NOWHERE;
      if (/mcp/i.test(key) && typeof def === 'boolean') return false;
      return def;
    },
    has: () => false,
    inspect: () => ({}),
    update: async () => {},
  };
  const dialog = (kind) => async (message) => { log(kind, String(message)); return undefined; };
  const createWebviewPanel = (viewType, title) => {
    const listeners = [];
    const disposeListeners = [];
    const panel = {
      viewType, title, visible: true, active: true,
      webview: {
        html: '',
        cspSource: 'vscode-resource:',
        options: {},
        asWebviewUri: (u) => u,
        postMessage: async (m) => { log('post', m); return true; },
        onDidReceiveMessage: (fn) => { listeners.push(fn); return disposable; },
      },
      onDidDispose: (fn) => { disposeListeners.push(fn); return disposable; },
      onDidChangeViewState: event,
      reveal() {},
      dispose() { disposeListeners.forEach((f) => f()); },
      // test side: deliver a message from the webview, resolve when its handler is done
      receive: (m) => Promise.all(listeners.map((f) => f(m))),
    };
    panels.push(panel);
    return panel;
  };
  const base = {
    commands: {
      registerCommand: (id, fn) => { registered.push(id); commands.set(id, fn); return disposable; },
      executeCommand: async (id) => { log('executeCommand', id); return undefined; },
      getCommands: async () => [],
    },
    workspace: {
      getConfiguration: () => config,
      workspaceFolders: workspaceDir ? [{ uri: uri(workspaceDir), name: path.basename(workspaceDir), index: 0 }] : undefined,
      getWorkspaceFolder: () => (workspaceDir ? { uri: uri(workspaceDir), name: path.basename(workspaceDir), index: 0 } : undefined),
      rootPath: workspaceDir,
      onDidChangeConfiguration: event,
      onDidSaveTextDocument: event,
      onDidChangeTextDocument: event,
      onDidChangeWorkspaceFolders: event,
      textDocuments: [],
      fs: workspaceDir ? realWorkspaceFs() : deepStub('workspace.fs'),
      findFiles: async () => [],
      openTextDocument: async (u) => { log('openTextDocument', String(u && u.fsPath ? path.relative(workspaceDir || '', u.fsPath) : u)); return deepStub('document'); },
      asRelativePath: (p) => path.relative(workspaceDir || '', p && p.fsPath ? p.fsPath : String(p)),
    },
    window: {
      createOutputChannel: () => ({ appendLine() {}, append() {}, show() {}, clear() {}, dispose() {} }),
      setStatusBarMessage: () => disposable,
      showErrorMessage: dialog('showErrorMessage'),
      showWarningMessage: dialog('showWarningMessage'),
      showInformationMessage: dialog('showInformationMessage'),
      showQuickPick: dialog('showQuickPick'),
      showInputBox: dialog('showInputBox'),
      showOpenDialog: dialog('showOpenDialog'),
      showSaveDialog: dialog('showSaveDialog'),
      showTextDocument: async () => deepStub('editor'),
      withProgress: async (_o, task) => task({ report() {} }, { isCancellationRequested: false, onCancellationRequested: event }),
      registerWebviewViewProvider: () => disposable,
      createWebviewPanel,
      createStatusBarItem: () => deepStub('statusBarItem'),
      activeTextEditor: undefined,
      visibleTextEditors: [],
      onDidChangeActiveTextEditor: event,
    },
    Uri: { file: uri, joinPath: (u, ...p) => uri(path.join(u.fsPath || '', ...p)), parse: (s) => uri(String(s).replace(/^file:\/\//, '')) },
    ConfigurationTarget: { Global: 1, Workspace: 2, WorkspaceFolder: 3 },
    ViewColumn: { Beside: 2, One: 1, Active: -1 },
    StatusBarAlignment: { Left: 1, Right: 2 },
    ProgressLocation: { Notification: 15, Window: 10, SourceControl: 1 },
    FileType: { File: 1, Directory: 2 },
    EventEmitter: class { constructor() { this.event = event; } fire() {} dispose() {} },
  };
  // anything not modelled above is a deep stub (a watcher, a language API, ...)
  const open = (obj, name) => new Proxy(obj, { get: (t, p) => (p in t ? t[p] : deepStub(`${name}.${String(p)}`)) });
  base.workspace = open(base.workspace, 'vscode.workspace');
  base.window = open(base.window, 'vscode.window');
  base.commands = open(base.commands, 'vscode.commands');
  return open(base, 'vscode');
}

function fakeContext() {
  const memento = () => { const m = new Map(); return { get: (k, d) => (m.has(k) ? m.get(k) : d), update: async (k, v) => { m.set(k, v); }, keys: () => [...m.keys()] }; };
  return {
    subscriptions: [],
    workspaceState: memento(),
    globalState: Object.assign(memento(), { setKeysForSync() {} }),
    secrets: { get: async () => undefined, store: async () => {}, delete: async () => {}, onDidChange: () => ({ dispose() {} }) },
    extensionUri: uri(EXT_ROOT),
    extensionPath: EXT_ROOT,
    extension: { packageJSON: require('../../package.json') },
    asAbsolutePath: (p) => path.join(EXT_ROOT, p),
    globalStorageUri: uri(path.join(require('os').tmpdir(), 'clike-activation-test')),
    storageUri: undefined,
    logUri: uri(require('os').tmpdir()),
  };
}

/** A child process that fails at once, as a missing binary does. */
function refusedChild() {
  const child = new EventEmitter();
  child.stdout = new EventEmitter(); child.stderr = new EventEmitter(); child.stdin = { write() {}, end() {}, on() {} };
  child.stdout.setEncoding = () => {}; child.stderr.setEncoding = () => {};
  child.pid = undefined; child.killed = false; child.kill = () => true; child.unref = () => {}; child.ref = () => {};
  process.nextTick(() => {
    const err = Object.assign(new Error('spawn refused in test'), { code: 'ENOENT' });
    if (child.listenerCount('error')) child.emit('error', err);
    child.emit('close', -2, null);
    child.emit('exit', -2, null);
  });
  return child;
}

/**
 * Seals the process for a test: vscode resolves to `vscode`, fetch and child processes are recorded through
 * `log` and refused, timers of 5 s and more are not scheduled, no login shell. Returns `restore()`.
 */
function seal({ vscode, log = () => {}, errors = [] }) {
  const saved = { load: Module._load, setTimeout: global.setTimeout, setInterval: global.setInterval, fetch: global.fetch, shell: process.env.SHELL };
  const onRejection = (err) => errors.push(err);
  process.on('unhandledRejection', onRejection);
  process.env.SHELL = '';
  const inert = { unref() { return this; }, ref() { return this; }, hasRef: () => false, refresh() { return this; } };
  global.setTimeout = (fn, ms, ...a) => (Number(ms) >= 5000 ? inert : saved.setTimeout(fn, ms, ...a));
  global.setInterval = (fn, ms, ...a) => (Number(ms) >= 5000 ? inert : saved.setInterval(fn, ms, ...a));
  global.fetch = async (url, init = {}) => {
    const u = new URL(String(url && url.url ? url.url : url));
    log('fetch', `${(init.method || 'GET').toUpperCase()} ${u.pathname}`);
    throw new TypeError('fetch failed');
  };
  const realCp = require('child_process');
  const record = (fn) => (cmd, args) => log('process', [fn, path.basename(String(cmd)), ...(Array.isArray(args) ? args : [])].join(' ').slice(0, 160));
  const cp = {
    ...realCp,
    spawn: (cmd, args, ...r) => { record('spawn')(cmd, args); return refusedChild(); },
    execFile: (cmd, args, ...r) => { record('execFile')(cmd, args); const cb = [args, ...r].find((x) => typeof x === 'function'); if (cb) process.nextTick(() => cb(Object.assign(new Error('refused in test'), { code: 'ENOENT' }), '', '')); return refusedChild(); },
    exec: (cmd, ...r) => { record('exec')(cmd); const cb = r.find((x) => typeof x === 'function'); if (cb) process.nextTick(() => cb(Object.assign(new Error('refused in test'), { code: 'ENOENT' }), '', '')); return refusedChild(); },
    execFileSync: (cmd, args) => { record('execFileSync')(cmd, args); throw Object.assign(new Error('refused in test'), { code: 'ENOENT', status: 127 }); },
    execSync: (cmd) => { record('execSync')(cmd); throw Object.assign(new Error('refused in test'), { code: 'ENOENT', status: 127 }); },
    spawnSync: (cmd, args) => { record('spawnSync')(cmd, args); return { status: 127, error: Object.assign(new Error('refused in test'), { code: 'ENOENT' }), stdout: '', stderr: '' }; },
  };
  Module._load = function (request, ...rest) {
    if (request === 'vscode') return vscode;
    if (request === 'child_process' || request === 'node:child_process') return cp;
    return saved.load.call(this, request, ...rest);
  };
  for (const k of Object.keys(require.cache)) {
    if (k.startsWith(EXT_ROOT + path.sep) && !k.includes(`${path.sep}node_modules${path.sep}`) && !k.includes(`${path.sep}test${path.sep}`)) delete require.cache[k];
  }
  return {
    realSetTimeout: saved.setTimeout,
    restore() {
      Module._load = saved.load;
      global.setTimeout = saved.setTimeout;
      global.setInterval = saved.setInterval;
      global.fetch = saved.fetch;
      process.off('unhandledRejection', onRejection);
      process.env.SHELL = saved.shell;
    },
  };
}

/** Errors that mean a name went missing (the breakage of moving code between modules). */
const brokenNames = (errors) => errors.filter((e) => e instanceof ReferenceError
  || (e instanceof TypeError && /is not a function|is not defined|Cannot read properties of undefined \(reading/.test(String(e.message))));

module.exports = { NOWHERE, EXT_ROOT, deepStub, fakeVscode, fakeContext, seal, brokenNames };
