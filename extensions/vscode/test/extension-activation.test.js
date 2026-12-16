'use strict';
// The extension loads and activates against a stand-in for the VS Code API, and registers every command
// package.json contributes. A function moved to another module and not imported back fails here (a
// ReferenceError at load or activation) before any developer runs that path. Nothing real happens: service
// URLs point nowhere, the MCP server stays off, no login shell, no long timer (helpers/fake-vscode.js).
const test = require('node:test');
const assert = require('node:assert/strict');
const { fakeVscode, fakeContext, seal, brokenNames } = require('./helpers/fake-vscode');

test('the extension activates and registers every contributed command', async () => {
  const registered = [];
  const vscode = fakeVscode({ registered });
  const errors = [];
  const sealed = seal({ vscode, errors });
  try {
    const ext = require('../extension');
    assert.equal(typeof ext.activate, 'function');
    assert.equal(typeof ext.deactivate, 'function');
    ext.activate(fakeContext());
    await new Promise((r) => sealed.realSetTimeout(r, 300)); // the activation's own promises settle
    const contributed = require('../package.json').contributes.commands.map((c) => c.command);
    const missing = contributed.filter((id) => !registered.includes(id));
    assert.deepEqual(missing, [], 'every command package.json contributes is registered at activation');
    assert.deepEqual(brokenNames(errors).map(String), [], 'no undefined name or missing function during activation');
  } finally {
    sealed.restore();
  }
});
