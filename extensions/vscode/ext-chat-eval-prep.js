'use strict';
// What the chat prepares before an eval or a gate: the project readable by the stack (mounted on
// confirmation), the sandbox's native tools, the acceptance changes under governance, the methodology tag.

const vscode = require('vscode');
const { ensureProjectMounted, stackFolder } = require('./project-mount');
const { log } = require('./ext-output');
const { getEvalRoots, postAcceptanceAmend, postEvalToolsCheck, postEvalToolsInstall } = require('./api');
const { execFile } = require('child_process');
const { cfg, getWorkspaceRoot } = require('./ext-settings');
const { acceptanceChanges, restoreAcceptanceFiles, snapshotAcceptanceSurface } = require('./auto-eval');
const { saveRejectedTestFix } = require('./rejected-test-fix');

async function ensureProjectReadable(chat, ws) {
  const { declinedMounts, panel } = chat;
  const root = ws && ws.fsPath;
  if (!root) return;
  const out = await ensureProjectMounted({
    root,
    getRoots: () => getEvalRoots(),
    unattended: Boolean(chat.host.autopilotRun) || chat.unattendedRuns > 0,
    declined: declinedMounts,
    stackDir: String(vscode.workspace.getConfiguration('clike').get('stackDir', '') || ''),
    ask: async (dir) => (await vscode.window.showWarningMessage(
      `${dir} is outside the folders the CLike stack can read, so eval, gate and the /adopt baseline cannot run its tests. ` +
      'Mount this folder alone, read-only? The stack containers are recreated (about a minute): an eval running in another window stops.',
      { modal: true }, 'Mount read-only')) === 'Mount read-only',
    pickStackDir: async () => {
      const picked = await vscode.window.showOpenDialog({
        canSelectFolders: true, canSelectFiles: false, openLabel: 'Use this folder',
        title: 'The CLike repository (or its docker folder, with mount-project.sh)',
      });
      const dir = stackFolder(picked && picked[0] ? picked[0].fsPath : '');
      // saved only when it is the stack folder: a wrong pick is asked again next time
      if (dir) await vscode.workspace.getConfiguration('clike').update('stackDir', dir, vscode.ConfigurationTarget.Global);
      return dir;
    },
    run: (script, args, cwd) => new Promise((resolve) => {
      execFile('bash', [script, ...args], { cwd, timeout: 6 * 60 * 1000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
        log(`[mount] ${stdout}${stderr}`);
        resolve({ ok: !err, output: `${stdout}${stderr}${err && !stderr ? err.message : ''}` });
      });
    }),
    say: (text) => panel.webview.postMessage({ type: 'echo', message: text }),
  });
  log(`[mount] ${root}: ${out.reason}`);
  if (out.mounted) panel.webview.postMessage({ type: 'echo', message: `✔ ${root} mounted read-only in the CLike stack: eval and gate can run its tests.` });
  else if (!['readable', 'declined'].includes(out.reason) && !/did not answer/.test(out.reason)) {
    panel.webview.postMessage({ type: 'echo', message: `⚠ ${root} is not readable by the CLike stack (${out.reason}): run docker/mount-project.sh add "${root}" in the CLike repo.` });
  }
}

async function ensureToolsForEval(chat, reqId, { profile = null, extra = [] } = {}) {
  const { ensureProjectReadable, panel } = chat;
  const { approveForProject, ensureEvalTools, questionText } = chat.host;
  const ws = getWorkspaceRoot();
  try { await ensureProjectReadable(ws); } catch (e) { log(`[mount] ${e?.message || e}`); }
  let result;
  try {
    result = await ensureEvalTools({
    check: () => postEvalToolsCheck(ws, reqId, profile),
    install: (names) => postEvalToolsInstall(ws, names),
    ask: async (items) => {
      if (chat.host.autopilotRun) return 'no'; // unattended: the missing tool parks the REQ with its reason
      const pick = await vscode.window.showInformationMessage(
        questionText(reqId, items), { modal: true }, 'Install', 'Always for this project', 'No'
      );
      return pick === 'Install' ? 'install' : pick === 'Always for this project' ? 'always' : 'no';
    },
    approve: (names) => approveForProject(ws.fsPath, names),
    policy: String(cfg().evalToolsInstall || 'ask'),
    extra,
    say: (text) => panel.webview.postMessage({ type: 'echo', message: text }),
    });
  } catch (err) {
    result = { installed: [], declined: [], unavailable: [], error: String(err?.message || err) };
  }
  if (result.error) log(`[evalTools] ${result.error}`);
  return result;
}

// A check stopped on a program the sandbox lacks (report.missing_tools): offer it, and say
// whether the eval should run again (once per run) instead of going to a repair.
async function installReportedTools(chat, reqId, report, opts = {}) {
  const { ensureToolsForEval } = chat;
  const missing = Array.isArray(report?.missing_tools) ? report.missing_tools : [];
  if (!missing.length) return false;
  const result = await ensureToolsForEval(reqId, { ...opts, extra: missing });
  return result.installed.length > 0;
}

// A local agent writes its repair directly: changed tests/LTC/ci files are submitted to the
// orchestrator's governance, and what it rejects (and any deleted file) is restored. For a cloud
// repair the orchestrator already filtered the files, so this finds nothing to do.
async function governAcceptanceChanges(chat, reqId, before, failures, cycle, owner = null) {
  const { panel } = chat;
  const wsPath = getWorkspaceRoot().fsPath;
  let rejectedIssues = {};
  const { modified, deleted } = acceptanceChanges(before, snapshotAcceptanceSurface(wsPath, reqId));
  const say = (text) => panel.webview.postMessage({ type: 'echo', message: text });
  let rejected = [];
  if (Object.keys(modified).length || deleted.length) {
    // deleted files go too: a test-support file the eval asked to drop (e.g. a root conftest
    // shadowing the shared one) is accepted; anything else is put back
    const previous = Object.fromEntries([...Object.keys(modified), ...deleted].map((rel) => [rel, before[rel]]));
    const evidence = (failures || []).map((f) => `${f.name}\n${f.output || ''}`).join('\n');
    try {
      const result = await postAcceptanceAmend(
        getWorkspaceRoot(), reqId, modified, previous, evidence, `auto-eval repair cycle ${cycle}`, deleted
      );
      const accepted = new Set(result?.accepted || []);
      rejectedIssues = result?.rejected || {};
      rejected = [...Object.keys(result?.rejected || {}), ...deleted.filter((rel) => !accepted.has(rel) && !(rel in (result?.rejected || {})))];
      for (const rel of result?.accepted || []) say(`ℹ AUTO-EVAL ${reqId}: amendment accepted (audited): ${rel}${deleted.includes(rel) ? ' (removed)' : ''}`);
      for (const rel of result?.test_fixes || []) say(`⚠ AUTO-EVAL ${reqId}: test fixed — review required: ${rel}`);
    } catch (err) {
      rejected = [...Object.keys(modified), ...deleted];
      log(`[autoEval] amend failed: ${err?.message || err}`);
    }
  }
  const restore = [...new Set(rejected)];
  if (restore.length) {
    // what the repair proposed for a locked test is kept for the developer before the restore
    const saved = saveRejectedTestFix(wsPath, reqId, cycle, restore.map((rel) => ({
      rel, before: before[rel], after: modified[rel], issues: rejectedIssues[rel] || [],
    })));
    if (saved && owner) owner.__rejectedTestFix = saved;
    restoreAcceptanceFiles(wsPath, reqId, before, restore);
    say(`↺ AUTO-EVAL ${reqId}: restored locked acceptance files the repair may not change: ${restore.join(', ')}`);
  }
}

// ` methodology=bmad/qa` in the ▶ header of a phase run with a methodology (repair cycles included)
function methodologyTag(chat, msg) {
  return msg?.methodology ? ` methodology=${msg.methodology}${msg.agent ? '/' + msg.agent : ''}` : '';
}

module.exports = {
  ensureProjectReadable,
  ensureToolsForEval,
  installReportedTools,
  governAcceptanceChanges,
  methodologyTag,
};
