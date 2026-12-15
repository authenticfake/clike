'use strict';
// The login shell's PATH added to the extension's (login-path.js): an agent installed through nvm or
// in ~/.local/bin is found however VS Code was started.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');

const { mergePath, loginShellPath, augmentPathFromLoginShell } = require('../login-path');

const D = path.delimiter;

test('the current PATH stays as it is and only missing entries are added', () => {
  assert.equal(mergePath(['/usr/bin', '/opt/homebrew/bin', '/usr/bin'].join(D), ['/nvm/bin', '/usr/bin', '', '/nvm/bin'].join(D)),
    ['/usr/bin', '/opt/homebrew/bin', '/usr/bin', '/nvm/bin'].join(D));
  assert.equal(mergePath('', '/nvm/bin'), '/nvm/bin');
});

test('the PATH is read after the profile output, from a login shell', async () => {
  let seen;
  const run = (shell, args, opts, cb) => { seen = { shell, args }; cb(null, `Welcome!\n__CLIKE_PATH__/nvm/bin${D}/usr/bin`); };
  assert.equal(await loginShellPath({ shell: '/bin/zsh', platform: 'darwin', run }), `/nvm/bin${D}/usr/bin`);
  assert.equal(seen.shell, '/bin/zsh');
  assert.equal(seen.args[0], '-l');
});

test('no shell, a relative one, Windows, an error or a timeout: nothing changes', async () => {
  const boom = (s, a, o, cb) => cb(new Error('timeout'));
  assert.equal(await loginShellPath({ shell: '', platform: 'darwin' }), '');
  assert.equal(await loginShellPath({ shell: 'zsh', platform: 'darwin' }), '');
  assert.equal(await loginShellPath({ shell: '/bin/zsh', platform: 'win32' }), '');
  assert.equal(await loginShellPath({ shell: '/bin/zsh', platform: 'darwin', run: boom }), '');
  const before = process.env.PATH;
  assert.deepEqual(await augmentPathFromLoginShell({ shell: '/bin/zsh', platform: 'darwin', run: boom }), []);
  assert.equal(process.env.PATH, before);
});

test('the entries added are reported and process.env.PATH gains them', async () => {
  const before = process.env.PATH;
  try {
    const run = (s, a, o, cb) => cb(null, `__CLIKE_PATH__/clike-test-nvm/bin${D}${before.split(D)[0]}`);
    assert.deepEqual(await augmentPathFromLoginShell({ shell: '/bin/zsh', platform: 'darwin', run }), ['/clike-test-nvm/bin']);
    assert.ok(process.env.PATH.startsWith(before));
    assert.ok(process.env.PATH.endsWith('/clike-test-nvm/bin'));
  } finally {
    process.env.PATH = before;
  }
});
