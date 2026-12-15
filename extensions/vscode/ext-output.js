'use strict';
// The extension's output channel (one, shared by every module of extension.js) and its log line.

const vscode = require('vscode');

const out = vscode.window.createOutputChannel('Clike');

/**
 * Custom logging function that writes to both channels.
 * @param {...any} args Messages or objects to log.
 */
function log(...args) {
    // 1. Log to the standard console for debugging.
    console.log(...args); 
    
    // 2. Log to the VS Code output channel.
    out.appendLine(args.map(arg => {
        // Convert each argument to a string for output.
        if (typeof arg === 'object' && arg !== null) {
            return JSON.stringify(arg, null, 2);
        }
        return String(arg);
    }).join(' ')); 
}

module.exports = {
  log,
  out,
};
