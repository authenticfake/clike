'use strict';
// Chat attachments: what is text, its MIME type, inline or indexed, and the workspace files an MCP client attaches.

const fsSync = require('fs');
const vscode = require('vscode');
const { getWorkspaceRoot } = require('./ext-settings');

// Max size for inlining an attachment's bytes into the request so the
// orchestrator can materialize it under runs/<phase>/attachments/. Beyond this
// the file is referenced by path only (kept out of the inline payload).
const ATTACH_MAX_INLINE_BYTES = 10 * 1024 * 1024;
const ATTACH_TEXT_EXT = new Set([
  '.md', '.markdown', '.txt', '.text', '.log', '.json', '.yml', '.yaml', '.csv', '.tsv',
  '.xml', '.html', '.htm', '.py', '.js', '.ts', '.tsx', '.jsx', '.java', '.go', '.rs',
  '.c', '.cpp', '.h', '.hpp', '.cs', '.rb', '.php', '.sh', '.sql', '.ini', '.toml', '.cfg', '.env', '.properties',
]);

function attachmentExt(name) {
  const m = String(name || '').toLowerCase().match(/\.[^.]+$/);
  return m ? m[0] : '';
}

function isTextAttachment(name) {
  return ATTACH_TEXT_EXT.has(attachmentExt(name));
}

// Best-effort MIME so the manifest/prompt can tell the agent how to treat the
// attachment (PDF text vs image vision vs plain text).
function guessAttachmentMime(name) {
  const ext = attachmentExt(name);
  const map = {
    '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
    '.webp': 'image/webp', '.bmp': 'image/bmp', '.svg': 'image/svg+xml', '.tif': 'image/tiff', '.tiff': 'image/tiff',
    '.pdf': 'application/pdf',
    '.doc': 'application/msword',
    '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    '.xls': 'application/vnd.ms-excel',
    '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    '.ppt': 'application/vnd.ms-powerpoint',
    '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  };
  if (map[ext]) return map[ext];
  return isTextAttachment(name) ? 'text/plain' : 'application/octet-stream';
}

/** Workspace files given to an MCP run as attachments (as the chat's Attach → Workspace files). */
async function mcpWorkspaceAttachments(relPaths) {
  const root = getWorkspaceRoot();
  if (!root) throw new Error('No VS Code workspace is open.');
  const atts = [];
  for (const raw of Array.isArray(relPaths) ? relPaths : []) {
    const rel = String(raw || '').replace(/\\/g, '/').replace(/^\.\//, '');
    if (!rel || rel.startsWith('/') || rel.split('/').includes('..')) throw new Error(`attachment must be a workspace-relative path: ${raw}`);
    const uri = vscode.Uri.joinPath(root, ...rel.split('/'));
    const stat = await vscode.workspace.fs.stat(uri);
    const baseName = rel.split('/').pop() || 'file';
    const common = { origin: 'workspace', source: 'workspace', name: baseName, path: rel, size: stat.size || 0, mime: guessAttachmentMime(baseName) };
    if ((stat.size || 0) > ATTACH_MAX_INLINE_BYTES) { atts.push(common); continue; }
    const bytes = await vscode.workspace.fs.readFile(uri);
    atts.push(isTextAttachment(baseName)
      ? { ...common, content: Buffer.from(bytes).toString('utf8') }
      : { ...common, bytes_b64: Buffer.from(bytes).toString('base64') });
  }
  return atts;
}

function isTextFile(filePath) {
    const buffer    = Buffer.alloc(4096); // Read the first 4KB
    const fd        = fsSync.openSync(filePath, 'r');
    const bytesRead = fsSync.readSync(fd, buffer, 0, 4096, 0);
    fsSync.closeSync(fd);

    for (let i = 0; i < bytesRead; i++) {
        if (buffer[i] === 0) return false; // Found a null byte: it is BINARY
    }
    return true; // No null byte: it is TEXT
}

function partitionAttachments(atts) {
  const inline_files = [];
  const rag_files = [];
  for (const a of (atts || [])) {
    // small or already in memory
    if (a.content || a.bytes_b64) {
      inline_files.push({
        name: a.name || null,
        path: a.path || null,
        content: a.content || null,
        bytes_b64: a.bytes_b64 || null,
        origin: a.origin || null
      });
    } else if (a.path) {
      // workspace grande → RAG by path
      rag_files.push({ path: a.path });
    }
  }
  return { inline_files, rag_files };
}

module.exports = {
  attachmentExt,
  isTextAttachment,
  guessAttachmentMime,
  partitionAttachments,
  mcpWorkspaceAttachments,
  isTextFile,
  ATTACH_TEXT_EXT,
  ATTACH_MAX_INLINE_BYTES,
};
