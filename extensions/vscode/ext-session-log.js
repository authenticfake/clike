'use strict';
// The chat's session log (.clike/sessions/<mode>.jsonl): append, read by model or mode, prune, clear.

const vscode = require('vscode');
const { cfgChat, getWorkspaceRoot } = require('./ext-settings');
const { log } = require('./ext-output');

function nowIso() { return new Date().toISOString(); }

function sessionsDirUri() {
  const root = getWorkspaceRoot();
  return vscode.Uri.joinPath(root, cfgChat().dir.replace(/^\.?\//,''));
}

async function ensureSessionsDir() {
  const dir = sessionsDirUri();
  try { await vscode.workspace.fs.createDirectory(dir); } catch {}
  return dir;
}

// ---------- Session & FS helpers ----------
function sessionFileUri(mode) {
  const safe = String(mode || 'free').replace(/[^\w.-]/g, '_');
  return vscode.Uri.joinPath(sessionsDirUri(), `${safe}.jsonl`);
}

async function appendSessionJSONL(mode, entry) {
  await ensureSessionsDir();
  const uri = sessionFileUri(mode);
  const line = JSON.stringify({ ts: Date.now(), mode, ...entry }) + '\n';
  const enc = Buffer.from(line, 'utf8');
  try {
    await vscode.workspace.fs.stat(uri);
    const old = await vscode.workspace.fs.readFile(uri);
    await vscode.workspace.fs.writeFile(uri, Buffer.concat([old, enc]));
  } catch {
    await vscode.workspace.fs.writeFile(uri, enc);
  }
}

async function loadSession(mode, limit = 200) {
  try {
    const buf = await vscode.workspace.fs.readFile(sessionFileUri(mode));
    const lines = buf.toString('utf8').split(/\r?\n/).filter(Boolean);
    const last = lines.slice(-limit).map(l => JSON.parse(l));
    return last.map(e => ({
      role: e.role,
      content: e.content,
      model: e.model,
      agentModel: e.agentModel || '',
      attachments: e.attachments || [],
      kind: e.kind || 'text',
      ts: e.ts || Date.now()
    }));
 } catch {
    return [];  
  }
}

async function loadSessionFiltered(mode, model, limit = 200) {
  const all = await loadSessionFilteredHarper(mode, limit);
  return all.filter(e => !model || (e.model || 'auto') === model)
}

async function loadSessionFilteredV2(mode, model, limit = 200) {
  const all = await loadSession(mode, limit);
  return all.filter(e => !model || (e.model || 'auto') === model)
}

async function loadSessionFilteredHarper(mode, limit = 200) {
  const all = await loadSession(mode, limit);

  // Prefixes for Harper commands, both "graphical" and textual
  const EXECUTION_PREFIXES = [
    '▶ IDEA',
    '▶ SPEC',
    '▶ PLAN',
    '▶ KIT',
    '▶ EVAL',
    '▶ GATE',
    '▶ FINALIZE',
    '✔',      // /gate outcome
    '🧪',     // /eval outcome
    '/idea',
    '/spec',
    '/plan',
    '/kit',
    '/eval',
    '/gate',
    '/finalize',
  ];

  function isExecutionCommandMessage(content) {
    if (!content || typeof content !== 'string') {
      return false;
    }

    // Take only the first non-empty line
    const firstLine = content
      .split('\n')
      .map((l) => l.trimStart())
      .find((l) => l.length > 0);

    if (!firstLine) {
      return false;
    }

    const firstLineLower = firstLine.toLowerCase();

    return EXECUTION_PREFIXES.some((prefix) => {
      const p = prefix.toLowerCase();
      // Simple comparison: the first line must start with the prefix
      return firstLineLower.startsWith(p);
    });
  }

  return all.filter((e) => {

    // 2. Exclude system messages
    if (e.role === 'system') {
      return false;
    }

    // 3. Keep only user/assistant
    if (e.role !== 'user' && e.role !== 'assistant') {
      return false;
    }

    // 4. Drop command messages
    if (isExecutionCommandMessage(e.content)) {
      return false;
    }
    
    return true;

  });
}

// Delete the **first** occurrence matching role+content+model in the session file
async function deleteSessionEntry(mode, role, content, model) {
  try {
    const uri = sessionFileUri(mode);
    const buf = await vscode.workspace.fs.readFile(uri);
    const lines = buf.toString('utf8').split(/\r?\n/).filter(Boolean);

    let deleted = false;
    const kept = [];

    for (const line of lines) {
      let entry;
      try {
        entry = JSON.parse(line);
      } catch {
        // invalid line → keep it
        kept.push(line);
        continue;
      }

      if (
        !deleted &&
        String(entry.role || '') === String(role || '') &&
        String(entry.content || '') === String(content || '') &&
        (!model || String(entry.model || '') === String(model || ''))
      ) {
        // skip ONLY the first match
        deleted = true;
        continue;
      }

      kept.push(line);
    }

    const out = kept.length ? kept.join('\n') + '\n' : '';
    await vscode.workspace.fs.writeFile(uri, Buffer.from(out, 'utf8'));
    return deleted;
  } catch (e) {
    log(`[session] deleteSessionEntry failed: ${e?.message || e}`);
    return false;
  }
}

async function pruneSessionByModel(mode, model) {
  // keep EVERYTHING except the current model's lines
  try {
    const uri = sessionFileUri(mode);
    const buf = await vscode.workspace.fs.readFile(uri);
    const lines = buf.toString('utf8').split(/\r?\n/).filter(Boolean);
    const kept = lines.filter(l => {
      try {
        const j = JSON.parse(l);
        return (j.model || 'auto') !== model;
      } catch { return true; }
    });
    const out = kept.length ? (kept.join('\n') + '\n') : '';
    await vscode.workspace.fs.writeFile(uri, Buffer.from(out, 'utf8'));
  } catch { }
}

async function clearSession(mode) {
  try { await vscode.workspace.fs.delete(sessionFileUri(mode)); } catch {}
}

async function cmdOpenChatSessionFile(context) {
  const s = context.workspaceState.get('clike.uiState') || { mode: 'free' };
  const uri = sessionFileUri(s.mode);
  try {
    const doc = await vscode.workspace.openTextDocument(uri);
    await vscode.window.showTextDocument(doc, { preview: false });
  } catch {
    vscode.window.showWarningMessage(`CLike: no session file yet for mode ${s.mode}`);
  }
}

module.exports = {
  sessionsDirUri,
  sessionFileUri,
  ensureSessionsDir,
  appendSessionJSONL,
  clearSession,
  deleteSessionEntry,
  loadSession,
  loadSessionFiltered,
  loadSessionFilteredHarper,
  loadSessionFilteredV2,
  pruneSessionByModel,
  cmdOpenChatSessionFile,
  nowIso,
};
