'use strict';
// The webview sends webview_ready (and fetchModels) as soon as its page loads, while cmdOpenChat is still
// loading the history and the init summary. Those messages must be answered, not lost: a lost webview_ready
// left the model menu empty and the chat on the cloud model.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { fakeVscode, fakeContext, seal } = require('./helpers/fake-vscode');

test('the messages the webview sends while the chat is opening are answered', { timeout: 60000 }, async () => {
  const ws = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'clike-early-')), 'demo-project');
  fs.mkdirSync(ws);
  const posts = [];
  const panels = [];
  let early = null;
  const log = (kind, detail) => {
    if (kind !== 'post' || !detail) return;
    posts.push(detail.type);
    // the first post comes right after the page is set, before cmdOpenChat's awaits: the webview speaks now
    if (!early && detail.type === 'busy') {
      const panel = panels.find((p) => p.viewType === 'clikeChat');
      early = panel.receive({ type: 'webview_ready', ts: 1 });
    }
  };
  const commands = new Map();
  const vscode = fakeVscode({ workspaceDir: ws, log, registered: [], commands, panels });
  const sealed = seal({ vscode, log, errors: [] });
  const savedCwd = process.cwd();
  const quiet = ['log', 'info', 'warn', 'error', 'debug'].map((k) => [k, console[k]]);
  for (const [k] of quiet) console[k] = () => {};
  try {
    const ext = require('../extension');
    ext.activate(fakeContext());
    await commands.get('clike.openChat')(fakeContext());
    assert.ok(early, 'the webview spoke while the chat was opening');
    await early;
    for (let i = 0; i < 100 && !posts.includes('models'); i++) {
      await new Promise((r) => sealed.realSetTimeout(r, 20));
    }
  } finally {
    for (const [k, f] of quiet) console[k] = f;
    sealed.restore();
    process.chdir(savedCwd);
  }
  // only webview_ready's handler sends the model list here (it falls back to "auto" with no service)
  assert.ok(posts.includes('models'), 'webview_ready was answered with the model list');
});
