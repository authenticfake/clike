// /eval and /gate hold the Harper run lock (MCP and /autopilot refuse while it is held): every exit
// of the run — cancel, error, early return — must release it, so it is released in a finally.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const source = fs.readFileSync(path.join(__dirname, '..', 'extension.js'), 'utf8');

test('the /eval and /gate run releases the lock in a finally', () => {
  const start = source.indexOf("if (msg.type === 'harperEDD' )");
  assert.ok(start > 0, 'harperEDD handler');
  const end = source.indexOf("if (msg.type === 'ragIndex')", start);
  const block = source.slice(start, end);
  const take = block.search(/clikeHarperBlockingRun = true;\s*panel\.webview\.postMessage\(\{ type: 'busy', on: true \}\);\s*try \{/);
  assert.ok(take > 0, 'the lock is taken right before the try');
  const release = /\} finally \{[^}]*clikeHarperBlockingRun = false;\s*\}/.exec(block.slice(take));
  assert.ok(release, 'the lock is released in the finally');
  const inside = block.slice(take, take + release.index);
  assert.equal((inside.match(/clikeHarperBlockingRun = true;/g) || []).length, 1, 'no second acquisition inside the run');
  assert.ok(block.slice(take + release.index).includes('continueAutoEval'), 'the --fix loop starts after the release');
});
