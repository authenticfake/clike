'use strict';
// A local agent's /extend that failed before CLike checked it (here: no EXTEND report) left a broken plan.json and
// changed documents behind; they go back, and what the agent wrote is kept for comparison.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const releaseExtend = require('../release-extend');

test('a failed agent run: documents restored, patches and partial report removed, the run kept aside', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'clike-failed-'));
  const H = path.join(root, 'docs', 'harper');
  fs.mkdirSync(path.join(H, 'lane-guides'), { recursive: true });
  fs.writeFileSync(path.join(H, 'plan.json'), '{"reqs":[{"id":"REQ-001"}]}');
  fs.writeFileSync(path.join(H, 'PLAN.md'), '# PLAN\n');
  fs.writeFileSync(path.join(H, 'SPEC.md'), '# SPEC\n');
  const before = releaseExtend.snapshotDocs(root);
  // the agent's unfinished work
  fs.writeFileSync(path.join(H, 'plan.json'), '{"reqs":[{"id":"REQ-002","title":"bad\u0001"}');
  fs.writeFileSync(path.join(H, 'SPEC.md'), '# SPEC\nchanged\n');
  fs.writeFileSync(path.join(H, 'IDEA.md'), '# IDEA (new)\n');
  fs.writeFileSync(path.join(H, 'PLAN.patch.md'), '## X\n');
  fs.writeFileSync(path.join(H, 'lane-guides', 'web.md'), '# web\n');
  const undone = releaseExtend.restoreFailedRun(root, before);
  assert.deepEqual(undone.restored.sort(), ['docs/harper/IDEA.md', 'docs/harper/PLAN.patch.md', 'docs/harper/SPEC.md',
    'docs/harper/lane-guides/web.md', 'docs/harper/plan.json']);
  assert.equal(fs.readFileSync(path.join(H, 'plan.json'), 'utf8'), '{"reqs":[{"id":"REQ-001"}]}');
  assert.equal(fs.readFileSync(path.join(H, 'SPEC.md'), 'utf8'), '# SPEC\n');
  for (const gone of ['IDEA.md', 'PLAN.patch.md', 'lane-guides/web.md']) assert.ok(!fs.existsSync(path.join(H, gone)), gone);
  assert.match(undone.kept, /^runs\/extend\/rejected\//);
  assert.ok(fs.readFileSync(path.join(root, undone.kept, 'docs/harper/plan.json'), 'utf8').includes('REQ-002'), 'the agent work kept aside');
  // nothing changed: nothing to do
  assert.deepEqual(releaseExtend.restoreFailedRun(root, releaseExtend.snapshotDocs(root)), { restored: [], kept: '' });
  fs.rmSync(root, { recursive: true, force: true });
});
