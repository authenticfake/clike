'use strict';
// P7: /extend, /idea --extend and /adopt return patches of the documents that grow with each release, merged by
// CLike: a model writing back a 1 MB plan.json or a 280 KB PLAN.md whole was cut off and lost REQs (and a cloud
// model could not write them back at all).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { applyHarperPatches, mergeMarkdown, mergePlanJson, parseMarkdown, renderMarkdown } = require('../harper-patch');

const DOC = [
  '# SPEC — Shop',
  '',
  'Intro.',
  '',
  '## Capabilities',
  '- browse',
  '',
  '## Use Cases',
  '',
  '### UC-01 — Browse',
  '1. open',
  '',
  '#### Errors',
  '- none',
  '',
  '### UC-02 — Buy',
  '1. pay',
  '',
  '```md',
  '## not a heading (code)',
  '```',
  '',
  '## Security',
  'TLS.',
  '',
].join('\n');

test('a document parsed and written back is the same, byte for byte (a heading in code is no section)', () => {
  assert.equal(renderMarkdown(parseMarkdown(DOC)), DOC);
  assert.equal(parseMarkdown(DOC).children[0].children.map((c) => c.title).join('|'), 'Capabilities|Use Cases|Security');
});

test('a patch adds sections and lines inside existing ones; nothing is replaced or deleted', () => {
  const patch = [
    '## Capabilities',
    '- browse',
    '- export as CSV (v2)',
    '',
    '## Use Cases',
    '### UC-03 — Return (v2)',
    '1. ask for a refund',
    '',
    '### UC-01 — Browse',
    '2. filter (v2)',
    '',
    '## Release v2',
    'Goals.',
  ].join('\n');
  const r = mergeMarkdown(DOC, patch);
  assert.deepEqual(r.added, ['UC-03 — Return (v2)', 'Release v2']);
  assert.deepEqual(r.extended, ['Capabilities', 'UC-01 — Browse']);
  const t = r.text;
  // the live bench: a patch with only the new capability must not drop the others
  assert.ok(t.includes('## Capabilities\n- browse\n- export as CSV (v2)\n'), 'a line added, the one it repeats kept once');
  assert.ok(t.includes('1. open\n2. filter (v2)\n\n#### Errors\n- none'), 'UC-01 got its line, its sub-section kept');
  assert.ok(t.indexOf('### UC-03') > t.indexOf('### UC-02') && t.indexOf('### UC-03') < t.indexOf('## Security'), 'UC-03 at the end of Use Cases');
  assert.ok(t.trimEnd().endsWith('## Release v2\nGoals.'), 'a new top section at the end');
  for (const kept of ['Intro.', '- browse', '1. pay', '## not a heading (code)', 'TLS.']) assert.ok(t.includes(kept), kept);
  // table rows go after the table's last row, a repeated header is skipped
  const table = mergeMarkdown('## Index\n| ID | T |\n|---|---|\n| A | a |\n\nNote.\n', '## Index\n| ID | T |\n|---|---|\n| B | b |\n');
  assert.equal(table.text, '## Index\n| ID | T |\n|---|---|\n| A | a |\n| B | b |\n\nNote.\n');
  // the patch's own H1, worded differently, is the document's title (not a second document)
  assert.equal(mergeMarkdown(DOC, '# SPEC — Shop v2\n## Security\nTLS 1.3.\n').text.match(/^# /gm).length, 1);
  // a patch that only repeats what is there changes nothing
  assert.equal(mergeMarkdown(DOC, '## Security\nTLS.\n').text, DOC);
  // without a document the patch is the document
  assert.equal(mergeMarkdown(null, '# IDEA\nx\n').text, '# IDEA\nx\n');
});

test('plan.json: new REQs appended, a REQ replaced by id, set and append, snapshot recounted', () => {
  const base = JSON.stringify({ project: 'p', release: 'v1', snapshot: { total: 2, done: 2, note: 'kept' },
    reqs: [{ id: 'REQ-001', status: 'done' }, { id: 'REQ-002', status: 'done' }], use_case_coverage: [{ uc: 'UC-01' }] });
  const patch = JSON.stringify({ reqs: [{ id: 'REQ-003', status: 'open', title: 'new' }, { id: 'REQ-002', status: 'done', title: 'changed' }],
    set: { release: 'v2', snapshot: { total: 99 } }, append: { use_case_coverage: [{ uc: 'UC-03' }], risks: ['r'] } });
  const r = mergePlanJson(base, patch);
  const plan = JSON.parse(r.text);
  assert.deepEqual(plan.reqs.map((x) => x.id), ['REQ-001', 'REQ-002', 'REQ-003']);
  assert.deepEqual(r.added, ['REQ-003']);
  assert.deepEqual(r.replaced, ['REQ-002']);
  assert.equal(plan.release, 'v2');
  assert.deepEqual(plan.use_case_coverage, [{ uc: 'UC-01' }, { uc: 'UC-03' }]);
  assert.deepEqual(plan.risks, ['r']);
  assert.deepEqual(plan.snapshot, { total: 3, done: 2, note: 'kept', open: 1, in_progress: 0, deferred: 0, progressPct: 67 });
  assert.deepEqual(r.warnings, [], 'a snapshot in "set" is recounted, not reported');
  assert.match(mergePlanJson(base, JSON.stringify({ set: { reqs: [] } })).warnings.join(' '), /cannot change reqs/);
  assert.throws(() => mergePlanJson(base, '[1]'), /not a JSON object/);
  assert.throws(() => mergePlanJson(base, '{"reqs": [{"id": "REQ-9"'), /JSON/);
});

test('the patches of a run: cloud files rewritten, local-agent files merged on disk, patches gone', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'clike-patch-'));
  fs.mkdirSync(path.join(root, 'docs', 'harper'), { recursive: true });
  const planBefore = { reqs: [{ id: 'REQ-001', status: 'done', title: 'a' }], snapshot: { total: 1 } };
  fs.writeFileSync(path.join(root, 'docs/harper/plan.json'), JSON.stringify(planBefore));
  fs.writeFileSync(path.join(root, 'docs/harper/PLAN.md'), '# PLAN — P\n\n## Plan Snapshot\nold\n\n## REQ-IDs Table\nold\n\n### Acceptance — REQ-001\n- a\n');
  const planPatch = JSON.stringify({ reqs: [{ id: 'REQ-002', status: 'open', title: 'b' }] });
  const mdPatch = '## Release v2\n### Acceptance — REQ-002\n- b\n';
  const refresh = (md, plan) => md.replace(/## REQ-IDs Table\n[^#]*/, `## REQ-IDs Table\n${plan.reqs.map((r) => r.id).join(',')}\n\n`);

  // cloud: only the patches came back
  const files = [{ path: 'docs/harper/plan.patch.json', content: planPatch }, { path: 'docs/harper/PLAN.patch.md', content: mdPatch }, { path: 'docs/harper/EXTEND_x.md', content: 'r' }];
  const cloud = applyHarperPatches({ root, files, isAgent: false, refreshPlanMd: refresh });
  assert.deepEqual(cloud.errors, []);
  assert.deepEqual(files.map((f) => f.path).sort(), ['docs/harper/EXTEND_x.md', 'docs/harper/PLAN.md', 'docs/harper/plan.json']);
  assert.deepEqual(JSON.parse(files.find((f) => f.path.endsWith('plan.json')).content).reqs.map((r) => r.id), ['REQ-001', 'REQ-002']);
  const md = files.find((f) => f.path.endsWith('PLAN.md')).content;
  assert.ok(md.includes('### Acceptance — REQ-001\n- a') && md.includes('## Release v2\n### Acceptance — REQ-002\n- b'));
  assert.ok(md.includes('## REQ-IDs Table\nREQ-001,REQ-002'), 'table refreshed from the merged plan');
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, 'docs/harper/plan.json'), 'utf8')).reqs.length, 1, 'cloud: the disk is untouched');

  // local agent: the patches are on disk
  fs.writeFileSync(path.join(root, 'docs/harper/plan.patch.json'), planPatch);
  fs.writeFileSync(path.join(root, 'docs/harper/SPEC.patch.md'), '# SPEC\n## Release v2\nx\n');
  const agent = applyHarperPatches({ root, files: [], isAgent: true, refreshPlanMd: refresh });
  assert.deepEqual(agent.applied.map((a) => a.target), ['docs/harper/plan.json', 'docs/harper/SPEC.md']);
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, 'docs/harper/plan.json'), 'utf8')).snapshot.total, 2);
  assert.equal(fs.readFileSync(path.join(root, 'docs/harper/SPEC.md'), 'utf8'), '# SPEC\n## Release v2\nx\n', 'a new document: the patch');
  assert.ok(!fs.existsSync(path.join(root, 'docs/harper/plan.patch.json')) && !fs.existsSync(path.join(root, 'docs/harper/SPEC.patch.md')));

  // a broken patch: reported, the document unchanged, the patch removed
  fs.writeFileSync(path.join(root, 'docs/harper/plan.patch.json'), '{"reqs": [');
  const broken = applyHarperPatches({ root, files: [], isAgent: true });
  assert.match(broken.errors[0], /plan\.patch\.json could not be merged/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, 'docs/harper/plan.json'), 'utf8')).reqs.length, 2);
  assert.ok(!fs.existsSync(path.join(root, 'docs/harper/plan.patch.json')));
  fs.rmSync(root, { recursive: true, force: true });
});

test('a large plan (300 REQs) merges a release patch without losing a line or a REQ', () => {
  const sections = Array.from({ length: 300 }, (_, i) => {
    const id = `REQ-${String(i + 1).padStart(3, '0')}`;
    return `### Functional Scope — ${id}\n- scope ${i}\n\n### Acceptance — ${id}\n- given ${i}\n- then ${i}\n`;
  });
  const md = `# PLAN — Big\n\n## Plan Snapshot\n- x\n\n## REQ-IDs Table\n| a |\n\n${sections.join('\n')}\n## Dependency Graph\n- a -> b\n`;
  assert.equal(renderMarkdown(parseMarkdown(md)), md);
  const r = mergeMarkdown(md, '## Release v4\n### Functional Scope — REQ-301\n- new\n');
  assert.equal(r.text.slice(0, md.length).trimEnd(), md.trimEnd(), 'every existing line kept, in place');
  const json = JSON.stringify({ reqs: Array.from({ length: 300 }, (_, i) => ({ id: `REQ-${i + 1}`, status: 'done', acceptance: ['x'.repeat(2000)] })) });
  const p = JSON.parse(mergePlanJson(json, JSON.stringify({ reqs: [{ id: 'REQ-301', status: 'open' }] })).text);
  assert.equal(p.reqs.length, 301);
  assert.equal(p.snapshot.progressPct, 100);
});

test('a document rewritten whole gets back the lines it dropped, in their sections, keeping the new ones', () => {
  const { keepEveryLine } = require('../harper-patch');
  // the live bench: OpenCode on a local model rewrote PLAN.md and dropped its KIT Readiness section
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'clike-keep-'));
  fs.mkdirSync(path.join(root, 'docs', 'harper'), { recursive: true });
  const before = '# PLAN — P\n\n## Plan Snapshot\n- **Counts:** total=1\n\n## REQ-IDs Table\n| ID | T |\n| REQ-001 | a |\n\n## Dependency Graph\n- REQ-002 → REQ-001\n\n## Risks\n| Risk | Owner |\n| slow | ops |\n\n## KIT Readiness\n- REQ-001: ready\n';
  const rewritten = '# PLAN — P\n\n## Plan Snapshot\n- **Counts:** total=2\n\n## Dependency Graph\n- REQ-003 → REQ-001\n\n## Release v2\n- REQ-003\n';
  fs.writeFileSync(path.join(root, 'docs/harper/PLAN.md'), rewritten);
  fs.writeFileSync(path.join(root, 'docs/harper/plan.json'), JSON.stringify({ reqs: [{ id: 'REQ-001' }, { id: 'REQ-003' }] }));
  const kept = keepEveryLine({ root, files: [], isAgent: true, before: { 'docs/harper/PLAN.md': before },
    refreshPlanMd: (md) => md.replace(/- \*\*Counts:\*\*.*\n/, '- **Counts:** total=2\n') });
  assert.deepEqual(kept, [{ target: 'docs/harper/PLAN.md', restored: 7 }]);
  assert.ok(fs.readFileSync(path.join(root, 'docs/harper/PLAN.md'), 'utf8').includes('## Risks\n| Risk | Owner |\n| slow | ops |'), 'another table comes back whole');
  const md = fs.readFileSync(path.join(root, 'docs/harper/PLAN.md'), 'utf8');
  assert.ok(md.includes('## Dependency Graph\n- REQ-003 → REQ-001\n- REQ-002 → REQ-001'), 'the dropped line back in its section');
  assert.ok(md.includes('## KIT Readiness\n- REQ-001: ready') && md.includes('## Release v2\n- REQ-003'), 'the dropped section back, the new one kept');
  assert.equal((md.match(/Counts/g) || []).length, 1, 'the snapshot is not content: refreshed, not doubled');
  assert.ok(!md.includes('| REQ-001 | a |'), 'the REQ-IDs table is rewritten from plan.json, its old rows are not put back');
  // nothing dropped: nothing done; cloud documents not returned: nothing done
  assert.deepEqual(keepEveryLine({ root, files: [], isAgent: true, before: { 'docs/harper/PLAN.md': md } }), []);
  assert.deepEqual(keepEveryLine({ root, files: [], isAgent: false, before: { 'docs/harper/SPEC.md': '# SPEC\nx\n' } }), []);
  fs.rmSync(root, { recursive: true, force: true });
});
