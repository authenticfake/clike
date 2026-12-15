'use strict';
// The extension's own source for the tests that guard code shapes: extension.js and the ext-*.js modules split
// out of it (the chat's handlers live in ext-chat-*.js), with Windows line ends normalized.
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..');
const read = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8').replace(/\r\n/g, '\n');

/** extension.js followed by every ext-*.js module, in name order. */
function extensionSource() {
  return ['extension.js', ...fs.readdirSync(ROOT).filter((f) => /^ext-.*\.js$/.test(f)).sort()].map(read).join('\n');
}

/** One module of the extension (for guards that look inside one function). */
const moduleSource = (name) => read(name.endsWith('.js') ? name : `${name}.js`);

module.exports = { extensionSource, moduleSource };
