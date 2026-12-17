'use strict';
// Files the phases write and read in the workspace: generated files, the candidate artifacts of the document
// phases and of /extend, the files an agent generated, the /init summary.

const fs = require('fs/promises');
const fsSync = require('fs');
const path = require('path');
const vscode = require('vscode');
const { getWorkspaceRoot } = require('./ext-settings');
const { resolveInsideWorkspace, safeRelativePath, safeWorkspaceUri } = require('./safe-workspace');
const { log, out } = require('./ext-output');
const { rejectedHarperArtifactPath, validateCanonicalHarperArtifact } = require('./harper-canonical-validation');
const { documentPhaseCompanionTargets, isClikeOwnHarperFile, isFreshLocalAgentArtifact } = require('./local-agent-write-policy');

// Early Harper document phases (idea/spec/plan) produce their canonical Harper
// documents and, under BMAD, the companion documents the package contract
// declares. Collect just those phase-owned outputs so the write policy
// validates real agent output and not pre-existing artifacts or the
// orchestrator package context/prompt files.
const DOCUMENT_PHASE_CANDIDATE_OUTPUTS = {
  idea: ['docs/harper/IDEA.md'],
  spec: ['docs/harper/SPEC.md'],
  plan: ['docs/harper/PLAN.md', 'docs/harper/plan.json'],
};
const DOCUMENT_PHASE_CANDIDATE_DIRS = {
  idea: ['docs/harper/inputs'],
  spec: [],
  plan: ['docs/harper/lane-guides'],
};

async function pathExists(p) {
  try { await fs.access(p); return true; } catch { return false; }
}

async function ensureDir(p) {
  await fs.mkdir(p, { recursive: true });
  return p;
}

async function isDirEmpty(p) {
  try { const items = await fs.readdir(p); return items.length === 0; } catch { return true; }
}

async function writeFileUtf8(filePath, content) {
  await ensureDir(path.dirname(filePath));
  await fs.writeFile(filePath, content, 'utf8');
}

async function writeJson(filePath, obj) {
  await ensureDir(path.dirname(filePath));
  await fs.writeFile(filePath, `${JSON.stringify(obj, null, 2)}\n`, 'utf8');
}

async function collectExtendCandidateFileArtifacts(workspaceRootUri, runStartedAtMs = null) {
  const rootFsPath = workspaceRootUri.fsPath || workspaceRootUri.path;
  const docsRoot = path.join(rootFsPath, 'docs', 'harper');
  const baseUri = vscode.Uri.file(docsRoot);
  const out = [];

  async function walk(dirUri, rel = '') {
    let entries;
    try {
      entries = await vscode.workspace.fs.readDirectory(dirUri);
    } catch {
      return;
    }

    for (const [name, type] of entries) {
      if (!name || name === '.DS_Store') continue;

      const childUri = vscode.Uri.joinPath(dirUri, name);
      const relPath = rel ? `${rel}/${name}` : name;

      if (type === vscode.FileType.Directory) {
        if (['.git', 'node_modules', '.venv', '__pycache__', '__MACOSX'].includes(name)) {
          continue;
        }
        await walk(childUri, relPath);
        continue;
      }

      if (type !== vscode.FileType.File) continue;
      // the survey report and the code map /adopt wrote just before the run are CLike's, not the agent's
      if (isClikeOwnHarperFile(`docs/harper/${relPath}`)) continue;

      let data;
      try {
        if (!isFreshLocalAgentArtifact((await vscode.workspace.fs.stat(childUri)).mtime, runStartedAtMs)) continue;
        data = await vscode.workspace.fs.readFile(childUri);
      } catch {
        continue;
      }

      out.push({
        path: `docs/harper/${relPath}`.replace(/\\/g, '/'),
        content: Buffer.from(data).toString('utf8'),
        encoding: 'utf-8',
      });
    }
  }

  await walk(baseUri);
  return out;
}

// Files under docs/inputs and docs/reference (the sources /idea reads besides the attachments).
function countProjectSourceFiles(root) {
  let count = 0;
  const walk = (dir, depth) => {
    let entries = [];
    try { entries = fsSync.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (e.name.startsWith('.')) continue;
      if (e.isDirectory() && depth < 6) walk(path.join(dir, e.name), depth + 1);
      else if (e.isFile()) count += 1;
    }
  };
  for (const rel of ['docs/inputs', 'docs/reference']) walk(path.join(root, ...rel.split('/')), 0);
  return count;
}

async function collectDocumentPhaseCandidateFileArtifacts(
  workspaceRootUri,
  phase,
  outputContract = null,
  runStartedAtMs = null
) {
  const p = String(phase || '').trim().toLowerCase();
  const rootFsPath = workspaceRootUri.fsPath || workspaceRootUri.path;
  const out = [];

  async function readFileArtifact(relPath) {
    const fileUri = vscode.Uri.file(path.join(rootFsPath, relPath));
    try {
      // Pre-existing files (template, earlier run) are not output of this run.
      if (!isFreshLocalAgentArtifact((await vscode.workspace.fs.stat(fileUri)).mtime, runStartedAtMs)) return;
      const data = await vscode.workspace.fs.readFile(fileUri);
      out.push({
        path: relPath.replace(/\\/g, '/'),
        content: Buffer.from(data).toString('utf8'),
        encoding: 'utf-8',
      });
    } catch {
      // Missing file: the orchestrator/write-policy enforces required outputs.
    }
  }

  const companions = documentPhaseCompanionTargets(outputContract);
  const relPaths = [...(DOCUMENT_PHASE_CANDIDATE_OUTPUTS[p] || [])];
  for (const relPath of companions.files) {
    if (!relPaths.includes(relPath)) relPaths.push(relPath);
  }
  const relDirs = [...(DOCUMENT_PHASE_CANDIDATE_DIRS[p] || []), ...companions.dirs];

  for (const relPath of relPaths) {
    await readFileArtifact(relPath);
  }

  for (const relDir of relDirs) {
    const dirUri = vscode.Uri.file(path.join(rootFsPath, relDir));
    let entries;
    try {
      entries = await vscode.workspace.fs.readDirectory(dirUri);
    } catch {
      continue;
    }
    for (const [name, type] of entries) {
      if (!name || name === '.DS_Store') continue;
      if (type !== vscode.FileType.File) continue;
      const relPath = `${relDir}/${name}`;
      if (!out.some((artifact) => artifact.path === relPath)) await readFileArtifact(relPath);
    }
  }

  return out;
}

// List the files the agent generated under <wsroot>/<relRoot>. The files are
// already on disk (the agent wrote them), so we only need their relative paths
// for the Files tab — no content, no base64 image dumps in the chat bubble.
async function collectGeneratedFilePaths(wsrootUri, relRoot, { sinceMs = 0 } = {}) {
  // sinceMs: only the files changed since then (an agent run's own files in the whole generated area)
  const segments = String(relRoot || '').split('/').filter(Boolean);
  if (!segments.length) return [];
  const rootUri = vscode.Uri.joinPath(wsrootUri, ...segments);
  const paths = [];

  async function walk(dirUri, relPrefix) {
    let entries;
    try {
      entries = await vscode.workspace.fs.readDirectory(dirUri);
    } catch {
      return;
    }
    for (const [name, ftype] of entries) {
      const childRel = relPrefix ? `${relPrefix}/${name}` : name;
      const childUri = vscode.Uri.joinPath(dirUri, name);
      if (ftype === vscode.FileType.Directory) {
        await walk(childUri, childRel);
      } else if (ftype === vscode.FileType.File) {
        if (sinceMs) {
          let mtime = 0;
          try { mtime = (await vscode.workspace.fs.stat(childUri)).mtime || 0; } catch { mtime = 0; }
          if (mtime < sinceMs) continue;
        }
        paths.push(`${relRoot}/${childRel}`);
      }
    }
  }

  await walk(rootUri, '');
  return paths;
}

async function saveGeneratedFiles(files, opts = {}) {
  if (!Array.isArray(files) || !files.length) return [];
  const root = getWorkspaceRoot();
  const written = [];
  for (const f of files) {
    // Accept text (content) or binary (content_base64) payloads. Binary
    // attachments are materialized as base64 and must not be silently dropped.
    if (!f || !f.path || (typeof f.content !== 'string' && typeof f.content_base64 !== 'string')) continue;
    // Paths come from the orchestrator / LLM / local agent: never write outside the workspace.
    let relativePath;
    try {
      relativePath = safeRelativePath(f.path);
    } catch (err) {
      log(`[harperWriteGuard] unsafe_path_rejected path=${JSON.stringify(String(f.path))} reason=${err.message}`);
      try { vscode.window.showWarningMessage(`CLike refused to write a file outside the workspace: ${String(f.path)}`); } catch {}
      continue;
    }
    const validation = (typeof f.content === 'string')
      ? validateCanonicalHarperArtifact(relativePath, f.content)
      : null;
    if (validation && !validation.ok) {
      const rejectedPath = rejectedHarperArtifactPath({
        phase: opts.phase,
        runId: opts.runId,
        filePath: relativePath,
      });
      const rejectedUri = safeWorkspaceUri(root, rejectedPath);
      const rejectedFolder = vscode.Uri.joinPath(rejectedUri, '..');
      try { await vscode.workspace.fs.createDirectory(rejectedFolder); } catch {}
      await vscode.workspace.fs.writeFile(rejectedUri, Buffer.from(f.content, 'utf8'));
      const message = `CLike rejected malformed canonical artifact ${relativePath}; kept existing file and saved rejected content to ${rejectedPath}.`;
      log(`[harperWriteGuard] invalid_canonical_artifact path=${relativePath} checks=${(validation.failed_checks || []).join(',')}`);
      try { vscode.window.showWarningMessage(message); } catch {}
      continue;
    }
    const uri = safeWorkspaceUri(root, relativePath);
    const folder = vscode.Uri.joinPath(uri, '..');
    try { await vscode.workspace.fs.createDirectory(folder); } catch {}
    if (typeof f.content === 'string') {
      await vscode.workspace.fs.writeFile(uri, Buffer.from(f.content, 'utf8'));
      written.push(uri.fsPath);
    } else if (typeof f.content_base64 === 'string') {
      await vscode.workspace.fs.writeFile(uri, Buffer.from(f.content_base64, 'base64'));
      written.push(uri.fsPath);
    }
  }
  return written;
}

// Server-provided target paths (e.g. apply.path): relative, or absolute only inside the workspace.
function resolveToWorkspaceUri(p) {
  if (!p) return null;
  const ws = vscode.workspace.workspaceFolders && vscode.workspace.workspaceFolders[0];
  if (!ws) return null;
  try {
    return resolveInsideWorkspace(ws.uri, p);
  } catch (err) {
    log(`[apply] unsafe_target_path_rejected path=${JSON.stringify(String(p))} reason=${err.message}`);
    return null;
  }
}

async function showInitSummaryIfPresent(panel, context) {
  try {
    const ws = vscode.workspace.workspaceFolders?.[0]?.uri?.fsPath;
    if (!ws) return;
    const p = path.join(ws, '.clike', 'last_init_summary.json');
    out.appendLine (`[CLike] showInitSummaryIfPresent: ${p}`);
    if (!(await pathExists(p))) return;
     out.appendLine (`[CLike] showInitSummaryIfPresent file exites`);

    const raw = await fs.readFile(p, 'utf8');
    const sum = JSON.parse(raw);
    const msgTxt =  `✅ CLike: project "${sum.project_name}" is ready\n` +
        `doc_root = ${sum.doc_root}\n` +
        `Files: ${sum.files_created.join(', ')}\n` +
        `Next: open README.md, complete IDEA.md, then /spec`
    panel.webview.postMessage({
      type: 'echo',
      message:msgTxt
    });
    // Persist for subsequent chat restarts
    await context.workspaceState.update('clike.initSummary', msgTxt);
    // optional: rename to avoid repeating
    const donePath = path.join(ws, '.clike', 'last_init_summary.done.json');
    await fs.rename(p, donePath).catch(async () => {
    // if rename fails (e.g. cross-device), fallback: delete
    await fs.rm(p, { force: true });
    });
  } catch (e) {
    console.warn('[CLike] showInitSummaryIfPresent failed:', e);
    out.appendLine(`[error] ${e.stack || e.message}`);
  }
}

module.exports = {
  ensureDir,
  writeFileUtf8,
  writeJson,
  pathExists,
  isDirEmpty,
  saveGeneratedFiles,
  resolveToWorkspaceUri,
  collectGeneratedFilePaths,
  collectDocumentPhaseCandidateFileArtifacts,
  collectExtendCandidateFileArtifacts,
  countProjectSourceFiles,
  showInitSummaryIfPresent,
  DOCUMENT_PHASE_CANDIDATE_OUTPUTS,
  DOCUMENT_PHASE_CANDIDATE_DIRS,
};
