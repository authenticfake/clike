'use strict';
// What the extension indexes in the project memory: the workspace, the Harper documents, a KIT, the solution
// at /finalize; reindex when empty; prune a KIT's old files.

const fs = require('fs/promises');
const path = require('path');
const vscode = require('vscode');
const { getProjectId } = require('./utility');
const { cfg } = require('./ext-settings');
const { postJson } = require('./ext-http');
const { staleKitPaths } = require('./memory-panel');
const { log, out } = require('./ext-output');
const { harperRagTargets, isRagIndexable } = require('./harper-rag-targets');

function _looksTextual(p) {
  const exts = [
    '.md','.txt','.json','.yml','.yaml','.ini',
    '.js','.jsx','.ts','.tsx','.mjs','.cjs',
    '.py','.java','.go','.rb','.rs','.cs', 
    '.cpp','.cc','.c','.h','.hpp','.kt','.swift','.php',
    '.css','.scss','.less','.html'
  ];
  return exts.includes(path.extname(p).toLowerCase());
}

async function collectFinalizeRagItems(workspaceRootUri, maxFiles = 400, maxBytes = 512 * 1024) {
  // 1) Normalize: accept both vscode.Uri and string
  const rootPath =
    typeof workspaceRootUri === 'string'
      ? workspaceRootUri
      : (workspaceRootUri && (workspaceRootUri.fsPath || workspaceRootUri.path)) || '';

  if (!rootPath) {
    throw new Error('collectFinalizeRagItems: invalid workspace root (expected vscode.Uri or string path)');
  }

  // 2) Walk the FS using path strings (not Uri)
  async function walk(dir) {
    const out = [];
    let entries = [];
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return out; // missing dir = ok
    }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (['.git', 'node_modules', 'dist', 'build', 'out', '.venv', '.mypy_cache'].includes(e.name)) continue;
        out.push(...(await walk(p)));
      } else {
        out.push(p);
      }
    }
    return out;
  }

  const targets = [];
  // If you also want to include docs/harper, add it back here
  const srcDir = path.join(rootPath, 'src');

  for (const d of [srcDir]) {
    const files = await walk(d);
    for (const absPath of files) {
      if (!_looksTextual(absPath)) continue;
      if (targets.length >= maxFiles) break;
      let buf;
      try {
        buf = await fs.readFile(absPath);
      } catch {
        continue;
      }
      if (buf.length > maxBytes) continue;

      // 3) Send a workspace-relative path (portable and clean)
      const rel = path.relative(rootPath, absPath).replace(/\\/g, '/');

      targets.push({
        path: rel,                              // <= relative
        bytes_b64: Buffer.from(buf).toString('base64'),
      });
    }
  }
  return targets;
}

// --- the Harper artifacts of a phase, for the project RAG (harper-rag-targets.js) -------------
async function collectHarperDocsRagItems(workspaceRoot, phase, opts = {}) {
  if (!workspaceRoot) return [];
  const maxFiles = opts.maxFiles ?? 400;
  const maxBytes = opts.maxBytes ?? 512 * 1024;
  const rootFsPath = workspaceRoot.fsPath;
  const { files, dirs } = harperRagTargets(phase);
  const items = [];
  const seen = new Set();

  async function add(relPath) {
    if (items.length >= maxFiles || seen.has(relPath) || !isRagIndexable(path.posix.basename(relPath))) return;
    seen.add(relPath);
    let data;
    try {
      data = await vscode.workspace.fs.readFile(vscode.Uri.file(path.join(rootFsPath, relPath)));
    } catch {
      return; // not written by this project (yet)
    }
    if (!data || !data.byteLength) return;
    if (data.byteLength > maxBytes) {
      log(`[harperRAG] skip ${relPath}: ${data.byteLength} bytes over ${maxBytes}`);
      return;
    }
    items.push({ path: relPath, bytes_b64: Buffer.from(data).toString('base64') });
  }

  async function walk(relDir) {
    let entries;
    try {
      entries = await vscode.workspace.fs.readDirectory(vscode.Uri.file(path.join(rootFsPath, relDir)));
    } catch {
      return; // folder absent
    }
    for (const [name, type] of entries) {
      if (items.length >= maxFiles) return;
      const rel = path.posix.join(relDir, name);
      if (type === vscode.FileType.Directory) await walk(rel);
      else if (type === vscode.FileType.File) await add(rel);
    }
  }

  for (const f of files) await add(f);
  for (const d of dirs) await walk(d);
  if (items.length >= maxFiles) log(`[harperRAG] /${phase} RAG items truncated at ${maxFiles} files`);
  log(`[harperRAG] collected ${items.length} RAG items after /${phase}`);
  return items;
}

// Collect RAG items for a given REQ under runs/kit/REQ-XXX.
// We index candidate source, tests, CI contracts, docs and reports.
// We still never index canonical /src or /test here.
async function collectKitRagItems(workspaceRoot, reqId, opts = {}) {
  if (!workspaceRoot) {
    return [];
  }

  const maxFiles = opts.maxFiles ?? 700;
  const maxBytes = opts.maxBytes ?? 512 * 1024;
  const rootFsPath = workspaceRoot.fsPath;
  const reqNorm = String(reqId || '').trim().toUpperCase();

  const candidateSubroots = ['src', 'test', 'ci', 'docs', 'reports', 'root'];
  const items = [];

  const CODE_EXTENSIONS = [
    'ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs', 'html', 'htm', 'css', 'scss', 'sass',
    'java', 'cs', 'go', 'rs', 'swift', 'kt', 'm', 'mm', 'c', 'cpp', 'cc', 'h', 'hpp',
    'py', 'pyw', 'rb', 'pl', 'php', 'sh', 'bash', 'ps1', 'lua', 'dart',
    'json', 'yml', 'yaml', 'toml', 'ini', 'xml',
    'sql', 'pls', 'pck',
    'md', 'markdown', 'rst', 'tex', 'txt',
    'http', 'curl',
    'mpr'
  ];

  async function walk(dirUri, relBase, relRootFromWorkspace) {
    const entries = await vscode.workspace.fs.readDirectory(dirUri);

    for (const [name, type] of entries) {
      const childUri = vscode.Uri.joinPath(dirUri, name);
      const relPath = relBase ? path.posix.join(relBase, name) : name;

      if (type === vscode.FileType.Directory) {
        // hidden folders are tool state (ci/.tmp copies of the workspace, caches), not the KIT:
        // B2B's memory held 5,000 temporary copies, 72% of its chunks
        if (name.startsWith('.')) continue;
        if ([
          '__pycache__',
          '__MACOSX',
          '.pytest_cache',
          '.ruff_cache',
          '.mypy_cache',
          '.next',
          '.turbo',
          '.cache',
          'node_modules',
          'dist',
          'build',
          'out',
          'coverage',
        ].includes(name)) {
          continue;
        }

        await walk(childUri, relPath, relRootFromWorkspace);
        if (items.length >= maxFiles) {
          return;
        }
        continue;
      }

      if (type !== vscode.FileType.File) {
        continue;
      }

      const fileExtension = name.includes('.')
        ? name.split('.').pop().toLowerCase()
        : '';

      if (!CODE_EXTENSIONS.includes(fileExtension)) {
        log("[harperRAG] skip file (not code/text): " + childUri.fsPath);
        continue;
      }

      let data;
      try {
        data = await vscode.workspace.fs.readFile(childUri);
      } catch (err) {
        log(`[harperRAG] skip file (read error): ${childUri.fsPath} -> ${err}`);
        continue;
      }

      if (!data || !data.byteLength) {
        continue;
      }

      const slice = data.byteLength > maxBytes ? data.slice(0, maxBytes) : data;
      const b64 = Buffer.from(slice).toString('base64');
      const relFromRoot = path.posix.join(relRootFromWorkspace, relPath);

      items.push({
        path: relFromRoot,
        bytes_b64: b64,
      });

      if (items.length >= maxFiles) {
        log(`[harperRAG] kit RAG items truncated at ${maxFiles} files for ${reqNorm}`);
        return;
      }
    }
  }

  for (const subroot of candidateSubroots) {
    const absDir = path.join(rootFsPath, 'runs', 'kit', reqNorm, subroot);
    const uri = vscode.Uri.file(absDir);

    try {
      const stat = await vscode.workspace.fs.stat(uri);
      if (!stat || stat.type !== vscode.FileType.Directory) {
        continue;
      }
    } catch {
      continue;
    }

    const relRootFromWorkspace = path.posix.join('runs', 'kit', reqNorm, subroot);
    await walk(uri, '', relRootFromWorkspace);

    if (items.length >= maxFiles) {
      break;
    }
  }

  log(`[harperRAG] collected ${items.length} kit RAG items for ${reqNorm}`);
  return items;
}

async function ragDocsStatus(projectId = '') {
  const pid = String(projectId || getProjectId() || 'default').trim();
  const { orchestratorUrl } = cfg();

  try {
    const res = await postJson(`${orchestratorUrl}/v1/rag/fetch`, {
      project_id: pid,
      path_prefix: 'docs',
      limit_docs: 1,
      max_chars_per_doc: 200,
      search_top_k: 50,
    });

    const count = Number(res?.count || (Array.isArray(res?.docs) ? res.docs.length : 0));
    return {
      ok: true,
      project_id: pid,
      docs_count: count,
      empty: count <= 0,
    };
  } catch (err) {
    return {
      ok: false,
      project_id: pid,
      docs_count: 0,
      empty: true,
      error: String(err?.message || err),
    };
  }
}

async function ragReindexDocsIfEmpty(projectId = '') {
  const status = await ragDocsStatus(projectId);
  if (status.ok && !status.empty) {
    return {
      ok: true,
      reindexed: false,
      status,
      message: 'RAG docs context already exists.',
    };
  }

  const items = await cmdRagReindex('docs/**/*');
  return {
    ok: true,
    reindexed: true,
    indexed_items: Array.isArray(items) ? items.length : 0,
    previous_status: status,
    message: 'RAG docs context was empty or unavailable; docs/**/* reindex submitted.',
  };
}

function shouldIndexWorkspacePathForRag(relPath) {
  const p = String(relPath || '').replace(/\\/g, '/');

  const EXCLUDED_PREFIXES = [
    'runs/',
    '.clike/sessions/',
    '.clike/telemetry/',
    '.clike/eval-check/',
    '.clike/bin/',
    '.git/',
    'node_modules/',
    'dist/',
    'build/',
    'out/',
    '.next/',
    '.venv/',
    '.mypy_cache/',
  ];

  if (EXCLUDED_PREFIXES.some(prefix => p.startsWith(prefix))) {
    return false;
  }

  const INCLUDED_TOP_LEVEL = [
    'src/',
    'test/',
    'tests/',
    'docs/harper/',
    'configs/',
    'prompts/',
    'README.md',
    'package.json',
    'package-lock.json',
    'requirements.txt',
    'pyproject.toml',
    'docker-compose.yml',
  ];

  return INCLUDED_TOP_LEVEL.some(prefix => p === prefix || p.startsWith(prefix));
}

async function cmdRagReindex(glob) {
  const ws = vscode.workspace.workspaceFolders && vscode.workspace.workspaceFolders[0];
  if (!ws) {
    return vscode.window.showWarningMessage('No workspace open.');
  }

  // Align the projectId with everything else (Harper, /kit, RAG from chat)
  const projectId = getProjectId();

  // Collect candidates
  let uris = [];
  if (typeof glob === 'string' && glob.trim()) {
    uris = await vscode.workspace.findFiles(glob.trim(), '**/node_modules/**', 10000);
  } else {
    const ok = await vscode.window.showWarningMessage(
      'This will re-index the whole workspace into RAG (text files only, size-capped). Continue?',
      { modal: true },
      'Reindex'
    );
    if (ok !== 'Reindex') return;
    uris = await vscode.workspace.findFiles('**/*', '**/node_modules/**', 20000);
  }

  const MAX_FILE_BYTES = 512 * 1024; // 512KB per file cap
  const items = [];
  for (const uri of uris) {
    try {
      const data = await vscode.workspace.fs.readFile(uri);
      if (!data || data.byteLength === 0) continue;
      if (data.byteLength > MAX_FILE_BYTES) continue;
      const buf = Buffer.from(data);
      if (buf.includes(0)) continue; // skip binaries

      const text = buf.toString('utf8');
      if (!text.trim()) continue;

      const rel = ws ? vscode.workspace.asRelativePath(uri, false) : uri.fsPath;
      if (!shouldIndexWorkspacePathForRag(rel)) continue;
      items.push({ path: rel, text });
    } catch (e) {
      console.warn('[RAG] Skipping file', uri.fsPath || uri.toString(), e);
    }
  }

  if (!items.length) {
    vscode.window.showWarningMessage('[RAG] No text files found to index.');
    return;
  }

  const { orchestratorUrl } = cfg();
  const url = '/v1/rag/index';

  try {
    await postJson(`${orchestratorUrl}${url}`, {
      project_id: projectId,
      items
    });
    
    vscode.window.showInformationMessage(`[RAG] Indexed ${items.length} items.`);
  } catch (e) {
    vscode.window.showErrorMessage(`[RAG] Index failed: ${String(e)}`);
  }
  return items
}

// After a REQ's KIT is indexed, its files no longer in the KIT leave the memory (removed files,
// temporary copies indexed by earlier versions). Not when the collection hit its cap: the files past
// it are still in the KIT.
async function pruneKitMemory(projectId, reqId, items, maxFiles) {
  if (!items || !items.length || items.length >= maxFiles) return;
  try {
    const { orchestratorUrl } = cfg();
    const held = await postJson(`${orchestratorUrl}/v1/rag/sources`, { project_id: projectId });
    if (!held || held.ok === false) return;
    const stale = staleKitPaths(held.sources, reqId, items.map((i) => i.path));
    if (!stale.length) return;
    await postJson(`${orchestratorUrl}/v1/rag/purge`, { project_id: projectId, paths: stale });
    out.appendLine(`[harperRAG] ${reqId}: ${stale.length} file(s) no longer in the KIT removed from the memory`);
  } catch (e) {
    out.appendLine(`[harperRAG] ${reqId}: memory cleanup skipped (${e?.message || e})`);
  }
}

module.exports = {
  shouldIndexWorkspacePathForRag,
  cmdRagReindex,
  ragDocsStatus,
  ragReindexDocsIfEmpty,
  pruneKitMemory,
  collectKitRagItems,
  collectHarperDocsRagItems,
  collectFinalizeRagItems,
  _looksTextual,
};
