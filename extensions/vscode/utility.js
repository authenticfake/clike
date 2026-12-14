const { request: serviceRequest } = require('./orchestrator-client');
const vscode = require('vscode');
const { autoMergePromotion } = require('./promote-merge');
const { inputsFingerprint } = require('./auto-eval');
const cp = require('child_process');
const path = require('path');
const { buildLocalAgentEnv, resolveLocalAgentCommandPath, buildLocalAgentSpawn, resolvePromptTransport, terminateProcessTree } = require('./local-agent-executors');
const { toFsPath } = require('./git');
const agentWriteGuard = require('./agent-write-guard');

const PLAN_JSON_REL_PATH = 'docs/harper/plan.json';

const out = vscode.window.createOutputChannel('Clike.utility');
const crypto = require('crypto');
// use Node.js fs to compute a file's size
const fs = require('fs');
const VALID_STATUSES = ['open', 'in_progress', 'done', 'deferred'];

/** Logger that accepts N args and JSON-serializes objects. */
function mkLog(out) {
  return (...args) => {
    const line = args.map(a => {
      if (typeof a === 'string') return a;
      try { return JSON.stringify(a, null, 2); } catch { return String(a); }
    }).join(' ');
    if (out?.appendLine) out.appendLine(line); else console.log(line);
  };
}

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


/** sha256 of a Buffer */
function hashBuf(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

/** Read entire tree (files only) under a Uri directory (depth-first). */
async function readTree(dirUri) {
  const list = [];
  async function walk(u) {
    const entries = await vscode.workspace.fs.readDirectory(u);
    for (const [name, fileType] of entries) {
      const child = vscode.Uri.joinPath(u, name);
      if (fileType === vscode.FileType.Directory) {
        await walk(child);
      } else if (fileType === vscode.FileType.File) {
        list.push(child);
      }
    }
  }
  await walk(dirUri);
  return list;
}

/** Copy a file (read → write). */
async function copyFile(from, to) {
  const data = await vscode.workspace.fs.readFile(from);
  await vscode.workspace.fs.writeFile(to, data);
}

/**
 * Recursively copy src -> dest with conflict strategies.
 * Returns action records and (optionally) pairs for diff previews.
 *
 * strategy:
 *  - 'folder'   : copy into unique folder promoted/<REQ>_<ts> (no conflicts)
 *  - 'suffix'   : write conflicts as <name>.incoming-<REQ>-<ts>
 *  - 'backup'   : rename existing -> <name>.bak-<ts>, then write new
 *  - 'skip'     : keep existing, skip new
 *  - 'overwrite': replace existing
 */
async function copyTreeWithConflicts(srcRoot, destRoot, { strategy, reqId, ts, log }) {
  const actions = [];
  const filesToCommit = [] //file to be commit after the promotion
  const diffs = []; // [{left: existingUri, right: incomingUri, label}]

  async function ensureDir(u) {
    try { await vscode.workspace.fs.createDirectory(u); } catch {}
  }
  async function isExisting(u) {
    try { await vscode.workspace.fs.stat(u); return true; } catch { return false; }
  }

  const srcFiles = await readTree(srcRoot);
  for (const src of srcFiles) {
    // Dest path mirrors relative structure of src under srcRoot
    const rel = src.path.slice(srcRoot.path.length);
    const normalizedRel = rel.replace(/^\/+/, '');

    // Exclude non-promotable staging families from promotion
    if (shouldExcludePromotionRelativePath(normalizedRel)) {
      actions.push({ op: 'skip_excluded', from: src.path, rel: normalizedRel });
      continue;
    }

    const dst = vscode.Uri.joinPath(destRoot, normalizedRel);

    await ensureDir(vscode.Uri.joinPath(dst, '..'));

    const dstExists = await isExisting(dst);
    if (!dstExists) {
      await copyFile(src, dst);
      actions.push({ op: 'copy', from: src.path, to: dst.path });
      filesToCommit.push(dst.fsPath || dst.path);
      continue;
    }

    // Conflict: compare file content
    const [a, b] = await Promise.all([vscode.workspace.fs.readFile(src), vscode.workspace.fs.readFile(dst)]);
    const same = hashBuf(a) === hashBuf(b);
    if (same) {
      actions.push({ op: 'skip_identical', to: dst.path });
      continue;
    }

    // Conflict resolution
    if (strategy === 'overwrite') {
      await vscode.workspace.fs.writeFile(dst, a);
      actions.push({ op: 'overwrite', to: dst.path });
      filesToCommit.push(dst.fsPath || dst.path);
    } else if (strategy === 'skip') {
      actions.push({ op: 'skip_conflict', to: dst.path });
    } else if (strategy === 'backup') {
      const name = dst.path.split('/').pop();
      const parent = vscode.Uri.joinPath(dst, '..');
      const backup = vscode.Uri.joinPath(parent, `${name}.bak-${ts}`);
      await vscode.workspace.fs.rename(dst, backup, { overwrite: true });
      await vscode.workspace.fs.writeFile(dst, a);
      actions.push({ op: 'backup_then_write', old: dst.path, backup: backup.path });
      filesToCommit.push(dst.fsPath || dst.path);
      // Diff: existing backup vs new dest
      diffs.push({ left: backup, right: dst, label: `${name} (backup vs new)` });
    } else if (strategy === 'suffix') {
      const name = dst.path.split('/').pop();
      const parent = vscode.Uri.joinPath(dst, '..');
      const incoming = vscode.Uri.joinPath(parent, `${name}.incoming-${reqId}-${ts}`);
      await vscode.workspace.fs.writeFile(incoming, a);
      actions.push({ op: 'write_suffix', to: incoming.path });
      // Diff: existing vs incoming
      diffs.push({ left: dst, right: incoming, label: `${name} (existing vs incoming)` });
    } else if (strategy === 'folder') {
      // 'folder' uses a unique destRoot, so we shouldn't hit conflicts—still handle gracefully
      await vscode.workspace.fs.writeFile(dst, a);
      actions.push({ op: 'copy_folder_mode', to: dst.path });
      filesToCommit.push(dst.fsPath || dst.path);
    }
  }

  //log(`[copyTreeWithConflicts] actions=${actions.length}, diffs=${diffs.length} files=${filesToCommit.length}`);
  return { actions, diffs, filesToCommit };
}

/** QuickPick strategy selector with helpful descriptions. */
async function pickPromotionStrategy() {
  const items = [
    { label: 'auto-merge', detail: '3-way merge per file into src/ and test/; conflicting files are not written; report + unified diff in runs/kit/<REQ>/promotion/.', picked: true },
    { label: 'folder',    detail: 'Copy into promoted/<REQ>_<timestamp> (safest; no conflicts in place).' },
    { label: 'suffix',    detail: 'Keep existing; write conflicts as *.incoming-<REQ>-<timestamp> and open diffs.' },
    { label: 'backup',    detail: 'Backup existing as *.bak-<timestamp> and write new version; open diffs.' },
    { label: 'skip',      detail: 'Keep existing; skip conflicting incoming files.' },
    { label: 'overwrite', detail: 'Replace existing files (destructive).' }
  ];
  const sel = await vscode.window.showQuickPick(items, {
    title: 'Promotion strategy',
    placeHolder: 'Choose how to handle destination conflicts',
    canPickMany: false,
    ignoreFocusOut: true
  });
  return sel?.label || null;
}

/** Open diff editors for conflicting files (if any). */
async function openDiffs(diffs) {
  for (const d of diffs) {
    const title = d.label || 'Diff';
    try {
      await vscode.commands.executeCommand('vscode.diff', d.left, d.right, title, { preview: true });
    } catch (e) {
      console.warn('[promote] diff open failed:', e?.message || String(e));
    }
  }
}
function shouldExcludePromotionRelativePath(relPath) {
  const normalized = String(relPath || '')
    .replace(/\\/g, '/')
    .replace(/^\/+/, '');

  if (!normalized) return false;

  return (
    normalized === 'docs' ||
    normalized.startsWith('docs/') ||
    normalized === 'ci' ||
    normalized.startsWith('ci/')
  );
}
/**
 * Promote KIT sources into the workspace with conflict-safe strategies.
 * - Writes a JSON promotion manifest under runs/kit/<REQ>/promotion_manifest_<ts>.json
 * - Returns { manifestUri, actions, diffs, filesToCommit }
 */
async function promoteReqSources(projectRootUri, reqId, strategy = 'folder', out) {
  const log = mkLog(out);

  if (!projectRootUri) {
    vscode.window.showErrorMessage('[promote] Workspace root not provided.');
    return null;
  }

  const srcDir = vscode.Uri.joinPath(projectRootUri, 'runs', 'kit', reqId);
  try {
    await vscode.workspace.fs.stat(srcDir);
  } catch {
    vscode.window.showWarningMessage(`[promote] No KIT src to promote for ${reqId}`);
    return null;
  }

  // Resolve destination root
  const ts = new Date().toISOString().replace(/[:.]/g, '-');
  let destRoot = vscode.Uri.joinPath(projectRootUri, '.');

  if (strategy === 'folder') {
    destRoot = vscode.Uri.joinPath(projectRootUri, 'promoted', `${reqId}_${ts}`);
    await vscode.workspace.fs.createDirectory(destRoot);
  }

  // we use *diffs* (not diff) and propagate it under the same name
  const { actions, diffs, filesToCommit } = await copyTreeWithConflicts(
    srcDir,
    destRoot,
    { strategy, reqId, ts, log }
  );
  // --- PHYSICAL FILE SYSTEM CLEANUP ---
  // Define an inner recursive function to delete __pycache__ and .pyc
  const cleanDirRecursively = async (uri) => {
    const entries = await vscode.workspace.fs.readDirectory(uri);
    
    for (const [name, type] of entries) {
      const childUri = vscode.Uri.joinPath(uri, name);
      
      if (type === vscode.FileType.Directory) {
        if (name === '__pycache__') {
          // Delete the whole pycache folder
          await vscode.workspace.fs.delete(childUri, { recursive: true, useTrash: false });
        } else {
          // Continue searching in subfolders
          await cleanDirRecursively(childUri);
        }
      } else if (type === vscode.FileType.File) {
        if (name.endsWith('.pyc')) {
          await vscode.workspace.fs.delete(childUri, { useTrash: false });
        }
        if (name.startsWith('.DS_Store')) {
          await vscode.workspace.fs.delete(childUri, { useTrash: false });
        }
      }
    }
  };
  // --- EXCLUDE the ci/ folder and its files (LTC.json, HOWTO.md) from the result ---
  // --- NEW: Remove __pycache__ and .pyc files from the destination ---
  // NOTE: This only cleans the destination, if they were copied
  
  // Remove all __pycache__ folders you may find
  // (Could be complex if there are many; this is a simplified example)
  // If the copy strategy has a specific action for directories, you could iterate over actions.
  
  // For simplicity, we focus on excluding from filesToCommit and manifest

  // ------------------------------------------------------------------------
  const ciDir = vscode.Uri.joinPath(destRoot, 'ci');
  try {
    await vscode.workspace.fs.delete(ciDir, { recursive: true, useTrash: false });
  } catch {
    // ignore if it does not exist
  }
  await cleanDirRecursively(destRoot);
  const filteredFilesToCommit = (filesToCommit || []).filter((uri) => {
    const p = (uri.fsPath ?? uri.path ?? '').toLowerCase();
    
    // Existing exclusion for the 'ci' folder
    const isCI = p.includes('/ci/') || p.includes('\\ci\\');
    
    // NEW exclusions for Python
    const isPyc = p.endsWith('.pyc');
    const isPycache = p.includes('/__pycache__/') || p.includes('\\__pycache__\\');
    
    return !isCI && !isPyc && !isPycache;
  });

  // Build/write manifest
  const manifest = {
    req_id: reqId,
    strategy,
    timestamp: ts,
    src_root: srcDir.fsPath ?? srcDir.path,
    dest_root: destRoot.fsPath ?? destRoot.path,
    total_actions: actions.length,
    actions
  };

  const manifestDir = vscode.Uri.joinPath(projectRootUri, 'runs', 'kit', reqId);
  try {
    await vscode.workspace.fs.createDirectory(manifestDir);
  } catch {}

  const manifestUri = vscode.Uri.joinPath(
    manifestDir,
    `promotion_manifest_${ts}.json`
  );
  await vscode.workspace.fs.writeFile(
    manifestUri,
    Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
  );
  const uniqFilesToCommit = [...new Set(
  (filteredFilesToCommit || [])
    .map(p => String(p || '').trim())
    .filter(Boolean)
  )];

  return { manifestUri, actions, diffs, filesToCommit: uniqFilesToCommit };
}


/**
 * End-to-end flow with UI:
 * - Ask REQ id (if not provided)
 * - Ask promotion strategy
 * - Show progress & run copy
 * - Show result notification
 * - Offer to open manifest and diffs
 */
async function runPromotionFlow(projectRootUri, reqId, out) {
  const log = mkLog(out);
  const filesToCommit = [];

  try {
    // Step 1: REQ id
    let target = (reqId || '').trim();
    if (!target) {
      target = await vscode.window.showInputBox({
        title: 'REQ to promote',
        placeHolder: 'e.g. REQ-009',
        validateInput: (v) => (!v?.trim() ? 'Required' : undefined)
      });
      if (!target) return;
    }

    // Step 2: Strategy
    const strategy = await pickPromotionStrategy();
    if (!strategy) return;

    // Step 3: Progress UI
    const result = await vscode.window.withProgress({
      location: vscode.ProgressLocation.Notification,
      title: `Promoting ${target} (${strategy})`,
      cancellable: false
    }, async (progress) => {
      progress.report({ message: 'Scanning and copying files...' });
      return await promoteReqSources(projectRootUri, target, strategy, out);
    });

    if (!result) return;

    const { manifestUri, actions, diffs, filesToCommit: _filesToCommit } = result;

    if (_filesToCommit && _filesToCommit.length) {
      filesToCommit.push(..._filesToCommit);
      log(`[runPromotionFlow] filesToCommit=${filesToCommit.length}`);
    }

    // Step 4: Notify & post-actions
    const choice = await vscode.window.showInformationMessage(
      `[promote] ${target}: ${actions.length} action(s) — strategy=${strategy}`,
      'Open manifest',
      diffs?.length ? `Open ${diffs.length} diffs` : undefined
    );

    if (choice === 'Open manifest') {
      await vscode.window.showTextDocument(manifestUri);
    } else if (choice && choice.startsWith('Open') && diffs?.length) {
      await openDiffs(diffs);
    }
  } catch (e) {
    log('[runPromotionFlow] ERROR:', e?.message || String(e));
    vscode.window.showErrorMessage(`[promote] ${e?.message || e}`);
  }

  return filesToCommit;
}


// --- Helpers: Technology Constraints extraction/saving ---
function extractTechConstraintsYaml(ideaText) {
  if (!ideaText) return null;
  // 1) look for fenced ```yaml ... ``` blocks containing "tech_constraints:"
  const fenced = [...ideaText.matchAll(/```yaml([\s\S]*?)```/gi)];
  for (const m of fenced) {
    const body = (m[1] || "").trim();
    if (/^\s*tech_constraints\s*:/m.test(body)) {
      return body;
    }
  }

  // 2) fallback: if there is no fence, try taking from the "tech_constraints:" line onwards
  const idx = ideaText.search(/^\s*tech_constraints\s*:/m);
  if (idx >= 0) {
    // take up to the next "## " heading or end of file or up to a following ``` block
    const tail = ideaText.slice(idx);
    const stopFence = tail.search(/```/);
    const stopHeader = tail.search(/^\s*##\s+/m);

    let end = tail.length;
    if (stopFence >= 0) end = Math.min(end, stopFence);
    if (stopHeader >= 0) end = Math.min(end, stopHeader);

    return tail.slice(0, end).trim();
  }

  return null;
}

/** True when the text holds a technology decision: a YAML document rooted at `tech_constraints:`. */
function techConstraintsDecided(text) {
  return /^tech_constraints\s*:/m.test(String(text || ''));
}

async function saveTechConstraintsYaml(docRootUri, yamlText) {
  if (!yamlText) return null;
  const uri = vscode.Uri.joinPath(docRootUri, 'TECH_CONSTRAINTS.yaml');
  const enc = new TextEncoder();
  await vscode.workspace.fs.writeFile(uri, enc.encode(yamlText.trim() + '\n'));
  return uri;
}
/** Read a text file from the VS Code workspace as UTF-8 (best-effort). */
async function readTextUtf8(uri) {
  try {
    const data = await vscode.workspace.fs.readFile(uri);
    // Fatal=false: tolerate mixed encodings / dirty bytes
    return new TextDecoder('utf-8', { fatal: false }).decode(data);
  } catch (err) {
    console.error('[harper] readTextUtf8 error:', err);
    return null;
  }
}

/**
 * Remove the "tech_constraints" YAML block from the initial idea text.
 * Return the modified text without the block.
 */
function removeTechConstraintsYaml(ideaText) {
  if (!ideaText) return ""; // Return an empty string if there is no input

  let modifiedText = ideaText;

  // 1) Look for fenced ```yaml ... ``` blocks containing "tech_constraints:"
  const fencedMatches = [...ideaText.matchAll(/(```yaml[\s\S]*?```)/gi)];
  for (const m of fencedMatches) {
    const fullMatch = m[0]; // The whole ```yaml ... ``` block
    const body = (m[1] || "").trim(); // The content inside the fence
    if (/^\s*tech_constraints\s*:/m.test(body)) {
      // Found the block to remove.
      // Replace the whole ```yaml ... ``` block with an empty string.
      // Use a regex matching only the first occurrence for safety, 
      // but since extractTechConstraintsYaml stops at the first match, we should be consistent.
      modifiedText = modifiedText.replace(fullMatch, "").trim();
      modifiedText = modifiedText.replace(/^##\s+Technology Constraints\s*/m, "").trim();
      console.log("removeTechConstraintsYaml done");

      return modifiedText; // Exit immediately like extractTechConstraintsYaml does
    }
  }

  // 2) Fallback: if there is no fence, try taking from the "tech_constraints:" line onwards
  const searchMatch = ideaText.match(/^(\s*tech_constraints\s*:[\s\S]*?)(?=\s*##\s+|\s*```|$)/m);
  
  if (searchMatch) {
    // searchMatch[1] contains the "tech_constraints:..." part up to the next "##" or "```" or end.
    const fullMatch = searchMatch[1];
    
    // Remove the found part. Use the original text for the replacement.
    // Using a `search` regex is not ideal for deletion because it does not always capture 
    // the surrounding whitespace cleanly, but the matchAll/match approach simplifies things.
    modifiedText = modifiedText.replace(fullMatch, "").trim();
    return modifiedText;
  }
  
  // If nothing was found, return the original text unchanged.
  return modifiedText;
}

// Usage example (hypothetical)
/*
const ideaTextWithYaml = "...\n## Idea\n...\n```yaml\ntech_constraints:\n - cpu: 4 cores\n```\n...\n";
const cleanedText = removeTechConstraintsYaml(ideaTextWithYaml);
console.log(cleanedText); // The text without the YAML block
*/

/** Try to load IDEA.md from the given project root. */
async function loadMd(projectRootUri, fileName) {
  try {
    const ideaUri = vscode.Uri.joinPath(projectRootUri, fileName);
    return await readTextUtf8(ideaUri);
  } catch (err) {
    console.warn('[harper] IDEA.md not found in project root:', err);
    return null;
  }
}

/**
 * If request.core lists relative paths, read them and attach a map filename->content.
 * Non-blocking errors (missing files) are logged and skipped.
 */
async function attachCoreBlobs(docUri, coreList) {
  const blobs = {};
  const rootUri = docUri || vscode.Uri.file(path.join('docs', 'harper'));
  const entries = await vscode.workspace.fs.readDirectory(rootUri);

  const wanted = (coreList || []).map((name) => {
    const parsed = path.parse(String(name || '').trim());
    return {
      original: String(name || '').trim(),
      stem: parsed.name,
      ext: (parsed.ext || '').toLowerCase(),
    };
  });

  for (const item of wanted) {
    const stemLower = item.stem.toLowerCase();
    const declaredExt = item.ext;

    // 1) Read the explicitly requested file only.
    const declaredEntry = entries.find(([name, type]) => {
      if (type !== vscode.FileType.File) return false;
      return name.toLowerCase() === `${stemLower}${declaredExt}`;
    });

    if (declaredEntry) {
      const fileName = declaredEntry[0];
      const fullUri = vscode.Uri.joinPath(rootUri, fileName);
      const content = await vscode.workspace.fs.readFile(fullUri);
      blobs[fileName] = Buffer.from(content).toString('utf8');
    }

    // 2) Prefix autodiscovery for sibling variants of the same stem,
    //    but never re-add the exact declared file under a fake alias.
    const prefixed = entries.filter(([name, type]) => {
      if (type !== vscode.FileType.File) return false;

      const nameLower = name.toLowerCase();
      const sameDeclaredFile = nameLower === `${stemLower}${declaredExt}`;
      if (sameDeclaredFile) return false;

      return (
        nameLower.startsWith(stemLower) &&
        (
          nameLower.endsWith(".md") ||
          nameLower.endsWith(".markdown") ||
          nameLower.endsWith(".txt") ||
          nameLower.endsWith(".1st") ||
          nameLower.endsWith(".yaml") ||
          nameLower.endsWith(".yml") ||
          nameLower.endsWith(".json")
        )
      );
    });

    for (const [name] of prefixed) {
      const fullUri = vscode.Uri.joinPath(rootUri, name);
      try {
        const content = await vscode.workspace.fs.readFile(fullUri);
        blobs[name] = Buffer.from(content).toString('utf8');
      } catch (err) {
        console.warn('attachCoreBlobs read error:', fullUri.fsPath, err);
      }
    }
  }

  return blobs;
}

const HARPER_COMPANION_ROOTS = ['bmad', 'ux'];
const HARPER_COMPANION_EXTENSIONS = new Set(['.md', '.markdown', '.txt', '.yaml', '.yml', '.json']);
const HARPER_COMPANION_PHASES = new Set(['spec', 'plan', 'kit', 'eval', 'finalize']);
const HARPER_COMPANION_MAX_FILES = 40;
const HARPER_COMPANION_MAX_BYTES_PER_FILE = 64 * 1024;
const CLIKE_CAPABILITY_MAX_FILES = 120;
const CLIKE_CAPABILITY_MAX_BYTES_PER_FILE = 96 * 1024;
const BMAD_VENDOR_SKILL_ROOT = '.clike/skills/vendor/bmad';
const BMAD_VENDOR_SKILL_MAX_FILES = 40;
const BMAD_VENDOR_SKILL_MAX_BYTES_PER_FILE = 96 * 1024;

function isIgnoredCompanionSegment(segment) {
  const name = String(segment || '').trim();
  return (
    !name ||
    name.startsWith('.') ||
    name === 'node_modules' ||
    name === '__pycache__' ||
    name === '.git'
  );
}

function looksBinaryBuffer(buffer) {
  if (!buffer || !buffer.length) return false;
  const sample = buffer.slice(0, Math.min(buffer.length, 1024));
  return sample.includes(0);
}

async function collectHarperCompanionCoreBlobs(docRootUri, phase) {
  if (!HARPER_COMPANION_PHASES.has(String(phase || '').toLowerCase())) {
    return {};
  }

  const blobs = {};
  let count = 0;

  async function walk(rootName, currentUri, relativeParts) {
    if (count >= HARPER_COMPANION_MAX_FILES) return;

    let entries = [];
    try {
      entries = await vscode.workspace.fs.readDirectory(currentUri);
    } catch {
      return;
    }

    entries.sort(([leftName], [rightName]) => String(leftName).localeCompare(String(rightName)));

    for (const [name, fileType] of entries) {
      if (count >= HARPER_COMPANION_MAX_FILES) return;
      if (isIgnoredCompanionSegment(name)) continue;

      const nextParts = [...relativeParts, name];
      const childUri = vscode.Uri.joinPath(currentUri, name);

      if (fileType === vscode.FileType.Directory) {
        await walk(rootName, childUri, nextParts);
        continue;
      }

      if (fileType !== vscode.FileType.File) continue;

      const ext = path.extname(name).toLowerCase();
      if (!HARPER_COMPANION_EXTENSIONS.has(ext)) continue;

      let stat = null;
      try {
        stat = await vscode.workspace.fs.stat(childUri);
      } catch {
        continue;
      }
      if (!stat || stat.size > HARPER_COMPANION_MAX_BYTES_PER_FILE) continue;

      let raw = null;
      try {
        raw = await vscode.workspace.fs.readFile(childUri);
      } catch {
        continue;
      }
      if (looksBinaryBuffer(Buffer.from(raw))) continue;

      const relPath = ['docs', 'harper', rootName, ...nextParts].join('/');
      const key = `companion::${relPath}`;
      blobs[key] = Buffer.from(raw).toString('utf8');
      count += 1;
    }
  }

  for (const rootName of HARPER_COMPANION_ROOTS) {
    const rootUri = vscode.Uri.joinPath(docRootUri, rootName);
    await walk(rootName, rootUri, []);
  }

  return blobs;
}

async function collectClikeCapabilityCoreBlobs(projectRootUri) {
  const blobs = {};
  let count = 0;

  async function readIfSmall(relativeParts) {
    if (count >= CLIKE_CAPABILITY_MAX_FILES) return;
    const relPath = relativeParts.join('/');
    const uri = vscode.Uri.joinPath(projectRootUri, ...relativeParts);

    let stat = null;
    try {
      stat = await vscode.workspace.fs.stat(uri);
    } catch {
      return;
    }
    if (!stat || stat.type !== vscode.FileType.File || stat.size > CLIKE_CAPABILITY_MAX_BYTES_PER_FILE) {
      return;
    }

    let raw = null;
    try {
      raw = await vscode.workspace.fs.readFile(uri);
    } catch {
      return;
    }
    const buffer = Buffer.from(raw);
    if (looksBinaryBuffer(buffer)) return;

    blobs[relPath] = buffer.toString('utf8');
    count += 1;
  }

  async function readImmediateCapabilityDirs(rootParts, fileNames) {
    if (count >= CLIKE_CAPABILITY_MAX_FILES) return;
    const rootUri = vscode.Uri.joinPath(projectRootUri, ...rootParts);
    let entries = [];
    try {
      entries = await vscode.workspace.fs.readDirectory(rootUri);
    } catch {
      return;
    }

    entries.sort(([left], [right]) => String(left).localeCompare(String(right)));
    for (const [name, fileType] of entries) {
      if (count >= CLIKE_CAPABILITY_MAX_FILES) break;
      if (fileType !== vscode.FileType.Directory) continue;
      if (isIgnoredCompanionSegment(name)) continue;
      if (rootParts.join('/') === '.clike/skills' && name === 'vendor') continue;

      for (const fileName of fileNames) {
        await readIfSmall([...rootParts, name, fileName]);
      }
    }
  }

  await readIfSmall(['.clike', 'capabilities.yaml']);
  // the journeys' test idioms too: the KIT quality block gives the cloud the lane's section the agents read
  await readImmediateCapabilityDirs(['.clike', 'skills'], ['SKILL.md', 'references/test-idioms.md']);
  // vendored third-party skills (vendor/<vendor>/<skill>, pinned in VENDORED.json): indexed and
  // selectable like the CLike skills, so the cloud prompt gets what the agents get (BMAD has its loader)
  try {
    const vendors = await vscode.workspace.fs.readDirectory(vscode.Uri.joinPath(projectRootUri, '.clike', 'skills', 'vendor'));
    for (const [vendor, type] of vendors.sort(([a], [b]) => String(a).localeCompare(String(b)))) {
      if (type === vscode.FileType.Directory && vendor !== 'bmad') {
        await readIfSmall(['.clike', 'skills', 'vendor', vendor, 'CLIKE_OVERLAY.md']);
        await readImmediateCapabilityDirs(['.clike', 'skills', 'vendor', vendor], ['SKILL.md']);
      }
    }
  } catch { /* no vendored skills */ }
  await readImmediateCapabilityDirs(['.clike', 'packs'], ['PACK.md', 'README.md']);
  await readImmediateCapabilityDirs(['.clike', 'design-profiles'], ['DESIGN.md']);

  return blobs;
}

function payloadRequestsBmadMethodology(payload) {
  const methodology = String(payload?.methodology || payload?.methodology_context?.methodology || '')
    .trim()
    .toLowerCase();
  return methodology === 'bmad';
}

async function collectBmadVendorSkillCoreBlobs(projectRootUri, payload) {
  if (!payloadRequestsBmadMethodology(payload)) {
    return {};
  }

  const blobs = {};
  let count = 0;
  const rootUri = vscode.Uri.joinPath(projectRootUri, ...BMAD_VENDOR_SKILL_ROOT.split('/'));

  async function readIfSmall(uri, relPath) {
    if (count >= BMAD_VENDOR_SKILL_MAX_FILES) return;
    let stat = null;
    try {
      stat = await vscode.workspace.fs.stat(uri);
    } catch {
      return;
    }
    if (!stat || stat.size > BMAD_VENDOR_SKILL_MAX_BYTES_PER_FILE) return;
    let raw = null;
    try {
      raw = await vscode.workspace.fs.readFile(uri);
    } catch {
      return;
    }
    const buffer = Buffer.from(raw);
    if (looksBinaryBuffer(buffer)) return;
    blobs[relPath] = buffer.toString('utf8');
    count += 1;
  }

  await readIfSmall(
    vscode.Uri.joinPath(rootUri, 'manifest.json'),
    `${BMAD_VENDOR_SKILL_ROOT}/manifest.json`
  );

  let entries = [];
  try {
    entries = await vscode.workspace.fs.readDirectory(rootUri);
  } catch {
    return blobs;
  }

  entries.sort(([left], [right]) => String(left).localeCompare(String(right)));
  for (const [name, fileType] of entries) {
    if (count >= BMAD_VENDOR_SKILL_MAX_FILES) break;
    if (fileType !== vscode.FileType.Directory) continue;
    if (isIgnoredCompanionSegment(name)) continue;
    const skillUri = vscode.Uri.joinPath(rootUri, name, 'SKILL.md');
    await readIfSmall(
      skillUri,
      `${BMAD_VENDOR_SKILL_ROOT}/${name}/SKILL.md`
    );
  }

  return blobs;
}

// argv form, no shell (WP4.7).
function execSyncSafe(file, args, cwd) {
  try {
    return cp.execFileSync(file, args, { cwd, stdio: ['ignore', 'pipe', 'ignore'] })
      .toString('utf8')
      .trim() || null;
  } catch {
    return null;
  }
}

function normalizeRepoUrl(raw) {
  if (!raw) return null;
  // git@github.com:org/repo.git -> https://github.com/org/repo
  const ssh = raw.match(/^git@([^:]+):(.+?)(\.git)?$/);
  if (ssh) {
    const host = ssh[1];
    const repo = ssh[2].replace(/\.git$/, '');
    return `https://${host}/${repo}`;
  }
  // https urls: drop .git
  if (/^https?:\/\//i.test(raw)) return raw.replace(/\.git$/, '');
  // file:// or others -> return as-is
  return raw;
}


async function detectRepositoryContext(projectRootUri) {
  const workspaceFolder = projectRootUri?.fsPath || null;
  const fallback = {
    git_detected: false,
    repo_root: workspaceFolder,
    branch: null,
    workspace_folder: workspaceFolder,
    repo_url: null,
  };

  if (!projectRootUri?.fsPath) {
    return fallback;
  }

  // 1) Prefer VS Code Git API because it already knows the active repositories.
  try {
    const gitExt = vscode.extensions.getExtension('vscode.git');
    if (gitExt) {
      const git = gitExt.isActive ? gitExt.exports : await gitExt.activate();
      const api = git.getAPI(1);
      const repo = api.repositories.find(r =>
        projectRootUri.fsPath === r.rootUri.fsPath ||
        projectRootUri.fsPath.startsWith(r.rootUri.fsPath)
      );

      if (repo?.rootUri?.fsPath) {
        const remote =
          repo?.state?.remotes?.[0]?.fetchUrl ||
          repo?.state?.remotes?.[0]?.pushUrl ||
          null;

        const branch =
          repo?.state?.HEAD?.name ||
          execSyncSafe('git', ['rev-parse', '--abbrev-ref', 'HEAD'], repo.rootUri.fsPath) ||
          null;

        return {
          git_detected: true,
          repo_root: repo.rootUri.fsPath,
          branch,
          workspace_folder: workspaceFolder,
          repo_url: normalizeRepoUrl(remote),
        };
      }
    }
  } catch (e) {
    log('[CLike] detectRepositoryContext Git API failed:', e?.message || String(e));
  }

  // 2) Fallback to git CLI from the current workspace folder.
  try {
    const repoRoot = execSyncSafe('git', ['rev-parse', '--show-toplevel'], projectRootUri.fsPath);
    if (!repoRoot) {
      return fallback;
    }

    const branch = execSyncSafe('git', ['rev-parse', '--abbrev-ref', 'HEAD'], repoRoot) || null;
    const rawRemote = execSyncSafe('git', ['config', '--get', 'remote.origin.url'], repoRoot);
    const repoUrl = normalizeRepoUrl(rawRemote);

    return {
      git_detected: true,
      repo_root: repoRoot,
      branch,
      workspace_folder: workspaceFolder,
      repo_url: repoUrl,
    };
  } catch (e) {
    log('[CLike] detectRepositoryContext CLI fallback failed:', e?.message || String(e));
    return fallback;
  }
}
// --- PLAN.md helpers: update only the "### REQ-IDs Table" section (markdown table) ---

/**
 * Extract the text subsection between a specific H3 heading and the next H3 (or EOF).
 */


/**
 * Parse a "pipe" markdown table (header aligned with ---) and return an array of objects.
 * Requires at least a "REQ-ID" column (case-insensitive). Extra columns are accepted.
 */


/**
 * Given a table section text and a map { REQ-ID -> status }, return the updated section.
 * If the table does not exist, create a minimal one.
 */


/**
 * Check whether a given REQ-ID exists in docs/harper/plan.json.
 *
 * - reqId: string like "REQ-001"
 * - workspaceRoot: vscode.WorkspaceFolder or undefined
 *
 * Returns:
 *   - true  if the REQ-ID exists in plan.json
 *   - false if not found or plan.json missing/invalid
 *
 * Shows a VS Code error message if the REQ is missing.
 */
async function ensureReqIdInPlan(reqId, plan) {
  const trimmed = (reqId || '').trim();
 
  out.appendLine(`ensureReqIdInPlan(${trimmed})`);
  if (!trimmed) {
    vscode.window.showErrorMessage('Missing REQ-ID for this command.');
    return false;
  }

  if (!plan || !Array.isArray(plan.reqs)) {
    vscode.window.showErrorMessage(
      `Unable to read "${PLAN_JSON_REL_PATH}". Make sure PLAN has been run and plan.json is present.`
    );
    return false;
  }
  
  const upper = trimmed.toUpperCase();
  const exists = plan.reqs.some((r) => {
    const rid = (r && r.id) ? String(r.id).trim().toUpperCase() : '';
    return rid === upper;
  });

  if (!exists) {

    vscode.window.showErrorMessage(
      `REQ-ID "${trimmed}" not found.`
    );
    return false;
  }


  return true;
}

async function runKitCommand(plan, cmdArgs) {
  out.appendLine(`[runKitCommand] raw cmdArgs=${JSON.stringify(cmdArgs)}`);

  let targetReqId = null;

  if (Array.isArray(cmdArgs) && cmdArgs.length > 0) {
    targetReqId = String(cmdArgs[0] || '').trim().toUpperCase() || null;
  } else if (typeof cmdArgs === 'string') {
    targetReqId = cmdArgs.trim().toUpperCase() || null;
  } else {
    targetReqId = null;
  }

  out.appendLine(`[runKitCommand] normalized targetReqId=${targetReqId}`);

  if (!targetReqId) {
    targetReqId = findNextOpenReq(plan);
    if (!targetReqId) {
      vscode.window.showWarningMessage('No open REQ found in plan.json.');
      return;
    }
    out.appendLine(`[runKitCommand] fallback next open req=${targetReqId}`);
  } else {
    out.appendLine(`[runKitCommand] explicit targetReqId=${targetReqId}`);
    const result = await ensureReqIdInPlan(targetReqId, plan);
    if (!result) return;
  }

  out.appendLine(`[runKitCommand] targetReqId validated=${targetReqId}`);

  const candidate = (plan.reqs || []).find(r => r.id === targetReqId);
  const deps = Array.isArray(candidate?.dependsOn) ? candidate.dependsOn : [];
  const byId = Object.fromEntries((plan.reqs || []).map(r => [r.id, r]));
  const depsOk = deps.every(d => byId[d] && byId[d].status === 'done');

  if (!depsOk) {
    const pick = await vscode.window.showWarningMessage(
      `Dependencies for ${targetReqId} are not all 'done'. Proceed anyway?`,
      { modal: true }, 'Proceed', 'Cancel'
    );
    if (pick !== 'Proceed') return;
  }

  return targetReqId;
}


async function runEvalGateCommand( plan, cmdArgs) {
  out.appendLine(`[runEvalGateCommand] ${cmdArgs}`);
  // cmdArgs: string after "/kit", e.g. "", "REQ-001"
  let targetReqId = (cmdArgs || '').trim() || null;
  if (!targetReqId) {
    targetReqId = findNextReq(plan, "in_progress");
    if (!targetReqId) {
      vscode.window.showWarningMessage('No pending REQ found in plan.json with status in_progress');
      return;
    }
  } else {
    const result = await ensureReqIdInPlan(targetReqId, plan); 
    if (!result) return;
  }
  // (optional) warn if deps are not done
  const candidate = (plan.reqs || []).find(r => r.id === targetReqId);
  const deps = Array.isArray(candidate?.dependsOn) ? candidate.dependsOn : [];
  const byId = Object.fromEntries((plan.reqs||[]).map(r=>[r.id,r]));
  const depsOk = deps.every(d => byId[d] && byId[d].status === 'done');
  if (!depsOk) {
    const pick = await vscode.window.showWarningMessage(
      `Dependencies for ${targetReqId} are not all 'done'. Proceed anyway?`,
      { modal: true }, 'Proceed', 'Cancel'
    );
    if (pick !== 'Proceed') return;
  }
  return targetReqId;
}


/**
 * Update REQ state (done) and sync plan.json + PLAN.md.
 * - If `plan` is not passed or invalid, re-read the current version from disk.
 * - `targetReqId` is the REQ closed by the current /kit.
 * - `out` is an OutputChannel (optional), otherwise console.log is used.
 */
async function saveKitCommand(projectRootUri, plan, targetReqId, out) {
  const log = (msg) => {
    if (out && typeof out.appendLine === 'function') out.appendLine(msg);
    else console.log(msg);
  };

  log(`[saveKitCommand] target=${targetReqId}`);

  // 1) The plan as it is now on disk: the copy read when the run started is stale after a long
  // KIT (B2B REQ-037: a supersedes entry added during the repair was overwritten at its end)
  let effectivePlan = (await freshPlan(projectRootUri)) || plan;
  if (!effectivePlan || !Array.isArray(effectivePlan.reqs)) {
    effectivePlan = await readPlanJson(projectRootUri);
    if (!effectivePlan || !Array.isArray(effectivePlan.reqs)) {
      vscode.window.showErrorMessage(`[saveKitCommand] plan.json not found or invalid; aborting update. for ${targetReqId}.`);
      log('[saveKitCommand] plan.json not found or invalid; aborting update.');
      //return;
    }
  }

  // 2) Update REQ state → done
  const ok = setReqStatus(effectivePlan, targetReqId, 'in_progress');
  if (!ok) {
    log(`[saveKitCommand] REQ ${targetReqId} not found in plan.json; no update performed.`);
    // Keep writing the current plan anyway, but without changing snapshot/table
  }
  //updatePlanSnapshot(effectivePlan);

  // 3) Write plan.json
  await writePlanJson(projectRootUri, effectivePlan);
  log(`[plan.json updated] ${targetReqId}`);

  // 4) Aggiorna PLAN.md in place (Snapshot + Tabella)
  await updatePlanMdInPlace(projectRootUri, effectivePlan);
  log(`[PLAN.md updated] ${targetReqId}`);

  // 5) Notify
  try {
    vscode.window.showInformationMessage(`KIT completed for ${targetReqId}.`);
  } catch {
    // no-op headless
  }
}


/**
 * /eval → does not change state (but you could mark 'in_progress' if it is not)
 */
async function saveEvalCommand(projectRootUri, plan, targetReqId, report, out) {
  const log = (m) => (out?.appendLine ? out.appendLine(m) : console.log(m));
  log(`[saveEvalCommand] target=${targetReqId}`);
  // the plan on disk now, not the copy read when the run started (it may have changed meanwhile)
  let effectivePlan = (await freshPlan(projectRootUri)) || plan;
  if (!effectivePlan || !Array.isArray(effectivePlan.reqs)) return;
  

  const report_file = await persistReports(projectRootUri, "eval", report, out, targetReqId)
  log(`[saveEvalCommand] persistReports done`);
  // optional: if not yet in_progress → set it
  const req = effectivePlan.reqs.find(r => (r.id || '').toUpperCase() === targetReqId.toUpperCase());
  if (req && (req.status || '').toLowerCase() === 'open') {
    setReqStatus(effectivePlan, targetReqId, 'in_progress');
    await writePlanJson(projectRootUri, effectivePlan);
    await updatePlanMdInPlace(projectRootUri, effectivePlan);
    log(`[PLAN synced to in_progress] ${targetReqId}`);
  }
  return report_file
}
// In utility.js (or wherever persistReports is defined)
async function persistReports(projectRootUri, phase, rep, out, fallbackReqId = '') {
  const vscode = require('vscode');

  // Logger that accepts N arguments and serializes objects
  const log = (...args) => {
    const line = args.map(a => (typeof a === 'string' ? a : (() => { try { return JSON.stringify(a, null, 2); } catch { return String(a); } })())).join(' ');
    if (out?.appendLine) out.appendLine(line); else console.log(line);
  };

  // Normalize root into a Uri
  const rootUri = (projectRootUri && projectRootUri.scheme)
    ? projectRootUri
    : vscode.Uri.file(String(projectRootUri || '.'));

  // Sanity
  if (!rep) {
    log('[persistReports] ERROR: rep is missing');
    vscode.window.showErrorMessage('[persistReports] rep is missing');
    return;
  }
  // Normalize naming from the possible aliases
  const req_id = String(
    rep.req_id || rep.reqId || rep.request_id || fallbackReqId || 'REQ-UNKNOWN'
  ).trim().toUpperCase();
  const profile = rep.profile || rep.profile_path || null;
  const mode = rep.mode || 'auto';
  const passed = rep.passed ;//Number.isInteger(rep.passed) ? rep.passed : 0;
  const failed = rep.failed ;//Number.isInteger(rep.failed) ? rep.failed : 0;
  const cases = Array.isArray(rep.cases) ? rep.cases : [];

  // runs/<phase>/<req_id>
  const outDirUri = vscode.Uri.joinPath(rootUri, 'runs', phase, req_id);
  //log('[persistReports] outDirUri=', outDirUri);

  try { 
    await vscode.workspace.fs.createDirectory(outDirUri);
  } 
  catch (e) {
    //log('[persistReports] createDirectory warning:', e?.message || String(e));
  }

  const ts = Date.now(); // ms for uniqueness
  const fileBase = `report_${req_id}_${ts}`;

  // Build the "persisted" JSON (consistent with the orchestrator's snake_case)
    const persisted = {
      profile,
      req_id,
      mode,
      status: rep.status || rep.gate || undefined,
      gate: rep.gate || undefined,
      reason_code: rep.reason_code || undefined,
      tools: rep.tools && Object.keys(rep.tools).length ? rep.tools : undefined,
      missing_tools: Array.isArray(rep.missing_tools) && rep.missing_tools.length ? rep.missing_tools : undefined,
      // where the eval spent its time (setup, own checks, regression per promoted REQ)
      timings: rep.timings && typeof rep.timings === 'object' ? rep.timings : undefined,
      passed,
      failed,
      passed_count: rep.passed_count,
      blocked_count: rep.blocked_count,
      warning_count: rep.warning_count,
      bmad_advisory: rep.bmad_advisory || undefined,
      advisory: rep.advisory || undefined,
      summary: rep.summary || undefined,
      inputs_fingerprint: (() => { try { return inputsFingerprint(rootUri.fsPath, req_id); } catch { return undefined; } })(),
      cases: cases.map(c => ({
      name: c.name,
      passed: !!c.passed,
      code: typeof c.code === 'number' ? c.code : (typeof c.rc === 'number' ? c.rc : undefined),
      cmd: c.cmd || c.run || undefined,
      cwd: c.cwd || undefined,
      expect: typeof c.expect === 'number' ? c.expect : undefined,
      blocked: !!c.blocked,
      blocking: c.blocking !== false,
      stdout: c.stdout || undefined,
      stderr: c.stderr || undefined,
      // the error blocks of the whole output (stdout/stderr above keep only their tail): what a
      // later /kit --repair, the intermittent-failure diagnosis and the autopilot read
      excerpt: c.excerpt || undefined,
      fingerprint: c.fingerprint || undefined,
      duration_s: typeof c.duration_s === 'number' ? c.duration_s : undefined,
    }))
  };

  // Output file paths (URIs, not strings)
  const jsonUri  = vscode.Uri.joinPath(outDirUri, `${fileBase}.json`);

  // Write JSON
  try {
    const buf = Buffer.from(`${JSON.stringify(persisted, null, 2)}\n`, 'utf8');
    await vscode.workspace.fs.writeFile(jsonUri, buf);
    log('[persistReports] wrote JSON ->', jsonUri.fsPath || jsonUri.path);
  } catch (e) {
    log('[persistReports] ERROR writing JSON:', e?.message || String(e));
    vscode.window.showErrorMessage(`[persistReports] cannot write JSON: ${e?.message || e}`);
  }
  return jsonUri
}

/**
 * /gate → move REQ to done and sync artifacts
 */
async function saveGateCommand(projectRootUri, plan, targetReqId, report, out, options = {}) {
  const log = (m) => (out?.appendLine ? out.appendLine(m) : console.log(m));
  log(`[saveGateCommand] target=${targetReqId}`);

  // the plan on disk now, not the copy read when the run started (it may have changed meanwhile)
  let effectivePlan = (await freshPlan(projectRootUri)) || plan;
  if (!effectivePlan || !Array.isArray(effectivePlan.reqs)) return;

  const gateVerdict = String(report?.gate || '').trim().toLowerCase();
  const gateStatus = String(report?.status || '').trim().toUpperCase();
  // OVERRIDE = audited developer override from the orchestrator (WP6): promotable, but tracked as such.
  const isOverride = gateVerdict === 'pass' && gateStatus === 'OVERRIDE' && !!report?.override?.audit_id;
  // PASS_WITH_WARNINGS with gate=PASS: the warnings were accepted by the gate policy
  // (clike.gate.strictWarnings off), so the REQ is promotable like a clean PASS.
  const isPass = (gateVerdict === 'pass' && ['PASS', 'PASS_WITH_WARNINGS'].includes(gateStatus)) || isOverride;

  // clike.gate.autoPromote: "merge" (default) promotes without prompts by a 3-way merge and
  // writes a report; "ask" keeps the interactive strategy choice; "off" never promotes.
  const promoteMode = String(options.promote || vscode.workspace.getConfiguration('clike').get('gate.autoPromote', 'merge'));
  let autoMerge = null;
  if (isPass && promoteMode === 'merge') {
    try {
      // the gate ran this candidate with the regression of the promoted REQs (not an override): a
      // spot where it only rewrote src/ lines can be kept without a human (promote-merge.js)
      const tested = !isOverride && (Array.isArray(report?.cases) ? report.cases : []).some((c) => String(c?.name || '').startsWith('regression::'));
      autoMerge = autoMergePromotion({ workspaceRoot: projectRootUri.fsPath, reqId: targetReqId, tested });
      log(`[saveGateCommand] auto-merge: ${autoMerge.summary}`);
    } catch (err) {
      autoMerge = { promoted: false, error: String(err?.message || err), written: [], reportFiles: [], summary: `${targetReqId} NOT promoted: auto-merge failed (${err?.message || err}).` };
      log(`[saveGateCommand] auto-merge failed: ${err?.stack || err}`);
    }
  }

  if (isPass && (!autoMerge || autoMerge.promoted)) {
    if (!setReqStatus(effectivePlan, targetReqId, 'done')) {
      log(`[saveGateCommand] REQ ${targetReqId} not found in plan.json`);
    }
  } else if (isPass) {
    setReqStatus(effectivePlan, targetReqId, 'in_progress');
    log(`[saveGateCommand] auto-merge left conflicts for ${targetReqId}; status kept as in_progress`);
  } else {
    setReqStatus(effectivePlan, targetReqId, 'in_progress');
    log(`[saveGateCommand] gate not passed for ${targetReqId}; status kept as in_progress`);
  }

  await writePlanJson(projectRootUri, effectivePlan);
  await updatePlanMdInPlace(projectRootUri, effectivePlan);

  const planJsonUri = vscode.Uri.joinPath(projectRootUri, 'docs', 'harper', 'plan.json');
  const planMdUri = vscode.Uri.joinPath(projectRootUri, 'docs', 'harper', 'PLAN.md');

  const report_file = await persistReports(projectRootUri, "gate", report, out, targetReqId);

  let filesToCommit = [
    planJsonUri.fsPath,
    planMdUri.fsPath,
  ];

  if (isPass && autoMerge) {
    filesToCommit.push(...autoMerge.written, ...autoMerge.reportFiles);
    if (autoMerge.reportPath) {
      const reportUri = vscode.Uri.file(autoMerge.reportPath);
      vscode.commands.executeCommand('markdown.showPreview', reportUri).then(undefined, () =>
        vscode.window.showTextDocument(reportUri, { preview: true }));
    }
    const notify = autoMerge.promoted ? vscode.window.showInformationMessage : vscode.window.showWarningMessage;
    notify(`CLike: ${autoMerge.summary}`);
  } else if (isPass && promoteMode === 'off') {
    log(`[saveGateCommand] Gate passed for ${targetReqId}; promotion off (clike.gate.autoPromote)`);
  } else if (isPass) {
    log(`[saveGateCommand] Gate passed for ${targetReqId}`);

    const choice = await vscode.window.showInformationMessage(
      isOverride
        ? `Gate OVERRIDDEN for ${targetReqId} (audit ${report.override.audit_id.slice(0, 8)}). Choose how to promote sources now.`
        : `Gate passed for ${targetReqId}. Choose how to promote sources now.`,
      'Promote',
      'Skip promote'
    );

    if (choice === 'Promote') {
      const strategy = await pickPromotionStrategy();
      if (strategy === 'auto-merge') {
        const tested = !isOverride && (Array.isArray(report?.cases) ? report.cases : []).some((c) => String(c?.name || '').startsWith('regression::'));
        const picked = autoMergePromotion({ workspaceRoot: projectRootUri.fsPath, reqId: targetReqId, tested });
        filesToCommit.push(...picked.written, ...picked.reportFiles);
        if (!picked.promoted) {
          setReqStatus(effectivePlan, targetReqId, 'in_progress');
          await writePlanJson(projectRootUri, effectivePlan);
          await updatePlanMdInPlace(projectRootUri, effectivePlan);
        }
        autoMerge = picked;
        const reportUri = vscode.Uri.file(picked.reportPath);
        vscode.commands.executeCommand('markdown.showPreview', reportUri).then(undefined, () =>
          vscode.window.showTextDocument(reportUri, { preview: true }));
        (picked.promoted ? vscode.window.showInformationMessage : vscode.window.showWarningMessage)(`CLike: ${picked.summary}`);
        log(`[saveGateCommand] promote strategy=auto-merge ${picked.summary}`);
      } else if (strategy) {
        const result = await promoteReqSources(projectRootUri, targetReqId, strategy, out);
        const promotedFiles = Array.isArray(result?.filesToCommit) ? result.filesToCommit : [];
        filesToCommit.push(...promotedFiles);
        log(`[saveGateCommand] promote strategy=${strategy} files=${promotedFiles.length}`);
      } else {
        log('[saveGateCommand] promotion strategy selection cancelled');
      }
    } else {
      log('[saveGateCommand] promote skipped by user');
    }

    if (!autoMerge || autoMerge.promoted) {
      try {
        vscode.window.showInformationMessage(`REQ ${targetReqId} marked as done.`);
      } catch {}
    }
  } else {
    try {
      vscode.window.showWarningMessage(`Gate failed for ${targetReqId}. REQ not promoted.`);
    } catch {}
  }

  filesToCommit = [...new Set(
    filesToCommit
      .map(p => String(p || '').trim())
      .filter(Boolean)
  )];

  return {
    report_file,
    filesToCommit,
    planFiles: [planJsonUri.fsPath, planMdUri.fsPath],
    promotion: autoMerge ? { promoted: autoMerge.promoted, summary: autoMerge.summary, report: autoMerge.reportPath || null } : null,
  };
}


/**
 * Find the latest REQ (by mtime) under runs/kit, pattern "REQ-*".
 * Return e.g. "REQ-001" or null if none.
 */
function resolveLatestReq(rootDir) {
  try {
    const base = path.join(rootDir, 'runs', 'kit');
    const entries = fs.readdirSync(base)
      .filter(n => /^REQ-/i.test(n))
      .map(n => ({ n, m: fs.statSync(path.join(base, n)).mtimeMs }))
      .sort((a, b) => b.m - a.m);
    return entries.length ? entries[0].n : null;
  } catch {
    return null;
  }
}

// projectRootUri: URI of the "active" project (the one created with /init name)
async function buildHarperBody(phase, payload, projectRootUri, out) {
  const _docRoot =  vscode.Uri.joinPath(projectRootUri, 'docs', 'harper');
  // 1) Attachments/core files
  var idea_md = (phase === 'spec') ? await loadMd(_docRoot, 'IDEA.md') : null;
  try {
    // 2: extract and save TECH_CONSTRAINTS.yaml from IDEA.md (overwrites) — not for a companion-only
    // role (spec/ux writes only UX documents) and not once the project has releases: from then on
    // /idea --extend owns TECH_CONSTRAINTS (additive), and the IDEA block would drop the release parts.
    if (phase === 'spec' && idea_md) {
      const companionOnly = String(payload.methodology || '').toLowerCase() === 'bmad' && String(payload.agent || '').toLowerCase() === 'ux';
      const released = (() => {
        try {
          const plan = JSON.parse(require('fs').readFileSync(path.join(_docRoot.fsPath, 'plan.json'), 'utf8'));
          return (plan.reqs || plan.req || []).some((r) => r && r.release);
        } catch { return false; }
      })();
      const yaml = (companionOnly || released) ? null : extractTechConstraintsYaml(idea_md || '');
      if (companionOnly || released) log(`[CLike] /spec keeps TECH_CONSTRAINTS.yaml (${companionOnly ? 'companion-only role' : 'project with releases: /idea --extend owns it'})`);
      if (yaml) {
        await saveTechConstraintsYaml(_docRoot, yaml);
        // make sure it is among the core docs (no duplicates)
        const core = Array.isArray(payload["core"]) ? payload["core"] : [];
        if (!core.some(n => n.toLowerCase() === 'tech_constraints.yaml')) {
          core.push('TECH_CONSTRAINTS.yaml');
        }
        payload["core"] = core;
      }
      idea_md = removeTechConstraintsYaml(idea_md);
    } 
   // 3) Always attach repository metadata so the orchestrator can become repo-aware.
    const repositoryContext = await detectRepositoryContext(projectRootUri);
    repositoryContext.local_snapshot_verified = true;
    repositoryContext.github_verified = false;
    // the areas of a project (a monorepo of services, .clike/project.json): same for cloud and agents
    try {
      const meta = JSON.parse(require('fs').readFileSync(require('path').join(projectRootUri.fsPath, '.clike', 'project.json'), 'utf8'));
      const areas = require('./root-files-policy').projectAreas(meta);
      if (areas.length) repositoryContext.areas = areas;
    } catch { /* no project.json, or no areas */ }
    payload["repository_context"] = repositoryContext;
    
    // Keep backward compatibility with the existing repoUrl field.
    if (repositoryContext?.repo_url) {
      payload["repoUrl"] = repositoryContext.repo_url;
    }
  } catch (err) {
    log('[CLike] saveTechConstraintsYaml failed:', err);
  }
  // /spec with no technology decision: IDEA.md has no block rooted at `tech_constraints:` and
  // TECH_CONSTRAINTS.yaml is still the /init placeholder, so SPEC, PLAN and the KITs would have no
  // stack (lead-generation: the plan's lanes came out `not_applicable`). A companion-only role keeps it.
  const uxOnly = String(payload.methodology || '').toLowerCase() === 'bmad' && String(payload.agent || '').toLowerCase() === 'ux';
  if (phase === 'spec' && !uxOnly) {
    const tech = await loadMd(_docRoot, 'TECH_CONSTRAINTS.yaml').catch(() => null);
    if (!techConstraintsDecided(tech)) {
      throw new Error('/spec needs the Technology Constraints: docs/harper/IDEA.md has no YAML block rooted at ' +
        '`tech_constraints:` under "## Technology Constraints" and docs/harper/TECH_CONSTRAINTS.yaml is still the /init ' +
        'placeholder. Run /idea again (it writes the block), or add the block to IDEA.md, then run /spec.');
    }
  }
  // A companion-only /plan role (BMAD pm) derives its documents from the approved plan: the cloud
  // model sees only the prompt, so the plan goes with it.
  if (phase === 'plan' && String(payload.methodology || '').toLowerCase() === 'bmad' && String(payload.agent || '').toLowerCase() === 'pm') {
    const core = Array.isArray(payload["core"]) ? payload["core"] : [];
    for (const name of ['PLAN.md', 'plan.json']) {
      if (!core.some((n) => String(n).toLowerCase() === name.toLowerCase())) core.push(name);
    }
    payload["core"] = core;
  }
  //4) core blobs
  const core_blobs = await attachCoreBlobs(_docRoot, payload["core"] || []);
  Object.assign(core_blobs, await collectHarperCompanionCoreBlobs(_docRoot, phase));
  Object.assign(core_blobs, await collectClikeCapabilityCoreBlobs(projectRootUri));
  Object.assign(core_blobs, await collectBmadVendorSkillCoreBlobs(projectRootUri, payload));
  payload["idea_md"] = idea_md;
  payload["core_blobs"] = core_blobs;
  // REQ capacity profile (C1 cloud single call, C2 agent vertical slice, C3 epic feature by
  // feature): the plan sizes REQs on it, the KIT of an epic runs feature by feature. "auto" lets
  // the orchestrator choose from the executor of the run.
  try {
    const profile = String(vscode.workspace.getConfiguration('clike').get('plan.capacityProfile', 'C2') || 'C2').toUpperCase();
    if (['C1', 'C2', 'C3'].includes(profile)) payload["capacityProfile"] = profile;
  } catch { /* settings unavailable: orchestrator default */ }
  // Cloud models see only the prompt: the code the phase builds on goes with it, chosen
  // deterministically from the promotion reports (a local agent reads the workspace instead).
  try {
    const surface = require('./dependency-surface');
    const rootFs = projectRootUri.fsPath;
    if (phase === 'kit') {
      const target = String(((payload["kit"] || {}).targets || [])[0] || '').trim().toUpperCase();
      const text = target ? surface.buildDependencySurface(rootFs, target) : '';
      if (text) core_blobs['DEPENDENCY_SURFACE.md'] = text;
    } else if (phase === 'finalize') {
      const text = surface.buildSolutionSurface(rootFs);
      if (text) core_blobs['SOLUTION_SURFACE.md'] = text;
    }
  } catch (err) {
    log('[CLike] dependency surface failed:', err);
  }

  if (phase === 'kit') {
    const requestedKit = payload["kit"] || {};
    const requestedTargets = Array.isArray(requestedKit.targets) ? requestedKit.targets : [];
    const requestedPhases = Array.isArray(requestedKit.phases) ? requestedKit.phases : ['kit'];
    const targetReqId = String(requestedTargets[0] || '').trim().toUpperCase();

    const postKitPhases = ['integrity_eval', 'promotion_hardener', 'promotion_eval'];
    const needsCandidateArtifacts = requestedPhases.some(p =>
      postKitPhases.includes(String(p || '').trim().toLowerCase())
    );

    if (targetReqId && needsCandidateArtifacts) {
      const reqDocsRoot = vscode.Uri.joinPath(projectRootUri, 'runs', 'kit', targetReqId, 'docs');
      const candidateDocs = [
        'TARGET_CONTRACT.json',
        'FILE_REQUIREMENTS.json',
        'REQ_PROMOTION_MANIFEST.md',
        'REPO_ACCESS_MANIFEST.md',
        'REPO_STRUCTURE_EVIDENCE.md',
        'REPO_COMPOSITION_MANIFEST.md',
        'INTEGRITY_EVAL.json',
      ];

      for (const fileName of candidateDocs) {
        try {
          const raw = await vscode.workspace.fs.readFile(vscode.Uri.joinPath(reqDocsRoot, fileName));
          payload["core_blobs"][fileName] = Buffer.from(raw).toString('utf8');
        } catch {
          // best effort: preflight and backend validation will handle missing required files
        }
      }
    }
  }
  //RAG SUGGENSTIONDS
  payload["rag_strategy"] = "auto";
  payload["rag_top_k"] = 12;
  payload["context_hard_limit"] = 12500; // for gateway-side budgeting  

  if (phase === 'kit') {
      payload["rag_strategy"] = "deps_only";//“auto”, “force”, “off”, “deps_only”
      payload["context_hard_limit"] = 22500; // for gateway-side budgeting  
      payload["rag_top_k"] = 150;
  }
   if (phase === 'finalize') {
      payload["rag_top_k"] = 50;
      payload["context_hard_limit"] = 18000;
   }

   if (phase === 'extend') {
      payload["rag_strategy"] = "off";
      payload["rag_top_k"] = 50;
      payload["context_hard_limit"] = 18000;
   }

  return payload;
}
// PATCH 1 — utilities for PLAN/REQ (at the top near other utilities)
async function readTextFile(uri) {
  try {
    const data = await vscode.workspace.fs.readFile(uri);
    return Buffer.from(data).toString('utf8');
  } catch {
    return null;
  }
}
async function writeTextFile(uri, text) {
  await vscode.workspace.fs.writeFile(uri, Buffer.from(text, 'utf8'));
}

async function readPlanJson(projectRootUri) {
  const uri = vscode.Uri.joinPath(projectRootUri, 'docs', 'harper', 'plan.json');
  try {
    const raw = await readTextFile(uri);
    const parsed = raw ? JSON.parse(raw) : null;
    if (!parsed || typeof parsed !== 'object') return null;

    if (Array.isArray(parsed.reqs)) {
      return parsed;
    }

    if (Array.isArray(parsed.req)) {
      return {
        ...parsed,
        reqs: parsed.req
      };
    }

    return parsed;

  } catch {
    return null;
  }
}

function normalizeStatus(s) {
  const v = String(s || '').trim().toLowerCase();
  return VALID_STATUSES.includes(v) ? v : 'open';
}

function updatePlanSnapshot(plan) {
  if (!plan || !Array.isArray(plan.reqs)) {
    if (plan) plan.snapshot = { total: 0, open: 0, in_progress: 0, done: 0, deferred: 0, progressPct: 0 };
    return plan?.snapshot;
  }

  const total = plan.reqs.length;
  const counts = { open: 0, in_progress: 0, done: 0, deferred: 0 };

  for (const r of plan.reqs) {
    const st = normalizeStatus(r?.status);
    counts[st] += 1;
  }

  const progressPct = total > 0 ? Math.round((counts.done / total) * 100) : 0;

  plan.snapshot = {
    total,
    open: counts.open,
    in_progress: counts.in_progress,
    done: counts.done,
    deferred: counts.deferred,
    progressPct
  };
  return plan.snapshot;
}


/** plan.json as it is on disk now (null when missing or invalid). */
async function freshPlan(projectRootUri) {
  try {
    const plan = await readPlanJson(projectRootUri);
    return plan && Array.isArray(plan.reqs) ? plan : null;
  } catch { return null; }
}

async function writePlanJson(projectRootUri, obj) {
  const uri = vscode.Uri.joinPath(projectRootUri, 'docs', 'harper', 'plan.json');
  await writeTextFile(uri, `${JSON.stringify(obj, null, 2)}\n`);
}

function findNextOpenReq(plan) {
  if (!plan || !Array.isArray(plan.reqs)) return null;
  // all dependencies done
  const isDepsSatisfied = (req, byId) => {
    const deps = Array.isArray(req.dependsOn) ? req.dependsOn : [];
    return deps.every(d => (byId[d] && byId[d].status === 'done'));
  };
  const byId = Object.fromEntries(plan.reqs.map(r => [r.id, r]));
  for (const req of plan.reqs) {
    if (req.status === 'open' && isDepsSatisfied(req, byId)) return req.id;
  }
  // fallback: first open one even if deps are not satisfied
  const anyOpen = plan.reqs.find(r => r.status === 'open');
  return anyOpen ? anyOpen.id : null;
}

function findNextReq(plan, status) {
  if (!plan || !Array.isArray(plan.reqs)) return null;
  // all dependencies done
  const isDepsSatisfied = (req, byId) => {
    const deps = Array.isArray(req.dependsOn) ? req.dependsOn : [];
    return deps.every(d => (byId[d] && byId[d].status === 'done'));
  };
  const byId = Object.fromEntries(plan.reqs.map(r => [r.id, r]));
  for (const req of plan.reqs) {
    if (req.status === status && isDepsSatisfied(req, byId)) return req.id;
  }
  // fallback: first open one even if deps are not satisfied
  const anyOpen = plan.reqs.find(r => r.status === status);
  return anyOpen ? anyOpen.id : null;
}

function setReqStatus(plan, reqId, status) {
  if (!plan || !Array.isArray(plan.reqs)) return false;
  const r = plan.reqs.find(x => (x.id || '').trim().toUpperCase() === (reqId || '').trim().toUpperCase());
  if (!r) return false;
  r.status = status;
  updatePlanSnapshot(plan);
  return true;
}


// -- snapshot/table renderers (use yours if they already exist) --
function snapshotCounts(plan) {
  const total = (plan?.reqs || []).length;
  const done = (plan?.reqs || []).filter(r => (r.status || '').toLowerCase() === 'done').length;
  const open = (plan?.reqs || []).filter(r => (r.status || '').toLowerCase() === 'open').length;
  const inprog = (plan?.reqs || []).filter(r => (r.status || '').toLowerCase() === 'in_progress').length;
  const deferred = (plan?.reqs || []).filter(r => (r.status || '').toLowerCase() === 'deferred').length;
  const progress = total > 0 ? Math.round((done / total) * 100) : 0;
  return { total, done, open, in_progress: inprog, deferred, progress };
}

function renderSnapshotMd(ss) {
  // Return the COMPLETE section including the heading
  return [
    '## Plan Snapshot',
    '',
    `- **Counts:** total=${ss.total} / open=${ss.open} / in_progress=${ss.in_progress} / done=${ss.done} / deferred=${ss.deferred}`,
    `- **Progress:** ${ss.progress}% complete`,
    '- **Checklist:**',
    '  - [x] SPEC aligned',
    '  - [x] Prior REQ reconciled',
    '  - [x] Dependencies mapped',
    '  - [x] KIT-readiness per REQ confirmed',
    ''
  ].join('\n');
}

function renderReqTableMd(plan) {
  // Simple, robust Markdown table
  const rows = (plan?.reqs || []).map(r => {
    const id = r.id || '';
    const title = r.title || '';
    const acc = Array.isArray(r.acceptance) ? r.acceptance.map(a => a.trim()).join('<br/>') : (r.acceptance || '');
    const deps = Array.isArray(r.dependsOn) ? r.dependsOn.join(', ') : (r.dependsOn || '');
    const track = (r.track || '').toString();
    const status = (r.status || '').toString();
    return `| ${id} | ${title} | ${acc} | ${deps} | ${track} | ${status} |`;
  });

  return [
    '## REQ-IDs Table',
    '',
    '| ID | Title | Acceptance | DependsOn | Track | Status |',
    '|---|---|---|---|---|---|',
    ...rows,
    ''
  ].join('\n');
}


// Robust section regexes: case-insensitive, tolerant of whitespace/variants
function sectionRegex(titleVariants) {
  // Example: ['Plan Snapshot'] or ['REQ-IDs Table']
  const escaped = titleVariants.map(t => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const union = escaped.join('|');
  // Capture the heading (## <title...>) and the content up to the next ## or the end of the file
  return new RegExp(
    `^(##\\s*(?:${union})\\b[^\n]*\\n)([\\s\\S]*?)(?=^##\\s|(?![\\s\\S]))`,
    'mi'
  );
}

/**
 * PLAN.md with its "Plan Snapshot" and "REQ-IDs Table" sections rewritten from plan.json (statuses,
 * counts); everything else is kept as the plan wrote it. The table ends at the first heading after it
 * (`## REQ-001 — …`, `### Acceptance — …`, `## Dependency Graph`…): a per-REQ section right after the
 * table is never part of it (ShortLink: a status update deleted the whole REQ-001 section).
 */
function replacePlanStatusSections(md, plan) {
  const ss = snapshotCounts(plan);
  const newSnapshot = renderSnapshotMd(ss);
  const newTable = renderReqTableMd(plan);
  const rxSnapshot = sectionRegex(['Plan Snapshot']);

  if (rxSnapshot.test(md)) {
    md = md.replace(rxSnapshot, (_, heading) => {
      // keep the original heading line, replace only the content
      const contentLines = newSnapshot.split('\n');
      contentLines.shift(); // remove "## Plan Snapshot"
      return `${heading}${contentLines.join('\n')}\n`;
    });
  } else {
    md = `${newSnapshot}\n${md}`;
  }

  const rxHeading = /^##\s*REQ[- ]IDs Table\b[^\n]*$/mi;
  const found = rxHeading.exec(md);
  if (!found) return `${md}\n\n${newTable}`;
  const before = md.slice(0, found.index);
  const after = md.slice(found.index + found[0].length);
  // the table ends at the next heading of any level (## or ###), or at the end of the file
  const next = /^#{2,3}\s/m.exec(after);
  const tail = next ? after.slice(next.index) : '';
  return `${before}${newTable}${tail ? `\n${tail}` : ''}`;
}

async function updatePlanMdInPlace(projectRootUri, plan) {
  const uri = vscode.Uri.joinPath(projectRootUri, 'docs', 'harper', 'PLAN.md');
  const md = await readTextFile(uri);
  if (!md) return;
  await writeTextFile(uri, replacePlanStatusSections(md, plan));
}


function extractUserMessages(sessionData) {
    // 1. Filter the array to keep only elements with role 'user'.
    const userMessages = sessionData.filter(log => log.role === 'user');

    // 2. Map the filtered array to a new array with only the 'role' and 'content' fields.
    const formattedMessages = userMessages.map(log => ({
        role: log.role,
        content: log.content
    }));

    return formattedMessages;
}

function defaultCoreForPhase(phase) {
  switch ((phase||'').toLowerCase()) {
     case "idea":
      return [];
    case "spec":
      return [];
    case "plan":
      // /plan turns IDEA + SPEC into REQs: the cloud needs IDEA's content too
      return ["IDEA.md", "SPEC.md", "TECH_CONSTRAINTS.yaml"];
    case "kit":
      return ["IDEA.md", "SPEC.md", "PLAN.md", "plan.json", "TECH_CONSTRAINTS.yaml"];
    case "eval":
      return ["IDEA.md", "SPEC.md", "PLAN.md", "plan.json", "TECH_CONSTRAINTS.yaml"];
    case "finalize":
      return ["IDEA.md", "SPEC.md", "PLAN.md",  "plan.json", "TECH_CONSTRAINTS.yaml"];
    case "extend":
      return ["SPEC.md", "PLAN.md", "plan.json", "TECH_CONSTRAINTS.yaml"];
    default:
      return ["IDEA.md"];
  }
}


function getProjectId() {
   // --- project_id: derive from workspace folder name ---
  try {
    const ws = vscode.workspace.workspaceFolders?.[0];
    if (ws && ws.name) {
      return ws.name.toLowerCase().replace(/\s+/g, '-'); 
    } else {
      return 'default';
    }
  } catch (e) {
    console.warn('[CLike] project_id derivation failed:', e);
    return 'default';
  }
}

// Convert the user argument into an LTC.json path
async function resolveProfilePath(arg, workspaceRoot) {
  const wsUri = workspaceRoot || vscode.workspace.workspaceFolders?.[0]?.uri;

  // If the user passes a .json directly, use it
  if (typeof arg === "string" && arg.trim().toLowerCase().endsWith(".json")) {
    return arg.trim();
  }

  // If it is a REQ-ID like REQ-123 → runs/kit/REQ-123/LTC.json (or .../ci/LTC.json if it is there)
  if (typeof arg === "string" && /^REQ-\d+$/i.test(arg.trim())) {
    const p1 = `runs/kit/${arg.trim()}/LTC.json`;
    const p2 = `runs/kit/${arg.trim()}/ci/LTC.json`;
    // Check whether p1 or p2 exists (best effort)
    try {
      const uri1 = vscode.Uri.joinPath(wsUri, p1);
      await vscode.workspace.fs.stat(uri1);
      return p1;
    } catch (_) {
      // p1 does not exist, try p2
      try {
        const uri2 = vscode.Uri.joinPath(wsUri, p2);
        await vscode.workspace.fs.stat(uri2);
        return p2;
      } catch (_) {
        // neither exists, return p1 by default (the orchestrator will fail with a clear error)
        return p1;
      }
    }
  }
  // Fallback: LTC.json in root
  return "LTC.json";
}
function getWorkspaceRootUri() {
  const folders = vscode.workspace.workspaceFolders || [];
  if (folders.length === 1) return folders[0].uri;
  const active = vscode.window.activeTextEditor?.document?.uri;
  if (active) {
    const ws = vscode.workspace.getWorkspaceFolder(active);
    if (ws?.uri) return ws.uri;
  }
  return folders[0]?.uri;
}
function getProjectNameFromWorkspace() {
  const uri = getWorkspaceRootUri();
  if (!uri || uri.scheme !== 'file') return null;
  const fsPath = uri.fsPath;
  return path.basename(fsPath); // folder name only
}

async function readWorkspaceFileBytes(pathInWs) {
  try {
    const ws = vscode.workspace.workspaceFolders?.[0];
    if (!ws) return null;

    const input = String(pathInWs || '');
    const rel = input.replace(/^\.?[\\/]/, '');
    const absPath = path.isAbsolute(input) ? input : path.join(ws.uri.fsPath, rel);
    const fileUri = vscode.Uri.file(absPath);

    const data = await vscode.workspace.fs.readFile(fileUri); // Uint8Array
    return Buffer.from(data);
  } catch {
    return null;
  }
}


// Build items for /v1/rag/index from rag_files (path -> text OR bytes_b64)
// Extensions whose raw bytes carry no useful TEXT to index in RAG (images,
// office binaries, archives, media). Sending their base64 to the text RAG index
// is meaningless and, with many/large files, produces huge payloads that block
// or time out the index call. These attachments still reach the local agent via
// the orchestrator attachment materialization / inline path — only RAG indexing
// of their raw bytes is skipped.
const RAG_NON_TEXT_EXTENSIONS = new Set([
  'png', 'jpg', 'jpeg', 'gif', 'bmp', 'webp', 'svg', 'tif', 'tiff', 'ico', 'heic', 'heif',
  'doc', 'ppt', 'odt', 'ods', 'odp', 'rtf',
  'zip', 'tar', 'gz', 'tgz', 'rar', '7z', 'exe', 'dll', 'so', 'dylib', 'bin', 'class', 'jar',
  'mp3', 'wav', 'flac', 'ogg', 'mp4', 'mov', 'avi', 'mkv', 'webm', 'psd', 'ai', 'sketch', 'fig',
]);

// Documents the orchestrator converts to text when it indexes them (services/document_text.py):
// their bytes go to the index, up to the size the context sources read.
const RAG_CONVERTIBLE_EXTENSIONS = new Set(['pdf', 'docx', 'xlsx', 'xls', 'xlsb', 'pptx']);
const RAG_CONVERTIBLE_MAX_BYTES = 10 * 1024 * 1024;

function isRagConvertiblePath(p) {
  const m = String(p || '').toLowerCase().match(/\.([a-z0-9]+)$/);
  return !!(m && RAG_CONVERTIBLE_EXTENSIONS.has(m[1]));
}

function isRagIndexableTextPath(p) {
  const m = String(p || '').toLowerCase().match(/\.([a-z0-9]+)$/);
  return !(m && RAG_NON_TEXT_EXTENSIONS.has(m[1]));
}

async function buildRagItemsForIndex(rag_files, out) {
  const log = mkLog(out);
  const items = [];

  for (const f of (rag_files || [])) {
    if (!f) continue;

    const p = f.path || (f.name ? `attachments/${f.name}` : null);
    if (!p) continue;

    // 1) Trust already-normalized TEXT content first.
    if (typeof f.content === 'string' && f.content.trim()) {
      items.push({ path: p, text: f.content });
      log(`[harperRAG] use provided content for ${p}`);
      continue;
    }

    // Non-text binaries (images/pdf/office/archives/media) have no indexable
    // text: never push their raw bytes to the text RAG index. They still reach
    // the agent via attachment materialization / inline handling.
    if (!isRagIndexableTextPath(p)) {
      log(`[harperRAG] skip non-text attachment for RAG index: ${p}`);
      continue;
    }

    // a document the orchestrator converts: its bytes, within the size limit
    if (isRagConvertiblePath(p)) {
      const bytes = typeof f.bytes_b64 === 'string' && f.bytes_b64 ? Buffer.from(f.bytes_b64, 'base64') : await readWorkspaceFileBytes(p);
      if (bytes && bytes.length && bytes.length <= RAG_CONVERTIBLE_MAX_BYTES) items.push({ path: p, bytes_b64: bytes.toString('base64') });
      else log(`[harperRAG] skip ${p}: ${bytes && bytes.length ? `larger than ${RAG_CONVERTIBLE_MAX_BYTES} bytes` : 'unreadable'}`);
      continue;
    }

    // 2) Trust provided bytes_b64 before trying to re-read from workspace
    if (typeof f.bytes_b64 === 'string' && f.bytes_b64.length > 0) {
      items.push({ path: p, bytes_b64: f.bytes_b64 });
      //log(`[harperRAG] use provided bytes_b64 for ${p}`);
      continue;
    }

    // 3) Workspace text fallback
    const t = await readWorkspaceTextFile(p, out);
    if (t && t.trim()) {
      items.push({ path: p, text: t });
      log(`[harperRAG] read workspace text for ${p}`);
      continue;
    }

    // 4) Workspace binary fallback
    const buf = await readWorkspaceFileBytes(p);
    if (buf && buf.length) {
      items.push({ path: p, bytes_b64: buf.toString('base64') });
      log(`[harperRAG] read workspace binary for ${p} (${buf.length}B)`);
      continue;
    }

    log(`[harperRAG] skip unreadable item ${p}`);
  }

  log(`[harperRAG] items built -> ${items.length}`);
  return items;
}

// Read a workspace-relative OR absolute text file (UTF-8). Returns null if binary/failed.
async function readWorkspaceTextFile(pathInWs, out) {
  try {
    const ws = vscode.workspace.workspaceFolders?.[0];
    if (!ws) return null;

    const input = String(pathInWs || '');
    const rel = input.replace(/^\.?[\\/]/, '');
    const absPath = path.isAbsolute(input) ? input : path.join(ws.uri.fsPath, rel);
    const fileUri = vscode.Uri.file(absPath);

    const data = await vscode.workspace.fs.readFile(fileUri); // Uint8Array
    if (!data || data.length === 0) return '';

    // binary guard (null byte in first 4KB)
    const limit = Math.min(data.length, 4096);
    for (let i = 0; i < limit; i++) {
      if (data[i] === 0) return null;
    }

    return Buffer.from(data).toString('utf8');
  } catch (e) {
    console.warn('[readWorkspaceTextFile] failed', e);
    return null;
  }
}

async function postJson(url, body, { signal, timeoutMs = 30000 } = {}) {
  const res = await serviceRequest('POST', url, { body, signal, timeoutMs: signal ? 0 : Math.max(1000, Number(timeoutMs) || 30000) });
  if (!res.ok) throw new Error(`POST ${url} -> ${res.status} ${res.text}`);
  return res.json();
}

// Pre-index RAG items before chat/generate. Non-blocking on failure.
async function preIndexRag(projectId, rag_files, url, out, options = {}) {
  const log = mkLog(out);
  const timeoutMs = Math.max(1000, Number(options.timeoutMs || 30000));

  const items = await buildRagItemsForIndex(rag_files, out);
  if (!items.length) return { ok: true, upserts: 0 };

  try {
    return await postJson(url, { project_id: projectId, items }, { timeoutMs });
  } catch (e) {
    const msg = e?.name === 'AbortError'
      ? `RAG preIndex timed out after ${timeoutMs}ms`
      : String(e?.message || e);
    log(`[RAG] preIndex skipped: ${msg}`);
    console.warn('[RAG] preIndex failed', e);
    return { ok: false, upserts: 0, error: msg };
  }
}


// Approximate bytes from base64 length (good enough for thresholds)
function bytesFromBase64Len(b64) {
  if (!b64) return 0;
  const len = b64.length;
  let pad = 0;
  if (b64.endsWith("==")) pad = 2; else if (b64.endsWith("=")) pad = 1;
  return Math.max(0, Math.floor((len * 3) / 4) - pad);
}

// Normalization: unify name/path/origin/content/bytes_b64/sizeBytes
function normalizeAttachment(a) {
  const name = (a?.name || a?.filename || a?.fileName || a?.path || "file").toString();
  const path = (a?.path || null);
  const origin = a?.origin || null;
  const content = (typeof a?.content === "string" && a.content.length > 0) ? a.content : null;
  const { b64, header } = base64FromAny(a);
  const bytes_b64 = b64;

  let sizeBytes = 0;
  if (a?.size != null) {
    const n = Number(a.size);
    sizeBytes = Number.isFinite(n) && n >= 0 ? n : 0;
  }
  if (!sizeBytes && content)  sizeBytes = Buffer.byteLength(content, "utf8");
  if (!sizeBytes && bytes_b64) sizeBytes = bytesFromBase64Len(bytes_b64);

  return { name, path, origin, content, bytes_b64, dataUrlHeader: header, sizeBytes };
}
// Pretty JSON logger for structured values.
function safeLog(prefix, obj) {
  try { log(prefix, JSON.stringify(obj, null, 2)); }
  catch { log(prefix, obj); }
}

// Accept many base64 aliases, strip data URL header if any
function base64FromAny(a) {
  const raw = a?.bytes_b64 || a?.base64 || a?.b64 || a?.dataUrl || a?.data || "";
  if (typeof raw !== "string" || !raw) return { b64: null, header: null };
  const m = raw.match(/^data:[^;]+;base64,(.*)$/i);
  return m ? { b64: m[1], header: raw.slice(0, raw.indexOf(",") + 1) } : { b64: raw, header: null };
}

async function getFileSizeBytes(filePath) {
  try {
    // if it is relative, resolve it within the workspace
    const ws = vscode.workspace.workspaceFolders && vscode.workspace.workspaceFolders[0];
    const absPath = path.isAbsolute(filePath)
      ? filePath
      : path.join(ws ? ws.uri.fsPath : process.cwd(), filePath);
    const stats = await fs.promises.stat(absPath);
    return stats.isFile() ? stats.size : 0;
  } catch {
    return 0;
  }
}

function normalizeChangedFiles(reportUri, promotedTargets) {
  const list = [];
  if (reportUri) {
    try { list.push(toFsPath(reportUri)); } catch { list.push(String(reportUri)); }
  }
  // promotedTargets can be an array of paths or a comma-separated string
  const toArray = (val) => {
    if (!val) return [];
    if (Array.isArray(val)) return val;
    if (typeof val === 'string') return val.split(',').map(s => s.trim()).filter(Boolean);
    return [String(val)];
  };
  for (const p of toArray(promotedTargets)) {
    if (!p) continue;
    try { list.push(toFsPath(p)); } catch { list.push(String(p)); }
  }
  return list.filter(Boolean);
}

const sanitize = (x) => {
  if (!x) return '';
  if (x.fsPath) return x.fsPath;                 // vscode.Uri
  const s = String(x);
  if (s.startsWith('file://')) {
    try { return decodeURI(new URL(s).pathname); }
    catch { return s.replace(/^file:\/\//, ''); }
  }
  return s;
};

// Long-running POST (Harper phases): resolves with a fetch-like response for any HTTP status,
// rejects on network errors or after timeoutMs (<= 0 disables the deadline). WP7.16: transport,
// token and timeout come from the shared client.
async function httpPostJsonLong(url, { headers, body, signal }, timeoutMs) {
  // aborting closes the request (the chat's Cancel): the orchestrator stops the phase
  const res = await serviceRequest('POST', url, { body, headers, signal, timeoutMs: timeoutMs > 0 ? timeoutMs : 0 });
  return {
    ok: res.ok,
    status: res.status,
    async json() {
      try {
        return JSON.parse(res.text);
      } catch (e) {
        log(`[harper] invalid JSON from orchestrator: ${e.message}. Body[0..500]=${res.text.slice(0, 500)}`);
        throw e;
      }
    },
    async text() {
      return res.text;
    },
  };
}


function logCurrentTimeStandard(activity) {
    const now = new Date();

    // Extract the components (hours, minutes, seconds)
    const hours = now.getHours().toString().padStart(2, '0');
    const minutes = now.getMinutes().toString().padStart(2, '0');
    const seconds = now.getSeconds().toString().padStart(2, '0');
    
    // Optional: add milliseconds
    const milliseconds = now.getMilliseconds().toString().padStart(3, '0');

    // Build the log
    const timeString = `${hours}:${minutes}:${seconds}.${milliseconds}`;
    
    log(`Clike Time:[${timeString}] --> [${activity}]`);
}

function _findReq(plan, reqId) {
  const key = String(reqId || '').trim().toUpperCase();
  const reqs = Array.isArray(plan?.reqs) ? plan.reqs : Array.isArray(plan?.req) ? plan.req : [];
  return reqs.find(r => String(r?.id || '').trim().toUpperCase() === key) || null;
}

function buildAgentExecutionContext({
  phase,
  reqId,
  plan,
  projectMeta = {},
  requestedPhases = null,
  ltc = null,
  howtoPath = null,
}) {
  const req = _findReq(plan, reqId) || {};
  const lane = String(req?.lane || ltc?.lane || 'unknown').trim() || 'unknown';
  const acceptance = Array.isArray(req?.acceptance) ? req.acceptance : [];
  const dependsOn = Array.isArray(req?.dependsOn) ? req.dependsOn : [];
  const dependencyKitRoots = dependsOn
    .map(dep => String(dep || '').trim().toUpperCase())
    .filter(dep => dep.startsWith('REQ-'))
    .map(dep => `runs/kit/${dep}`);
  const areas = require('./root-files-policy').projectAreas(projectMeta);

  const base = {
    schema_version: 'v1',
    context_type: 'agent_execution_context',
    phase: String(phase || '').trim().toLowerCase(),
    req: {
      id: String(reqId || '').trim().toUpperCase(),
      title: String(req?.title || '').trim(),
      lane,
      status: String(req?.status || '').trim().toLowerCase(),
      acceptance_criteria: acceptance,
      depends_on: dependsOn,
      functional_scope: String(req?.functional_scope || '').trim(),
      technical_scope: String(req?.technical_scope || '').trim(),
      domain: String(req?.domain || '').trim(),
      runtime_profile: String(req?.runtime_profile || '').trim(),
      packs: Array.isArray(req?.packs) ? req.packs : [],
      skills: Array.isArray(req?.skills) ? req.skills : [],
      design_profiles: Array.isArray(req?.design_profiles) ? req.design_profiles : [],
      gate_expectations: Array.isArray(req?.gate_expectations) ? req.gate_expectations : [],
      main_module_boundary: String(req?.main_module_boundary || '').trim(),
      future_compatibility_notes: Array.isArray(req?.future_compatibility_notes) ? req.future_compatibility_notes : [],
    },
    project: {
      project_id: String(projectMeta.project_id || '').trim(),
      project_name: String(projectMeta.project_name || '').trim(),
      harper_doc_root: String(projectMeta.harper_doc_root || 'docs/harper').trim(),
      rag_namespace: String(projectMeta.rag_namespace || '').trim(),
    },
    repository: {
      working_directory: '.',
      source_folder: String(projectMeta.source_folder || 'src').trim(),
      test_folder: String(projectMeta.test_folder || 'test').trim(),
      // a project of areas (a monorepo of services): each area keeps its own roots and commands;
      // a KIT writes an area's files under runs/kit/<REQ>/root/<repository path> (KIT rules)
      ...(areas.length ? { areas } : {}),
    },
    workspace_inspection_policy: {
      purpose: 'Inspect promoted source/test roots and dependency KIT roots before writing or repairing candidate files.',
      canonical_promoted_source_roots: areas.length ? ['src', ...areas.flatMap((a) => a.source)] : ['src'],
      canonical_promoted_test_roots: areas.length ? ['test', 'tests', ...areas.flatMap((a) => a.tests)] : ['test', 'tests'],
      dependency_req_ids: dependsOn,
      dependency_kit_roots: dependencyKitRoots,
      target_candidate_root: `runs/kit/${String(reqId || '').trim().toUpperCase()}`,
      read_policy: 'Read promoted roots and dependency KIT roots when present.',
      write_policy: 'Write only inside the target candidate root.',
    },
  };

  if (base.phase === 'kit') {
    return {
      ...base,
      requested_phases: Array.isArray(requestedPhases) ? requestedPhases : ['kit'],
      required_reads: [
        '.clike/project.json',
        'docs/harper/plan.json',
        'docs/harper/PLAN.md',
      ],
      allowed_write_roots: [
        `runs/kit/${base.req.id}/src`,
        `runs/kit/${base.req.id}/test`,
        `runs/kit/${base.req.id}/ci`,
        `runs/kit/${base.req.id}/docs`,
        // repository-root deliverables (scripts/, deploy/, root manifests), promoted to the root
        `runs/kit/${base.req.id}/root`,
      ],
      forbidden_paths: [
        'docs/harper/PLAN.md',
        'docs/harper/plan.json',
        'src',
        'test',
      ],
      expected_outputs: {
        source_root: `runs/kit/${base.req.id}/src`,
        test_root: `runs/kit/${base.req.id}/test`,
        ci_files: [
          `runs/kit/${base.req.id}/ci/LTC.json`,
          `runs/kit/${base.req.id}/ci/HOWTO.md`,
          `runs/kit/${base.req.id}/ci/requirements.txt`,
        ],
        docs_files: [
          `runs/kit/${base.req.id}/docs/README_${base.req.id}.md`,
          `runs/kit/${base.req.id}/docs/KIT_${base.req.id}.md`,
        ],
      },
      generation_rules: [
        'Generate repository-aware code (src/ ), tests (test/) and docs aligned to the REQ acceptance criteria.',
        'Before writing, inspect workspace_inspection_policy, promoted src/test roots, and dependency KIT roots when present.',
        'Treat canonical src/test roots as promoted truth and dependency KIT roots as E2E contract evidence.',        
        'Respect req.functional_scope and req.technical_scope when present.',
        'Respect req.domain, req.runtime_profile, req.packs, req.skills, req.design_profiles, req.gate_expectations, req.main_module_boundary, and req.future_compatibility_notes when present.',
        'Use req.main_module_boundary to keep the implementation focused and avoid scattered files.',
        'Do not write outside allowed_write_roots.',
        'Do not promote candidate files into canonical src/ or test/ roots.',
        'README and KIT docs are required candidate artifacts for local KIT parity.',
      ],
    };
  }

  if (base.phase === 'eval') {
    return {
      ...base,
      required_reads: [
        '.clike/project.json',
        `runs/kit/${base.req.id}/docs/AGENT_EXECUTION_CONTEXT.json`,
        `runs/kit/${base.req.id}/ci/LTC.json`,
        howtoPath || `runs/kit/${base.req.id}/ci/HOWTO.md`,
      ],
      allowed_write_roots: [
        `runs/kit/${base.req.id}/src`,
        `runs/kit/${base.req.id}/test`,
        `runs/kit/${base.req.id}/ci`,
        `runs/kit/${base.req.id}/docs`,
      ],
      forbidden_paths: [
        'docs/harper/PLAN.md',
        'docs/harper/plan.json',
        'src',
        'test',
      ],
      eval_contract: {
        lane,
        tools: ltc?.tools || {},
        commands: ltc?.commands || {},
        reports: ltc?.reports || [],
        normalize: ltc?.normalize || {},
        gate_policy: ltc?.gate_policy || {},
        external_runner: ltc?.external_runner || null,
        constraints_applied: ltc?.constraints_applied || [],
      },
      evaluation_rules: [
        'Run the execution recipe from LTC/HOWTO.',
        'Before repairing, inspect workspace_inspection_policy, promoted src/test roots, and dependency KIT roots when present.',
        'Treat canonical src/test roots as promoted truth and dependency KIT roots as E2E contract evidence.',        
        'If checks fail, fix candidate source/test files only under allowed_write_roots.',
        'Re-run the relevant checks after each remediation.',
        'Do not modify canonical workspace src/ or test/ roots.',
        'Return a concise execution summary with commands run, fixes applied, and remaining failures.',
      ],
    };
  }

  return base;
}

async function writeAgentExecutionContext(workspaceRootUri, reqId, contextPayload, out) {
  const log = mkLog(out);
  const req = String(reqId || '').trim().toUpperCase();
  if (!workspaceRootUri?.fsPath) {
    throw new Error('writeAgentExecutionContext: workspace root is required');
  }
  if (!req) {
    throw new Error('writeAgentExecutionContext: reqId is required');
  }

  const docsDir = path.join(workspaceRootUri.fsPath, 'runs', 'kit', req, 'docs');
  fs.mkdirSync(docsDir, { recursive: true });

  const filePath = path.join(docsDir, 'AGENT_EXECUTION_CONTEXT.json');
  fs.writeFileSync(filePath, `${JSON.stringify(contextPayload, null, 2)}\n`, 'utf8');
  log('[agentExecutionContext] wrote', filePath);
  return filePath;
}

function buildAgentEvalPrompt({ reqId }) {
  const targets = Array.isArray(reqId) ? reqId.join(', ') : String(reqId || '').trim();
  return [
    'You are a local software-generation agent working inside the current repository workspace.',
    `Your task is to perform a local pre-pass for /eval on REQ target(s): ${targets}.`,
    '',
    'Read these artifacts before acting:',
    `1. runs/kit/${targets}/ci/LTC.json`,
    `2. runs/kit/${targets}/docs/AGENT_EXECUTION_CONTEXT.json`,
    `3. runs/kit/${targets}/ci/HOWTO.md`,
    `4. runs/kit/${targets}/src/**`,
    `5. runs/kit/${targets}/test/**`,
    '',
    'Rules:',
    '- Read and follow the execution recipe from AGENT_EXECUTION_CONTEXT.json and LTC.json.',
    '- Operate only inside candidate roots for the targeted REQ.',
    '- You may run tests, lint, type checks, and minimal remediation allowed by the execution contract.',
    '- When repairing CI scripts, preserve the CLike eval workspace contract: scripts must consume CLIKE_EVAL_WORKSPACE, CLIKE_EVAL_WORKSPACE_ROOT, CLIKE_EVAL_OVERLAY_WORKSPACE, or CLIKE_OVERLAY_WORKSPACE when present.',
    '- Do not repair eval failures by creating an unconditional second overlay workspace.',
    '- Helpers such as createOverlayWorkspace, prepareWorkspace, buildWorkspace, composeWorkspace, or runtime-specific equivalents must return the CLike-provided eval workspace directly when available.',
    '- Do not mutate canonical workspace roots outside the candidate area.',
    '- Do not perform git operations.',
    '- Return a concise execution summary on stdout.',
  ].join('\n');
}

function buildAgentKitPrompt({ reqId, requestedPhases }) {
  const phases = Array.isArray(requestedPhases) && requestedPhases.length
    ? requestedPhases.join(', ')
    : 'kit';

  return [
    'You are a local software-generation agent working inside the current repository workspace.',
    '',
    'Read local project context before making changes:',
    '1. .clike/project.json',
    `2. runs/kit/${reqId}/docs/AGENT_EXECUTION_CONTEXT.json`,
    '3. docs/harper/plan.json',
    '4. docs/harper/PLAN.md',
    '5. docs/harper/SPEC.md',
    '6. docs/harper/IDEA.md',
    '7. docs/harper/lane-guides/* if present and relevant',
    '',
    `Target REQ: ${reqId}`,
    `Requested phase(s): ${phases}`,
    '',
    'Strict execution rules:',
    '- Follow AGENT_EXECUTION_CONTEXT.json as the primary execution contract.',
    '- Read and respect capability_context when present.',
    '- Use main_module_boundary when present to keep the implementation focused and avoid scattered files.',
    '- Do not modify docs/harper/PLAN.md or docs/harper/plan.json.',
    '- Do not commit, branch, push, open PRs, or modify git metadata.',
    '- Do not promote candidate files into canonical src/ or test/ roots.',
    '- Generate source, tests, and docs required by the contract.',
    '- Return a concise execution summary on stdout.',
    '',
      'Required candidate outputs:',
    `- runs/kit/${reqId}/src/...`,
    `- runs/kit/${reqId}/test/...`,
    `- runs/kit/${reqId}/ci/LTC.json`,
    `- runs/kit/${reqId}/ci/HOWTO.md`,
    `- runs/kit/${reqId}/ci/<runtime-native-eval-manifest> only when required by the selected runtime`,
    `- runs/kit/${reqId}/docs/README_${reqId}.md`,
    `- runs/kit/${reqId}/docs/KIT_${reqId}.md`,
    '',
    'Implementation expectations:',
    '- Produce real repository-aware code and real tests aligned to the acceptance criteria.',
    '- Keep changes minimal, concrete, and promotable.',
    '- If candidate files already exist under runs/kit/<REQ-ID>/..., update them instead of duplicating them.',
    '- Generated CI scripts must consume the official CLike eval workspace when present: CLIKE_EVAL_WORKSPACE, CLIKE_EVAL_WORKSPACE_ROOT, CLIKE_EVAL_OVERLAY_WORKSPACE, or CLIKE_OVERLAY_WORKSPACE.',
    '- Generated helpers such as createOverlayWorkspace, prepareWorkspace, buildWorkspace, composeWorkspace, or runtime-specific equivalents must return the CLike-provided eval workspace directly when available.',
    '- Do not create a second temporary overlay, recopy src/test/tests, or reconstruct dependency KIT composition when CLike EvalRunner has already provided an eval workspace.',
    '- Fallback overlay creation is allowed only for manual execution outside canonical CLike EvalRunner.',
    '',
    'At the end, print a concise summary:',
    '- files created/updated',
    '- main decisions taken',
    '- commands run locally',
    '- unresolved gaps, if any',
  ].join('\n');
}

// Agents still running when the extension host exits are terminated with their children.
const activeAgentProcesses = new Set();
process.once('exit', () => {
  for (const child of activeAgentProcesses) terminateProcessTree(child, { graceMs: 0 });
});

/** Stop every local agent CLike started (the chat's Cancel); returns how many were running. */
function terminateActiveAgents() {
  const running = [...activeAgentProcesses];
  for (const child of running) terminateProcessTree(child);
  return running.length;
}

async function runLocalAgentSync({
  workspaceRootUri,
  prompt,
  executorId = 'claude_code',
  command = 'claude',
  argsBeforePrompt = [],
  promptTransport = '',
  printModeFlag = '',
  permissionMode = '',
  timeoutMinutes = 20,
  out,
  onStdoutLine = null,
  onSpawn = null,
  onStdin = null,
  extraEnv = null,
  guardWrites = false,
  allowedRoots = [],
}) {
  // guardWrites: photograph the worktree around the run (agent-write-guard.js); allowedRoots: the
  // paths the phase may write (others are reported in result.writes.outside)
  // extraEnv: variables of this run (CLIKE_LOCKED_ROOTS during /eval, read by the CLike guard hook);
  // onStdoutLine(line): each complete stdout line as it arrives (streamed chat events);
  // onSpawn(child): the running process, e.g. so Cancel can terminate it;
  // onStdin(stdin): a two-way protocol owns stdin (codex app-server): no prompt is sent.
  const normalizedExecutor = String(executorId || '').trim();
  const finalCommand = String(command || '').trim();

  if (!workspaceRootUri?.fsPath) {
    throw new Error('Missing workspace root for local agent execution.');
  }

  if (!finalCommand) {
    throw new Error(`Missing local agent command for executor=${normalizedExecutor}.`);
  }

  const argv = [];

  for (const arg of Array.isArray(argsBeforePrompt) ? argsBeforePrompt : []) {
    const clean = String(arg || '').trim();
    if (clean) argv.push(clean);
  }

  const transport = resolvePromptTransport(normalizedExecutor, promptTransport, process.platform);

  if (transport === 'argv_last' && typeof onStdin !== 'function') {
    argv.push(prompt);
  }

  const safeArgvForLog = argv.map((arg) => {
    const s = String(arg || '');
    if (s.length > 200) return `${s.slice(0, 200)}...<${s.length} chars>`;
    return s;
  });

  // Resolve a concrete, runnable command and decide how to spawn it on the
  // current platform. On Windows this turns `claude`/`claude.cmd` into a
  // `cmd.exe /d /s /c <script> ...` invocation; on macOS/Linux the command runs
  // directly (file=finalCommand, args=argv) — unchanged behavior.
  const resolvedCommand = resolveLocalAgentCommandPath(finalCommand, {
    log: (line) => { if (out && typeof out.appendLine === 'function') out.appendLine(`[CLike] [local-agent:${normalizedExecutor}] ${line}`); },
  });
  if (!resolvedCommand) {
    throw new Error(
      `Local agent "${finalCommand}" could not be resolved to a runnable executable ` +
      `(.ps1 is not executed; configure the .cmd/.exe path).`
    );
  }
  const { file: spawnFile, args: spawnArgs } = buildLocalAgentSpawn(resolvedCommand, argv, process.platform);

  if (out && typeof out.appendLine === 'function') {
    out.appendLine(
      `[CLike] [local-agent:${normalizedExecutor}] platform=${process.platform} command=${finalCommand} ` +
      `resolved=${resolvedCommand} spawnFile=${spawnFile} argv=${JSON.stringify(safeArgvForLog)} ` +
      `cwd=${workspaceRootUri.fsPath} promptTransport=${transport}`
    );
  }

  const timeoutMs = Math.max(1, Number(timeoutMinutes || 20)) * 60 * 1000;

  // E1: the run's real footprint, whatever the phase collects afterwards (agent-write-guard.js)
  // (Harper phases; a chat with the agent is the developer's own session and is not guarded)
  const writeGuard = guardWrites ? agentWriteGuard.snapshot(workspaceRootUri.fsPath) : null;
  const inspectWrites = () => {
    if (!writeGuard) return { changed: [], sensitive: [], restored: [], outside: [] };
    const report = agentWriteGuard.inspect(writeGuard, { allowedRoots });
    if (report.changed.length && out && typeof out.appendLine === 'function') {
      out.appendLine(`[CLike] [local-agent:${normalizedExecutor}] wrote ${report.changed.length} file(s): ${report.changed.slice(0, 40).join(', ')}`);
    }
    return report;
  };

  let result;
  try {
    result = await spawnLocalAgent();
  } catch (error) {
    const report = inspectWrites();
    if (report.sensitive.length) throw agentWriteGuard.sensitiveWriteError(normalizedExecutor, report);
    if (error && typeof error === 'object') error.writes = report; // a timeout keeps what was written
    throw error;
  }
  const report = inspectWrites();
  if (report.sensitive.length) throw agentWriteGuard.sensitiveWriteError(normalizedExecutor, report);
  return { ...result, writes: report };

  function spawnLocalAgent() { return new Promise((resolve, reject) => {
    const child = cp.spawn(spawnFile, spawnArgs, {
      cwd: workspaceRootUri.fsPath,
      shell: false,
      stdio: ['pipe', 'pipe', 'pipe'],
      // POSIX: own process group, so a timeout can terminate the agent and its children.
      detached: process.platform !== 'win32',
      // Local agents authenticate via their own CLI login/session. Inherit the
      // standard shell env (PATH/HOME/etc.) but strip cloud provider keys by
      // default so local-agent execution never depends on gateway cloud keys.
      // PWD as well: some agents (opencode) take their project folder from it, not from the process cwd,
      // and the extension host's own PWD would make the workspace look like an outside folder
      env: buildLocalAgentEnv(process.env, { PWD: workspaceRootUri.fsPath, ...(extraEnv && typeof extraEnv === 'object' ? extraEnv : {}) }),
    });

    let stdout = '';
    let stderr = '';
    let settled = false;
    const log = (line) => { if (out && typeof out.appendLine === 'function') out.appendLine(line); };
    activeAgentProcesses.add(child);
    child.once('exit', () => activeAgentProcesses.delete(child));
    if (typeof onSpawn === 'function') {
      try { onSpawn(child); } catch { /* ignore */ }
    }

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;

      terminateProcessTree(child);

      const timeoutError = new Error(
        `${normalizedExecutor} timed out after ${timeoutMinutes} minute(s). ` +
        `stdout=${stdout.slice(-2000)} stderr=${stderr.slice(-2000)}`
      );
      // the caller may still use what the agent wrote before the timeout
      timeoutError.code = 'LOCAL_AGENT_TIMEOUT';
      timeoutError.timeoutMinutes = timeoutMinutes;
      timeoutError.stdout = stdout;
      timeoutError.stderr = stderr;
      reject(timeoutError);
    }, timeoutMs);

    let pendingLine = '';
    child.stdout.on('data', (chunk) => {
      const text = chunk.toString();
      stdout += text;
      if (typeof onStdoutLine === 'function') {
        const lines = (pendingLine + text).split(/\r?\n/);
        pendingLine = lines.pop();
        for (const line of lines) {
          try { onStdoutLine(line); } catch { /* a renderer error never stops the agent */ }
        }
      }
      if (out && typeof out.appendLine === 'function') {
        for (const line of text.split(/\r?\n/)) {
          if (line.trim()) {
            out.appendLine(`[CLike] [local-agent:${normalizedExecutor}][stdout] ${line}`);
          }
        }
      }
    });

    child.stderr.on("data", (chunk) => {
      const text = chunk.toString();
      stderr += text;
      for (const line of text.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed) {
          continue;
        }

        const isErrorLike =
          /\b(error|failed|failure|fatal|panic|traceback|exception|denied|timeout|cannot|not found|permission)\b/i.test(trimmed);

        const channel = isErrorLike ? "stderr:error" : "stderr:diagnostic";
        log(`[CLike] [local-agent:${normalizedExecutor}][${channel}] ${trimmed}`);
      }
    });

    child.on('error', (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    });

    child.on('close', (exitCode) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (typeof onStdoutLine === 'function' && pendingLine) {
        try { onStdoutLine(pendingLine); } catch { /* ignore */ }
      }

      if (out && typeof out.appendLine === 'function') {
        out.appendLine(
          `[CLike] [local-agent:${normalizedExecutor}] exitCode=${exitCode} stdoutChars=${stdout.length} stderrChars=${stderr.length}`
        );
      }

      resolve({
        executorId: normalizedExecutor,
        command: finalCommand,
        args: argv,
        exitCode,
        stdout,
        stderr,
      });
    });

    if (typeof onStdin === 'function' && child.stdin) {
      onStdin(child.stdin);
    } else if (transport === 'stdin' && child.stdin) {
      child.stdin.write(prompt);
      child.stdin.end();
    } else if (child.stdin) {
      child.stdin.end();
    }
  }); }
}
async function collectReqCandidateFileArtifacts(projectRootUri, reqId) {
  const reqNorm = String(reqId || '').trim().toUpperCase();
  const reqRoot = vscode.Uri.joinPath(projectRootUri, 'runs', 'kit', reqNorm);

  try {
    await vscode.workspace.fs.stat(reqRoot);
  } catch {
    return [];
  }

  const files = await readTree(reqRoot);
  const artifacts = [];

  for (const uri of files) {
    try {
      const raw = await vscode.workspace.fs.readFile(uri);
      const rel = path.relative(projectRootUri.fsPath, uri.fsPath).split(path.sep).join('/');
      if (!rel.startsWith(`runs/kit/${reqNorm}/`)) {
        continue;
      }

      artifacts.push({
        path: rel,
        content: Buffer.from(raw).toString('utf8'),
        encoding: 'utf-8',
      });
    } catch {
      // Skip binary/unreadable files in the actuator result.
    }
  }

  return artifacts;
}
async function collectReqCandidateFiles(projectRootUri, reqId) {
  const reqRoot = vscode.Uri.joinPath(projectRootUri, 'runs', 'kit', reqId);
  try {
    await vscode.workspace.fs.stat(reqRoot);
  } catch {
    return [];
  }

  const files = await readTree(reqRoot);
  return files
    .filter(Boolean)
    .map((u) => u.fsPath || u.path)
    .filter(Boolean);
}

function isFinalizeAllowedPath(relPath) {
  const p = String(relPath || '').replace(/\\/g, '/').replace(/^\/+/, '');

  if (!p) return false;

  const forbiddenParts = new Set([
    '.git',
    'node_modules',
    '.venv',
    '__pycache__',
    '__MACOSX',
    '.next',
    'dist',
    'build',
    '.ruff_cache',
    '.mypy_cache',
  ]);

  if (p === '.DS_Store' || p.endsWith('/.DS_Store') || p.endsWith('.pyc')) {
    return false;
  }

  for (const part of p.split('/')) {
    if (forbiddenParts.has(part)) {
      return false;
    }
  }

  if (p === 'README.md') return true;
  if (p === '.env.example') return true;
  if (p.startsWith('src/')) return true;
  if (p.startsWith('scripts/')) return true;
  if (p.startsWith('docs/harper/')) return true;
  // the solution eval profile and its smoke scripts (finalize_verify.py)
  if (p === 'ci/SOLUTION_LTC.json' || p.startsWith('ci/solution/')) return true;


  const platformRoots = [
    'infra/',
    'deploy/',
    'ops/',
    'config/',
    'configs/',
    'schemas/',
    'migrations/',
    'db/',
    'database/',
    'connectors/',
    'jobs/',
    'pipelines/',
    'packages/',
    'model/',
    'models/',
  ];

  if (platformRoots.some((root) => p.startsWith(root))) return true;

  const manifestNames = new Set([
    'package.json',
    'package-lock.json',
    'pnpm-lock.yaml',
    'yarn.lock',
    'pyproject.toml',
    'requirements.txt',
    'pom.xml',
    'build.gradle',
    'settings.gradle',
    'go.mod',
    'go.sum',
    'Cargo.toml',
    'Cargo.lock',
    'docker-compose.yml',
    'docker-compose.yaml',
    'compose.yml',
    'compose.yaml',
    'Dockerfile',
    'Makefile',
  ]);

  if (manifestNames.has(path.basename(p))) return true;
  if (p.endsWith('.csproj') || p.endsWith('.sln')) return true;

  return false;
}

function collectGitChangedFinalizePaths(rootPath) {
  try {
    // every untracked file, also inside a new directory (plain porcelain lists only "dir/")
    const raw = cp.execFileSync('git', ['status', '--porcelain', '--untracked-files=all'], {
      cwd: rootPath,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });

    return raw
      .split(/\r?\n/)
      .map((line) => line.trimEnd())
      .filter(Boolean)
      .map((line) => {
        const candidate = line.slice(3).trim();
        const renamed = candidate.includes(' -> ')
          ? candidate.split(' -> ').pop().trim()
          : candidate;
        return renamed.replace(/\\/g, '/');
      })
      .filter(isFinalizeAllowedPath);
  } catch {
    return [];
  }
}

function collectFinalizeSupportPaths(rootPath) {
  const results = [];
  const srcRoot = path.join(rootPath, 'src');

  const wantedBasenames = new Set([
    'app.py',
    'main.py',
    'server.py',
    'wsgi.py',
    'asgi.py',
    'db.py',
    'database.py',
    'settings.py',
    'config.py',
    'env.py',
    'auth.py',
    'auth_config.py',
    'identity.py',

    'app.js',
    'app.ts',
    'server.js',
    'server.ts',
    'main.js',
    'main.ts',
    'index.js',
    'index.ts',
    'db.js',
    'db.ts',
    'database.js',
    'database.ts',
    'config.js',
    'config.ts',
    'env.js',
    'env.ts',
    'auth.js',
    'auth.ts',
    'identity.js',
    'identity.ts',

    'Application.java',
    'Main.java',
    'application.yml',
    'application.yaml',
    'application.properties',

    'Program.cs',
    'Startup.cs',
    'appsettings.json',

    'main.go',
    'config.go',
    'database.go',
    'auth.go',

    'Cargo.toml',
    'main.rs',
    'lib.rs',

    'composer.json',
    'artisan',
    'index.php',
    'config.php',
  ]);

  const forbiddenParts = new Set([
    '.git',
    'node_modules',
    '.venv',
    '__pycache__',
    '__MACOSX',
    '.next',
    'dist',
    'build',
    '.ruff_cache',
    '.mypy_cache',
  ]);

  function walk(dirPath, depth) {
    if (depth > 7) return;

    let entries;
    try {
      entries = fs.readdirSync(dirPath, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      const abs = path.join(dirPath, entry.name);
      const rel = path.relative(rootPath, abs).replace(/\\/g, '/');

      if (!rel || rel.split('/').some((part) => forbiddenParts.has(part))) {
        continue;
      }

      if (entry.isDirectory()) {
        walk(abs, depth + 1);
        continue;
      }

      if (!entry.isFile()) {
        continue;
      }

      const base = path.basename(rel);
      const isRuntimeOrBoundaryFile =
        rel.startsWith('src/') && wantedBasenames.has(base);

      const isStackManifest =
        rel === 'package.json' ||
        rel.endsWith('/package.json') ||
        rel === 'pyproject.toml' ||
        rel.endsWith('/pyproject.toml') ||
        rel === 'requirements.txt' ||
        rel.endsWith('/requirements.txt') ||
        rel === 'pom.xml' ||
        rel.endsWith('/pom.xml') ||
        rel === 'build.gradle' ||
        rel.endsWith('/build.gradle') ||
        rel === 'build.gradle.kts' ||
        rel.endsWith('/build.gradle.kts') ||
        rel === 'go.mod' ||
        rel.endsWith('/go.mod') ||
        rel === 'Cargo.toml' ||
        rel.endsWith('/Cargo.toml') ||
        rel === 'composer.json' ||
        rel.endsWith('/composer.json') ||
        rel === 'global.json' ||
        rel.endsWith('/global.json') ||
        rel === 'appsettings.json' ||
        rel.endsWith('/appsettings.json');

      if ((isRuntimeOrBoundaryFile || isStackManifest) && isFinalizeAllowedPath(rel)) {
        results.push(rel);
      }
    }
  }

  try {
    if (fs.existsSync(srcRoot)) {
      walk(srcRoot, 0);
    }
  } catch {
    return [];
  }

  return [...new Set(results)];
}


/**
 * Files a /finalize run produced. `baseline` ({path: content hash}, finalize-verify.js): the
 * working-tree changes the developer had before the first /finalize of this round; one still
 * with the same content is the developer's own change — left out, so it is neither normalized
 * nor committed. A file an earlier, uncommitted /finalize run wrote is not in the baseline, so it
 * is kept.
 */
async function collectFinalizeCandidateFileArtifacts(projectRootUri, { baseline = null } = {}) {
  const rootPath = projectRootUri?.fsPath || projectRootUri?.path || '';
  if (!rootPath) return [];

  const expected = [
    'README.md',
    '.env.example',
    'docs/harper/HOWTO_RUN.md',
    'docs/harper/SANITY_CHECKS.md',
    'docs/harper/INFRA_READINESS.md',
    'docs/harper/RELEASE_NOTES.md',
    'docs/harper/TODO_NEXT.md',
    'docs/harper/PR_BODY.md',
    'docs/harper/FINALIZE_REPORT.md',
    'ci/SOLUTION_LTC.json',
    'scripts/check_solution_local.sh',
    'scripts/check_solution_local.ps1',
    'scripts/setup_local.sh',
    'scripts/setup_local.ps1',
    'scripts/start_solution_local.sh',
    'scripts/start_solution_local.ps1',
    'scripts/run_backend_local.sh',
    'scripts/run_backend_local.ps1',
    'scripts/run_frontend_local.sh',
    'scripts/run_frontend_local.ps1',
    'scripts/run_worker_local.sh',
    'scripts/run_worker_local.ps1',
    'scripts/check_infra_prereqs.sh',
    'scripts/check_infra_prereqs.ps1',
    'scripts/provision_plan.sh',
    'scripts/provision_plan.ps1',
    'scripts/check_deployment.sh',
    'scripts/check_deployment.ps1',
    'scripts/check_runtime_services.sh',
    'scripts/check_runtime_services.ps1',
    'scripts/cloud_inventory.sh',
    'scripts/cloud_inventory.ps1',
    'scripts/provision_cloud_plan.sh',
    'scripts/provision_cloud_plan.ps1',
    'scripts/provision_cloud_apply.sh',
    'scripts/provision_cloud_apply.ps1',
  ];

  const changed = collectGitChangedFinalizePaths(rootPath);
  const support = collectFinalizeSupportPaths(rootPath);
  const smoke = listFilesUnder(rootPath, 'ci/solution');
  const untouched = new Set(baseline
    ? changed.filter((rel) => !expected.includes(rel) && Object.prototype.hasOwnProperty.call(baseline, rel)
      && baseline[rel] === contentHash(path.join(rootPath, rel)))
    : []);
  const paths = [...new Set([...changed, ...expected, ...support, ...smoke].filter(isFinalizeAllowedPath))]
    .filter((rel) => !untouched.has(rel));

  const artifacts = [];

  for (const relPath of paths) {
    const absPath = path.join(rootPath, relPath);
    try {
      const stat = await vscode.workspace.fs.stat(vscode.Uri.file(absPath));
      if (stat.type !== vscode.FileType.File) continue;
      if (stat.size > 512 * 1024) continue;

      const raw = await vscode.workspace.fs.readFile(vscode.Uri.file(absPath));
      artifacts.push({
        path: relPath.replace(/\\/g, '/'),
        content: Buffer.from(raw).toString('utf8'),
        encoding: 'utf-8',
      });
    } catch {
      // Missing optional finalize artifacts are handled by the orchestrator normalizer.
    }
  }

  return artifacts;
}

function contentHash(absPath) {
  try { return require('crypto').createHash('sha1').update(fs.readFileSync(absPath)).digest('hex'); } catch { return 'missing'; }
}

/** Workspace-relative files under a directory (bounded, '/' separators). */
function listFilesUnder(rootPath, relDir, limit = 200) {
  const out = [];
  const walk = (dir) => {
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (out.length >= limit) return;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) out.push(path.relative(rootPath, full).split(path.sep).join('/'));
    }
  };
  walk(path.join(rootPath, ...relDir.split('/')));
  return out;
}

async function collectFinalizeCandidateFiles(projectRootUri, opts = {}) {
  const artifacts = await collectFinalizeCandidateFileArtifacts(projectRootUri, opts);
  return artifacts.map((item) => item.path);
}

module.exports = {
  buildHarperBody,
  techConstraintsDecided,
  replacePlanStatusSections,
  extractUserMessages,
  defaultCoreForPhase,
  collectClikeCapabilityCoreBlobs,
  collectBmadVendorSkillCoreBlobs,
  readPlanJson,
  runKitCommand,
  runLocalAgentSync,
  terminateActiveAgents,
  runEvalGateCommand,
  persistReports,
  saveKitCommand,
  saveGateCommand,
  saveEvalCommand,
  getProjectId,
  resolveLatestReq,
  resolveProfilePath,
  preIndexRag,
  readTextFile,
  promoteReqSources,
  runPromotionFlow,
  copyTreeWithConflicts,
  getProjectNameFromWorkspace,
  normalizeAttachment,
  safeLog,
  readWorkspaceTextFile,
  getFileSizeBytes,
  normalizeChangedFiles,
  sanitize,
  logCurrentTimeStandard,
  httpPostJsonLong,
  ensureReqIdInPlan,
  buildAgentKitPrompt,
  collectReqCandidateFiles,
  buildAgentExecutionContext,
  writeAgentExecutionContext,
  buildAgentEvalPrompt,
  collectReqCandidateFileArtifacts,
  collectFinalizeCandidateFiles,
  collectFinalizeCandidateFileArtifacts,
}
