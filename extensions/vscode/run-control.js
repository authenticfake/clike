'use strict';
// One Harper run at a time, and who hears what the chat says while it runs.
//
// createRunLock: a run is claimed with tryAcquire in the same synchronous step as the check (never across an
// await, so two callers cannot both pass the check), and released once, by its holder only. hold/release keep
// the chat handler's own flag (re-entrant: the nested handler calls of a --fix loop are the same run).
//
// createMessageTaps: listeners of the chat's messages (an MCP run keeping its transcript, the autopilot keeping
// the reason of a failed step). They register and unregister; nobody replaces the panel's postMessage, so two
// runs cannot restore each other's function, and a listener keeps hearing a chat reopened during its run.

function createRunLock() {
  let holder = null;
  return {
    /** Claims the run; returns its release function, or null when someone holds it. */
    tryAcquire(owner, detail = '') {
      if (holder) return null;
      const token = { owner: String(owner || 'run'), detail: String(detail || ''), since: Date.now() };
      holder = token;
      return () => {
        if (holder === token) holder = null;
      };
    },
    /** The chat handler's run (re-entrant). */
    hold(owner = 'chat') {
      if (!holder) holder = { owner, detail: '', since: Date.now() };
    },
    release() {
      holder = null;
    },
    get busy() {
      return holder !== null;
    },
    describe() {
      return holder ? `${holder.owner}${holder.detail ? ` (${holder.detail})` : ''}` : '';
    },
  };
}

function createMessageTaps() {
  const taps = new Set();
  return {
    /** Registers a listener; returns the function that removes it. */
    add(fn) {
      if (typeof fn !== 'function') return () => {};
      taps.add(fn);
      return () => {
        taps.delete(fn);
      };
    },
    /** Every listener hears the message; one that throws never stops the message or the others. */
    emit(message) {
      for (const fn of [...taps]) {
        try {
          fn(message);
        } catch {
          // a listener is best effort
        }
      }
    },
    get size() {
      return taps.size;
    },
  };
}

/**
 * Wraps the chat's message handler so the handler's run flag is released when the outermost call ends, however
 * it ends (a return on any path, an error, a cancel): nested calls (the --fix loops) are the same run.
 */
function releasingOnOutermostExit(handler, lock) {
  let depth = 0;
  return (...args) => {
    depth += 1;
    let result;
    try {
      result = handler(...args);
    } catch (err) {
      depth -= 1;
      if (depth === 0) lock.release();
      throw err;
    }
    return Promise.resolve(result).finally(() => {
      depth -= 1;
      if (depth === 0) lock.release();
    });
  };
}

module.exports = { createRunLock, createMessageTaps, releasingOnOutermostExit };
