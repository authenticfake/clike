'use strict';
// The chat's file and search messages: pick files to attach (workspace, outside), index and search the
// project's documents (RAG), the eval sandbox's native tools.

const evalToolsLib = require('./eval-tools');
const vscode = require('vscode');
const { ATTACH_MAX_INLINE_BYTES, guessAttachmentMime, isTextAttachment } = require('./ext-attachments');
const { cmdRagReindex } = require('./ext-rag');
const { getProjectId } = require('./utility');
const { cfg, getWorkspaceRoot } = require('./ext-settings');
const { postJson } = require('./ext-http');
const { log } = require('./ext-output');
const { getEvalTools, postEvalToolsInstall, postEvalToolsUpdate } = require('./api');
const { CHAT_NEXT } = require('./ext-chat-context');

// returns CHAT_NEXT when the message goes on to the next handlers
async function handlePickWorkspaceFiles(chat, msg, turn) {
  const { panel } = chat;
  const ws = vscode.workspace.workspaceFolders && vscode.workspace.workspaceFolders[0];
  if (!ws) {
    panel.webview.postMessage({ type: 'busy', on: false });
    vscode.window.showWarningMessage('No workspace open.');
    return;
  }

  const uris = await vscode.window.showOpenDialog({
    canSelectFiles: true, canSelectFolders: false, canSelectMany: true,
    openLabel: 'Attach (workspace)'
  });
  if (!uris) {
    panel.webview.postMessage({ type: 'busy', on: false });
    return;
  }

  const atts = [];

  for (const uri of uris) {
    try {
      const stat = await vscode.workspace.fs.stat(uri);
      const size = stat.size || 0;
      const rel  = vscode.workspace.asRelativePath(uri);
      const fsPath = uri.fsPath || rel;
      const baseName = fsPath.split(/[\\/]/).pop() || 'file';
      const isText = isTextAttachment(baseName);
      const mime = guessAttachmentMime(baseName);
      const common = { origin: 'workspace', source: 'workspace', name: baseName, path: rel, size, mime };

      // Inline the bytes (text or base64) so the orchestrator materializes
      // the file under runs/<phase>/attachments/. Only very large files are
      // referenced by path only to avoid pathological payloads.
      if (size <= ATTACH_MAX_INLINE_BYTES) {
        const bytes = await vscode.workspace.fs.readFile(uri);
        if (isText) {
          atts.push(Object.assign({}, common, { content: Buffer.from(bytes).toString('utf8') }));
        } else {
          atts.push(Object.assign({}, common, { bytes_b64: Buffer.from(bytes).toString('base64') }));
        }
      } else {
        atts.push(common);
        vscode.window.showWarningMessage(`Attachment "${baseName}" is larger than ${Math.round(ATTACH_MAX_INLINE_BYTES / (1024 * 1024))}MB and was referenced by path only.`);
      }
    } catch (e) {
      vscode.window.showWarningMessage(`Attach (workspace) failed: ${e?.message || e}`);
    }
  }

  panel.webview.postMessage({ type: 'attachmentsAdded', attachments: atts });
  return CHAT_NEXT;
}

// returns CHAT_NEXT when the message goes on to the next handlers
async function handlePickExternalFiles(chat, msg, turn) {
  const { panel } = chat;
  const ws = vscode.workspace.workspaceFolders && vscode.workspace.workspaceFolders[0];
  if (!ws) {
    panel.webview.postMessage({ type: 'busy', on: false });
    vscode.window.showWarningMessage('No workspace open.');
    return;
  }

  // Always copy into .clike/uploads so we ALWAYS have a workspace-relative path (RAG-friendly)
  const uploadsDir = vscode.Uri.joinPath(ws.uri, '.clike', 'uploads');
  try { await vscode.workspace.fs.createDirectory(uploadsDir); } catch (e) { /* ignore */ }

  const uris = await vscode.window.showOpenDialog({
    canSelectFiles: true,
    canSelectFolders: false,
    canSelectMany: true,
    openLabel: 'Attach (external)'
  });
  if (!uris) {
    panel.webview.postMessage({ type: 'busy', on: false });
    return;
  }

  const atts = [];

  for (let i = 0; i < uris.length; i++) {
    const uri = uris[i];
    try {
      // Read original external file
      const bytes = await vscode.workspace.fs.readFile(uri);
      const size = bytes.byteLength || 0;
      const fsPath = uri.fsPath || '';
      const baseName = fsPath.split(/[\\/]/).pop() || 'file';
      const isText = isTextAttachment(baseName);
      const mime = guessAttachmentMime(baseName);

      // 1) ALWAYS copy inside workspace (.clike/uploads/<name>)
      const dst = vscode.Uri.joinPath(uploadsDir, baseName);
      await vscode.workspace.fs.writeFile(dst, bytes);

      // 2) Build workspace-relative path (this is what backend/RAG will use)
      const rel = vscode.workspace.asRelativePath(dst);

      // 3) Create attachment with path ALWAYS present
      const common = {
        origin: 'workspace',          // now the file physically lives in workspace
        source: 'workspace',
        name: baseName,
        path: rel,
        size: size,
        mime,
      };

      // 4) Inline the bytes so the orchestrator materializes the file under
      // runs/<phase>/attachments/. Only very large files are referenced by
      // path only to avoid pathological payloads.
      if (size <= ATTACH_MAX_INLINE_BYTES) {
        if (isText) {
          atts.push(Object.assign({}, common, { content: Buffer.from(bytes).toString('utf8') }));
        } else {
          atts.push(Object.assign({}, common, { bytes_b64: Buffer.from(bytes).toString('base64') }));
        }
      } else {
        atts.push(common);
        vscode.window.showWarningMessage(`Attachment "${baseName}" is larger than ${Math.round(ATTACH_MAX_INLINE_BYTES / (1024 * 1024))}MB and was referenced by path only.`);
      }
    } catch (e) {
      vscode.window.showWarningMessage('Attach (external) failed: ' + (e && e.message ? e.message : String(e)));
    }
  }
  // Notify webview: attachments now have a valid `path` (and inline for small files)
  panel.webview.postMessage({ type: 'attachmentsAdded', attachments: atts });
  return CHAT_NEXT;
}

async function handleRagIndex(chat, msg, turn) {
  const { panel } = chat;
// optional: msg.glob (string). Reuse the command palette logic.
  try {
    panel.webview.postMessage({ type: 'busy', on: false });
    const items = await cmdRagReindex(msg.glob || '');
    panel.webview.postMessage({ type: 'echo', message: 'RAG indexing: request submitted' });
    panel.webview.postMessage({ type: 'echo', message:  `[RAG] Indexed ${items.length} items.`});
  } catch (e) {
    panel.webview.postMessage({ type: 'echo', message: 'RAG indexing error: ' + String(e && e.message || e) });
  }
  panel.webview.postMessage({ type: 'busy', on: false });
}

async function handleRagSearch(chat, msg, turn) {
  const { panel } = chat;
  try {
    const ws = vscode.workspace.workspaceFolders && vscode.workspace.workspaceFolders[0];
    if (!ws) throw new Error('No workspace open.');

    const projectId = getProjectId(); // e.g. "clike__<workspace-name>"

    // accept both msg.q and msg.query (old/new compatibility)
    const rawQ = (typeof msg.q !== 'undefined' ? msg.q : msg.query) || '';
    const query = String(rawQ || '').trim();
    const top_k = Number.isFinite(msg.top_k) ? msg.top_k : 8;

    if (!query) throw new Error('Query vuota.');

    const { orchestratorUrl } = cfg();
    //const path = (routes?.orchestrator?.ragSearch) || '/v1/rag/search';
    const path =  '/v1/rag/search';

    const res = await postJson(`${orchestratorUrl}${path}`, {
      project_id: projectId,
      query: query.trim(),
      top_k
    });

    const results = (res && (res.hits || res.results)) || [];
    panel.webview.postMessage({ type: 'ragResults', results, query });
  
    try {
      const uniquePaths = Array.from(new Set(
        (results || [])
          .map(r => (r && (r.path || r.source || r.name)) ? String(r.path || r.source || r.name) : '')
          .filter(Boolean)
      ));

      if (uniquePaths.length > 0) {
        const picked = await vscode.window.showQuickPick(
          uniquePaths.map(p => ({ label: p, description: 'RAG result' })),
          {
            title: `RAG results for: ${query}`,
            placeHolder: 'Select a file to open or Esc to dismiss',
            matchOnDescription: true,
          }
        );

        if (picked && picked.label) {
          try {
            const ws = vscode.workspace.workspaceFolders && vscode.workspace.workspaceFolders[0];
            if (ws) {
              const fileUri = vscode.Uri.joinPath(ws.uri, picked.label);
              const doc = await vscode.workspace.openTextDocument(fileUri);
              await vscode.window.showTextDocument(doc, { preview: false });
            }
          } catch (openErr) {
            vscode.window.showWarningMessage(`RAG result selected, but file could not be opened: ${picked.label}`);
          }
        }
      } else {
        vscode.window.showInformationMessage(`RAG: no files found for "${query}".`);
      }
    } catch (qpErr) {
      log('[RAG] QuickPick failed:', String(qpErr && qpErr.message || qpErr));
    }
  } catch (e) {
    panel.webview.postMessage({ type: 'busy', on: false });

    panel.webview.postMessage({
      type: 'echo',
      message: 'RAG Search failed: ' + (e && e.message ? e.message : String(e))
    });
  }
  panel.webview.postMessage({ type: 'busy', on: false });
}

async function handleEvalTools(chat, msg, turn) {
  const { panel } = chat;
  // /tools: the native tools of the eval sandbox (catalog, installed, approved for the project)
  const say = (text) => panel.webview.postMessage({ type: 'echo', message: text });
  const ws = getWorkspaceRoot();
  const action = String(msg.action || 'list');
  const names = (Array.isArray(msg.names) ? msg.names : []).map(String).filter(Boolean);
  try {
    if (action === 'list' || action === 'search') {
      say(evalToolsLib.toolsListing(await getEvalTools(ws), action === 'search' ? names.join(' ') : ''));
    } else if (action === 'add' && names.length) {
      const data = await getEvalTools(ws);
      const known = names.filter((n) => evalToolsLib.catalogTool(data.catalog, n));
      const unknown = names.filter((n) => !known.includes(n));
      if (unknown.length) say(evalToolsLib.unknownToolHint(unknown));
      if (known.length) {
        say(`⬇ Installing in the eval sandbox: ${known.join(', ')}…`);
        const res = await postEvalToolsInstall(ws, known);
        evalToolsLib.approveForProject(ws.fsPath, known);
        const versions = Object.entries(res?.versions || {}).map(([k, v]) => `${k} ${v}`).join(', ');
        say(`✔ Installed ${known.join(', ')}${versions ? ` (${versions})` : ''}; approved for this project in .clike/eval-tools.yaml.`);
      }
    } else if (action === 'update') {
      say(`⬇ Updating the eval tools${names.length ? `: ${names.join(', ')}` : ''} (each one is rebuilt; the previous version stays if it fails)…`);
      say(evalToolsLib.updateSummary(await postEvalToolsUpdate(names)));
    } else if (action === 'remove' && names.length) {
      evalToolsLib.withdrawForProject(ws.fsPath, names);
      say(`Removed ${names.join(', ')} from .clike/eval-tools.yaml: CLike will ask again before using ${names.length > 1 ? 'them' : 'it'}. ` +
        'The installed files stay in the tools volume (shared by your projects).');
    } else {
      say('Usage: /tools | /tools search <text> | /tools add <tool[@version]>… | /tools update [tool…] | /tools remove <tool>…');
    }
  } catch (err) {
    say(`✖ /tools ${action}: ${err?.message || err}`);
  }
}

module.exports = {
  handlePickWorkspaceFiles,
  handlePickExternalFiles,
  handleRagIndex,
  handleRagSearch,
  handleEvalTools,
};
