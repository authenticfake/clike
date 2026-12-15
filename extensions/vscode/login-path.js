// The PATH of the user's login shell, added to the extension's own (macOS, Linux). VS Code started from
// the Dock or a launcher does not always inherit what the shell profile adds (nvm, asdf, ~/.local/bin…):
// an agent the terminal finds (`opencode`, `codex`, `claude`) was then "not on the PATH" for CLike.
// The shell is asked once, with a time limit (a profile that loads nvm can take several seconds); the
// extension's PATH keeps its order and only gains the missing entries. Windows resolves commands its own way and is left alone.
'use strict';

const { execFile } = require('child_process');
const path = require('path');

function mergePath(current, extra) {
  // the current PATH stays exactly as it is (order, duplicates); only entries it lacks are appended
  const base = String(current || '');
  const have = new Set(base.split(path.delimiter));
  const add = [];
  for (const dir of String(extra || '').split(path.delimiter)) {
    if (!dir || have.has(dir)) continue;
    have.add(dir);
    add.push(dir);
  }
  return [base, ...add].filter(Boolean).join(path.delimiter);
}

/** The login shell's PATH, or '' (no shell, Windows, timeout, error). */
function loginShellPath({ shell = process.env.SHELL, platform = process.platform, run = execFile, timeoutMs = 20000 } = {}) {
  if (platform === 'win32' || !shell || !path.isAbsolute(shell)) return Promise.resolve('');
  return new Promise((resolve) => {
    // -l: the login profile (where nvm and friends add themselves); a marker keeps profile output out
    run(shell, ['-l', '-c', 'printf "__CLIKE_PATH__%s" "$PATH"'], { timeout: timeoutMs, env: process.env }, (err, stdout) => {
      if (err) return resolve('');
      const at = String(stdout || '').lastIndexOf('__CLIKE_PATH__');
      resolve(at < 0 ? '' : String(stdout).slice(at + '__CLIKE_PATH__'.length).trim());
    });
  });
}

/** Adds the login shell's missing PATH entries to process.env.PATH; returns the entries added. */
async function augmentPathFromLoginShell(options = {}) {
  const extra = await loginShellPath(options);
  if (!extra) return [];
  const before = new Set(String(process.env.PATH || '').split(path.delimiter));
  process.env.PATH = mergePath(process.env.PATH, extra);
  return extra.split(path.delimiter).filter((d) => d && !before.has(d));
}

module.exports = { mergePath, loginShellPath, augmentPathFromLoginShell };
