'use strict';
// One Harper run at a time and the listeners of the chat (run-control.js): the race between an MCP call, the
// autopilot and the chat is closed by claiming in the same step as the check; the handler's flag cannot stay
// held after its outermost call; listeners never replace each other.
const test = require('node:test');
const assert = require('node:assert/strict');

const { createRunLock, createMessageTaps, releasingOnOutermostExit } = require('../run-control');

test('two callers checking at the same time: only one claims the run', async () => {
  const lock = createRunLock();
  const claims = await Promise.all([1, 2, 3].map(async (n) => {
    const release = lock.tryAcquire('mcp', `run-${n}`);
    await new Promise((r) => setTimeout(r, 5)); // the start awaits after claiming
    return release;
  }));
  assert.equal(claims.filter(Boolean).length, 1);
  assert.equal(lock.describe(), 'mcp (run-1)');
});

test('a run is released once, by its holder only', () => {
  const lock = createRunLock();
  const first = lock.tryAcquire('autopilot');
  first();
  const second = lock.tryAcquire('mcp', 'r2');
  first(); // a stale release does not free the next run
  assert.equal(lock.busy, true);
  assert.equal(lock.describe(), 'mcp (r2)');
  second();
  assert.equal(lock.busy, false);
  assert.equal(lock.describe(), '');
});

test("the handler's flag is re-entrant and freed when the outermost call ends", async () => {
  const lock = createRunLock();
  let inner = null;
  const handle = releasingOnOutermostExit(async (msg) => {
    lock.hold();
    if (msg === 'eval --fix') {
      await handle('kit repair'); // a nested call of the same run
      inner = lock.busy;
    }
    // a path that returns without releasing (the case that left CLike blocked)
  }, lock);
  await handle('eval --fix');
  assert.equal(inner, true, 'still held after the nested call returned');
  assert.equal(lock.busy, false, 'freed after the outermost call');
});

test('the flag is freed on an error, thrown or rejected', async () => {
  const lock = createRunLock();
  const sync = releasingOnOutermostExit(() => { lock.hold(); throw new Error('boom'); }, lock);
  assert.throws(() => sync('x'), /boom/);
  assert.equal(lock.busy, false);
  const async_ = releasingOnOutermostExit(async () => { lock.hold(); throw new Error('later'); }, lock);
  await assert.rejects(async_('x'), /later/);
  assert.equal(lock.busy, false);
});

test('a message handled meanwhile does not free a run still going', async () => {
  const lock = createRunLock();
  let finishRun;
  const handle = releasingOnOutermostExit((msg) => {
    if (msg === 'kit') { lock.hold(); return new Promise((r) => { finishRun = r; }); }
    return Promise.resolve('free chat answered');
  }, lock);
  const run = handle('kit');
  await handle('free');
  assert.equal(lock.busy, true);
  finishRun();
  await run;
  assert.equal(lock.busy, false);
});

test('listeners register and unregister; one that throws stops nothing', () => {
  const taps = createMessageTaps();
  const a = []; const b = [];
  const untapA = taps.add((m) => a.push(m.type));
  taps.add(() => { throw new Error('broken listener'); });
  const untapB = taps.add((m) => b.push(m.type));
  taps.emit({ type: 'echo' });
  untapA();
  taps.emit({ type: 'error' });
  untapB();
  untapB(); // twice is harmless
  assert.deepEqual(a, ['echo']);
  assert.deepEqual(b, ['echo', 'error']);
  assert.equal(taps.size, 1);
  assert.doesNotThrow(() => taps.add(null)());
});

test('two runs listening at once never undo each other (the old postMessage swaps did)', () => {
  const taps = createMessageTaps();
  const mcp = []; const autopilot = [];
  const untapMcp = taps.add((m) => mcp.push(m.message));
  const untapAuto = taps.add((m) => autopilot.push(m.message));
  untapMcp(); // the MCP run ends first
  taps.emit({ type: 'echo', message: 'step 2' });
  untapAuto();
  assert.deepEqual(mcp, []);
  assert.deepEqual(autopilot, ['step 2'], 'the autopilot still hears the chat');
});
