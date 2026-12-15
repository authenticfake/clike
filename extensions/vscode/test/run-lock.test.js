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
  const take = block.search(/harperRun\.hold\(\);\s*panel\.webview\.postMessage\(\{ type: 'busy', on: true \}\);\s*try \{/);
  assert.ok(take > 0, 'the lock is taken right before the try');
  const release = /\} finally \{[^}]*harperRun\.release\(\);\s*\}/.exec(block.slice(take));
  assert.ok(release, 'the lock is released in the finally');
  const inside = block.slice(take, take + release.index);
  assert.equal((inside.match(/harperRun\.hold\(\);/g) || []).length, 1, 'no second acquisition inside the run');
  assert.ok(block.slice(take + release.index).includes('continueAutoEval'), 'the --fix loop starts after the release');
});

test("nobody replaces the chat's postMessage but the panel itself (listeners use chatTaps)", () => {
  const swaps = source.match(/\.postMessage\s*=\s*(?!=)/g) || [];
  assert.equal(swaps.length, 1, 'only the panel wraps its postMessage');
  assert.match(source, /panel\.webview\.postMessage = \(message, \.\.\.args\) => \{\s*chatTaps\.emit\(message\);/);
});

test('an MCP run and the autopilot claim the run before any await', () => {
  const mcp = source.slice(source.indexOf('async function runHarperPhaseForMcp('));
  const check = mcp.indexOf('if (autopilotRun)');
  const claim = mcp.indexOf("externalRun.tryAcquire('mcp'");
  assert.ok(check > 0 && claim > check, 'MCP claims after its checks');
  assert.ok(!/\bawait\b/.test(mcp.slice(check, claim)), 'no await between the check and the claim');
  const auto = source.slice(source.indexOf('async function handleAutopilotCommand('), source.indexOf('async function startAutopilot('));
  const autoClaim = auto.indexOf("externalRun.tryAcquire('autopilot')");
  assert.ok(autoClaim > 0, 'the autopilot claims the run');
  assert.ok(!/\bawait\b/.test(auto.slice(auto.indexOf("if (autopilotRun) return refuse"), autoClaim)), 'no await before the claim');
  assert.match(auto.slice(autoClaim), /try \{\s*return await startAutopilot\(msg, say, refuse\);\s*\} finally \{\s*releaseRun\(\);\s*\}/);
});
