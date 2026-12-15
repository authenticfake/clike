'use strict';
// Every name a module takes from a local module (const { a, b: c } = require('./x')) is exported by it. A
// name it does not export is undefined: no lint rule sees it, and the error comes only when someone calls it
// (the typical breakage of moving functions between files).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const espree = require('espree');

const ROOT = path.join(__dirname, '..');
const SKIP = new Set(['node_modules', 'test', 'templates', 'out', '.vscode-test']);

function sources(dir = ROOT) {
  const out = [];
  for (const name of fs.readdirSync(dir)) {
    if (SKIP.has(name) || name.startsWith('.')) continue;
    const p = path.join(dir, name);
    if (fs.statSync(p).isDirectory()) out.push(...sources(p));
    else if (name.endsWith('.js')) out.push(p);
  }
  return out;
}

const parse = (file) => espree.parse(fs.readFileSync(file, 'utf8'), { ecmaVersion: 2022, sourceType: 'script', ecmaFeatures: { globalReturn: true } });

function walk(node, visit) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) { node.forEach((n) => walk(n, visit)); return; }
  visit(node);
  for (const k of Object.keys(node)) if (k !== 'parent') walk(node[k], visit);
}

/** The names a module exports (module.exports = { ... } and module.exports.x / exports.x), or null if unknown. */
function exportsOf(file) {
  const names = new Set();
  let known = false;
  walk(parse(file), (n) => {
    if (n.type !== 'AssignmentExpression' || n.left.type !== 'MemberExpression') return;
    const l = n.left;
    const isModuleExports = l.object.type === 'Identifier' && l.object.name === 'module' && l.property.name === 'exports';
    if (isModuleExports) {
      if (n.right.type !== 'ObjectExpression') { known = false; names.clear(); names.add('*'); return; }
      known = true;
      for (const p of n.right.properties) {
        if (p.type === 'SpreadElement') { names.add('*'); continue; }
        names.add(p.key.name || p.key.value);
      }
    } else if ((l.object.type === 'MemberExpression' && l.object.object.name === 'module' && l.object.property.name === 'exports')
      || (l.object.type === 'Identifier' && l.object.name === 'exports')) {
      known = true;
      names.add(l.property.name);
    }
  });
  return known || names.has('*') ? names : null;
}

test('every name taken from a local module is exported by it', () => {
  const problems = [];
  let checked = 0;
  for (const file of sources()) {
    walk(parse(file), (n) => {
      if (n.type !== 'VariableDeclarator' || !n.init || n.id.type !== 'ObjectPattern') return;
      const call = n.init;
      if (call.type !== 'CallExpression' || call.callee.name !== 'require' || call.arguments[0]?.type !== 'Literal') return;
      const spec = call.arguments[0].value;
      if (!spec.startsWith('.')) return;
      const target = require.resolve(path.resolve(path.dirname(file), spec));
      const exported = exportsOf(target);
      if (!exported || exported.has('*')) return;
      for (const p of n.id.properties) {
        if (p.type !== 'Property') continue;
        const key = p.key.name || p.key.value;
        checked += 1;
        if (!exported.has(key)) problems.push(`${path.relative(ROOT, file)}: '${key}' is not exported by ${spec}`);
      }
    });
  }
  assert.ok(checked > 200, `the check saw the imports (${checked})`);
  assert.deepEqual(problems, []);
});

test('no local module requires itself through others (a cycle hands one of them half-built exports)', () => {
  const files = sources().filter((f) => path.dirname(f) === ROOT);
  const graph = new Map(files.map((f) => {
    const deps = [...fs.readFileSync(f, 'utf8').matchAll(/require\(\s*'\.\/([^']+)'\s*\)/g)]
      .map((m) => path.join(ROOT, m[1].endsWith('.js') ? m[1] : `${m[1]}.js`)).filter((d) => files.includes(d));
    return [f, [...new Set(deps)]];
  }));
  const cycles = [];
  const state = new Map();
  const stack = [];
  const visit = (f) => {
    state.set(f, 'open');
    stack.push(f);
    for (const d of graph.get(f)) {
      if (state.get(d) === 'open') cycles.push(stack.slice(stack.indexOf(d)).concat(d).map((x) => path.basename(x)).join(' -> '));
      else if (!state.has(d)) visit(d);
    }
    stack.pop();
    state.set(f, 'done');
  };
  for (const f of files) if (!state.has(f)) visit(f);
  assert.deepEqual(cycles, []);
});
