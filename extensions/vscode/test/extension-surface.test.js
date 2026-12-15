'use strict';
// What the extension handles — chat message types, Harper and slash commands, registered VS Code commands, MCP
// tools — compared with the snapshot in test/fixtures/extension-surface.json. Moving code between files must not
// lose a handler; a deliberate change updates the snapshot (CLIKE_SURFACE_UPDATE=1 node --test test/extension-surface.test.js).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const SNAPSHOT = path.join(__dirname, 'fixtures', 'extension-surface.json');
const SKIP = new Set(['node_modules', 'test', 'templates', 'out']);

function sources(dir = ROOT) {
  const out = [];
  for (const name of fs.readdirSync(dir)) {
    if (SKIP.has(name) || name.startsWith('.')) continue;
    const p = path.join(dir, name);
    if (fs.statSync(p).isDirectory()) out.push(...sources(p));
    else if (name.endsWith('.js') && name !== 'chat-ui.js') out.push(p); // chat-ui.js is the webview (it sends, it does not handle)
  }
  return out;
}

function surface() {
  const text = sources().map((f) => fs.readFileSync(f, 'utf8')).join('\n');
  const all = (re) => [...new Set([...text.matchAll(re)].map((m) => m[1]))].sort();
  return {
    message_types: all(/msg\??\.type\s*===\s*'([A-Za-z0-9_]+)'/g),
    chat_commands: all(/(?:\bcmd|\.cmd|cmdLower)(?:\s*\|\|\s*'')?\)?(?:\.trim\(\))?(?:\.toLowerCase\(\))?\s*===\s*'([a-z][a-z0-9_-]*)'/g),
    vscode_commands: all(/(?:registerCommand|reg)\(\s*'(clike\.[A-Za-z0-9_.]+)'/g),
    mcp_tools: all(/tool\s*===\s*'([a-z_]+)'/g),
    // every comparison with a string literal, counted: moving code leaves the counts as they are
    compared_literals: Object.entries([...text.matchAll(/[!=]==\s*'([^'\\]{1,60})'/g)].reduce((m, x) => Object.assign(m, { [x[1]]: (m[x[1]] || 0) + 1 }), {}))
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([k, v]) => `${k} x${v}`),
  };
}

test('the extension handles everything it handled', () => {
  const now = surface();
  if (process.env.CLIKE_SURFACE_UPDATE === '1') {
    fs.mkdirSync(path.dirname(SNAPSHOT), { recursive: true });
    fs.writeFileSync(SNAPSHOT, `${JSON.stringify(now, null, 2)}\n`);
  }
  const before = JSON.parse(fs.readFileSync(SNAPSHOT, 'utf8'));
  for (const key of Object.keys(before)) {
    const lost = before[key].filter((x) => !now[key].includes(x));
    const added = now[key].filter((x) => !before[key].includes(x));
    assert.deepEqual({ lost, added }, { lost: [], added: [] }, key);
    assert.ok(now[key].length > 0, `${key} found`);
  }
});
