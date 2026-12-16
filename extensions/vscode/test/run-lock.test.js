// /eval and /gate hold the Harper run lock (MCP and /autopilot refuse while it is held): every exit
// of the run — cancel, error, early return — must release it, so it is released in a finally.
const test = require('node:test');
const assert = require('node:assert/strict');
const { extensionSource, moduleSource } = require('./helpers/extension-source');

const source = moduleSource('extension.js');

test('the /eval and /gate run releases the lock in a finally', () => {
  // the chat sends harperEDD to its handler (ext-chat-harper-edd.js), which holds the whole run
  assert.match(source, /if \(msg\.type === 'harperEDD' \) \{\s*const handled = await handleHarperEDD\(chat, msg, turn\);/);
  const block = moduleSource('ext-chat-harper-edd.js');
  assert.ok(block.includes('async function handleHarperEDD(chat, msg, turn)'), 'harperEDD handler');
  const take = block.search(/harperRun\.hold\(\);\s*panel\.webview\.postMessage\(\{ type: 'busy', on: true \}\);\s*try \{/);
  assert.ok(take > 0, 'the lock is taken right before the try');
  const release = /\} finally \{[^}]*harperRun\.release\(\);\s*\}/.exec(block.slice(take));
  assert.ok(release, 'the lock is released in the finally');
  const inside = block.slice(take, take + release.index);
  assert.equal((inside.match(/harperRun\.hold\(\);/g) || []).length, 1, 'no second acquisition inside the run');
  assert.ok(block.slice(take + release.index).includes('continueAutoEval'), 'the --fix loop starts after the release');
});

test("nobody replaces the chat's postMessage but the panel itself (listeners use chatTaps)", () => {
  const swaps = extensionSource().match(/\.postMessage\s*=\s*(?!=)/g) || [];
  assert.equal(swaps.length, 1, 'only the panel wraps its postMessage');
  assert.match(source, /panel\.webview\.postMessage = \(message, \.\.\.args\) => \{\s*chatTaps\.emit\(message\);/);
});

test('an MCP run and the autopilot claim the run before any await', () => {
  const mcp = source.slice(source.indexOf('async function runHarperPhaseForMcp('));
  const check = mcp.indexOf('if (autopilotRun)');
  const claim = mcp.indexOf("externalRun.tryAcquire('mcp'");
  assert.ok(check > 0 && claim > check, 'MCP claims after its checks');
  assert.ok(!/\bawait\b/.test(mcp.slice(check, claim)), 'no await between the check and the claim');
  const runs = moduleSource('ext-chat-runs.js');
  const auto = runs.slice(runs.indexOf('async function handleAutopilotCommand(chat, '), runs.indexOf('async function startAutopilot(chat, '));
  const autoClaim = auto.indexOf("externalRun.tryAcquire('autopilot')");
  assert.ok(autoClaim > 0, 'the autopilot claims the run');
  const autoCheck = auto.indexOf('if (chat.host.autopilotRun) return refuse');
  assert.ok(autoCheck > 0 && autoClaim > autoCheck, 'the autopilot checks, then claims');
  assert.ok(!/\bawait\b/.test(auto.slice(autoCheck, autoClaim)), 'no await before the claim');
  assert.match(auto.slice(autoClaim), /try \{\s*return await startAutopilot\(msg, say, refuse\);\s*\} finally \{\s*releaseRun\(\);\s*\}/);
});
