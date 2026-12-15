'use strict';
// The extension loads and activates against a stand-in for the VS Code API, and registers every command
// package.json contributes. A function moved to another module and not imported back fails here (a
// ReferenceError at load or activation) before any developer runs that path. Nothing real happens: service
// URLs point nowhere, the MCP server stays off, no login shell, no long timer.
const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('module');
const path = require('path');

const NOWHERE = 'http://127.0.0.1:9';

function deepStub(name = 'stub') {
  // any property is another stub; calling one returns a stub; awaiting one resolves to undefined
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

function fakeVscode(registered) {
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
  const base = {
    commands: {
      registerCommand: (id) => { registered.push(id); return disposable; },
      executeCommand: async () => undefined,
      getCommands: async () => [],
    },
    workspace: {
      getConfiguration: () => config,
      workspaceFolders: undefined,
      onDidChangeConfiguration: event,
      onDidSaveTextDocument: event,
      onDidChangeTextDocument: event,
      fs: deepStub('workspace.fs'),
    },
    window: {
      createOutputChannel: () => ({ appendLine() {}, append() {}, show() {}, clear() {}, dispose() {} }),
      setStatusBarMessage: () => disposable,
      showErrorMessage: async () => undefined,
      showWarningMessage: async () => undefined,
      showInformationMessage: async () => undefined,
      registerWebviewViewProvider: () => disposable,
      createStatusBarItem: () => deepStub('statusBarItem'),
    },
    Uri: { file: (p) => ({ fsPath: p, path: p, toString: () => p }), joinPath: (u, ...p) => ({ fsPath: path.join(u.fsPath || '', ...p) }), parse: (s) => ({ fsPath: s, toString: () => s }) },
    ConfigurationTarget: { Global: 1, Workspace: 2, WorkspaceFolder: 3 },
    ViewColumn: { Beside: 2, One: 1 },
    StatusBarAlignment: { Left: 1, Right: 2 },
    EventEmitter: class { constructor() { this.event = event; } fire() {} dispose() {} },
  };
  return new Proxy(base, { get: (t, p) => (p in t ? t[p] : deepStub(`vscode.${String(p)}`)) });
}

function fakeContext() {
  const memento = () => { const m = new Map(); return { get: (k, d) => (m.has(k) ? m.get(k) : d), update: async (k, v) => { m.set(k, v); }, keys: () => [...m.keys()] }; };
  return {
    subscriptions: [],
    workspaceState: memento(),
    globalState: Object.assign(memento(), { setKeysForSync() {} }),
    secrets: { get: async () => undefined, store: async () => {}, delete: async () => {}, onDidChange: () => ({ dispose() {} }) },
    extensionUri: { fsPath: path.join(__dirname, '..') },
    extensionPath: path.join(__dirname, '..'),
    extension: { packageJSON: require('../package.json') },
    asAbsolutePath: (p) => path.join(__dirname, '..', p),
    globalStorageUri: { fsPath: path.join(require('os').tmpdir(), 'clike-activation-test') },
    storageUri: undefined,
    logUri: { fsPath: require('os').tmpdir() },
  };
}

test('the extension activates and registers every contributed command', async () => {
  const registered = [];
  const vscode = fakeVscode(registered);
  const load = Module._load;
  const realSetTimeout = global.setTimeout;
  const errors = [];
  const onRejection = (err) => errors.push(err);
  process.on('unhandledRejection', onRejection);
  const savedShell = process.env.SHELL;
  process.env.SHELL = ''; // no login shell in a test
  // timers of a minute-long scale (the autopilot resume) are not scheduled in a test
  global.setTimeout = (fn, ms, ...a) => (Number(ms) >= 5000 ? { unref() {}, ref() {}, hasRef: () => false } : realSetTimeout(fn, ms, ...a));
  Module._load = function (request, ...rest) {
    if (request === 'vscode') return vscode;
    return load.call(this, request, ...rest);
  };
  try {
    for (const k of Object.keys(require.cache)) if (k.startsWith(path.join(__dirname, '..') + path.sep) && !k.includes(`${path.sep}node_modules${path.sep}`) && !k.includes(`${path.sep}test${path.sep}`)) delete require.cache[k];
    const ext = require('../extension');
    assert.equal(typeof ext.activate, 'function');
    assert.equal(typeof ext.deactivate, 'function');
    ext.activate(fakeContext());
    await new Promise((r) => realSetTimeout(r, 300)); // the activation's own promises settle
    const contributed = require('../package.json').contributes.commands.map((c) => c.command);
    const missing = contributed.filter((id) => !registered.includes(id));
    assert.deepEqual(missing, [], 'every command package.json contributes is registered at activation');
    const broken = errors.filter((e) => e instanceof ReferenceError || (e instanceof TypeError && /is not a function|is not defined/.test(String(e.message))));
    assert.deepEqual(broken.map(String), [], 'no undefined name or missing function during activation');
  } finally {
    Module._load = load;
    global.setTimeout = realSetTimeout;
    process.off('unhandledRejection', onRejection);
    process.env.SHELL = savedShell;
  }
});
