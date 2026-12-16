'use strict';
// The contract between cmdOpenChat and its handler modules (ext-chat-*.js). The handlers read the chat's state
// through `chat` (getters on cmdOpenChat's values), `chat.host` (getters on extension.js's) and `turn` (the
// handler's values for one message). A missing getter is undefined and a missing setter throws only on the path
// that assigns: both are found here without running anything.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const espree = require('espree');

const ROOT = path.join(__dirname, '..');
const parse = (file) => espree.parse(fs.readFileSync(path.join(ROOT, file), 'utf8'), { ecmaVersion: 2022, sourceType: 'script', ecmaFeatures: { globalReturn: true } });
const handlerModules = fs.readdirSync(ROOT).filter((f) => /^ext-chat-.*\.js$/.test(f) && f !== 'ext-chat-context.js').sort();

function walk(node, visit, parent = null) {
  if (!node || typeof node.type !== 'string') return;
  visit(node, parent);
  for (const k of Object.keys(node)) {
    const v = node[k];
    if (Array.isArray(v)) v.forEach((c) => walk(c, visit, node));
    else if (v && typeof v.type === 'string') walk(v, visit, node);
  }
}

/** Entries of the object literal assigned to `name` in extension.js: { get: Set, set: Set, plain: Set }. */
function contextObject(ast, name) {
  let found = null;
  walk(ast, (n) => {
    if (n.type === 'VariableDeclarator' && n.id.name === name && n.init && n.init.type === 'ObjectExpression') found = n.init;
  });
  assert.ok(found, `extension.js declares ${name}`);
  const entries = { get: new Set(), set: new Set(), plain: new Set(), badGetters: [] };
  for (const p of found.properties) {
    const key = p.key.name;
    if (p.kind === 'get') {
      entries.get.add(key);
      // get X() { return X; }
      const body = p.value.body.body;
      if (!(body.length === 1 && body[0].type === 'ReturnStatement' && body[0].argument.type === 'Identifier' && body[0].argument.name === key)) entries.badGetters.push(key);
    } else if (p.kind === 'set') entries.set.add(key);
    else entries.plain.add(key);
  }
  return entries;
}

const ext = parse('extension.js');
const host = contextObject(ext, 'chatHost');
const chat = contextObject(ext, 'chat');
const turn = contextObject(ext, 'turn');

test('every getter of the chat context returns the value of its own name', () => {
  assert.deepEqual([...host.badGetters, ...chat.badGetters], []);
  assert.ok(chat.plain.has('host'), 'chat.host is chatHost');
  assert.ok(host.get.size > 10 && chat.get.size > 10, 'the context objects were read');
});

test('every name a handler module takes from chat, chat.host or turn is provided, and every assignment has a setter', () => {
  const problems = [];
  let seen = 0;
  for (const file of handlerModules) {
    walk(parse(file), (n, parent) => {
      // const { a, b } = chat | chat.host | turn
      if (n.type === 'VariableDeclarator' && n.id.type === 'ObjectPattern' && n.init) {
        const from = n.init.type === 'Identifier' ? n.init.name
          : n.init.type === 'MemberExpression' && n.init.object.name === 'chat' && n.init.property.name === 'host' ? 'chat.host' : null;
        const target = { chat: chat.get, 'chat.host': host.get, turn: turn.plain }[from];
        if (!target) return;
        for (const p of n.id.properties) {
          seen += 1;
          if (!target.has(p.key.name)) problems.push(`${file}: '${p.key.name}' is not in ${from}`);
        }
      }
      // chat.host.X / chat.X, read or assigned
      if (n.type === 'MemberExpression' && !n.computed) {
        let obj = null;
        if (n.object.type === 'MemberExpression' && n.object.object.name === 'chat' && n.object.property.name === 'host') obj = host;
        else if (n.object.type === 'Identifier' && n.object.name === 'chat' && n.property.name !== 'host') obj = chat;
        if (!obj) return;
        const key = n.property.name;
        const written = parent && ((parent.type === 'AssignmentExpression' && parent.left === n) || parent.type === 'UpdateExpression');
        seen += 1;
        if (!obj.get.has(key)) problems.push(`${file}: no getter for ${obj === host ? 'chat.host' : 'chat'}.${key}`);
        if (written && !obj.set.has(key)) problems.push(`${file}: ${obj === host ? 'chat.host' : 'chat'}.${key} is assigned but has no setter`);
      }
    });
  }
  assert.ok(seen > 100, `the check saw the handlers' names (${seen})`);
  assert.deepEqual(problems, []);
});

test("cmdOpenChat's wrappers call a function their module exports, with the chat first", () => {
  const src = fs.readFileSync(path.join(ROOT, 'extension.js'), 'utf8');
  const namespaces = new Map([...src.matchAll(/^const (\w+) = require\('\.\/(ext-chat-[\w-]+)'\);$/gm)].map((m) => [m[1], m[2]]));
  const wrappers = [...src.matchAll(/^ {2}function (\w+)\(\.\.\.args\) \{ return (\w+)\.(\w+)\(chat, \.\.\.args\); \}$/gm)];
  assert.ok(wrappers.length >= 10, 'the wrappers were found');
  for (const [, name, ns, fn] of wrappers) {
    assert.equal(name, fn, `${name} wraps the function of its own name`);
    assert.ok(namespaces.has(ns), `${ns} is a required ext-chat module`);
    // read, not required: the modules need the vscode API
    const mod = fs.readFileSync(path.join(ROOT, `${namespaces.get(ns)}.js`), 'utf8');
    assert.match(mod, new RegExp(`^(async )?function ${fn}\\(chat[,)]`, 'm'), `${namespaces.get(ns)} defines ${fn}(chat, ...)`);
    assert.match(mod.slice(mod.lastIndexOf('module.exports')), new RegExp(`\\b${fn},`), `${namespaces.get(ns)} exports ${fn}`);
  }
});
