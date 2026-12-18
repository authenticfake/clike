'use strict';
// Harper document patches (P7). /extend, /idea --extend and /adopt change documents that grow with every
// release (lead-generation v3: plan.json 1.1 MB, PLAN.md 281 KB, SPEC.md 162 KB): written back whole, they are
// cut off by the model's output limit and lose REQs, and a cloud model cannot write them back at all. The model
// returns only what changes, and CLike merges it here, for cloud files and local-agent writes alike:
//   docs/harper/plan.patch.json            {"reqs": [new or changed REQs], "set": {top-level fields},
//                                           "append": {top-level list: [entries]}} → plan.json, snapshot recounted
//   docs/harper/{IDEA,SPEC,PLAN}.patch.md  sections by heading → the document (nothing is ever deleted)
// The existing checks then run on the merged documents unchanged (extend-guard.js, release-extend.js, adopt.js).
const fs = require('fs');
const path = require('path');

const PLAN_JSON = 'docs/harper/plan.json';
const PLAN_MD = 'docs/harper/PLAN.md';
const PATCHES = [
  { patch: 'docs/harper/plan.patch.json', target: PLAN_JSON, kind: 'plan' },
  { patch: 'docs/harper/PLAN.patch.md', target: PLAN_MD, kind: 'markdown' },
  { patch: 'docs/harper/SPEC.patch.md', target: 'docs/harper/SPEC.md', kind: 'markdown' },
  { patch: 'docs/harper/IDEA.patch.md', target: 'docs/harper/IDEA.md', kind: 'markdown' },
];
const PATCH_FILES = PATCHES.map((p) => p.patch);
const STATUSES = ['open', 'in_progress', 'done', 'deferred'];

// ---------- plan.json ----------

function planSnapshot(reqs, prior) {
  const counts = { open: 0, in_progress: 0, done: 0, deferred: 0 };
  for (const r of reqs) {
    const st = String((r && r.status) || '').trim().toLowerCase();
    counts[STATUSES.includes(st) ? st : 'open'] += 1;
  }
  const total = reqs.length;
  return { ...(prior && typeof prior === 'object' ? prior : {}), total, ...counts, progressPct: total ? Math.round((counts.done / total) * 100) : 0 };
}

/**
 * plan.json with a patch merged: REQs replaced by id or appended in order, `set` fields replaced, `append`
 * entries added to their lists, the snapshot recounted. Returns { text, added, replaced, warnings }.
 * Throws when the patch is not a JSON object.
 */
function mergePlanJson(baseText, patchText) {
  const patch = JSON.parse(String(patchText || ''));
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new Error('plan.patch.json is not a JSON object');
  let plan = {};
  if (baseText != null && String(baseText).trim()) {
    plan = JSON.parse(String(baseText));
    if (!plan || typeof plan !== 'object' || Array.isArray(plan)) throw new Error('plan.json is not a JSON object');
  }
  const warnings = [];
  const key = Array.isArray(plan.req) && !Array.isArray(plan.reqs) ? 'req' : 'reqs';
  const reqs = Array.isArray(plan[key]) ? [...plan[key]] : [];
  const added = [];
  const replaced = [];
  for (const req of Array.isArray(patch.reqs) ? patch.reqs : []) {
    if (!req || typeof req !== 'object' || !String(req.id || '').trim()) { warnings.push('plan.patch.json: a REQ without an id was ignored'); continue; }
    const at = reqs.findIndex((r) => r && String(r.id) === String(req.id));
    if (at >= 0) { reqs[at] = req; replaced.push(String(req.id)); } else { reqs.push(req); added.push(String(req.id)); }
  }
  for (const [k, v] of Object.entries(patch.set && typeof patch.set === 'object' ? patch.set : {})) {
    if (k === 'snapshot') continue; // recounted below from the REQs
    if (k === 'reqs' || k === 'req') { warnings.push(`plan.patch.json: "set" cannot change ${k} (REQs go in "reqs")`); continue; }
    plan[k] = v;
  }
  for (const [k, items] of Object.entries(patch.append && typeof patch.append === 'object' ? patch.append : {})) {
    if (!Array.isArray(items)) { warnings.push(`plan.patch.json: "append".${k} is not a list`); continue; }
    if (plan[k] == null) plan[k] = [...items];
    else if (Array.isArray(plan[k])) plan[k] = [...plan[k], ...items];
    else warnings.push(`plan.patch.json: plan.json ${k} is not a list, its entries were not added`);
  }
  plan[key] = reqs;
  plan.snapshot = planSnapshot(reqs, plan.snapshot);
  return { text: `${JSON.stringify(plan, null, 2)}\n`, added, replaced, warnings };
}

// ---------- Markdown ----------

const HEADING_RE = /^(#{1,6})[ \t]+(.+?)[ \t]*#*[ \t]*$/;
const FENCE_RE = /^[ \t]{0,3}(`{3,}|~{3,})/;
const keyOf = (title) => String(title || '').trim().replace(/\s+/g, ' ').toLowerCase();

/** A Markdown document as a tree of headings: { level, title, heading, body: [lines], children }. */
function parseMarkdown(text) {
  const root = { level: 0, title: '', heading: null, body: [], children: [] };
  const stack = [root];
  let fence = null;
  for (const line of String(text || '').replace(/\r\n/g, '\n').split('\n')) {
    const f = line.match(FENCE_RE);
    if (f) {
      if (!fence) fence = f[1][0];
      else if (f[1][0] === fence) fence = null;
    }
    const h = fence || f ? null : line.match(HEADING_RE);
    if (!h) { stack[stack.length - 1].body.push(line); continue; }
    const node = { level: h[1].length, title: h[2], heading: line, body: [], children: [] };
    while (stack[stack.length - 1].level >= node.level) stack.pop();
    stack[stack.length - 1].children.push(node);
    stack.push(node);
  }
  return root;
}

function renderMarkdown(node) {
  const lines = [];
  const walk = (n) => {
    if (n.heading != null) lines.push(n.heading);
    lines.push(...n.body);
    for (const c of n.children) {
      // a section the patch added starts after a blank line; the document's own lines stay as they are
      if (c.fresh && lines.length && lines[lines.length - 1].trim() !== '') lines.push('');
      walk(c);
    }
  };
  walk(node);
  return lines.join('\n');
}

const hasText = (lines) => lines.some((l) => l.trim() !== '');

/**
 * The patch's lines added to a section's own text (a model writes a section to say what it adds to it: on the
 * live bench a SPEC lost its capabilities when the patch's text replaced the section's). Lines the section
 * already has are skipped; table rows go after the section's last table row, the other lines after its last
 * line. Returns whether a line was added.
 */
function appendLines(node, lines) {
  const have = new Set(node.body.map((l) => l.trim()).filter(Boolean));
  const fresh = lines.filter((l) => l.trim() && !have.has(l.trim()));
  if (!fresh.length) return false;
  const lastIndex = (pred) => { for (let i = node.body.length - 1; i >= 0; i -= 1) if (pred(node.body[i])) return i; return -1; };
  const rows = fresh.filter((l) => l.trim().startsWith('|'));
  const other = fresh.filter((l) => !l.trim().startsWith('|'));
  const lastRow = lastIndex((l) => l.trim().startsWith('|'));
  if (rows.length && lastRow >= 0) node.body.splice(lastRow + 1, 0, ...rows);
  else other.unshift(...rows);
  if (other.length) {
    const at = lastIndex((l) => l.trim() !== '') + 1;
    node.body.splice(at, 0, ...other);
  }
  return true;
}

/** The first node under `node` (depth first) with this level and title. */
function findNode(node, level, key) {
  for (const c of node.children) {
    if (c.level === level && keyOf(c.title) === key) return c;
    const deeper = findNode(c, level, key);
    if (deeper) return deeper;
  }
  return null;
}

function mergeInto(target, patch, stats) {
  for (const p of patch.children) {
    let found = findNode(target, p.level, keyOf(p.title));
    // the document's title: a patch H1 is the document's only H1, whatever its wording
    if (!found && p.level === 1 && target.level === 0) {
      const h1 = target.children.filter((c) => c.level === 1);
      if (h1.length === 1) found = h1[0];
    }
    if (!found) {
      p.fresh = true;
      // the section the patch adds ends with a blank line before whatever follows it
      if (p.body.length && p.body[p.body.length - 1].trim() !== '') p.body.push('');
      target.children.push(p);
      stats.added.push(p.title);
      continue;
    }
    if (hasText(p.body) && appendLines(found, p.body)) stats.extended.push(found.title);
    mergeInto(found, p, stats);
  }
}

/**
 * A Markdown document with a patch merged, section by section: under a heading the document has, the patch's
 * lines are added to that section's own text (the lines it has are skipped) and its sub-headings are merged the
 * same way; a new heading is added at the end of its parent section (or of the document). Nothing is replaced
 * or deleted. Without a document, the patch is the document. Returns { text, added, extended (the sections that
 * got lines), warnings }.
 */
function mergeMarkdown(baseText, patchText) {
  const patch = parseMarkdown(patchText);
  if (baseText == null || !String(baseText).trim()) {
    return { text: String(patchText || ''), added: patch.children.map((c) => c.title), extended: [], warnings: [] };
  }
  const warnings = hasText(patch.body) ? ['text before the first heading of the patch was ignored'] : [];
  const doc = parseMarkdown(baseText);
  const stats = { added: [], extended: [] };
  mergeInto(doc, patch, stats);
  let text = renderMarkdown(doc);
  if (!text.endsWith('\n')) text += '\n';
  return { text, added: stats.added, extended: stats.extended, warnings };
}

// ---------- applying the patches of a run ----------

const norm = (p) => String(p || '').replace(/\\/g, '/').replace(/^\.?\//, '');
const readRel = (root, rel) => { try { return fs.readFileSync(path.join(root, ...rel.split('/')), 'utf8'); } catch { return null; } };

/**
 * Merge the patches a run returned (cloud: entries of `files`) or wrote (local agent: on disk) into their
 * documents. Cloud: the document's entry in `files` gets the merged text (added when the run did not return
 * it) and the patch entry goes. Local agent: the document is written and the patch file deleted. PLAN.md's
 * snapshot and REQ-IDs table are rewritten from the merged plan.json (`refreshPlanMd`, utility.js).
 * Returns { applied: [{ patch, target, added, replaced (REQs), extended (sections) }], warnings, errors }.
 */
function applyHarperPatches({ root, files, isAgent, refreshPlanMd = null }) {
  const list = Array.isArray(files) ? files : [];
  const find = (rel) => list.find((f) => norm(f && f.path) === rel);
  const applied = [];
  const warnings = [];
  const errors = [];
  const current = (rel) => {
    const f = find(rel);
    if (f && typeof f.content === 'string') return f.content;
    return root ? readRel(root, rel) : null;
  };
  const put = (rel, text) => {
    const f = find(rel);
    if (f) f.content = text;
    else if (!isAgent) list.push({ path: rel, content: text });
    if (isAgent && root) fs.writeFileSync(path.join(root, ...rel.split('/')), text, 'utf8');
  };
  const drop = (rel) => {
    for (let i = list.length - 1; i >= 0; i -= 1) if (norm(list[i] && list[i].path) === rel) list.splice(i, 1);
    if (isAgent && root) { try { fs.unlinkSync(path.join(root, ...rel.split('/'))); } catch { /* absent */ } }
  };
  let planChanged = false;
  for (const { patch, target, kind } of PATCHES) {
    const f = find(patch);
    const patchText = f && typeof f.content === 'string' ? f.content : (isAgent && root ? readRel(root, patch) : null);
    if (patchText == null) continue;
    try {
      const merged = kind === 'plan' ? mergePlanJson(current(target), patchText) : mergeMarkdown(current(target), patchText);
      put(target, merged.text);
      applied.push({ patch, target, added: merged.added, replaced: merged.replaced || [], extended: merged.extended || [] });
      warnings.push(...merged.warnings.map((w) => `${patch}: ${w}`));
      if (target === PLAN_JSON || target === PLAN_MD) planChanged = true;
    } catch (e) {
      errors.push(`${patch} could not be merged into ${target}: ${e.message}`);
    }
    drop(patch);
  }
  if (planChanged && typeof refreshPlanMd === 'function') {
    const md = current(PLAN_MD);
    let plan = null;
    try { plan = JSON.parse(current(PLAN_JSON) || ''); } catch { /* the plan check reports it */ }
    if (md != null && plan) put(PLAN_MD, refreshPlanMd(md, plan));
  }
  return { applied, warnings, errors };
}

/**
 * The documents of a run with every line they had before it: a model that rewrote one whole and dropped lines
 * (a local model on /extend dropped PLAN.md's KIT Readiness section) gets them back, merged as a patch of the
 * earlier text (each in its section, nothing of the run lost). `before` maps a document path to its text before
 * the run. Returns [{ target, restored: number of lines put back }] for the documents that had lost some.
 */
function keepEveryLine({ root, files, isAgent, before = {}, refreshPlanMd = null }) {
  const list = Array.isArray(files) ? files : [];
  const find = (rel) => list.find((f) => norm(f && f.path) === rel);
  const current = (rel) => {
    const f = find(rel);
    if (f && typeof f.content === 'string') return f.content;
    return isAgent && root ? readRel(root, rel) : null;
  };
  const out = [];
  for (const [rel, earlier] of Object.entries(before)) {
    const now = current(rel);
    if (earlier == null || now == null || now === earlier) continue;
    const lines = new Set(now.split('\n').map((l) => l.trim()));
    // the snapshot and the REQ-IDs table are rewritten from plan.json: their old lines are not content
    const status = (l) => /^- \*\*(Counts|Progress):|^\|\s*(REQ-\d+|ID)\s*\|/.test(l.trim());
    const lost = earlier.split('\n').filter((l) => l.trim() && !lines.has(l.trim()) && !status(l));
    if (!lost.length) continue;
    let text = mergeMarkdown(now, earlier.split('\n').filter((l) => !status(l)).join('\n')).text;
    if (rel === PLAN_MD && typeof refreshPlanMd === 'function') {
      try { text = refreshPlanMd(text, JSON.parse(current(PLAN_JSON) || '')); } catch { /* the plan check reports it */ }
    }
    const f = find(rel);
    if (f) f.content = text;
    else if (!isAgent) list.push({ path: rel, content: text });
    if (isAgent && root) fs.writeFileSync(path.join(root, ...rel.split('/')), text, 'utf8');
    out.push({ target: rel, restored: lost.length });
  }
  return out;
}

module.exports = { PATCH_FILES, applyHarperPatches, keepEveryLine, mergeMarkdown, mergePlanJson, parseMarkdown, renderMarkdown };
