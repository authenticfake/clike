// extension.js — Clike Orchestrator+Gateway integration GOOGDDDD
const vscode = require('vscode');
const { applyPatch } = require('diff');
const http = require('http');
const { URL } = require('url');
const fsSync = require('fs');
const path = require('path');

const {
  initServiceAuth,
  storeServiceToken,
  generateServiceToken,
} = require('./service-auth');
const { validateLocalMcpRequest } = require('./mcp-request-guard');
const extensionMcp = require('./extension-mcp');
const autopilot = require('./autopilot');
const { safePanel, panelPost } = require('./safe-panel');
const { syncAgentSkills, lockedRootsEnv } = require('./agent-skills');
const { agentWriteScope, isSensitive } = require('./agent-write-guard');
const { configuredMcpServers, phaseMcpIsolation } = require('./agent-mcp-isolation');
const { extractSessionId, sessionToResume, rememberSession, resumeArgs } = require('./agent-sessions');
const KIT_SESSIONS_KEY = 'clike.kitAgentSessions';
const { applyLatestTestFix, revertAppliedTestFix } = require('./rejected-test-fix');
const { createFreshnessCheck } = require('./extension-freshness');
const { openMemoryPanel } = require('./memory-panel');
const { ensureGuideIndexed } = require('./memory-guide');
// the code this window loaded; a reinstall changes the files, not the running code
const extensionFreshness = createFreshnessCheck(__filename);
const { collectExistingSourceEvidence } = require('./existing-source-evidence');
const { writeFinalizeOutcome } = require('./finalize-outcome');
const releasePublish = require('./release-publish');
const { log, out } = require('./ext-output');
const { cfg, getDefaultExecutionPreference, getDefaultLocalAgentExecutor, effectiveHistoryScope, reportIgnoredWorkspaceSettings, reportInvalidAgentModels, assertAgentModelValid, getWorkspaceRoot, getExtensionMcpToken, computeProfileHint, explicitProviderForModel } = require('./ext-settings');
const { fetchJson, postJson, getJson, postGateway, postOrchestrator, callHarper, readRequestJson, sendMcpJson } = require('./ext-http');
const { sessionsDirUri, appendSessionJSONL, clearSession, loadSession, loadSessionFilteredV2, pruneSessionByModel, cmdOpenChatSessionFile } = require('./ext-session-log');
const { mcpWorkspaceAttachments } = require('./ext-attachments');
const { saveGeneratedFiles, resolveToWorkspaceUri, collectGeneratedFilePaths, collectDocumentPhaseCandidateFileArtifacts, collectExtendCandidateFileArtifacts, showInitSummaryIfPresent } = require('./ext-files');
const { getActiveEditorOrThrow, documentInfoFromEditor, currentDocContext, mapDocContextToPayload, mapOpToIntent, extractCodeBlockOrPlain, insertAboveSelection, replaceWholeSafe, isLikelyShortDocstring, isSaneReplacement, readSelectionOrClipboard, commitAppliedFile, writeBackupIfNeeded, ensureCleanGitIfRequired, isUnifiedDiffStr, diffHeaderContainsPath } = require('./ext-editor');
const { cmdRagReindex, ragDocsStatus, ragReindexDocsIfEmpty } = require('./ext-rag');
const { extensionMcpToolsList } = require('./ext-mcp-tools');
const { isDocumentLocalAgentPhase, agentRunTelemetry, rejectedAgentResultMessage, deniedWritesMessage } = require('./ext-phases');
const { handlePickWorkspaceFiles, handlePickExternalFiles, handleRagIndex, handleRagSearch, handleEvalTools } = require('./ext-chat-files');
const { CHAT_NEXT } = require('./ext-chat-context');
const { handleWebviewReady, handleSetHistoryScope, handleFetchModels, handleUiChanged, handleClearSession, handleDeleteBubble } = require('./ext-chat-session');
const { handleSendChat, handleApply } = require('./ext-chat-send');
const { handleAdopt, handleHarperInit } = require('./ext-chat-project');
const { handleHarperEDD } = require('./ext-chat-harper-edd');
const { handleHarperRun } = require('./ext-chat-harper-run');
const chatEvalPrep = require('./ext-chat-eval-prep');
const chatRuns = require('./ext-chat-runs');

/** The GitHub CLI: on PATH, else where Homebrew puts it (VS Code started from the Dock has a short PATH). */
function ghExecutable() {
  const { execFileSync } = require('child_process');
  for (const cand of ['gh', '/opt/homebrew/bin/gh', '/usr/local/bin/gh', 'C:\\Program Files\\GitHub CLI\\gh.exe']) {
    try { execFileSync(cand, ['--version'], { stdio: 'ignore' }); return cand; } catch { /* next */ }
  }
  return '';
}

// A passing /finalize delivers the release: the annotated tag vN on its commit and the release
// notes (runs/finalize/RELEASE_vN.md). The GitHub Release is published only when the developer
// says so (it is public): the tag is pushed, then gh creates or updates the release.
async function offerRelease(ws, settings, status, msg, say, { manual = false } = {}) {
  const root = ws.fsPath;
  let info;
  try { info = releasePublish.releaseInfo(root, { status, remote: settings.gitRemote || 'origin' }); } catch (e) {
    log(`[release] not prepared: ${e?.message || e}`);
    return;
  }
  const notes = releasePublish.writeReleaseNotes(root, info);
  if (!settings.gitAutoCommit && !manual) {
    // the finalize is not committed: a tag on HEAD would mark the code before it
    say(`ℹ RELEASE ${info.release}: release notes in ${notes}. clike.git.autoCommit is off: commit the finalize, ` +
      `then tag it (git tag -a ${info.tag} -m "${releasePublish.releaseTitle(info)}").`);
    return;
  }
  const tagged = releasePublish.tagRelease(root, info);
  if (tagged.error) {
    say(`ℹ RELEASE ${info.release}: ${tagged.error} Notes: ${notes}.`);
    return;
  }
  say(`🏷 RELEASE ${info.release}: tag ${tagged.tag} ${tagged.created ? 'created' : 'already'} on the finalize commit — ` +
    `${releasePublish.changeSummary(info.reqs)}. Release notes: ${notes}.`);
  const remote = settings.gitRemote || 'origin';
  const publishCmd = `git push ${remote} ${info.tag} && gh release create ${info.tag} --title "${releasePublish.releaseTitle(info)}" --notes-file ${notes} --latest --verify-tag ${info.assets.join(' ')}`;
  if (!info.repo) {
    say(`ℹ RELEASE ${info.release}: no GitHub remote — the release is the local tag ${info.tag}.`);
    return;
  }
  if (msg && (msg.__fromMcp || msg.__unattended)) {
    say(`ℹ RELEASE ${info.release}: not published (it needs your confirmation). To publish: ${publishCmd}`);
    return;
  }
  const gh = ghExecutable();
  if (!gh) {
    say(`ℹ RELEASE ${info.release}: the GitHub CLI (gh) is not installed — install it and run gh auth login, then CLike: Publish release. Or: ${publishCmd}`);
    return;
  }
  const run = (cmd, args) => new Promise((resolve, reject) => {
    require('child_process').execFile(cmd === 'gh' ? gh : cmd, args, { cwd: root }, (err, stdout, stderr) => (err ? reject(new Error(String(stderr || err.message).trim())) : resolve(String(stdout || '').trim())));
  });
  const publish = 'Publish release';
  const open = 'Open notes';
  const choice = await vscode.window.showInformationMessage(
    `Release ${info.release} of ${info.project} is tagged. Publish the GitHub Release on ${info.repo}? ` +
    `The tag ${info.tag} is pushed and the release is public (${releasePublish.changeSummary(info.reqs)}${info.prerelease ? ', pre-release: passed with warnings' : ''}).`,
    { modal: true }, publish, open);
  if (choice === open) {
    openReadingMode(vscode.Uri.joinPath(ws, ...notes.split('/')));
    say(`ℹ RELEASE ${info.release}: not published. To publish later: ${publishCmd}`);
    return;
  }
  if (choice !== publish) {
    say(`ℹ RELEASE ${info.release}: not published. To publish later: ${publishCmd}`);
    return;
  }
  try {
    await run('git', ['push', remote, info.tag]);
    let exists = false;
    try { await run('gh', ['release', 'view', info.tag, '--json', 'tagName']); exists = true; } catch { /* a new release */ }
    for (const args of releasePublish.ghReleaseArgs(info, notes, { exists })) await run('gh', args);
    let url = '';
    try { url = await run('gh', ['release', 'view', info.tag, '--json', 'url', '--jq', '.url']); } catch { /* shown without the link */ }
    say(`✔ RELEASE ${info.release} ${exists ? 'updated' : 'published'}${url ? `: ${url}` : ` on ${info.repo}`}.`);
  } catch (e) {
    say(`✖ RELEASE ${info.release} not published: ${String(e?.message || e).split('\n')[0]}. To publish: ${publishCmd}`);
  }
}

/** The finalize commit message naming the release and its REQs; '' falls back to the default. */
function finalizeCommitMessage(root, runId, status = '') {
  try {
    const info = releasePublish.releaseInfo(root);
    return status ? releasePublish.evidenceCommitMessage(info, status, runId) : releasePublish.finalizeCommitMessage(info, runId);
  } catch (e) {
    log(`[finalize] release commit message: ${e?.message || e}`);
    return '';
  }
}

/** Records the outcome of /finalize for the cockpit (never fails the command). */
function recordFinalizeOutcome(status, reason) {
  try {
    const ws = getWorkspaceRoot();
    if (ws) writeFinalizeOutcome(toFsPath(ws), status, reason);
    // a finalize that passed: its README opens in reading mode, as the gate's promotion report
    if (ws && status === 'ok') openReadingMode(vscode.Uri.joinPath(ws, 'README.md'));
  } catch (e) {
    log(`[finalize] outcome not recorded: ${e?.message || e}`);
  }
}

/** Open a markdown file rendered (preview), or read-only text when the preview is not available. */
function openReadingMode(uri) {
  if (!fsSync.existsSync(uri.fsPath)) return;
  vscode.commands.executeCommand('markdown.showPreview', uri).then(undefined, () =>
    vscode.window.showTextDocument(uri, { preview: true }));
}
const { getEvalProgress, getEvalTools, postAcceptanceAccept, postEvalChecks, postEvalLock } = require('./api');
const evalToolsLib = require('./eval-tools');
const { approveForProject, ensureEvalTools, questionText } = evalToolsLib;
const { agentArgsForEvalCheck, agentTimeoutMinutes, startEvalCheckBridge } = require('./eval-check-bridge');
const finalizeVerify = require('./finalize-verify');
const { serviceBaseUrls } = require('./orchestrator-client');
const { safeWorkspaceUri } = require('./safe-workspace');

const {
  normalizeExecutionPreference,
  normalizeLocalAgentExecutor,
  executionPreferenceRequestsLocalAgent,
  resolveSelectedLocalAgentExecutor,
  detectLocalAgentAvailability,
  reconcileExecutionPreference,
  getExecutorConfig,
  timeoutSettingKey,
  enabledSettingKey,
  buildLocalAgentModelArgs,
  buildLocalAgentEffortArgs,
  parseLocalAgentRun,
  normalizeAgentStdout,
  withMachineReadableOutput,
  withIsolatedMcp,
  buildLocalAgentDisplayLabel,
  terminateProcessTree,
} = require('./local-agent-executors');

const {
  readPlanJson,
  getProjectId,
  promoteReqSources,
  runPromotionFlow,
  getProjectNameFromWorkspace,
  runLocalAgentSync,
  terminateActiveAgents,
  collectReqCandidateFiles,
  collectReqCandidateFileArtifacts,
  collectFinalizeCandidateFiles,
  collectFinalizeCandidateFileArtifacts,
} = require('./utility');


const { buildAgentChatArgs, createAgentStreamParser } = require('./agent-chat');
const { createApprovalGate, createCodexAppServerTurn, createPhaseApprovalGate, startClaudeApprovalServer } = require('./agent-approvals');
const { CLAUDE_ALIASES, readCodexModelSlugs, validateAgentModel } = require('./agent-model-validation');
const { fetchOpencodeConfig, opencodeEnv, opencodeModePermission, listOpencodeModels, opencodeProblem } = require('./opencode-catalog');
const { augmentPathFromLoginShell } = require('./login-path');
const { AGENTS, findAgent } = require('./agent-registry');
const { createRunLock, createMessageTaps, releasingOnOutermostExit } = require('./run-control');
// settled once the login shell's PATH has been added (activate); agent lookups wait for it
let loginPathReady = Promise.resolve();

const {
  buildCodexArgsForLocalAgent,
  sanitizeInvocationArgs,
  assertLocalAgentWritePreflight,
  validateLocalAgentRequiredOutputs,
  classifyBlockedLocalAgentOutput,
  describeFailedLocalAgentRun,
  describeInterruptedLocalAgentRun,
} = require('./local-agent-write-policy');

const { toFsPath } = require('./git'); // NEW: clikeGitSync
const { CHAT_THEMES, getChatTheme, getWebviewHtml } = require('./chat-ui');
const { buildCockpitState } = require('./cockpit-state');
const { createRunTracker } = require('./run-tracker');
const chatHistory = require('./chat-history');
const {
  formatHarperError,
} = require('./harper-canonical-validation');

let clikeChatPanel = null;
// the chat's message handler, so MCP tools can run phases through the same governed flow and await them
let clikeRunChatMessage = null;
// MCP runs (H2): run_id -> { status, phase, req_id, started_at, result }
const mcpRuns = new Map();
let clikeExtensionContext = null;
// the chat handler's Harper run (released at the latest when the outermost handler call ends), and the run an
// MCP client or the autopilot claims before it starts (run-control.js)
const harperRun = createRunLock();
const externalRun = createRunLock();
// listeners of what the chat says (an MCP run's transcript, the autopilot's step reasons)
const chatTaps = createMessageTaps();
let extensionMcpServer = null;
let extensionMcpState = {
  started: false,
  url: null,
  lastCommand: null,
  lastAcceptedAt: null,
  lastError: null,
};
let __clike_lastTargetUriCache = null;  
// --- In-flight request state (for Cancel) ---
let inflightController = null;
// Harper phases (/eval, /gate, a KIT repair, their --fix cycles) share one cancel signal: a phase
// the user starts takes a fresh one, the cycles it chains reuse it, Cancel aborts it.
let harperAbortController = null;
// /autopilot in progress: { stop, current, ... } (one at a time); the last one ended, for its status
let autopilotRun = null;
let lastAutopilotRun = null;
// "Stop after this step" (the run card): the --fix loops and the after-KIT auto-eval end at the
// next step boundary instead of going on; cleared when a new command starts.
let harperStopAfterStep = false;
// the run feed of the chat panel (run card, status bar): what the handlers and agents report to it.
// A run started in a chat that was closed keeps its own feed until it ends (orphanRunFeed): the
// chat reopened meanwhile shows that run.
let chatRunFeed = null;
let orphanRunFeed = null;
function orphanRunActive() { return !!(orphanRunFeed && orphanRunFeed.active()); }
function activeRunFeed() { return orphanRunFeed && orphanRunFeed.active() ? orphanRunFeed : chatRunFeed; }
function runFeedLive(text) { try { const feed = activeRunFeed(); if (feed) feed.live(text); } catch { /* the card is best effort */ } }
function runFeedCost(telemetry) { try { const feed = activeRunFeed(); if (feed) feed.cost(telemetry); } catch { /* idem */ } }
/** The run card asked to stop after the current step: the loop says so and ends cleanly. */
function stopAfterStepRequested(say, what) {
  if (!harperStopAfterStep) return false;
  say(`⏸ ${what}: stopped after the current step, as you asked.`);
  return true;
}
/** On startup: an /autopilot that never ended (window closed, crash) resumes (clike.autopilot.resumeOnStartup). */
async function resumeInterruptedAutopilot() {
  const root = getWorkspaceRoot();
  if (!root || autopilotRun) return;
  if (!vscode.workspace.getConfiguration('clike').get('autopilot.resumeOnStartup', true)) return;
  let saved;
  try { saved = JSON.parse(fsSync.readFileSync(path.join(root.fsPath, ...autopilot.STATE_REL.split('/')), 'utf8')); } catch { return; }
  if (!saved || !saved.running) return;
  out.appendLine(`[autopilot] interrupted run found (at ${saved.current || '?'}): resuming`);
  await ensureClikeChatPanelForAgent();
  if (typeof clikeRunChatMessage === 'function') await clikeRunChatMessage({ type: 'autopilot', action: 'start', resume: true });
}

/** What /autopilot status and the MCP tool harper_autopilot answer. */
function autopilotSnapshot() {
  const run = autopilotRun || lastAutopilotRun;
  if (!run) return { running: false, message: 'Autopilot has not run in this VS Code window.' };
  const ids = (result) => run.reqs.filter((r) => r.result === result).map((r) => r.req_id);
  return {
    running: run === autopilotRun,
    current: run === autopilotRun ? run.current || 'between steps' : null,
    executor: run.executor || 'as configured',
    methodology: run.methodology || null,
    started_at: new Date(run.startedAt).toISOString(),
    ended_at: run.endedAt ? new Date(run.endedAt).toISOString() : null,
    outcome: run.outcome || null,
    promoted: ids('promoted'),
    review_required: run.reqs.filter((r) => r.review_required).map((r) => r.req_id),
    parked: run.reqs.filter((r) => r.result === 'parked').map((r) => ({ req_id: r.req_id, step: r.step, reason: r.reason })),
    quota_waits: run.waits.length,
    next: run.next || null,
    report: 'runs/autopilot/report.md',
  };
}
function harperSignal(fresh) {
  if (fresh || !harperAbortController) harperAbortController = new AbortController();
  return harperAbortController.signal;
}
/** `/eval REQ --accept "reason"`: the orchestrator accepts and audits a non-weakening edit of the locked surface. */
async function acceptAcceptanceEdit(wsRoot, reqId, givenReason) {
  const echo = (message) => clikeChatPanel?.webview.postMessage({ type: 'echo', message });
  try {
    let reason = givenReason.trim();
    if (reason.length < 10) {
      reason = (await vscode.window.showInputBox({
        title: `Accept the edited tests / ci of ${reqId}`,
        prompt: 'Why did the tests or the eval profile change? (recorded in the audit log)',
        value: reason,
        ignoreFocusOut: true,
        validateInput: (v) => (v && v.trim().length >= 10 ? null : 'At least 10 characters'),
      }) || '').trim();
    }
    if (!reason) {
      echo(`Acceptance of ${reqId} cancelled.`);
      return;
    }
    let author = '';
    try {
      author = require('child_process')
        .execFileSync('git', ['config', 'user.name'], { cwd: wsRoot.fsPath, stdio: ['ignore', 'pipe', 'ignore'] })
        .toString().trim();
    } catch {}
    // a test change the repair proposed and the lock restored: --accept applies it first
    let proposal = null;
    try {
      proposal = applyLatestTestFix(wsRoot.fsPath, reqId);
      if (proposal?.applied) echo(`${reqId}: applied the test change the repair proposed (${proposal.applied}).`);
      else if (proposal?.stale) echo(`${reqId}: the latest proposed test change (${proposal.stale}) no longer applies (already applied, or the test changed): accepting the tests as they are.`);
    } catch (e) {
      echo(`✖ ${reqId}: the proposed test change could not be applied (${String(e?.message || e).split('\n')[0]}); nothing accepted.`);
      return;
    }
    const res = await postAcceptanceAccept(wsRoot, reqId, reason, author || require('os').userInfo().username);
    const rejected = Object.entries(res?.rejected || {}).map(([file, why]) => `${file} (${[].concat(why).join('; ')})`);
    if (res?.accepted?.length) {
      echo(`✔ ${reqId}: accepted ${res.accepted.join(', ')} (audit ${res.audit_id}). Run the eval again.`);
      // an /autopilot that parked the REQ for this retries it next time (its files did not change)
      try {
        const statePath = path.join(wsRoot.fsPath, ...autopilot.STATE_REL.split('/'));
        const released = autopilot.releaseParked(JSON.parse(fsSync.readFileSync(statePath, 'utf8')), reqId);
        // a running /autopilot rewrites the state from memory at its next step: release it there too
        if (autopilotRun) {
          autopilotRun.parked.delete(String(reqId).toUpperCase());
          delete autopilotRun.parkedInfo[String(reqId).toUpperCase()];
        }
        if (released) {
          fsSync.writeFileSync(statePath, JSON.stringify(released, null, 2));
          echo(`${reqId}: released from the autopilot's parked REQs — /autopilot retries it.`);
        }
      } catch { /* no autopilot state */ }
    }
    else if (!rejected.length) echo(`${reqId}: the tests and ci/ match the lock, nothing to accept.`);
    if (rejected.length) echo(`✖ ${reqId}: not accepted, they remove or weaken checks — restore them or re-run /kit ${reqId}: ${rejected.join(', ')}`);
    if (rejected.length && proposal?.applied && !res?.accepted?.length) {
      echo(`${reqId}: the proposed test change was undone (${revertAppliedTestFix(wsRoot.fsPath, proposal.applied)}).`);
    }
  } catch (e) {
    echo(`✖ ${reqId}: acceptance failed (${String(e?.message || e).split('\n')[0]})`);
  } finally {
    clikeChatPanel?.webview.postMessage({ type: 'busy', on: false, force: true });
  }
}

function harperCancelled() {
  return !!(harperAbortController && harperAbortController.signal.aborted);
}
/** The chat's Cancel (and MCP cancel_run): stop the request, the eval it runs and every local agent. */
function cancelHarperWork() {
  if (autopilotRun) autopilotRun.stop = 'cancel';
  if (inflightController) inflightController.abort();
  inflightController = null;
  if (harperAbortController) harperAbortController.abort();
  if (activeChatAgentChild) {
    terminateProcessTree(activeChatAgentChild);
    activeChatAgentChild = null;
  }
  return terminateActiveAgents();
}
// the agent CLI answering the current chat message (Cancel terminates it)
let activeChatAgentChild = null;

const {
  pruneLocalAgentCompleteArtifacts,
} = require('./local-agent-artifacts');

// OpenCode with CLike's catalog: the environment that makes the catalog's local models OpenCode models
// (clike/<name>), the models OpenCode then accepts, and the reason when it cannot be used.
async function opencodeState({ force = false } = {}) {
  await loginPathReady;
  const { settings: { command: key }, defaults } = findAgent('opencode');
  const command = vscode.workspace.getConfiguration('clike').get(key, defaults.command) || defaults.command;
  const doc = await fetchOpencodeConfig(fetchJson, serviceBaseUrls().orchestrator, { force });
  const env = opencodeEnv(doc);
  const listed = await listOpencodeModels({ command, env, force });
  return { doc, env, models: listed.models || null, problem: opencodeProblem(listed, command) };
}

async function executeLocalAgentPackage({
  localAgentPackage,
  phase,
  reqId,
  runId,
  executionPreference,
  settings,
  wsroot,
  headers,
  harperTimeout,
  panel,
  out,
  kitStage = null,
}) {
  const phaseForAgent = String(localAgentPackage?.phase || phase || '').trim().toLowerCase();
  const isFinalize = phaseForAgent === 'finalize';
  const isExtend = phaseForAgent === 'extend';
  const isDocumentPhase = isDocumentLocalAgentPhase(phaseForAgent);
  const reqForAgent = (isFinalize || isExtend || isDocumentPhase)
    ? String(localAgentPackage?.req_id || reqId || 'SOLUTION').trim().toUpperCase()
    : String(localAgentPackage?.req_id || reqId || '').trim().toUpperCase();

  if (!reqForAgent) {
    throw new Error('Invalid local-agent package: missing req_id.');
  }

  const invocation = localAgentPackage.invocation || {};
  const selectedExecutor = normalizeLocalAgentExecutor(
    invocation.executor || localAgentPackage.executor_hint || 'auto'
  );

  if (!selectedExecutor || selectedExecutor === 'auto') {
    throw new Error(
      'Invalid local-agent package: orchestrator did not provide a concrete executor.'
    );
  }

  const executorConfig = getExecutorConfig(selectedExecutor, settings);
  const executorLabel = buildLocalAgentDisplayLabel(selectedExecutor);
  await loginPathReady;
  const availability = detectLocalAgentAvailability(settings);
  const executorAvailable = !!availability?.[selectedExecutor]?.available;

  if (!executorConfig || !executorConfig.enabled || !executorAvailable) {
    const why = !executorConfig || !executorConfig.enabled
      ? `it is turned off in the settings (${enabledSettingKey(selectedExecutor, settings)})`
      : `${executorConfig.command} is not on the PATH`;
    throw new Error(
      `${executorLabel} cannot run this phase: ${why}. Install it or choose another agent (/agent-default). ` +
      `availability=${JSON.stringify(availability?.[selectedExecutor] || {})}`
    );
  }
  assertAgentModelValid(selectedExecutor, executorConfig);
  // OpenCode: the catalog's local models are its models too (clike/<name>), and its model is checked
  // against the list it really accepts, before the run
  // only the MCP servers of clike.localAgent.phaseMcpServers are loaded into the run (agent-mcp-isolation.js)
  const mcpIsolation = phaseMcpIsolation(
    selectedExecutor,
    configuredMcpServers(selectedExecutor, toFsPath(wsroot), { command: executorConfig.command }),
    settings.phaseMcpServers,
  );
  if (mcpIsolation.dropped.length || mcpIsolation.kept.length) {
    log(`[harperRun][agent] MCP servers: kept=${mcpIsolation.kept.join(',') || '-'} left out=${mcpIsolation.dropped.join(',') || '-'}`);
  }
  let agentEnv = {};
  if (selectedExecutor === 'opencode') {
    const oc = await opencodeState();
    agentEnv = {
      ...opencodeEnv(oc.doc, process.env, { mcp: mcpIsolation.opencodeMcp }),
      // the project's skills from .agents/skills only: .claude/skills holds the same ones (OpenCode read each
      // twice) and ~/.claude/skills the user's own, which a phase run does not take
      OPENCODE_DISABLE_CLAUDE_CODE_SKILLS: '1',
    };
    const check = validateAgentModel({ executorId: 'opencode', model: executorConfig.model, opencodeModels: oc.models });
    if (!check.ok) {
      const error = new Error(`${check.code}: ${check.message}`);
      error.code = check.code;
      throw error;
    }
  }

  // only the flags CLike knows pass from the package; a wider permission only from the developer's settings
  const { args: invocationArgs, dropped: droppedArgs } = sanitizeInvocationArgs(selectedExecutor, invocation.args, settings);
  if (droppedArgs.length) {
    log(`[harperRun][agent] ignored agent flags from the package: ${droppedArgs.join(' ')}`);
    panel.webview.postMessage({ type: 'echo', message: `⚠ CLike ignored agent flags it does not allow from the orchestrator: ${droppedArgs.join(' ')}` });
  }
  const promptTransport = String(invocation.prompt_transport || '').trim();
  let launcherArgs = invocationArgs;
  let selectedCodexSandboxMode = '';

  const packageFiles = Array.isArray(localAgentPackage.package_files)
    ? localAgentPackage.package_files
    : [];

  if (packageFiles.length) {
    // CLike-written context files end with a newline (KIT format checks scan the KIT tree)
    await saveGeneratedFiles(packageFiles.map((f) => (
      typeof f?.content === 'string' && f.content && !f.content.endsWith('\n') ? { ...f, content: `${f.content}\n` } : f
    )));
    log(`[harperRun][agent] wrote orchestrator package files=${packageFiles.length} phase=${phaseForAgent}`);
  }

  const promptContent = String(localAgentPackage.prompt_content || '').trim();
  if (!promptContent) {
    throw new Error('Local agent package does not contain prompt_content.');
  }

  if (selectedExecutor === 'gpt_codex') {
    const codexLaunch = buildCodexArgsForLocalAgent({
      argsBeforePrompt: invocationArgs,
      phase: phaseForAgent,
      reqId: reqForAgent,
      configuredSandboxMode: settings.codexSandboxMode || 'auto',
      allowedWriteRoots: localAgentPackage.allowed_write_roots || [],
    });
    launcherArgs = codexLaunch.args;
    selectedCodexSandboxMode = codexLaunch.sandboxMode;

    assertLocalAgentWritePreflight({
      phase: phaseForAgent,
      reqId: reqForAgent,
      executorId: selectedExecutor,
      sandboxMode: selectedCodexSandboxMode,
      allowedWriteRoots: localAgentPackage.allowed_write_roots || [],
    });

    log(
      `[harperRun][agent] codex sandbox=${selectedCodexSandboxMode} ` +
      `source=${codexLaunch.sandboxModeSource} phase=${phaseForAgent} req=${reqForAgent}`
    );
  }

  panel.webview.postMessage({
    type: 'echo',
    message:
      `🤖 ${executorLabel} local ${phaseForAgent.toUpperCase()} package received for ${reqForAgent}. ` +
      `CLike remains the workflow owner; the agent is the local actuator/hardener.`
  });

  // Eval checks the agent can re-run in the real sandbox during this run (repair, finalize).
  const evalCheck = localAgentPackage.eval_check && localAgentPackage.eval_check.profile ? localAgentPackage.eval_check : null;
  let evalCheckBridge = null;
  if (evalCheck) {
    evalCheckBridge = startEvalCheckBridge({
      workspaceRoot: toFsPath(wsroot),
      maxRuns: Number(evalCheck.max_runs || 8),
      runChecks: (checks) => postEvalChecks(evalCheck.profile, wsroot, reqForAgent, checks, { agentCheck: true }),
      // lockfiles the agent cannot resolve without network (uv.lock, package-lock.json)
      runLock: (manifest) => postEvalLock(wsroot, manifest),
      reqId: reqForAgent,
      log,
      targets: Array.isArray(evalCheck.targets) ? evalCheck.targets : [],
      regression: Array.isArray(evalCheck.regression) ? evalCheck.regression : [],
      // a repair's changes to existing (locked) tests are governed after the run: the agent is told
      // (a KIT being written has no locked tests yet, unless acceptance-first locked them)
      ...(phaseForAgent === 'kit' && reqForAgent && (evalCheck.stage !== 'kit' || evalCheck.locked) ? { testRoot: `runs/kit/${reqForAgent}/test` } : {}),
    });
    launcherArgs = agentArgsForEvalCheck(selectedExecutor, launcherArgs);
    panel.webview.postMessage({
      type: 'echo',
      message: evalCheck.stage === 'kit'
        ? `🔁 ${executorLabel} runs the KIT's checks in the CLike eval sandbox before finishing (up to ${evalCheck.max_runs} runs), so the first eval passes.`
        : `🔁 ${executorLabel} can re-run the failed checks in the CLike eval sandbox during this repair (up to ${evalCheck.max_runs || 8} runs).`,
    });
  }

  // an auto-eval repair resumes the agent session of the REQ's KIT (forked): warm context and cache
  const packageKitStage = String(localAgentPackage.kit_stage || '');
  if (phaseForAgent === 'kit' && (packageKitStage === 'repair' || localAgentPackage.repair === true) && vscode.workspace.getConfiguration('clike').get('localAgent.resumeRepairs', true)) {
    const sessionId = sessionToResume(clikeExtensionContext?.workspaceState.get(KIT_SESSIONS_KEY) || {}, reqForAgent, selectedExecutor);
    if (sessionId) {
      launcherArgs = resumeArgs(selectedExecutor, launcherArgs, sessionId);
      log(`[harperRun][agent] repair of ${reqForAgent} resumes the KIT session ${sessionId}`);
      panel.webview.postMessage({ type: 'echo', message: `♻ ${executorLabel} repairs ${reqForAgent} in the session that wrote its KIT (it already knows the code).` });
    }
  }
  // the project's CLike skills stay installed and current as native skills of the agent
  if (vscode.workspace.getConfiguration('clike').get('agentSkills.autoSync', true)) {
    try {
      const synced = syncAgentSkills(toFsPath(wsroot));
      if (synced.written.length) out.appendLine(`[agentSkills] synced ${synced.written.join(', ')}`);
    } catch (e) {
      out.appendLine(`[agentSkills] sync failed: ${e?.message || e}`);
    }
  }
  // Claude Code: what a permission rule sends to a person (an organisation's `ask` rules on scripts, Dockerfile,
  // lockfiles) is answered by CLike instead of denied unanswered (agent-approvals.js createPhaseApprovalGate)
  let approvalServer = null;
  if (selectedExecutor === 'claude_code') {
    const roots = Array.isArray(localAgentPackage.allowed_write_roots) && localAgentPackage.allowed_write_roots.length
      ? localAgentPackage.allowed_write_roots : agentWriteScope(phaseForAgent, reqForAgent);
    approvalServer = await startClaudeApprovalServer(createPhaseApprovalGate({
      mode: settings.agentChatApprovals,
      ask: (request) => askAgentChatApproval({ ...request, executorLabel }),
      workspaceRoot: toFsPath(wsroot),
      writeRoots: roots,
      isSensitive,
      onEvent: (text, request) => {
        log(`[harperRun][agent][approval] ${text}`);
        // the chat shows the file decisions; a denied command was always denied in a phase run (log only)
        if (request.kind === 'edit') panel.webview.postMessage({ type: 'echo', message: `🔐 ${executorLabel}: ${text}` });
      },
    }));
  }
  const agentStartedAt = Date.now();
  let agentResult;
  let timedOut = null;
  // after a timeout, an output check failure says so and names the setting to raise
  const unlessTimedOut = (message) => (timedOut
    ? `${executorLabel} timed out after ${timedOut.timeoutMinutes} minute(s) before finishing (${message}). ` +
      `The files it wrote are kept; raise ${timeoutSettingKey(selectedExecutor)} and re-run.`
    : message);
  try {
    agentResult = await runLocalAgentSync({
      workspaceRootUri: wsroot,
      prompt: promptContent,
      executorId: selectedExecutor,
      // during /eval the CLike guard hook refuses writes to the REQ's tests and CI
      extraEnv: { ...agentEnv, ...lockedRootsEnv(phaseForAgent, reqForAgent) },
      // E1: what the agent wrote anywhere: sensitive paths fail the run, others outside the phase are reported
      guardWrites: true,
      allowedRoots: agentWriteScope(phaseForAgent, reqForAgent),
      command: executorConfig.command,
      // clike.claudeCode.model / clike.localAgent.codex.model apply to Harper phases too
      argsBeforePrompt: withIsolatedMcp(selectedExecutor, withMachineReadableOutput(selectedExecutor, [
        ...launcherArgs,
        ...(launcherArgs.includes('--model') ? [] : buildLocalAgentModelArgs(selectedExecutor, executorConfig)),
        // the reasoning depth of a Harper phase (Codex high by default; Claude Code its own default)
        ...buildLocalAgentEffortArgs(selectedExecutor, executorConfig, launcherArgs),
      ]), mcpIsolation).concat(approvalServer ? approvalServer.args : []), // after the isolation: it skips a list with --mcp-config
      promptTransport,
      // the time spent waiting for eval checks in the sandbox does not eat the agent's own budget
      timeoutMinutes: agentTimeoutMinutes(Number(invocation.timeout_seconds || 1800) / 60, evalCheck),
      out,
      // what the agent does while it works (tools, files, commands): the run card's "now" line
      onStdoutLine: (() => {
        const parser = createAgentStreamParser(normalizeLocalAgentExecutor(selectedExecutor));
        return (line) => {
          for (const ev of parser.feed(line)) {
            if (ev.kind === 'tool') runFeedLive(`🤖 ${executorLabel}: ${ev.label}`);
            else if (ev.kind === 'delta' && String(ev.text || '').trim()) {
              runFeedLive(`🤖 ${executorLabel}: ${String(ev.text).trim().split('\n').pop().slice(0, 160)}`);
            }
          }
        };
      })(),
    });
  } catch (err) {
    // A timeout is a time budget, not a verdict: what the agent wrote goes through the
    // same output validation, orchestrator normalization and eval as a finished run.
    if (!err || err.code !== 'LOCAL_AGENT_TIMEOUT') throw err;
    timedOut = err;
    agentResult = { exitCode: 124, stdout: err.stdout || '', stderr: err.stderr || '', writes: err.writes };
    log(`[harperRun][agent] ${selectedExecutor} timed out after ${err.timeoutMinutes} min; checking the outputs it wrote`);
    panel.webview.postMessage({
      type: 'echo',
      message: `⏱️ ${executorLabel} timed out after ${err.timeoutMinutes} minute(s). CLike checks the files it wrote: ` +
        `if the required outputs are there the run continues, otherwise raise ${timeoutSettingKey(selectedExecutor)} and re-run.`,
    });
  } finally {
    if (evalCheckBridge) {
      log(`[evalCheck] agent used ${evalCheckBridge.runs} eval-check run(s)`);
      evalCheckBridge.stop();
    }
    if (approvalServer) await approvalServer.close();
  }
  const outsideWrites = agentResult?.writes?.outside || [];
  if (outsideWrites.length) {
    const shown = outsideWrites.slice(0, 12).join(', ') + (outsideWrites.length > 12 ? `, … (${outsideWrites.length} in all)` : '');
    log(`[harperRun][agent] writes outside the phase scope: ${outsideWrites.join(', ')}`);
    panel.webview.postMessage({ type: 'echo', message:
      `⚠ ${executorLabel} also changed files outside what /${phaseForAgent} writes: ${shown}. ` +
      'They are not part of this phase and CLike does not commit them: review them (git status).' });
  }
  // the KIT session of this REQ, for the repairs that follow (generate, acceptance and repair runs)
  if (phaseForAgent === 'kit' && reqForAgent && clikeExtensionContext) {
    try {
      const sessionId = extractSessionId(selectedExecutor, agentResult.stdout);
      if (sessionId) {
        const store = rememberSession(clikeExtensionContext.workspaceState.get(KIT_SESSIONS_KEY) || {}, reqForAgent, selectedExecutor, sessionId);
        await clikeExtensionContext.workspaceState.update(KIT_SESSIONS_KEY, store);
      }
    } catch (e) {
      log(`[harperRun][agent] KIT session not recorded: ${e?.message || e}`);
    }
  }
  // a stream-json run: from here on its stdout is the result envelope, as before the stream
  agentResult.stdout = normalizeAgentStdout(selectedExecutor, agentResult.stdout);
  // Cancel stopped the agent: nothing it left half-written goes to the orchestrator
  if (harperCancelled()) throw new Error(`${executorLabel} run cancelled by user.`);
  // Usage/cost/model of the run; downstream code keeps reading plain text.
  const agentRun = parseLocalAgentRun(selectedExecutor, agentResult.stdout, {
    durationMs: Date.now() - agentStartedAt,
    fallbackModel: executorConfig.model || '',
  });
  const rawAgentStdout = agentResult.stdout || '';
  agentResult.stdout = agentRun.text;
  log(`[harperRun][agent][telemetry] ${JSON.stringify(agentRun.telemetry)}`);
  agentRunTelemetry.set(runId, { ...agentRun.telemetry, req_id: reqForAgent });

  const candidateFiles = (isFinalize)
    ? await collectFinalizeCandidateFiles(wsroot, { baseline: finalizeVerify.readDirtyBaseline(toFsPath(wsroot)) })
    : (isExtend || isDocumentPhase)
      ? []
      : await collectReqCandidateFiles(wsroot, reqForAgent);

  const candidateArtifacts = isFinalize
    ? await collectFinalizeCandidateFileArtifacts(wsroot, { baseline: finalizeVerify.readDirtyBaseline(toFsPath(wsroot)) })
    : isDocumentPhase
      ? await collectDocumentPhaseCandidateFileArtifacts(
        wsroot,
        phaseForAgent,
        localAgentPackage.active_output_contract || null,
        agentStartedAt
      )
      : isExtend
        ? await collectExtendCandidateFileArtifacts(wsroot, agentStartedAt)
        : await collectReqCandidateFileArtifacts(wsroot, reqForAgent);

  log(
    `[harperRun][agent] completed executor=${selectedExecutor} ` +
    `phase=${phaseForAgent} req=${reqForAgent} files=${candidateFiles.length} artifacts=${candidateArtifacts.length}`
  );

  if (!candidateArtifacts.length) {
    if (timedOut) throw timedOut;
    // The agent may have exited 0 yet been blocked (auth/login) or unable to read
    // a required source. Surface that precise cause instead of a generic empty
    // result, and never treat a blocked run as successful artifact generation.
    const blocked = classifyBlockedLocalAgentOutput({
      stdout: agentResult.stdout || '',
      stderr: agentResult.stderr || '',
    });
    if (blocked) {
      log(
        `[harperRun][agent] local-agent blocked phase=${phaseForAgent} ` +
        `code=${blocked.code} evidence=${JSON.stringify(blocked.evidence)}`
      );
      const blockedError = new Error(`${blocked.code}: ${blocked.message}`);
      blockedError.code = blocked.code;
      throw blockedError;
    }

    const failedRun = describeFailedLocalAgentRun({
      exitCode: agentResult.exitCode,
      stderr: agentResult.stderr || '',
      stdout: rawAgentStdout,
      executorLabel,
    });
    if (failedRun) {
      log(`[harperRun][agent] local-agent failed phase=${phaseForAgent} ${failedRun.message}`);
      const failedError = new Error(`${failedRun.code}: ${failedRun.message}`);
      failedError.code = failedRun.code;
      throw failedError;
    }

    const expectedRoot = isFinalize
      ? 'README.md, docs/harper, scripts, src, or runtime manifests'
      : (isExtend || isDocumentPhase)
        ? 'docs/harper/'
        : `runs/kit/${reqForAgent}/`;
    throw new Error(
      `${executorLabel} completed without returning readable candidate artifacts under ${expectedRoot}`
    );
  }

  // Files written, but the agent exited with an error (the model at capacity, a rate limit, a
  // crash): an incomplete result is never the phase's output, nor committed.
  const interrupted = timedOut ? null : describeInterruptedLocalAgentRun({
    exitCode: agentResult.exitCode,
    stderr: agentResult.stderr || '',
    stdout: rawAgentStdout,
    executorLabel,
    isError: agentRun.isError === true,
  });
  if (interrupted) {
    log(`[harperRun][agent] local-agent interrupted phase=${phaseForAgent} ${interrupted.message}`);
    const interruptedError = new Error(`${interrupted.code}: ${interrupted.message}`);
    interruptedError.code = interrupted.code;
    throw interruptedError;
  }

  const completeArtifacts = pruneLocalAgentCompleteArtifacts(
    candidateArtifacts,
    phaseForAgent,
    reqForAgent
  );

  log(
    `[harperRun][agent] local-agent/complete artifact pruning ` +
    `phase=${phaseForAgent} req=${reqForAgent} ` +
    `original=${completeArtifacts.original_count} ` +
    `filtered=${completeArtifacts.filtered_count} ` +
    `kept=${completeArtifacts.kept_count} ` +
    `chars=${completeArtifacts.total_chars} ` +
    `truncated=${completeArtifacts.truncated}`
  );
  if (completeArtifacts.truncated) {
    log(`[harperRun][agent] artifacts over the size budget, not sent: ${completeArtifacts.dropped.slice(0, 20).join(', ')}`);
  }

  if (!completeArtifacts.files.length) {
    throw new Error(unlessTimedOut(
      `${executorLabel} completed but no safe local-agent/complete artifacts remained after filtering. ` +
      `original=${completeArtifacts.original_count}`
    ));
  }

  if (['kit', 'eval', 'finalize', 'idea', 'spec', 'plan', 'extend'].includes(phaseForAgent)) {
    try {
      validateLocalAgentRequiredOutputs({
        phase: phaseForAgent,
        reqId: reqForAgent,
        artifacts: completeArtifacts.files,
        kitStage,
        outputContract: isDocumentPhase ? (localAgentPackage.active_output_contract || null) : null,
        allowedWriteRoots: Array.isArray(localAgentPackage.allowed_write_roots) ? localAgentPackage.allowed_write_roots : [],
        forbiddenPaths: Array.isArray(localAgentPackage.forbidden_paths) ? localAgentPackage.forbidden_paths : [],
      });
    } catch (err) {
      if (timedOut) err.message = unlessTimedOut(err.message);
      throw err;
    }
  }

  const completeBody = {
    phase: phaseForAgent,
    req_id: reqForAgent,
    runId,
    executionPreference,
    localAgentExecutor: selectedExecutor,
    // The orchestrator re-derives the BMAD companion paths from its manifest.
    methodology: localAgentPackage.active_output_contract?.methodology || null,
    methodology_agent: localAgentPackage.active_output_contract?.agent || null,
    allowed_write_roots: Array.isArray(localAgentPackage.allowed_write_roots)
      ? localAgentPackage.allowed_write_roots
      : [],
    forbidden_paths: Array.isArray(localAgentPackage.forbidden_paths)
      ? localAgentPackage.forbidden_paths
      : [],
    infra_profile: localAgentPackage.infra_profile || null,
    runtime_service_profile: localAgentPackage.runtime_service_profile || null,
    cloud_provisioning_profile: localAgentPackage.cloud_provisioning_profile || null,
    available_capabilities: localAgentPackage.available_capabilities || null,
    capability_metadata: localAgentPackage.capability_metadata || null,
    exit_code: agentResult.exitCode,
    stdout: agentResult.stdout || '',
    stderr: agentResult.stderr || '',
    files: completeArtifacts.files,
    // every path of the candidate, before pruning: the required outputs are checked against it
    present_paths: (Array.isArray(candidateArtifacts) ? candidateArtifacts : []).map((a) => a && a.path).filter(Boolean),
    kit_stage: packageKitStage || null,
    // Finalize reuses the promoted code: the unchanged sources are the evidence of an existing
    // database/auth boundary the agent did not need to return.
    existing_source_files: phaseForAgent === 'finalize'
      ? collectExistingSourceEvidence(toFsPath(wsroot), (completeArtifacts.files || []).map((f) => f.path))
      : undefined,
    project_id: getProjectId(),
    project_name: getProjectNameFromWorkspace() || null,
    telemetry: agentRun.telemetry,
    artifact_pruning: {
      original_count: completeArtifacts.original_count,
      filtered_count: completeArtifacts.filtered_count,
      kept_count: completeArtifacts.kept_count,
      total_chars: completeArtifacts.total_chars,
      truncated: completeArtifacts.truncated,
    },
  };

  const completeGateway = await callHarper('local-agent/complete', completeBody, headers, {
    timeoutMs: 1000 * 60 * harperTimeout,
    signal: harperSignal(),
  });

  const completeOut = completeGateway.out;
  if (Array.isArray(completeOut?.format_fixes) && completeOut.format_fixes.length) {
    // safe mechanical lint fixes (e.g. import order) computed by the orchestrator, written before
    // the first eval locks the acceptance surface
    await saveGeneratedFiles(completeOut.format_fixes, { phase: phaseForAgent, runId });
    log(`[harperRun][agent] applied ${completeOut.format_fixes.length} format fix(es)`);
  }
  if (completeOut && !completeOut.telemetry) completeOut.telemetry = agentRun.telemetry;
  if (completeOut && !completeOut.usage) completeOut.usage = agentRun.telemetry.usage;

  if (!completeOut?.ok) {
    throw new Error(unlessTimedOut(rejectedAgentResultMessage(completeOut, agentRun.telemetry.denied_writes, toFsPath(wsroot))));
  }

  panel.webview.postMessage({
    type: 'echo',
    message: timedOut
      ? `✅ ${executorLabel} local ${phaseForAgent.toUpperCase()} normalized by orchestrator for ${reqForAgent} ` +
        `(the agent timed out, but its required outputs were complete).`
      : `✅ ${executorLabel} local ${phaseForAgent.toUpperCase()} normalized by orchestrator for ${reqForAgent}.`
  });
  const denied = deniedWritesMessage(agentRun.telemetry.denied_writes, toFsPath(wsroot));
  if (denied) panel.webview.postMessage({ type: 'echo', message: `⚠ ${denied}` });

  return completeOut;
}

// Invocation args for the standalone free/coding local-agent flows. Free (Q&A)
// runs read-only (no file edits); coding lets the agent write under the
// orchestrator-provided output_root.

// Badge shown next to a local-agent answer (mirrors how the cloud path shows
// the model name). The user requested 'agent-claude' / 'agent-codex'.
function localAgentBadge(executorId) {
  return (findAgent(executorId) || AGENTS[0]).badge;
}

// Coding-mode approval asked to the developer: 'allow' | 'allowAll' | 'deny' (closing = deny).
async function askAgentChatApproval({ executorLabel, kind, summary, paths }) {
  const what = kind === 'edit' ? 'edit files' : kind === 'command' ? 'run a command' : 'use a tool';
  const detail = [String(summary || ''), ...(paths || []).map((p) => `• ${p}`)].filter(Boolean).join('\n');
  const choice = await vscode.window.showWarningMessage(
    `${executorLabel} wants to ${what}`,
    { modal: true, detail },
    'Allow',
    'Allow all this turn',
    'Deny',
  );
  if (choice === 'Allow') return 'allow';
  if (choice === 'Allow all this turn') return 'allowAll';
  return 'deny';
}

// Run the free/coding local-agent package returned by the orchestrator.
// Returns { mode, badge, answer?, synthesis, stdout, files? }.
async function runLocalChatAgent({ pkg, executorId, settings, wsrootUri, out, session = null, onEvent = null, onSpawn = null, askApproval = null }) {
  const mode = String(pkg.mode || 'free').toLowerCase();
  const executorConfig = getExecutorConfig(executorId, settings);
  const executorLabel = buildLocalAgentDisplayLabel(executorId);
  const badge = localAgentBadge(executorId);
  const prompt = String(pkg.prompt || '').trim();
  if (!prompt) throw new Error('Local execution package is missing a prompt.');
  assertAgentModelValid(executorId, executorConfig);

  const timeoutMinutes = executorConfig.timeoutMinutes;
  const parser = createAgentStreamParser(executorId);
  let streamResult = null;
  let streamError = '';
  let sessionId = (session && session.id) || '';
  let toolEvents = 0;
  const handleEvent = (event) => {
    if (event.kind === 'tool') toolEvents += 1;
    if (event.kind === 'session') sessionId = event.id;
    if (event.kind === 'result') streamResult = event;
    if (event.kind === 'error') streamError = event.text;
    if (typeof onEvent === 'function') onEvent(event);
  };

  // With approvals each edit/command of the agent is asked (agent-approvals.js).
  // Coding and Harper write under pkg.output_root; Free stays read-only.
  const writable = (mode === 'coding' || mode === 'harper') && !!pkg.output_root;
  // OpenCode's governance is its permission configuration (below): edits only under the output root
  const approvals = writable && settings.agentChatApprovals === 'ask' && typeof askApproval === 'function' && executorId !== 'opencode';
  // where the agent may write: the generated area (generated/), not only this message's folder
  const generatedArea = String(pkg.output_root || '').replace(/\\/g, '/').split('/').filter(Boolean)[0] || '';
  // OpenCode: the catalog's local models, the mode's permissions, and its model checked before the run
  let agentEnv = {};
  if (executorId === 'opencode') {
    const oc = await opencodeState();
    const check = validateAgentModel({ executorId, model: executorConfig.model, opencodeModels: oc.models });
    if (!check.ok) {
      const error = new Error(`${check.code}: ${check.message}`);
      error.code = check.code;
      throw error;
    }
    agentEnv = opencodeEnv(oc.doc, process.env, { permission: opencodeModePermission(mode, writable ? pkg.output_root : '') });
  }
  let approvalServer = null;
  let codexTurn = null;
  let argsBeforePrompt = buildAgentChatArgs({
    executorId,
    mode,
    executorConfig,
    modelArgs: buildLocalAgentModelArgs(executorId, executorConfig),
    session,
    approvals,
  });
  if (approvals) {
    const decide = createApprovalGate({
      ask: (request) => askApproval({ ...request, executorLabel }),
      workspaceRoot: wsrootUri.fsPath,
      writeRoot: path.join(wsrootUri.fsPath, generatedArea || 'generated'),
      onEvent: handleEvent,
    });
    if (executorId === 'claude_code') {
      approvalServer = await startClaudeApprovalServer(decide);
      argsBeforePrompt = [...argsBeforePrompt, ...approvalServer.args];
    } else {
      codexTurn = createCodexAppServerTurn({
        cwd: wsrootUri.fsPath,
        prompt,
        session,
        model: String(executorConfig.model || '').trim(),
        sandbox: 'workspace-write',
        approvalPolicy: 'untrusted',
        decide,
        onEvent: handleEvent,
        clientVersion: String(require('./package.json').version || '1'),
      });
      argsBeforePrompt = ['app-server'];
    }
  }

  let agentChild = null;
  let agentResult;
  const agentStartedAt = Date.now();
  try {
    const running = runLocalAgentSync({
      workspaceRootUri: wsrootUri,
      prompt,
      executorId,
      command: executorConfig.command,
      argsBeforePrompt,
      timeoutMinutes,
      out,
      extraEnv: agentEnv,
      // approvals off (auto): what the agent wrote is checked after the run as in the Harper phases —
      // sensitive paths fail it, files outside the output root are reported (agent-write-guard.js).
      // OpenCode is bounded by its own permissions; with approvals each write was already asked.
      guardWrites: writable && !approvals && executorId !== 'opencode',
      allowedRoots: writable && generatedArea ? [generatedArea] : [],
      onSpawn: (child) => {
        agentChild = child;
        if (typeof onSpawn === 'function') onSpawn(child);
      },
      onStdin: codexTurn ? (stdin) => codexTurn.attach(stdin) : null,
      onStdoutLine: codexTurn
        ? (line) => codexTurn.feed(line)
        : (line) => { for (const event of parser.feed(line)) handleEvent(event); },
    });
    if (codexTurn) {
      // app-server keeps running after the turn: stop it once the turn is over
      codexTurn.done.then(() => setTimeout(() => {
        if (agentChild && agentChild.exitCode === null) terminateProcessTree(agentChild);
      }, 2000));
    }
    agentResult = await running;
    if (codexTurn) codexTurn.closed(agentResult.exitCode);
  } finally {
    if (approvalServer) await approvalServer.close();
  }

  const stdout = agentResult.stdout || '';
  const stderr = agentResult.stderr || '';
  // files the agent changed outside the output root (approvals off): the chat says which
  const outsideWrites = (agentResult.writes && agentResult.writes.outside) || [];
  // the files of this run: this message's folder, else what the agent changed during the run anywhere in the
  // generated area (it went on with the files of an earlier message)
  // the folder the files are in: this message's, or the generated area when the agent used an earlier one
  function filesRoot(paths) {
    const own = String(pkg.output_root || '');
    return paths.every((p) => p.startsWith(own + '/')) ? own : generatedArea;
  }
  async function chatAgentFiles() {
    const own = await collectGeneratedFilePaths(wsrootUri, pkg.output_root);
    if (own.length || !generatedArea || generatedArea === String(pkg.output_root)) return own;
    return collectGeneratedFilePaths(wsrootUri, generatedArea, { sinceMs: agentStartedAt - 1000 });
  }

  // Determine the model actually used. Claude reports it in the JSON envelope
  // (authoritative, also reflects any fallback model); Codex has no machine
  // -readable model list, so the model used is the one we pinned via --model.
  const usedModel = String(
    (streamResult && streamResult.model) || (executorConfig && executorConfig.model) || ''
  ).trim();
  if (out && typeof out.appendLine === 'function' && usedModel) {
    out.appendLine(`[CLike] [local-agent:${executorId}] model_used=${usedModel}`);
  }

  if (mode === 'coding') {
    const paths = await chatAgentFiles();
    if (!paths.length) {
      const blocked = classifyBlockedLocalAgentOutput({ stdout, stderr });
      if (blocked) throw new Error(`${blocked.code}: ${blocked.message}`);
      // a model that only wrote text (it imitated an earlier answer instead of using its write tool)
      if (!toolEvents) {
        throw new Error(`${executorLabel} replied with text only and wrote no file: the model did not use its write tool. ` +
          'Send the request again, or start without the earlier turns (＋ New chat), or choose a stronger model (Agent model).');
      }
      throw new Error(`${executorLabel} completed without generating any files under ${pkg.output_root}/.`);
    }
    const synthesis =
      `Generated ${paths.length} file(s) under ${filesRoot(paths)}/:\n` +
      paths.map(p => '- ' + p).join('\n');
    return { mode, badge, model: usedModel, synthesis, stdout, sessionId, files: paths.map(p => ({ path: p })), outsideWrites };
  }

  // free (Q&A) and harper: the answer text; harper also lists the files it wrote.
  const answer = String((streamResult && streamResult.text) || parser.text() || '').trim();
  const harperFiles = mode === 'harper' && pkg.output_root ? await chatAgentFiles() : [];
  if (mode === 'harper' && (answer || harperFiles.length)) {
    const where = harperFiles.length ? `, wrote ${harperFiles.length} file(s) under ${filesRoot(harperFiles)}/` : '';
    const synthesis = `${executorLabel} answered locally${usedModel ? ` using ${usedModel}` : ''}${where} (exit=${agentResult.exitCode}).`;
    return {
      mode, badge, model: usedModel, answer: answer || synthesis, synthesis, stdout, sessionId,
      files: harperFiles.map(p => ({ path: p })), outsideWrites,
    };
  }
  if (!answer) {
    const blocked = classifyBlockedLocalAgentOutput({ stdout, stderr });
    if (blocked) throw new Error(`${blocked.code}: ${blocked.message}`);
    throw new Error(`${executorLabel} returned no answer (exit=${agentResult.exitCode})${streamError ? ': ' + streamError : ''}.`);
  }
  const modelSuffix = usedModel ? ` using ${usedModel}` : '';
  const synthesis = `${executorLabel} answered locally${modelSuffix} (read-only, exit=${agentResult.exitCode}).`;
  return { mode, badge, model: usedModel, answer, synthesis, stdout, sessionId, outsideWrites };
}

// ---- Helpers for apply & path context ----
function buildApplyCtx(op) {
  const editor = vscode.window.activeTextEditor;
  if (!editor) throw new Error('No active editor');
  const doc = editor.document;
  const selectionText = editor.selection && !editor.selection.isEmpty
    ? doc.getText(editor.selection)
    : '';
  const uriStr = __clike_lastTargetUriCache || doc.uri.toString();

  return {
    targetUri: vscode.Uri.parse(uriStr),
    intent: mapOpToIntent(op),
    lang: doc.languageId || 'plaintext',
    selectionText
  };
}

// === DRY helpers ===
function rememberTargetUri(context) {
  const editor = getActiveEditorOrThrow();
  const uriStr = editor.document.uri.toString();
  __clike_lastTargetUriCache = uriStr; // always cache

  try {
    if (context && context.workspaceState && typeof context.workspaceState.update === 'function') {
      context.workspaceState.update('clike.lastTargetUri', uriStr);
    }
  } catch (_) {}
  return uriStr;
}

async function runApplyFromClipboard(context, label, { treatAsDiff = true } = {}) {
  const editor = getActiveEditorOrThrow();
  await rememberTargetUri(context);
  const input = await readSelectionOrClipboard(editor);
  if (!input || !input.trim()) throw new Error('Empty selection/clipboard.');
  const content = treatAsDiff ? input : extractCodeBlockOrPlain(input);
  await hardenedApplyFromString(context, content, { withPreview: true });
  vscode.window.setStatusBarMessage(`Clike: applied ${label}`, 3000);
}

/** Run a complete write action (build payload → POST → apply) */
async function runWriteCommand(context, op, label, { useContent = false } = {}) {
  await rememberTargetUri(context);

  const ctxDoc = currentDocContext();
  const payload = mapDocContextToPayload(ctxDoc, op, useContent);

  const { routes } = cfg();
  const resp = await postOrchestrator(routes.orchestrator.code, payload);

  if (!resp || !resp.ok) {
    const msg = (resp && resp.json && (resp.json.detail || resp.json.message)) || `HTTP ${resp && resp.status}`;
    return vscode.window.handleGaterrorMessage(`Clike ${label}: ${msg}`);
  }  
  vscode.window.setStatusBarMessage(`Clike ✓ ${op} applied`, 3000);
  vscode.window.showInformationMessage(`Clike: ${op} completato (${resp.json.source || 'embedded'})`);

  const applyCtx = buildApplyCtx(op);
  return applyOrchestratorResult(context, resp.json || {}, applyCtx);
}

// runtime feedback on AI settings
vscode.workspace.onDidChangeConfiguration((e) => {
  if (e.affectsConfiguration('clike.localAgent.codex.model') || e.affectsConfiguration('clike.claudeCode.model')) {
    reportInvalidAgentModels();
  }
  if (e.affectsConfiguration('clike')) reportIgnoredWorkspaceSettings();
  if (e.affectsConfiguration('clike.useAi') ||
      e.affectsConfiguration('clike.useAi.docstring') ||
      e.affectsConfiguration('clike.useAi.refactor')  ||
      e.affectsConfiguration('clike.useAi.tests')     ||
      e.affectsConfiguration('clike.useAi.fixErrors')) {
    const { useAiDocstring, useAiRefactor, useAiTests, useAiFixErrors } = cfg();
    out.appendLine(`[cfg] useAi: doc=${useAiDocstring} ref=${useAiRefactor} tests=${useAiTests} fix=${useAiFixErrors}`);
    vscode.window.setStatusBarMessage(`Clike settings updated (AI toggles)`, 2500);
  }
});

async function getHarperNextAction() {
  const wsroot = getWorkspaceRoot();
  if (!wsroot) {
    return {
      ok: false,
      action: 'no_workspace',
      message: 'No VS Code workspace is open.',
    };
  }

  const plan = await readPlanJson(wsroot);
  const reqs = Array.isArray(plan?.reqs) ? plan.reqs : [];

  if (!reqs.length) {
    return {
      ok: false,
      action: 'no_plan',
      message: 'docs/harper/plan.json is missing or has no reqs.',
    };
  }

  // the first open REQ whose dependencies are done (an in-progress one first); blocked otherwise
  return extensionMcp.nextActionFromPlan(reqs);
}

async function ensureClikeChatPanelForAgent() {
  if (clikeChatPanel && clikeChatPanel.webview) {
    return clikeChatPanel;
  }

  if (!clikeExtensionContext) {
    throw new Error('CLike extension context is not initialized.');
  }

  await vscode.commands.executeCommand('clike.openChat');

  if (!clikeChatPanel || !clikeChatPanel.webview) {
    throw new Error('Unable to open CLike chat panel.');
  }

  return clikeChatPanel;
}

/**
 * H2: run a Harper phase from an MCP client through the chat's governed flow (same handlers, same
 * lock/gate/write policy) and wait for it up to waitSeconds; longer runs keep going and are read
 * with harper_run_status(run_id).
 */

async function runHarperPhaseForMcp({ phase, reqId = '', fix = null, waitSeconds = 50, options = {} }) {
  await ensureClikeChatPanelForAgent();
  if (typeof clikeRunChatMessage !== 'function') throw new Error('CLike chat is not ready.');
  // one phase at a time: set here, before the chat handler takes its own lock
  if (autopilotRun) throw new Error('CLike autopilot is running: read it with harper_autopilot {action: "status"}, stop it with {action: "stop"}.');
  const runId = `mcp-${Date.now().toString(36)}-${Math.random().toString(16).slice(2, 6)}`;
  // claimed in the same step as the check: two MCP calls cannot both start
  const releaseRun = harperRun.busy ? null : externalRun.tryAcquire('mcp', runId);
  if (!releaseRun) {
    throw new Error(`CLike is running another Harper phase${externalRun.busy ? ` (${externalRun.describe()})` : ''}; retry when it ends (see harper_run_status).`);
  }
  let untap = () => {};
  let started = false;
  try {
    const isEdd = phase === 'eval' || phase === 'gate';
    // an MCP run has nobody in front of the modals: it confirms with confirm=true or stops with a reason
    const attachments = options.attachments && options.attachments.length ? await mcpWorkspaceAttachments(options.attachments) : [];
    const common = { attachments, __fromMcp: true, confirm: !!options.confirm };
    const msg = isEdd
      ? { type: 'harperEDD', cmd: phase, targets: [reqId], targetReqId: reqId, ...common, ...(fix ? { fix } : {}) }
      : {
          type: 'harperRun', cmd: phase, targets: reqId ? [reqId] : null, targetReqId: reqId || null, ...common,
          ...(options.methodology ? { methodology: options.methodology } : {}),
          ...(options.agent ? { agent: options.agent } : {}),
          ...(options.text ? { rawInput: options.text } : {}),
          ...(phase === 'idea' && options.extend ? {
            cmd: 'extend', extendMode: 'cascade', fromAttachment: attachments.length > 0, dryRun: !!options.dry_run,
            release: String(options.release || ''),
          } : {}),
        };
    const run = { run_id: runId, status: 'running', phase: msg.cmd, req_id: reqId || null, started_at: new Date().toISOString(), result: null };
    mcpRuns.set(runId, run);
    extensionMcp.pruneRuns(mcpRuns);
    // what the chat says during the run: the reason when a phase stops early
    const transcript = [];
    untap = chatTaps.add((m) => {
      if (m && (m.type === 'error' || m.type === 'echo') && m.message) transcript.push(String(m.message));
    });
    try {
      clikeChatPanel?.webview.postMessage({ type: 'echo', message: `▶ MCP ${msg.cmd.toUpperCase()}${reqId ? ' ' + reqId : ''} (requested by an external agent)` });
    } catch { /* the chat only mirrors the run */ }
    const finish = () => {
      untap();
      releaseRun();
    };
    const done = Promise.resolve(clikeRunChatMessage(msg)).then(() => {
      run.status = 'done';
      const base = isEdd
        ? { ok: !!msg.__report && msg.__report.status !== 'FAIL' && msg.__report.gate !== 'FAIL', ...(msg.__report || {}) }
        : { ok: msg.__result === 'ok', ...(msg.__outcome || {}), failed: msg.__result === 'failed' };
      if (!msg.__report && !msg.__result) {
        // stopped before running: say why (needs confirmation, missing input, blocked…)
        base.ok = false;
        base.reason = (msg.__outcome && msg.__outcome.error) || transcript.filter((t) => /not run|✖|blocked|cannot|required|missing/i.test(t)).slice(-3).join(' | ') || 'the phase did not run';
      }
      base.messages = transcript.slice(-8);
      run.result = base;
    }).catch((err) => {
      run.status = 'failed';
      run.result = { ok: false, error: String(err?.message || err), messages: transcript.slice(-8) };
    }).finally(finish);
    started = true;
    const waitMs = Math.max(0, Math.min(Number(waitSeconds) || 0, 600)) * 1000;
    await Promise.race([done, new Promise(resolve => setTimeout(resolve, waitMs))]);
    return { ...run };
  } catch (err) {
    // stopped before the phase started (attachments, the chat not ready): free the run here
    if (!started) { untap(); releaseRun(); }
    throw err;
  }
}

/** Cancel the phase an MCP client started (the same as the chat's Cancel). */
function cancelMcpRun(runId) {
  const run = mcpRuns.get(String(runId || '').trim());
  if (!run) throw new Error('Unknown run_id.');
  if (run.status !== 'running') return { ...run, cancelled: false, message: 'the run is not running' };
  cancelHarperWork();
  run.cancel_requested_at = new Date().toISOString();
  return { ...run, cancelled: true, message: 'cancel requested: the run stops at the next step (harper_run_status shows its end)' };
}

async function confirmOrMcp(msg, text, go) {
  if (msg && (msg.__fromMcp || msg.__unattended)) return msg.confirm === true;
  const choice = await vscode.window.showWarningMessage(text, { modal: true }, go);
  return choice === go;
}

async function runExtensionMcpTool(name, args = {}) {
  const tool = String(name || '').trim();

  if (tool === 'clike_extension_status') {
    const next = await getHarperNextAction().catch(err => ({
      ok: false,
      error: String(err?.message || err),
    }));

    return {
      ok: true,
      server: 'CLike Extension Operational MCP',
      mode: 'operational',
      workspace: getWorkspaceRoot()?.fsPath || null,
      chat_open: !!(clikeChatPanel && clikeChatPanel.webview),
      state: extensionMcpState,
      next_action: next,
    };
  }

  if (tool === 'harper_next_action') {
    return await getHarperNextAction();
  }

  if (tool === 'harper_init') {
    // /init of the folder open in VS Code, in place (existing files are kept, as /init --force)
    const root = getWorkspaceRoot();
    if (!root) throw new Error('No VS Code workspace is open: open the (empty) project folder first.');
    await ensureClikeChatPanelForAgent();
    if (harperRun.busy || externalRun.busy) throw new Error('CLike is running another Harper phase; retry when it ends.');
    const name = path.basename(root.fsPath);
    const msg = { type: 'harperInit', name, path: path.dirname(root.fsPath), force: true, __inPlace: true, __fromMcp: true };
    await clikeRunChatMessage(msg);
    return { ok: msg.__result === 'ok', ...(msg.__outcome || {}),
      next: 'put the requirement documents in docs/inputs/ (UI material in docs/harper/ux/), then harper_run_phase idea with attachments' };
  }

  if (tool === 'harper_run_phase') {
    const phase = String(args.phase || '').trim().toLowerCase();
    let reqId = String(args.req_id || '').trim().toUpperCase();

    if (!phase) {
      throw new Error('phase is required.');
    }

    const reqPhases = new Set(['kit', 'eval', 'gate']);
    const noReqPhases = new Set(['idea', 'spec', 'plan', 'finalize']);

    if (!reqPhases.has(phase) && !noReqPhases.has(phase)) {
      throw new Error(`Unsupported Harper phase: ${phase}`);
    }

    if (reqPhases.has(phase) && !reqId) {
      const next = await getHarperNextAction();
      if (next.action === 'finalize_only') {
        return next;
      }
      if (!next.req_id) {
        throw new Error(`No eligible REQ available for /${phase}.`);
      }
      reqId = next.req_id;
    }

    const options = {
      confirm: args.confirm === true, text: args.text ? String(args.text) : '', extend: args.extend === true,
      dry_run: args.dry_run === true, release: args.release ? String(args.release) : '',
      methodology: args.methodology ? String(args.methodology).toLowerCase() : '', agent: args.agent ? String(args.agent).toLowerCase() : '',
      attachments: Array.isArray(args.attachments) ? args.attachments.map(String) : [],
    };
    if (options.extend && phase !== 'idea') throw new Error('extend applies to phase idea (/idea --extend).');
    // await=false: started and tracked like any run (run_id), the call returns at once
    return await runHarperPhaseForMcp({ phase, reqId, waitSeconds: args.await === false ? 0 : (args.wait_seconds ?? 50), options });
  }

  if (tool === 'eval_run' || tool === 'gate_check') {
    const reqId = String(args.req_id || '').trim().toUpperCase();
    if (!/^REQ-\d+/.test(reqId)) throw new Error('req_id is required (e.g. REQ-001).');
    const fix = tool === 'eval_run' && args.fix ? { hint: String(args.hint || '') } : null;
    return await runHarperPhaseForMcp({ phase: tool === 'eval_run' ? 'eval' : 'gate', reqId, fix, waitSeconds: args.wait_seconds ?? 50 });
  }

  if (tool === 'harper_run_status') {
    const run = mcpRuns.get(String(args.run_id || '').trim());
    if (!run) throw new Error('Unknown run_id.');
    return { ...run };
  }

  if (tool === 'cancel_run') {
    return cancelMcpRun(args.run_id);
  }

  if (tool === 'harper_autopilot') {
    // runs for hours: start returns at once; status / stop read and steer the run
    const action = String(args.action || 'status').trim().toLowerCase();
    if (!['start', 'stop', 'status'].includes(action)) throw new Error('action must be one of: start, stop, status.');
    if (action === 'status') return { ok: true, ...autopilotSnapshot() };
    if (action === 'stop') {
      if (!autopilotRun) return { ok: false, ...autopilotSnapshot(), message: 'Autopilot is not running.' };
      autopilotRun.stop = 'graceful';
      return { ok: true, ...autopilotSnapshot(), message: 'Autopilot stops after the current step.' };
    }
    await ensureClikeChatPanelForAgent();
    if (typeof clikeRunChatMessage !== 'function') throw new Error('CLike chat is not ready.');
    const msg = { type: 'autopilot', action: 'start', max: Math.max(0, Number(args.max_reqs || 0)),
      executor: String(args.executor || ''), methodology: String(args.methodology || '') };
    Promise.resolve(clikeRunChatMessage(msg)).catch((err) => out.appendLine(`[autopilot] ${err?.message || err}`));
    await new Promise((resolve) => setTimeout(resolve, 1500));
    if (msg.__refused) return { ok: false, running: !!autopilotRun, error: msg.__refused };
    return { ok: true, ...autopilotSnapshot(), message: 'Autopilot started: poll harper_autopilot {action: "status"} (every few minutes is enough), stop it with {action: "stop"}.' };
  }

  if (tool === 'harper_kit_next') {
    const next = await getHarperNextAction();
    if (next.action === 'finalize_only') {
      return next;
    }

    if (!next.req_id) {
      return next;
    }

    return await runHarperPhaseForMcp({ phase: 'kit', reqId: next.req_id, waitSeconds: args.wait_seconds ?? 50 });
  }

  if (tool === 'harper_continue_loop') {
    const next = await getHarperNextAction();

    if (next.action === 'finalize_only') {
      return {
        ...(await runHarperPhaseForMcp({ phase: 'finalize', waitSeconds: args.wait_seconds ?? 50, options: { confirm: args.confirm === true } })),
        next_action: next,
      };
    }

    if (!next.req_id) {
      return next;
    }

    const phase = String(args.phase || 'kit').trim().toLowerCase();
    if (!['kit', 'eval', 'gate'].includes(phase)) {
      throw new Error('phase must be one of: kit, eval, gate.');
    }

    return {
      ...(await runHarperPhaseForMcp({ phase, reqId: next.req_id, waitSeconds: args.wait_seconds ?? 50 })),
      next_action: next,
    };
  }

  if (tool === 'rag_reindex') {
    const glob = String(args.glob || 'docs/**/*').trim() || 'docs/**/*';
    const items = await cmdRagReindex(glob);
    return {
      ok: true,
      glob,
      indexed_items: Array.isArray(items) ? items.length : 0,
    };
  }

  if (tool === 'rag_docs_status') {
    return await ragDocsStatus(String(args.project_id || ''));
  }

  if (tool === 'rag_docs_reindex_if_empty') {
    return await ragReindexDocsIfEmpty(String(args.project_id || ''));
  }

  throw new Error(`Unknown tool: ${tool}`);
}

async function handleExtensionMcpRpc(body) {
  return extensionMcp.handleRpc(body, {
    serverInfo: { name: 'CLike Extension Operational MCP', version: String(require('./package.json').version || 'v1') },
    instructions: 'Operational CLike MCP surface: runs Harper phases, eval and gate through the same governed flow as the chat. ' +
      'Long runs return status=running and a run_id for harper_run_status; cancel_run stops them. ' +
      'To deliver every REQ unattended use harper_autopilot {action: "start"} and poll {action: "status"} every few minutes.',
    tools: extensionMcpToolsList,
    callTool: async (name, args) => {
      try {
        return await runExtensionMcpTool(name, args);
      } catch (err) {
        extensionMcpState.lastError = String(err?.message || err);
        throw err;
      }
    },
  });
}

async function startExtensionOperationalMcpServer(context) {
  const settings = cfg();

  if (!settings.mcpExtensionServerEnabled) {
    out.appendLine('[CLike][mcp-extension] disabled by settings.');
    return;
  }

  if (extensionMcpServer) {
    return;
  }

  const host = String(settings.mcpExtensionServerHost || '127.0.0.1');
  const port = Number(settings.mcpExtensionServerPort || 55742);
  const mcpToken = await getExtensionMcpToken(context);

  extensionMcpServer = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', `http://${host}:${port}`);
      // OAuth discovery does not exist here: 404 before auth, so a client without the token
      // reports the missing header instead of a failed OAuth registration
      const early = extensionMcp.preAuthRoute(req.method, url.pathname);
      if (early) return sendMcpJson(res, early.status, early.body);

      const verdict = validateLocalMcpRequest(req, { token: mcpToken, port });
      if (!verdict.ok) {
        return sendMcpJson(res, verdict.status, { ok: false, error: verdict.error });
      }

      if (req.method === 'GET' && url.pathname === '/health') {
        return sendMcpJson(res, 200, {
          ok: true,
          service: 'CLike Extension Operational MCP',
          chat_open: !!(clikeChatPanel && clikeChatPanel.webview),
          state: extensionMcpState,
        });
      }

      if (req.method === 'GET' && url.pathname === '/tools') {
        return sendMcpJson(res, 200, {
          ok: true,
          tools: extensionMcpToolsList(),
        });
      }

      const route = extensionMcp.postAuthRoute(req.method, url.pathname);
      if (route) {
        if (route.headers) for (const [k, v] of Object.entries(route.headers)) res.setHeader(k, v);
        return sendMcpJson(res, route.status, route.body);
      }
      const body = await readRequestJson(req);
      const response = await handleExtensionMcpRpc(body);
      if (response === null) {
        res.statusCode = 202; // notification: accepted, no body
        return res.end();
      }
      return sendMcpJson(res, 200, response);
    } catch (err) {
      extensionMcpState.lastError = String(err?.message || err);
      out.appendLine(`[CLike][mcp-extension] request error: ${extensionMcpState.lastError}`);
      return sendMcpJson(res, 500, { ok: false, error: 'internal_error' });
    }
  });

  extensionMcpServer.listen(port, host, () => {
    extensionMcpState.started = true;
    extensionMcpState.url = `http://${host}:${port}/mcp`;
    out.appendLine(`[CLike][mcp-extension] operational MCP listening at ${extensionMcpState.url}`);
    vscode.window.setStatusBarMessage(`CLike MCP extension: ${host}:${port}`, 2500);
  });

  extensionMcpServer.on('error', (err) => {
    extensionMcpState.started = false;
    extensionMcpState.lastError = String(err?.message || err);
    out.appendLine(`[CLike][mcp-extension] server error: ${extensionMcpState.lastError}`);
  });

  context.subscriptions.push({
    dispose: () => {
      try {
        if (extensionMcpServer) {
          extensionMcpServer.close();
          extensionMcpServer = null;
          extensionMcpState.started = false;
        }
      } catch {}
    },
  });
}

/** ---------- Preview provider for diffs ---------- */
let clikePreviewProvider;
function ensurePreviewProvider() {
  if (clikePreviewProvider) return clikePreviewProvider;
  class MemContentProvider {
    constructor() {
      this._onDidChange = new vscode.EventEmitter();
      this.onDidChange = this._onDidChange.event;
      this._store = new Map();
    }
    set(key, value) { this._store.set(key, value); this._onDidChange.fire(vscode.Uri.from({ scheme: 'clike-preview', path: `/${key}` })); }
    provideTextDocumentContent(uri) {
      const key = uri.path.startsWith('/') ? uri.path.slice(1) : uri.path;
      return this._store.get(key) ?? '';
    }
  }
  clikePreviewProvider = new MemContentProvider();
  vscode.workspace.registerTextDocumentContentProvider('clike-preview', clikePreviewProvider);
  return clikePreviewProvider;
}

function buildModeContract(mode, phase = '') {
  const m = String(mode || 'free').toLowerCase();
  const p = String(phase || '').toLowerCase();

  if (m === 'free') {
    return {
      mode: 'free',
      allow_file_output: false,
      prefer_tools: false,
      prefer_response_format: true,
      require_phase_artifacts: false,
    };
  }

  if (m === 'coding') {
    return {
      mode: 'coding',
      allow_file_output: true,
      prefer_tools: true,
      prefer_response_format: true,
      require_phase_artifacts: false,
    };
  }

  if (m === 'harper') {
    return {
      mode: 'harper',
      phase: p,
      allow_file_output: true,
      prefer_tools: true,
      prefer_response_format: true,
      require_phase_artifacts: true,
    };
  }

  return {
    mode: m,
    allow_file_output: false,
    prefer_tools: false,
    prefer_response_format: true,
    require_phase_artifacts: false,
  };
}

async function showDiffPreview(originalText, patchedText, title = 'Clike Preview') {
  const provider = ensurePreviewProvider();
  const uid = String(Date.now()) + '-' + Math.random().toString(36).slice(2, 8);
  provider.set(`${uid}-left`, originalText);
  provider.set(`${uid}-right`, patchedText);

  const left = vscode.Uri.from({ scheme: 'clike-preview', path: `/${uid}-left` });
  const right = vscode.Uri.from({ scheme: 'clike-preview', path: `/${uid}-right` });

  await vscode.commands.executeCommand('vscode.diff', left, right, title, { preview: true });
}

async function hardenedApplyFromString(context, input, { withPreview = true } = {}) {
  const toStr = (x) => (x == null ? '' : String(x));

  const editor = getActiveEditorOrThrow();
  const doc = editor.document;
  const original = doc.getText();
  const cfgSafe = (() => { try { return cfg(); } catch { return {}; } })();
  const allowRawDiffFallback = !!cfgSafe.allowRawDiffFallback;

  await ensureCleanGitIfRequired();
  await writeBackupIfNeeded(doc, original);

  const raw = toStr(input);
  const looksLikeDiff = isUnifiedDiffStr(raw);

  // CASE A: plain content → whole-file replacement (with preview)
  if (!looksLikeDiff) {
    const newContent = extractCodeBlockOrPlain(raw);
    if (!newContent) throw new Error('No content to apply.');
    if (!isSaneReplacement(original, newContent)) {
      const cont3 = await vscode.window.showWarningMessage(
        `Replacement shrinks file from ${original.length} to ${newContent.length} chars. Continue?`,
        'Force Apply', 'Cancel'
      );
      if (cont3 !== 'Force Apply') throw new Error('Replacement rejected by safety check.');
    }
    if (withPreview) {
      await showDiffPreview(original, newContent, 'Clike New Content Preview (apply?)');
      const apply = await vscode.window.showInformationMessage('Replace file with the shown content?', 'Apply', 'Cancel');
      if (apply !== 'Apply') throw new Error('Application cancelled.');
    }
    // FIX: use doc.uri (not context)
    await replaceWholeSafe(doc.uri, newContent);
    vscode.window.showInformationMessage('Clike: applied content.');
    await vscode.commands.executeCommand('workbench.action.files.save');
    await commitAppliedFile(doc.uri);
    return;
  }

  // CASE B: unified diff → apply patch
  let patched = null;
  try {
    const tmp = applyPatch(original, raw, { fuzzFactor: 2 });
    if (typeof tmp === 'string') patched = tmp;
  } catch (e) {
    out.appendLine(`[hardened] applyPatch error: ${e.message}`);
  }

  if (patched) {
    if (!diffHeaderContainsPath(raw, doc.uri.fsPath)) {
      const cont = await vscode.window.showWarningMessage(
        'Patch header path does not match the current file. Continue?',
        'Force Apply', 'Cancel'
      );
      if (cont !== 'Force Apply') throw new Error('Patch path mismatch.');
    }
    if (!isSaneReplacement(original, patched)) {
      const cont2 = await vscode.window.showWarningMessage(
        `Patch shrinks file from ${original.length} to ${patched.length} chars. Continue?`,
        'Force Apply', 'Cancel'
      );
      if (cont2 !== 'Force Apply') throw new Error('Patch rejected by safety check.');
    }

    if (withPreview) {
      await showDiffPreview(original, patched, 'Clike Diff Preview (apply?)');
      const apply = await vscode.window.showInformationMessage('Apply the shown patch?', 'Apply', 'Cancel');
      if (apply !== 'Apply') throw new Error('Patch application cancelled.');
    }
    // FIX: use doc.uri
    await replaceWholeSafe(doc.uri, patched);
    vscode.window.showInformationMessage('Clike: patch applied (diff).');
    await vscode.commands.executeCommand('workbench.action.files.save');
    await commitAppliedFile(doc.uri);
    return;
  }

  // CASE C: patch not applicable → do not write the raw diff into the file
  await vscode.env.clipboard.writeText(raw);
  out.appendLine('[hardened] patch failed; raw diff copied to clipboard');
  if (!allowRawDiffFallback) {
    throw new Error('Patch not applicable. Raw diff was copied to clipboard (fallback disabled).');
  }
  const choice = await vscode.window.showWarningMessage(
    'Patch failed. Replace file with RAW diff text? (NOT recommended)',
    'Replace', 'Cancel'
  );
  if (choice !== 'Replace') {
    throw new Error('Patch not applicable and raw fallback refused.');
  }
  await replaceWholeSafe(doc.uri, raw);
  await vscode.commands.executeCommand('workbench.action.files.save');
  vscode.window.showWarningMessage('Clike: raw diff written to file (fallback).');
}

/** ---------- Orchestrator-aware Applier ---------- */
async function applyOrchestratorResult(context, respJson, applyCtx) {
  const data = respJson || {};
  const diff = data.diff || data.patch || '';
  // FIX: sanitize new_content from the preamble ("Here is the updated code:") or ``` blocks
  const newContentRaw = data.new_content;
  const newContent = typeof newContentRaw === 'string' ? extractCodeBlockOrPlain(newContentRaw) : undefined;

  const apply = data.apply || {};
  const intent = (applyCtx.intent || '').toLowerCase();
  const lang = applyCtx.lang || '';
  const selectionText = applyCtx.selectionText || '';
  const targetUri = applyCtx.targetUri;

  // 1) explicit diff
  if (apply.type === 'unified_diff' && isUnifiedDiffStr(diff)) {
    if (apply.path) {
      const targetPathUri = resolveToWorkspaceUri(apply.path);
      const currentFs = targetUri.fsPath;
      if (targetPathUri && targetPathUri.fsPath !== currentFs && typeof newContent === 'string') {
        if (typeof newContent !== 'string') {
          throw new Error('No new_content provided by orchestrator for file write.');
        }
        await vscode.workspace.fs.writeFile(targetPathUri, Buffer.from(newContent, 'utf8'));
        await vscode.window.showTextDocument(targetPathUri, { preview: false });
        vscode.window.showInformationMessage(`Clike: scritto file ${targetPathUri.fsPath}`);
        return;
      }
    }
    await hardenedApplyFromString(context, diff, { withPreview: true });
    return;
  }

  // 2) DOCSTRING with selection → insert ABOVE the selection if the docstring is "short"
  if (intent === 'docstring' && selectionText && selectionText.trim().length > 0) {
    if (typeof newContent === 'string' && isLikelyShortDocstring(newContent, lang)) {
      await insertAboveSelection(targetUri, newContent);
      return;
    }
    if (typeof newContent === 'string' && !isUnifiedDiffStr(newContent)) {
      await insertAboveSelection(targetUri, newContent);
      return;
    }
  }

  // 3) explicit replace_selection
  if (apply.type === 'replace_selection' && typeof newContent === 'string') {
    const doc = await vscode.workspace.openTextDocument(targetUri);
    const editor = await vscode.window.showTextDocument(doc, { preview: false });
    if (!editor || !editor.selection || editor.selection.isEmpty) {
      throw new Error('replace_selection: no editor selection');
    }
    await editor.edit(eb => eb.replace(editor.selection, newContent));
    await vscode.commands.executeCommand('workbench.action.files.save');
    return;
  }

  // 4) explicit replace_whole
  if (apply.type === 'replace_whole' && typeof newContent === 'string') {
    await replaceWholeSafe(targetUri, newContent, lang, intent);
    await vscode.commands.executeCommand('workbench.action.files.save');
    return;
  }

  // 5) reasonable fallback
  if (isUnifiedDiffStr(diff)) {
    await hardenedApplyFromString(context, diff, { withPreview: true });
    return;
  }
  if (intent === 'docstring' && typeof newContent === 'string' && isLikelyShortDocstring(newContent, lang)) {
    await insertAboveSelection(targetUri, newContent);
    return;
  }
  if (typeof newContent === 'string') {
    await replaceWholeSafe(targetUri, newContent, lang, intent);
    await vscode.commands.executeCommand('workbench.action.files.save');
    return;
  }

  throw new Error('Nothing to apply: no diff, no actionable content');
}

/** ---------- Commands (aligned with the endpoints) ---------- */
async function cmdAddDocstring(context) {
  return runWriteCommand(context, 'add_docstring', 'docstring', { useContent: true });
}
async function cmdRefactor(context) {
  return runWriteCommand(context, 'refactor', 'refactor', { useContent: true });
}
async function cmdGenerateTests(context) {
  return runWriteCommand(context, 'generate_tests', 'tests', { useContent: true });
}
async function cmdFixErrors(context) {
  return runWriteCommand(context, 'fix_errors', 'fix', { useContent: true });
}

async function cmdListModels() {
  const { routes } = cfg();
  const resp = await postGateway(routes.gateway.models, {});
  if (!resp.ok) return vscode.window.showErrorMessage(`Clike Models: HTTP ${resp.status}`);
  const payload = resp.json || {};
  const models = payload.data || payload.models || payload;
  let items = [];
  if (Array.isArray(models)) {
    items = models.map(m => ({ label: String(m.id || m.name || m) }));
  } else if (models.data && Array.isArray(models.data)) {
    items = models.data.map(m => ({ label: String(m.id || m.name) }));
  }
  await vscode.window.showQuickPick(items.length ? items : [{ label: 'No models' }], { placeHolder: 'Modelli (gateway)' });
}

async function cmdCheckServices(context) {
  try {
    const editor = getActiveEditorOrThrow();
    const docInfo = documentInfoFromEditor(editor);
    await context.workspaceState.update('clike.lastTargetUri', docInfo.uriStr);

    const { routes } = cfg();
    const o = await getJson(cfg().orchestratorUrl + routes.orchestrator.health);
    const g = await getJson(cfg().gatewayUrl + routes.gateway.health);
    const gatewayStatus = g['clike gateway status'] || 'err';
    const orchestratorStatus = o['clike orchestrator status'] || 'err';

    vscode.window.showInformationMessage(`Health — Orchestrator: ${orchestratorStatus} | Gateway: ${gatewayStatus}`);
  } 
  catch (err) {
    vscode.window.showErrorMessage(`Clike: ${err.message}`);
  }
}

async function cmdRagSearch(q) {
  const ws = vscode.workspace.workspaceFolders && vscode.workspace.workspaceFolders[0];
  if (!ws) {
    return vscode.window.showWarningMessage('No workspace open.');
  }

  const projectId = getProjectId();

  let query = (typeof q === 'string') ? q : '';
  if (!query) {
    query = await vscode.window.showInputBox({ prompt: 'RAG search query' }) || '';
  }
  query = query.trim();
  if (!query) return;

  const topkStr = await vscode.window.showInputBox({ prompt: 'Top-K', value: '8' });
  const top_k = Number(topkStr || '8') || 8;

  const { orchestratorUrl } = cfg();
  const url = '/v1/rag/search';

  try {
    const res = await postJson(`${orchestratorUrl}${url}`, {
      project_id: projectId,
      query,
      top_k,
    });

    const hits = (res?.hits || res?.results || res?.matches || []).slice(0, top_k);

    vscode.window.showInformationMessage(`[RAG] Results: ${hits.length}`);
    try {
      const uniquePaths = Array.from(new Set(
        hits
          .map(h => (h && (h.path || h.source || h.name)) ? String(h.path || h.source || h.name) : '')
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
      }
    } catch (qpErr) {
      log('[RAG] QuickPick failed:', String(qpErr && qpErr.message || qpErr));
    }
    const chatPanel = (clikeChatPanel && clikeChatPanel.webview) ? clikeChatPanel : null;

    if (chatPanel) {
      try {
        chatPanel.webview.postMessage({
          type: 'ragResults',
          results: hits,
          query,
        });
      } catch (postErr) {
        log('[RAG] failed to post results to existing chat panel:', String(postErr && postErr.message || postErr));
      }
    }

    // log utile in Output
    try {
      const uniquePaths = Array.from(new Set(
        hits
          .map(h => (h && (h.path || h.source || h.name)) ? String(h.path || h.source || h.name) : '')
          .filter(Boolean)
      ));

      log(`[RAG] query="${query}" raw_results=${hits.length} unique_paths=${uniquePaths.length}`);
      for (const p of uniquePaths.slice(0, 20)) {
        log(`[RAG] file: ${p}`);
      }
    } catch (e) {
      log('[RAG] result logging failed:', String(e && e.message || e));
    }

    return res;
  } catch (e) {
    vscode.window.showErrorMessage(`[RAG] Search failed: ${String(e)}`);
  }
}

async function cmdApplyUnifiedDiffHardened(context) {
  try { await runApplyFromClipboard(context, 'diff (hardened)', { treatAsDiff: true }); }
  catch (e) { vscode.window.showErrorMessage(`Clike: apply failed → ${e.message}`); out.appendLine(`[error] ${e.stack || e.message}`); out.show(true); }
}
async function cmdApplyUnifiedDiff(context) { return cmdApplyUnifiedDiffHardened(context); }
async function cmdApplyNewContent(context) {
  try { await runApplyFromClipboard(context, 'new_content', { treatAsDiff: false }); }
  catch (e) { vscode.window.showErrorMessage(`Clike: apply new_content failed → ${e.message}`); }
}
async function cmdApplyLastPatch(context) {
  await rememberTargetUri(context);
  const last = context.workspaceState.get('clike.lastPatch');
  if (!last) return vscode.window.showWarningMessage('No previous patch.');
  await hardenedApplyFromString(context, String(last), { withPreview: true });
}

async function cmdCodeAction() {
  const items = [
    { label: '$(edit) Add Docstring', cmd: 'clike.addDocstring' },
    { label: '$(wand) Refactor', cmd: 'clike.refactor' },
    { label: '$(beaker) Generate Tests', cmd: 'clike.generateTests' },
    { label: '$(tools) Fix Errors', cmd: 'clike.fixErrors' },
    { label: '$(diff) Apply Unified Diff (Hardened)', cmd: 'clike.applyUnifiedDiffHardened' },
    { label: '$(replace) Apply New Content', cmd: 'clike.applyNewContent' },
    { label: '$(list-unordered) List Models (Gateway)', cmd: 'clike.listModels' },
  ];
  const pick = await vscode.window.showQuickPick(items, { placeHolder: 'Clike: scegli un’azione', ignoreFocusOut: true });
  if (pick) return vscode.commands.executeCommand(pick.cmd);
}

async function cmdPing() { vscode.window.showInformationMessage('Clike: extension is alive.'); }

async function cmdClearChatSession(context) {
  const s = context.workspaceState.get('clike.uiState') || { mode: 'free', model: 'auto' };
  const historyScope = effectiveHistoryScope(context);
  if (historyScope === 'allModels') {
    await clearSession(s.mode);
    vscode.window.showInformationMessage(`CLike: cleared ALL messages (all models) in mode "${s.mode}"`);
    const hist = await loadSession(s.mode, 200);
    clikeChatPanel?.webview.postMessage({ type: 'hydrateSession', messages: hist });
  } else {
    await pruneSessionByModel(s.mode, s.model || 'auto');
    vscode.window.showInformationMessage(`CLike: cleared messages for model "${s.model}" in mode "${s.mode}"`);
    const hist = await loadSessionFilteredV2(s.mode, s.model, 200);
    clikeChatPanel?.webview.postMessage({ type: 'hydrateSession', messages: hist });
  }
}

async function cmdSetServiceToken(context) {
  const choice = await vscode.window.showQuickPick(
    [
      { id: 'paste', label: 'Paste existing token', description: 'Use the CLIKE_API_TOKEN already set in the stack .env' },
      { id: 'generate', label: 'Generate new token', description: 'Store a random token and copy the .env line to the clipboard' },
    ],
    { placeHolder: 'CLike service token (CLIKE_API_TOKEN)' }
  );
  if (!choice) return;
  if (choice.id === 'generate') {
    const token = generateServiceToken();
    await storeServiceToken(context, token);
    await vscode.env.clipboard.writeText(`CLIKE_API_TOKEN=${token}`);
    vscode.window.showInformationMessage(
      'CLike: new service token stored. "CLIKE_API_TOKEN=..." is in the clipboard: add it to the stack .env and restart the services.'
    );
    return;
  }
  const token = await vscode.window.showInputBox({
    prompt: 'CLIKE_API_TOKEN of the CLike stack',
    password: true,
    ignoreFocusOut: true,
    validateInput: (v) => (v && v.trim().length >= 32 ? null : 'At least 32 characters'),
  });
  if (token === undefined) return;
  await storeServiceToken(context, token);
  vscode.window.showInformationMessage('CLike: service token stored securely.');
}

async function cmdClearServiceToken(context) {
  await storeServiceToken(context, '');
  vscode.window.showInformationMessage('CLike: service token removed.');
}

async function cmdCopyExtensionMcpToken(context) {
  const token = await getExtensionMcpToken(context);
  await vscode.env.clipboard.writeText(token);
  vscode.window.showInformationMessage(
    `CLike: extension MCP token copied. Clients must send "Authorization: Bearer <token>" to ${extensionMcpState.url || 'the local MCP URL'}.`
  );
}

/**
 * CLike: Publish release — the release of the last passing /finalize (tag vN, notes, GitHub Release
 * on confirmation), for a finalize run before this existed or a publication declined at the time.
 */
// CLike: Sync agent skills — .clike/skills installed as native skills of Claude Code and Codex.
async function cmdSyncAgentSkills() {
  const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  if (!root) { vscode.window.showWarningMessage('CLike: open the project folder first.'); return; }
  try {
    const r = syncAgentSkills(root);
    const skipped = r.skipped.length ? ` ${r.skipped.length} skipped (a skill with the same name not managed by CLike).` : '';
    vscode.window.showInformationMessage(`CLike: ${r.skills.length} skills for the local agents; ${r.written.length} file(s) updated, ${r.removed.length} removed.${skipped}`);
  } catch (e) {
    vscode.window.showErrorMessage(`CLike: agent skills not synced — ${e?.message || e}`);
  }
}

async function cmdPublishRelease() {
  const ws = getWorkspaceRoot();
  const say = (text) => {
    out.appendLine(text);
    if (clikeChatPanel) clikeChatPanel.webview.postMessage({ type: 'echo', message: text });
    else vscode.window.showInformationMessage(text);
  };
  if (!ws) { say('CLike: open the project folder first.'); return; }
  const { finalizeDone, readFinalizeOutcome } = require('./finalize-outcome');
  if (!finalizeDone(ws.fsPath)) {
    const last = readFinalizeOutcome(ws.fsPath);
    say(`ℹ RELEASE: no passing /finalize for the current REQs${last?.status === 'failed' ? ` (the last one failed: ${last.reason})` : ''} — run /finalize first.`);
    return;
  }
  await offerRelease(ws, cfg(), '', null, say, { manual: true });
}

function activate(context) {
  const reg = (id, fn) => context.subscriptions.push(vscode.commands.registerCommand(id, () => fn(context)));
  //out.appendLine(`activate ${context}`);
  clikeExtensionContext = context;
  // the agents the terminal finds are found by CLike too, however VS Code was started (nvm, ~/.local/bin…)
  loginPathReady = augmentPathFromLoginShell()
    .then((added) => { if (added.length) out.appendLine(`[CLike] PATH: added from the login shell ${added.join(', ')}`); })
    .catch((err) => out.appendLine(`[CLike] PATH: login shell not read (${err?.message || err})`));
  reportInvalidAgentModels();
  reportIgnoredWorkspaceSettings();
  const serviceAuthReady = initServiceAuth(context).catch((err) =>
    out.appendLine(`[CLike][auth] cannot load service token: ${err?.message || err}`)
  );
  // the status bar of a running command: back to the chat
  context.subscriptions.push(vscode.commands.registerCommand('clike.revealChat', () => {
    if (clikeChatPanel) clikeChatPanel.reveal(); else vscode.commands.executeCommand('clike.openChat');
  }));
  reg('clike.publishRelease', cmdPublishRelease);
  reg('clike.syncAgentSkills', cmdSyncAgentSkills);
  reg('clike.setServiceToken', cmdSetServiceToken);
  reg('clike.clearServiceToken', cmdClearServiceToken);
  reg('clike.copyExtensionMcpToken', cmdCopyExtensionMcpToken);
  reg('clike.chat.openSessionFile', cmdOpenChatSessionFile);
    reg('clike.harper.init', async () => {
    const panel = await cmdOpenChat(context); // reuse the existing open-chat
    try { panel.webview.postMessage({ type: 'prefill', text: '/init ' }); } catch {}
  });
  reg('clike.ping', () => cmdPing());
  reg('clike.codeAction', () => cmdCodeAction());
  reg('clike.chat.clearSession', cmdClearChatSession);
  reg('clike.applyUnifiedDiffHardened', cmdApplyUnifiedDiffHardened);
  reg('clike.applyUnifiedDiff', cmdApplyUnifiedDiff);
  reg('clike.applyNewContent', cmdApplyNewContent);
  reg('clike.applyLastPatch', cmdApplyLastPatch);
  reg('clike.addDocstring', cmdAddDocstring);
  reg('clike.refactor', cmdRefactor);
  reg('clike.generateTests', cmdGenerateTests);
  reg('clike.fixErrors', cmdFixErrors);

  reg('clike.openChat', cmdOpenChat);

  reg('clike.listModels', () => cmdListModels());
  reg('clike.checkServices', cmdCheckServices);
  reg('clike.ragReindex', () => cmdRagReindex());
  reg('clike.ragSearch', () => cmdRagSearch());

  reg('clike.gitCreateBranch', () => vscode.commands.executeCommand('git.createBranch'));
  reg('clike.gitCommitPatch', () => vscode.commands.executeCommand('git.commit'));
  reg('clike.gitOpenPR', () => vscode.commands.executeCommand('github.createPullRequest'));
  reg('clike.gitSmartPR', async () => { await vscode.commands.executeCommand('git.commit'); await vscode.commands.executeCommand('github.createPullRequest'); });

  reg('clike.promoteReqSources', async () => {
    const root = vscode.workspace.workspaceFolders?.[0]?.uri;
    if (!root) {
      vscode.window.showErrorMessage('No workspace folder open.');
      return;
    }
    await runPromotionFlow(root, null, out);
  });
  
  reg('clike.promoteReqSourcesQuick', async (reqId, strategy = 'folder') => {
    const root = vscode.workspace.workspaceFolders?.[0]?.uri;
    if (!root) {
      vscode.window.showErrorMessage('No workspace folder open.');
      return;
    }
    await promoteReqSources(root, reqId, strategy, out);
  });
  

  serviceAuthReady
    .then(() => startExtensionOperationalMcpServer(context))
    .catch((err) => out.appendLine(`[CLike][mcp-extension] start failed: ${err?.message || err}`));
  // an /autopilot interrupted by a closed window or a crash goes on by itself
  // the Memory panel: CLike's guide is indexed at start, again only when it changed
  reg('clike.openMemory', openMemory);
  serviceAuthReady.then(() => refreshGuideMemory());
  serviceAuthReady.then(() => setTimeout(() => {
    resumeInterruptedAutopilot().catch((err) => out.appendLine(`[autopilot] resume: ${err?.message || err}`));
  }, 20000));

  vscode.window.setStatusBarMessage('Clike: orchestrator+gateway integration ready', 2000);
}

// The CLike guide in the Memory panel (memory-guide.js): its indexing state, shown by the panel.
let guideMemory = { status: 'idle' };
function refreshGuideMemory() {
  if (!clikeExtensionContext) return Promise.resolve(guideMemory);
  guideMemory = { status: 'indexing' };
  return ensureGuideIndexed({
    extensionRoot: clikeExtensionContext.extensionPath,
    state: clikeExtensionContext.globalState,
    post: postJson,
    orchestratorUrl: cfg().orchestratorUrl,
  }).then((r) => {
    guideMemory = r;
    out.appendLine(`[memory] CLike guide: ${r.status} (${r.files} files)${r.error ? ` ${r.error}` : ''}`);
    return r;
  }).catch((e) => {
    guideMemory = { status: 'failed', error: String(e?.message || e) };
    out.appendLine(`[memory] CLike guide indexing failed: ${guideMemory.error}`);
    return guideMemory;
  });
}

// The chat and the Memory panel are separate: each one only opens (or reveals) the other.
function revealOrOpenChat() {
  try {
    if (clikeChatPanel) { clikeChatPanel.reveal(); return; }
  } catch { /* disposed */ }
  vscode.commands.executeCommand('clike.openChat');
}

function openMemory() {
  return openMemoryPanel({
    context: clikeExtensionContext,
    extensionRoot: clikeExtensionContext.extensionPath,
    post: postJson,
    orchestratorUrl: () => cfg().orchestratorUrl,
    projectId: getProjectId,
    workspaceRoot: () => vscode.workspace.workspaceFolders?.[0]?.uri.fsPath || '',
    openChat: revealOrOpenChat,
    guide: { status: () => guideMemory, refresh: refreshGuideMemory },
    projectState: () => {
      const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
      return root ? buildCockpitState(root, { methodology: (clikeExtensionContext.workspaceState.get(COCKPIT_PREFS_KEY) || {}).methodology }) : null;
    },
    ask: memoryAsk,
    copy: (text) => vscode.env.clipboard.writeText(text),
  });
}

// Ask (Memory panel): one free-mode turn, read-only, with the chat's execution choice — the cloud
// model through the orchestrator, or the local agent the chat uses. No session, no chat history.
async function memoryAsk(prompt) {
  const cur = clikeExtensionContext.workspaceState.get('clike.uiState') || {};
  const settings = cfg();
  const pref = normalizeExecutionPreference(cur.executionPreference || getDefaultExecutionPreference());
  let effectivePref = pref;
  let executor = null;
  if (executionPreferenceRequestsLocalAgent(pref)) {
    await loginPathReady;
    executor = resolveSelectedLocalAgentExecutor(settings, cur.localAgentExecutor || 'auto', 'free');
    if (!executor) {
      if (pref === 'local_agent_only') throw new Error('no local agent is available and Execution is "agent only"');
      effectivePref = 'cloud_only';
    }
  }
  const model = cur.model || 'auto';
  const provider = explicitProviderForModel(model) || '';
  const res = await postJson(`${settings.orchestratorUrl}/v1/chat`, {
    mode: 'free',
    project_id: getProjectId(),
    model,
    ...(provider ? { provider } : {}),
    messages: [{ role: 'user', content: prompt }],
    inline_files: [],
    rag_files: [],
    attachments: [],
    max_tokens: 1500,
    gen: { api: 'responses' },
    profileHint: computeProfileHint('free', model),
    executionPreference: effectivePref,
    localAgentExecutor: executor || normalizeLocalAgentExecutor(cur.localAgentExecutor || 'auto'),
    mode_contract: buildModeContract('free'),
  });
  if (res && res.ok === false && res.text) throw new Error(res.text);
  if (res && res.local_execution) {
    const answer = await runLocalChatAgent({ pkg: res, executorId: executor, settings, wsrootUri: getWorkspaceRoot(), out, session: null });
    return { text: answer.answer || answer.synthesis || '', by: answer.model ? `${answer.badge} · ${answer.model}` : answer.badge };
  }
  return { text: String(res?.text || res?.content || ''), by: `☁ ${res?.model || model}` };
}

const COCKPIT_PREFS_KEY = 'clike.cockpit.prefs';
// messages that run a command: while one is in flight the layout is not reloaded
const LONG_CHAT_MESSAGES = new Set(['harperRun', 'harperEDD', 'harperInit', 'sendChat', 'sendGenerate', 'apply', 'autopilot', 'evalTools', 'ragIndex', 'ragSearch']);

const RUN_DURATIONS_KEY = 'clike.cockpit.durations';

/**
 * The run feed of the chat panel: the command in flight as the run card (every layout) and the
 * status bar show it — its real steps and their outcomes (run-tracker.js), the cycle of a --fix
 * loop, an estimate from earlier durations, the live progress of an eval in the sandbox (checks
 * n/N, regression REQs), what the agent is doing, the cost of the run and of the session.
 */
function createRunFeed(panel, context, post) {
  const settings = () => vscode.workspace.getConfiguration('clike');
  const tracker = createRunTracker({
    durations: context.workspaceState.get(RUN_DURATIONS_KEY) || {},
    maxCycles: Number(settings().get('autoEval.maxCycles', 2)) || 2,
    extraCycles: Number(settings().get('autoEval.extraCyclesOnProgress', 3)) || 0,
  });
  const session = { cost: 0, tokens: 0, runCost: 0, runTokens: 0 };
  const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50);
  status.command = 'clike.revealChat';
  let tick = null;
  let poll = null;
  let lastLiveAt = 0;
  let hideTimer = null;

  const executorLabel = () => {
    const st = context.workspaceState.get('clike.uiState') || {};
    const exec = normalizeExecutionPreference(st.executionPreference || getDefaultExecutionPreference());
    if (exec === 'cloud_only') return `cloud · ${st.model || 'auto'}`;
    const ex = normalizeLocalAgentExecutor(st.localAgentExecutor || getDefaultLocalAgentExecutor());
    return ex === 'auto' ? 'agent' : buildLocalAgentDisplayLabel(ex);
  };
  const mmss = (ms) => { const s = Math.max(0, Math.round(ms / 1000)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };

  function snapshot() {
    const snap = tracker.snapshot({
      stopAfterStep: harperStopAfterStep || !!(autopilotRun && autopilotRun.stopByCard),
      stopAfterReq: !!(autopilotRun && autopilotRun.stopAfterReq),
      session: { cost: session.cost, tokens: session.tokens },
      cost: { usd: session.runCost, tokens: session.runTokens },
    });
    if (snap && snap.kind === 'autopilot') {
      const ap = autopilotSnapshot();
      snap.autopilot = { current: ap.current, promoted: ap.promoted || [], parked: (ap.parked || []).map((p) => p.req_id), running: ap.running };
    }
    return snap;
  }

  function render() {
    const snap = snapshot();
    post({ type: 'runProgress', run: snap });
    if (!snap) return;
    if (!snap.ended) {
      const cur = snap.current;
      const ep = snap.evalProgress;
      const where = ep && ep.phase === 'checks' ? ` ${ep.checks_done}/${ep.checks_total}`
        : ep && ep.phase === 'regression' ? ` regression ${ep.regression_done}/${ep.regression_total}` : '';
      const cycle = snap.fix && snap.fix.cycle ? ` · cycle ${snap.fix.cycle}/${snap.fix.maxCycles}` : '';
      status.text = `$(sync~spin) ${cur ? `${cur.label}${cur.req ? ` ${cur.req}` : ''}${where}` : snap.title}${cycle} · ${mmss(Date.now() - snap.startedAt)} · ${snap.executor}`;
      status.tooltip = `CLike — ${snap.title}${snap.live ? `\n${snap.live}` : ''}\nClick: open the chat`;
      status.backgroundColor = undefined;
      status.show();
    }
  }

  function startTimers() {
    if (!tick) tick = setInterval(render, 1000);
    if (!poll) {
      poll = setInterval(async () => {
        const cur = tracker.current();
        const ws = getWorkspaceRoot();
        if (!cur || !ws || (cur.kind !== 'eval' && cur.kind !== 'gate') || !cur.req) return;
        try {
          if (tracker.evalProgress(await getEvalProgress(ws, cur.req))) render();
        } catch { /* the sandbox answers again at the next poll */ }
      }, 2000);
    }
  }

  function finish() {
    clearInterval(tick); tick = null;
    clearInterval(poll); poll = null;
    harperStopAfterStep = false;
    context.workspaceState.update(RUN_DURATIONS_KEY, tracker.durations()).then(undefined, () => {});
    const snap = snapshot();
    post({ type: 'runProgress', run: snap });
    if (snap && snap.ended) {
      const icon = { ok: '$(pass)', failed: '$(error)', cancelled: '$(circle-slash)' }[snap.ended.outcome] || '$(check)';
      status.text = `${icon} ${snap.title} · ${mmss(snap.ended.at - snap.startedAt)}`;
      status.show();
      clearTimeout(hideTimer);
      hideTimer = setTimeout(() => status.hide(), 15000);
    }
    if (closed) {
      // the chat reopened meanwhile was kept busy by this run (orphanRunActive): free it
      post({ type: 'busy', on: false, force: true });
      setTimeout(dispose, 15000);
    }
  }

  /** Around every chat handler call (nested ones included): the run's steps. */
  async function around(msg, fn) {
    const token = tracker.begin(msg, { executor: executorLabel() });
    if (token.started) {
      harperStopAfterStep = false;
      session.runCost = 0;
      session.runTokens = 0;
      clearTimeout(hideTimer);
      startTimers();
    }
    if (token.step) render();
    try {
      return await fn();
    } finally {
      const ended = tracker.end(token, msg, { cancelled: !!token.step && harperCancelled() });
      if (ended) finish(); else if (token.step) render();
    }
  }

  // a run outlives its chat: once the chat is closed the card goes on in the chat reopened after
  // it (safe-panel.js relays the messages), the status bar stays; both end with the run
  let closed = false;
  const dispose = () => { clearInterval(tick); clearInterval(poll); clearTimeout(hideTimer); status.dispose(); };
  panel.onDidDispose(() => { closed = true; if (!tracker.active()) dispose(); });

  return {
    around,
    render,
    active: () => tracker.active(),
    // the echoes of the handlers: the run card's "now" line
    observe(message) {
      if (!message || !tracker.active()) return;
      if ((message.type === 'echo' || message.type === 'error') && message.message) {
        const text = typeof message.message === 'string' ? message.message : String(message.message);
        if (message.type === 'error' ? tracker.error(text) : tracker.live(text)) render();
      }
    },
    // what a local agent does in a Harper phase (tool used, text written), at most 4 per second
    live(text) {
      if (Date.now() - lastLiveAt < 250) return;
      lastLiveAt = Date.now();
      if (tracker.live(text)) render();
    },
    cost(telemetry) {
      const t = telemetry || {};
      const usd = Number(t.pricing && t.pricing.total_cost);
      const u = t.usage || {};
      const tokens = ['input_tokens', 'output_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens']
        .reduce((sum, k) => sum + (Number(u[k]) || 0), 0);
      if (Number.isFinite(usd) && usd > 0) { session.cost += usd; session.runCost += usd; }
      session.tokens += tokens;
      session.runTokens += tokens;
      render();
    },
  };
}

/**
 * The feed of the chat's cockpit: the project state (cockpit-state.js), the agent and its models,
 * the cockpit preferences (methodology), the eval tools catalog for the autocompletion. Posted as
 * `cockpitState` to every layout (the autocompletion uses it everywhere); refreshed when plan.json,
 * the Harper documents or the eval/gate reports change, and after each chat message.
 */
function createCockpitFeed(panel, context, runs = null) {
  let timer = null;
  let inflight = 0;
  let pendingTheme = false;
  let catalog = { at: 0, tools: [], anthropic: [], opencode: { models: null, problem: '' } };
  const disposables = [];

  const prefs = () => {
    const p = context.workspaceState.get(COCKPIT_PREFS_KEY) || {};
    return { methodology: p.methodology === 'bmad' ? 'bmad' : '', roles: p.roles && typeof p.roles === 'object' ? p.roles : {} };
  };

  // model ids and eval tools: fetched at most every 5 minutes, never blocking the state
  async function refreshCatalog() {
    if (Date.now() - catalog.at < 5 * 60 * 1000) return;
    catalog.at = Date.now();
    try {
      const res = await fetchJson(`${serviceBaseUrls().orchestrator}/v1/models`);
      const models = (Array.isArray(res?.models) ? res.models : []).filter((m) => m && m.enabled !== false && !/embed/i.test(String(m.name || m.id || '')));
      const names = (provider) => [...new Set(models.filter((m) => String(m.provider || '').toLowerCase() === provider)
        .map((m) => String(m.remote_name || m.name || '').trim()).filter(Boolean))];
      catalog.anthropic = names('anthropic');
    } catch (err) { log(`[cockpit] model catalog unavailable: ${err?.message || err}`); }
    try {
      const ws = getWorkspaceRoot();
      if (ws) catalog.tools = Object.keys((await getEvalTools(ws))?.catalog || {}).sort();
    } catch (err) { log(`[cockpit] eval tools catalog unavailable: ${err?.message || err}`); }
  }

  function agentInfo() {
    const c = vscode.workspace.getConfiguration('clike');
    const state = context.workspaceState.get('clike.uiState') || {};
    const executor = normalizeLocalAgentExecutor(state.localAgentExecutor || getDefaultLocalAgentExecutor());
    // auto: the agent it picks in this mode (as a message would), so the model menu is that agent's
    let resolved = executor;
    if (executor === 'auto') {
      const phase = state.mode === 'coding' ? 'coding' : state.mode === 'harper' ? 'kit' : 'free';
      try { resolved = resolveSelectedLocalAgentExecutor(cfg(), 'auto', phase) || ''; } catch { resolved = ''; }
    }
    return {
      executor,
      resolved,
      execution: state.executionPreference || getDefaultExecutionPreference(),
      // the model each agent runs with, by alias (agent-registry.js)
      model_of: Object.fromEntries(AGENTS.map((a) => [a.alias, c.get(a.settings.model, a.defaults.model) || ''])),
      // the models each CLI accepts (as /agent-model list): Codex those of its login, never the cloud
      // catalog's API ids (Codex refuses them); Claude the tier aliases and the catalog's ids
      models: {
        claude: [...new Set([...CLAUDE_ALIASES.filter((a) => a !== 'default'), ...catalog.anthropic.filter((n) => /^claude-/.test(n) && !/\d{8}$/.test(n))])],
        codex: readCodexModelSlugs() || [],
        // what `opencode models` lists with the catalog's local models (clike/<name>) first
        opencode: catalog.opencode.models || [],
      },
      opencode_problem: catalog.opencode.problem || '',
      // OpenCode's list is being read (the first state goes before it)
      opencode_loading: !!catalog.opencode.loading,
    };
  }

  async function post() {
    timer = null;
    const ws = getWorkspaceRoot();
    let project = null;
    if (ws) {
      try { project = buildCockpitState(ws.fsPath, { methodology: prefs().methodology }); } catch (err) { log(`[cockpit] state: ${err?.message || err}`); }
    }
    await refreshCatalog();
    const send = () => panel.webview.postMessage({
      type: 'cockpitState',
      state: { project, agent: agentInfo(), prefs: prefs(), tools: catalog.tools, theme: getChatTheme(), running: inflight > 0, history: history() },
    });
    // OpenCode's models only when it is the agent (a CLI call of seconds, cached for a minute): the state
    // goes first with what is known, so the agent and its model never wait for the CLI; the list follows
    const executorNow = normalizeLocalAgentExecutor((context.workspaceState.get('clike.uiState') || {}).localAgentExecutor || getDefaultLocalAgentExecutor());
    if (executorNow === 'opencode') {
      if (!catalog.opencode.models) { catalog.opencode.loading = true; send(); }
      try {
        const oc = await opencodeState();
        catalog.opencode = { models: oc.models, problem: oc.problem };
      } catch (err) {
        catalog.opencode = { ...catalog.opencode, loading: false };
        log(`[cockpit] opencode models: ${err?.message || err}`);
      }
    }
    send();
    if (pendingTheme && inflight === 0) reloadTheme();
  }

  function refresh(delay = 300) {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => post().catch((err) => log(`[cockpit] post: ${err?.message || err}`)), delay);
  }

  // the conversations of the current mode (chat-history.js): the current one and the archived ones
  function currentMode() {
    return (context.workspaceState.get('clike.uiState') || {}).mode || 'free';
  }
  function history() {
    if (!getWorkspaceRoot()) return null;
    try { return { mode: currentMode(), ...chatHistory.listConversations(sessionsDirUri().fsPath, currentMode()) }; } catch { return null; }
  }
  async function rehydrate() {
    const ui = context.workspaceState.get('clike.uiState') || {};
    const mode = ui.mode || 'free';
    const msgs = effectiveHistoryScope(context) === 'allModels'
      ? await loadSession(mode, 200).catch(() => [])
      : await loadSessionFilteredV2(mode, ui.model || 'auto', 200).catch(() => []);
    panel.webview.postMessage({ type: 'hydrateSession', messages: msgs });
  }

  // a new layout: the webview is rebuilt (cronology and state come back with webview_ready)
  function reloadTheme() {
    if (inflight > 0 || harperRun.busy || autopilotRun) { pendingTheme = true; return; }
    pendingTheme = false;
    panel.webview.html = getWebviewHtml(serviceBaseUrls().orchestrator, getChatTheme());
  }

  async function handle(msg) {
    if (msg.type === 'cockpitRefresh') { if (runs) runs.render(); return refresh(0); }
    // the run card: stop after the current step (or after the current REQ of the autopilot), or undo it
    if (msg.type === 'cancelAfterStep') {
      // the autopilot stops at its own step boundary (kit, eval --fix, gate): stopping the --fix
      // loop inside would read as a failure and park the REQ
      if (autopilotRun) {
        if (!autopilotRun.stop) { autopilotRun.stop = 'graceful'; autopilotRun.stopByCard = true; }
      } else {
        harperStopAfterStep = true;
      }
      if (runs) runs.render();
      return undefined;
    }
    if (msg.type === 'cancelAfterReq') {
      if (autopilotRun) autopilotRun.stopAfterReq = true;
      if (runs) runs.render();
      return undefined;
    }
    if (msg.type === 'cancelUndoStop') {
      harperStopAfterStep = false;
      if (autopilotRun) {
        if (autopilotRun.stopByCard && autopilotRun.stop === 'graceful') autopilotRun.stop = null;
        autopilotRun.stopByCard = false;
        autopilotRun.stopAfterReq = false;
      }
      if (runs) runs.render();
      return undefined;
    }
    if (msg.type === 'showChanges') return vscode.commands.executeCommand('workbench.view.scm');
    // history of conversations: never while a command runs (the webview disables it too)
    if (['historyNew', 'historyOpen', 'historyDelete'].includes(msg.type)) {
      if (inflight > 0 || harperRun.busy || autopilotRun) return undefined;
      const dir = sessionsDirUri().fsPath;
      const mode = currentMode();
      try {
        if (msg.type === 'historyNew') {
          chatHistory.archiveCurrent(dir, mode);
          // the agent too starts a new conversation in this mode (as /agent-session new)
          const sessions = context.workspaceState.get('clike.agentSessions') || {};
          await context.workspaceState.update('clike.agentSessions',
            Object.fromEntries(Object.entries(sessions).filter(([key]) => !key.startsWith(`${mode}:`))));
        } else if (msg.type === 'historyOpen') {
          chatHistory.openConversation(dir, mode, String(msg.id || ''));
        } else {
          chatHistory.deleteConversation(dir, mode, String(msg.id || ''));
        }
      } catch (err) {
        vscode.window.showWarningMessage(`CLike history: ${err?.message || err}`);
      }
      if (msg.type !== 'historyDelete') await rehydrate();
      return refresh(0);
    }
    if (msg.type === 'copyText') return vscode.env.clipboard.writeText(String(msg.text || ''));
    if (msg.type === 'openMemory') return vscode.commands.executeCommand('clike.openMemory');
    if (msg.type === 'cockpitPrefs') {
      const next = { methodology: msg.methodology === 'bmad' ? 'bmad' : '', roles: msg.roles && typeof msg.roles === 'object' ? msg.roles : {} };
      await context.workspaceState.update(COCKPIT_PREFS_KEY, next);
      return refresh(0);
    }
    if (msg.type === 'setTheme') {
      const theme = String(msg.theme || '');
      if (!CHAT_THEMES.includes(theme)) return undefined;
      const c = vscode.workspace.getConfiguration('clike');
      const where = c.inspect('chat.theme');
      // the scope the developer already uses for it; User settings otherwise
      const target = where?.workspaceFolderValue !== undefined ? vscode.ConfigurationTarget.WorkspaceFolder
        : where?.workspaceValue !== undefined ? vscode.ConfigurationTarget.Workspace : vscode.ConfigurationTarget.Global;
      await c.update('chat.theme', theme, target);
      return undefined; // the configuration listener reloads the layout
    }
    return undefined;
  }

  const watch = (glob) => {
    const ws = getWorkspaceRoot();
    if (!ws) return;
    const w = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(ws, glob));
    w.onDidCreate(() => refresh()); w.onDidChange(() => refresh()); w.onDidDelete(() => refresh());
    disposables.push(w);
  };
  ['docs/harper/*.{md,json}', 'docs/inputs/*', 'runs/{eval,gate}/*/report_*.json', 'runs/kit/*/ci/LTC.json'].forEach(watch);
  disposables.push(vscode.workspace.onDidChangeConfiguration((e) => {
    if (e.affectsConfiguration('clike.chat.theme')) reloadTheme();
    else if (e.affectsConfiguration('clike')) refresh();
  }));
  panel.onDidDispose(() => { if (timer) clearTimeout(timer); disposables.forEach((d) => d.dispose()); });

  return {
    handles: (type) => ['cockpitRefresh', 'cockpitPrefs', 'setTheme', 'copyText', 'openMemory', 'cancelAfterStep', 'cancelAfterReq', 'cancelUndoStop', 'showChanges',
      'historyNew', 'historyOpen', 'historyDelete'].includes(type),
    handle,
    refresh,
    track(type, promise) {
      if (!LONG_CHAT_MESSAGES.has(type)) return promise;
      inflight += 1;
      return Promise.resolve(promise).finally(() => { inflight -= 1; });
    },
  };
}

// The names of this file the chat's handler modules (ext-chat-*.js) read, live: a getter each, a setter
// for the ones they assign.
const chatHost = {
  get acceptAcceptanceEdit() { return acceptAcceptanceEdit; },
  get activeChatAgentChild() { return activeChatAgentChild; },
  set activeChatAgentChild(v) { activeChatAgentChild = v; },
  get approveForProject() { return approveForProject; },
  get askAgentChatApproval() { return askAgentChatApproval; },
  get autopilotRun() { return autopilotRun; },
  set autopilotRun(v) { autopilotRun = v; },
  get autopilotSnapshot() { return autopilotSnapshot; },
  get buildModeContract() { return buildModeContract; },
  get chatTaps() { return chatTaps; },
  get clikeRunChatMessage() { return clikeRunChatMessage; },
  get confirmOrMcp() { return confirmOrMcp; },
  get ensureEvalTools() { return ensureEvalTools; },
  get executeLocalAgentPackage() { return executeLocalAgentPackage; },
  get externalRun() { return externalRun; },
  get finalizeCommitMessage() { return finalizeCommitMessage; },
  get harperCancelled() { return harperCancelled; },
  get harperRun() { return harperRun; },
  get harperSignal() { return harperSignal; },
  get harperStopAfterStep() { return harperStopAfterStep; },
  get inflightController() { return inflightController; },
  set inflightController(v) { inflightController = v; },
  get lastAutopilotRun() { return lastAutopilotRun; },
  set lastAutopilotRun(v) { lastAutopilotRun = v; },
  get localAgentBadge() { return localAgentBadge; },
  get loginPathReady() { return loginPathReady; },
  get offerRelease() { return offerRelease; },
  get opencodeState() { return opencodeState; },
  get orphanRunActive() { return orphanRunActive; },
  get orphanRunFeed() { return orphanRunFeed; },
  get questionText() { return questionText; },
  get recordFinalizeOutcome() { return recordFinalizeOutcome; },
  get runFeedCost() { return runFeedCost; },
  get runLocalChatAgent() { return runLocalChatAgent; },
  get stopAfterStepRequested() { return stopAfterStepRequested; },

};

async function cmdOpenChat(context) {
  out.appendLine(`cmdOpenChat ${context}`);
  // safe once closed: a run nobody watches any more goes on, its messages in the chat reopened
  // after it (safe-panel.js)
  const panel = safePanel(vscode.window.createWebviewPanel(
    'clikeChat',
    'CLike Chat',
    vscode.ViewColumn.Beside,
    { enableScripts: true, retainContextWhenHidden: true }
  ), { successor: () => clikeChatPanel });

  clikeChatPanel = panel;
  // The webview's first messages (webview_ready, fetchModels) come as soon as its page loads, before
  // the handler below is wired (it waits for the history and the init summary): kept and replayed,
  // never lost. A lost webview_ready left the model menu empty.
  const earlyMessages = [];
  let receiveMessage = (msg) => { earlyMessages.push(msg); };
  panel.webview.onDidReceiveMessage((msg) => receiveMessage(msg));

  const originalPostMessage = panelPost(panel);
  // the run card's "now" line: what the handlers say while a command runs
  let feedReady = false;
  // the only replacement of this panel's postMessage: listeners register in chatTaps instead
  panel.webview.postMessage = (message, ...args) => {
    chatTaps.emit(message);
    // the run's card follows its echoes, also those of a run started in a chat closed since
    try { const feed = feedReady && activeRunFeed(); if (feed) feed.observe(message); } catch { /* best effort */ }
    try {
      if (
        message &&
        message.type === 'busy' &&
        message.on === false &&
        (harperRun.busy || orphanRunActive()) &&
        message.force !== true
      ) {
        out.appendLine('[CLike][busy] suppressed premature busy=false during Harper blocking run');
        return Promise.resolve(true);
      }
    } catch {
      // Fall through to the original postMessage.
    }

    return originalPostMessage(message, ...args);
  };

  panel.onDidDispose(() => {
    if (clikeChatPanel === panel) {
      clikeChatPanel = null;
      clikeRunChatMessage = null;
    }
  });
  const orchestratorUrl = serviceBaseUrls().orchestrator;
  const chatTheme = getChatTheme()
  panel.webview.html = getWebviewHtml(orchestratorUrl, chatTheme);
  panel.webview.postMessage({ type: 'busy', on: false });
  // Initial state (mode/model)
  const savedState = context.workspaceState.get('clike.uiState') || {
    mode: 'free',
    model: 'auto',
    historyScope: 'singleModel',
    executionPreference: getDefaultExecutionPreference(),
    localAgentExecutor: getDefaultLocalAgentExecutor(),
  };
  savedState.historyScope = effectiveHistoryScope(context);
  savedState.executionPreference = reconcileExecutionPreference(
    savedState.executionPreference,
    getDefaultExecutionPreference()
  );
  savedState.localAgentExecutor = normalizeLocalAgentExecutor(
    savedState.localAgentExecutor || getDefaultLocalAgentExecutor()
  );
  // Persist the reconciled state so the value used at runtime (harperRun reads
  // workspaceState) matches the value shown in the selector from the first
  // command, without requiring the user to touch the Execution dropdown.
  await context.workspaceState.update('clike.uiState', savedState);
  panel.webview.postMessage({ type: 'initState', state: savedState });
  out.appendLine(`cmdOpenChat savedState done`);

  // HYDRATE per MODE (not per model)
  // Hydrate chat from the FS for the selected model
  try {
    
    const scope = effectiveHistoryScope(context);
    const modeCur  = savedState?.mode  ?? 'free';
    const modelCur = savedState?.model ?? 'auto';

    const msgs = (scope === 'allModels')
      ? await loadSession(modeCur).catch(() => [])
      : await loadSessionFilteredV2(modeCur, modelCur, 200).catch(() => []);

    panel.webview.postMessage({ type: 'hydrateSession', messages: msgs });

    out.appendLine(`cmdOpenChat msgs done`);
    panel.webview.postMessage({ type: 'hydrateSession', messages: msgs });
    out.appendLine(`cmdOpenChat postMessage done`);
  
  }  catch (e) {
    out.appendLine(`cmdOpenChat: ${e.message}`);
  }
  
  // Last run for Apply
  const lastRun = context.workspaceState.get('clike.lastRun');
  if (lastRun) panel.webview.postMessage({ type: 'lastRun', data: lastRun });
  // Listen to events from the webview
  out.appendLine(`cmdOpenChat lastRun  ${lastRun}`);
  if (lastRun) panel.webview.postMessage({ type: 'lastRun', data: lastRun });

  // After creating the panel and before returning:
  await showInitSummaryIfPresent(panel, context);

  
  

  // Listen to events from the webview
  // Named so the auto-eval loop can chain KIT repair and eval through the same handlers.
  // What the handler modules (ext-chat-*.js) read of this chat, live.
  const chat = {
    host: chatHost,
    get commitFinalizeEvidence() { return commitFinalizeEvidence; },
    get context() { return context; },
    get continueAutoEval() { return continueAutoEval; },
    get continueAutoGate() { return continueAutoGate; },
    get continueFinalizeVerify() { return continueFinalizeVerify; },
    get continueFinalizeVerifyRun() { return continueFinalizeVerifyRun; },
    get declinedMounts() { return declinedMounts; },
    get ensureProjectReadable() { return ensureProjectReadable; },
    get ensureToolsForEval() { return ensureToolsForEval; },
    get finalizeVerifyInFlight() { return finalizeVerifyInFlight; },
    set finalizeVerifyInFlight(v) { finalizeVerifyInFlight = v; },
    get governAcceptanceChanges() { return governAcceptanceChanges; },
    get handleWebviewMessage() { return handleWebviewMessage; },
    get installReportedTools() { return installReportedTools; },
    get lastRun() { return lastRun; },
    get listSolutionSmokeFiles() { return listSolutionSmokeFiles; },
    get localSolutionCheck() { return localSolutionCheck; },
    get methodologyTag() { return methodologyTag; },
    get offerLocalSolutionRun() { return offerLocalSolutionRun; },
    get orchestratorUrl() { return orchestratorUrl; },
    get panel() { return panel; },
    get startAutopilot() { return startAutopilot; },
    get unattendedRuns() { return unattendedRuns; },

  };
  const handleWebviewMessageCore = async (msg) => {
    panel.webview.postMessage({ type: 'busy', on: true });
    const stale = extensionFreshness(msg && msg.type);
    if (stale) {
      panel.webview.postMessage({ type: 'echo', message: `⚠ ${stale}` });
      vscode.window.showWarningMessage(stale, 'Reload Window').then((pick) => {
        if (pick === 'Reload Window') vscode.commands.executeCommand('workbench.action.reloadWindow');
      });
    }

    try {
      const state = context.workspaceState.get('clike.uiState') || {
        mode: 'free',
        model: 'auto',
        historyScope: 'singleModel',
        executionPreference: getDefaultExecutionPreference(),
        localAgentExecutor: getDefaultLocalAgentExecutor(),
      };
      
      const cur = context.workspaceState.get('clike.uiState') || { mode: 'free', model: 'auto' };
      const activeMode  = msg.mode  || cur.mode  || 'free';
      const activeModel = msg.model || cur.model || 'auto';
      // this message's values of the handler, for the handler modules
      const turn = {
        activeMode,
        state,
        activeModel,
      };

      if (msg.type === 'adopt') {
        return await handleAdopt(chat, msg, turn);
      }

      if (msg.type === 'harperInit') {
        const handled = await handleHarperInit(chat, msg, turn);
        if (handled !== CHAT_NEXT) return handled;
      }
      // Run Harper phase from webview (slash: /spec | /plan | /kit | /build)
      if (msg.type === 'harperRun') {
        const handled = await handleHarperRun(chat, msg, turn);
        if (handled !== CHAT_NEXT) return handled;
      }
      //Harper Evals
      //Harper Evals
      if (msg.type === 'harperEDD' ) {
        const handled = await handleHarperEDD(chat, msg, turn);
        if (handled !== CHAT_NEXT) return handled;
      } 

      
     
      if (msg.type === 'ragIndex') {
        await handleRagIndex(chat, msg, turn);
      }
      

      // RAG search requested by the webview (/rag, /ragSearch)
      if (msg.type === 'ragSearch') {
        await handleRagSearch(chat, msg, turn);
      }

            // optional utility
      if (msg.type === 'echo') {
        const content = typeof msg.message === 'string' ? msg.message : JSON.stringify(msg.message || '', null, 2);
        await appendSessionJSONL(state.mode, { role: 'assistant', content, model: 'system' });
        // shown now, not only after the chat is reopened (/status)
        panel.webview.postMessage({ type: 'echo', message: content });
      }
      if (msg.type === 'autopilot') {
        await handleAutopilotCommand(msg);
        return;
      }
      if (msg.type === 'evalTools') {
        await handleEvalTools(chat, msg, turn);
      }
      if (msg.type === 'where') {
        out.appendLine('[CLike] where state ' + state.mode);
        const ws = vscode.workspace.workspaceFolders && vscode.workspace.workspaceFolders[0];
        const p = ws ? ws.uri.fsPath : '(no workspace)';
        await appendSessionJSONL(state.mode, { role:'assistant', content:`Workspace: ${p}`, model:'system' });
        panel.webview.postMessage({ type: 'echo', message: `Workspace: ${p}` });

      }
      if (msg.type === 'switchProject') {
        // switching project = opening its folder in VS Code: a path, or the name of a folder beside this one
        const name = String(msg.name || '').trim();
        const ws = vscode.workspace.workspaceFolders && vscode.workspace.workspaceFolders[0];
        const target = !name ? '' : (path.isAbsolute(name) || name.startsWith('~'))
          ? name.replace(/^~(?=$|[\\/])/, require('os').homedir())
          : (ws ? path.join(path.dirname(ws.uri.fsPath), name) : '');
        let isDir = false;
        try { isDir = !!target && fsSync.statSync(target).isDirectory(); } catch { isDir = false; }
        if (!isDir) {
          const why = !name ? 'Usage: /switch <name|path> — a path, or the name of a folder beside this project.'
            : (path.isAbsolute(name) || name.startsWith('~')) ? `No folder ${name}.`
              : `No folder "${name}" beside this project: give its path, or the name of a folder beside it.`;
          panel.webview.postMessage({ type: 'echo', message: `⚠ ${why}` });
        } else {
          panel.webview.postMessage({ type: 'echo', message: `↪ Opening ${target} (VS Code reloads the window on it).` });
          await vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(target), { forceNewWindow: false });
        }
      }
      if (msg.type === 'webview_ready') {
        await handleWebviewReady(chat, msg, turn);
      }      
      if (msg.type === 'setHistoryScope') {
        await handleSetHistoryScope(chat, msg, turn);
      }
      // 1) MODELS
      if (msg.type === 'fetchModels') {
        await handleFetchModels(chat, msg, turn);
      }
      // 2) UI CHANGE (Mode/Model)
      if (msg.type === 'uiChanged') {
        await handleUiChanged(chat, msg, turn);
      }
      // 3) CLEAR SESSION (current mode only)
      if (msg.type === 'clearSession') {
        await handleClearSession(chat, msg, turn);
      }
      // 4) OPEN FILE (clickable Files tab)
      if (msg.type === 'openFile' && msg.path) {
        try {
          const ws = vscode.workspace.workspaceFolders && vscode.workspace.workspaceFolders[0];
          if (!ws) throw new Error('No workspace open');
          const uri = safeWorkspaceUri(ws.uri, msg.path);
          const doc = await vscode.workspace.openTextDocument(uri);
          await vscode.window.showTextDocument(doc, { preview: false });
        } catch (e) {
          vscode.window.showErrorMessage(`Open file failed: ${e.message}`);
        }        
       
      }
      // 3.a) CLEAR user/assistent bubble (the copy icon is handled by the cockpit feed: no busy state)
      if (msg.type === 'deleteBubble') {
        return await handleDeleteBubble(chat, msg, turn);
      }
      // 5) CHAT / GENERATE
      if (msg.type === 'sendChat' || msg.type === 'sendGenerate') {
        const handled = await handleSendChat(chat, msg, turn);
        if (handled !== CHAT_NEXT) return handled;
      }
      // 6) APPLY (client-side only: the extension is the only component that writes the workspace)
      if (msg.type === 'apply') {
        const handled = await handleApply(chat, msg, turn);
        if (handled !== CHAT_NEXT) return handled;
      }
      // 7) CANCEL
      if (msg.type === 'cancel') {
        const agents = cancelHarperWork();
        if (agents) log(`[cancel] stopped ${agents} local agent run(s)`);
        panel.webview.postMessage({ type: 'busy', on: false });
      }
      // --- PICK WORKSPACE FILES ----------------------------------------------------
      if (msg.type === 'pickWorkspaceFiles') {
        const handled = await handlePickWorkspaceFiles(chat, msg, turn);
        if (handled !== CHAT_NEXT) return handled;
      }
      // === REPLACE ENTIRE EXTERNAL PICKER HANDLER WITH THIS BLOCK ===
      if (msg.type === 'pickExternalFiles') {
        const handled = await handlePickExternalFiles(chat, msg, turn);
        if (handled !== CHAT_NEXT) return handled;
      }

    } catch (err) {
      harperRun.release();

      panel.webview.postMessage({ type: 'error', message: formatHarperError(err) });
      panel.webview.postMessage({ type: 'busy', on: false, force: true });
    }
    panel.webview.postMessage({ type: 'busy', on: false });
  };
  // Every handler call, the nested ones of the --fix loops and the autopilot included, goes
  // through the run feed: the run card and the status bar follow the real steps.
  const runs = createRunFeed(panel, context, (m) => originalPostMessage(m));
  chatRunFeed = runs;
  feedReady = true;
  panel.onDidDispose(() => {
    if (chatRunFeed === runs) chatRunFeed = null;
    if (runs.active()) orphanRunFeed = runs;
  });
  // runs nobody watches (MCP, autopilot): never a modal question
  let unattendedRuns = 0;
  // the handler's Harper run flag is released when the outermost call ends, whatever path it took
  const handleWebviewMessage = releasingOnOutermostExit((msg) => {
    if (!(msg && (msg.__fromMcp || msg.__unattended))) return runs.around(msg, () => handleWebviewMessageCore(msg));
    unattendedRuns += 1;
    return Promise.resolve(runs.around(msg, () => handleWebviewMessageCore(msg))).finally(() => { unattendedRuns -= 1; });
  }, harperRun);

  // Cockpit (side panel of the cockpit layout, autocompletion in every layout): its messages never
  // touch the busy state, a run in progress stays as it is.
  const cockpit = createCockpitFeed(panel, context, { render: () => (activeRunFeed() || runs).render() });
  receiveMessage = (msg) => {
    if (msg && cockpit.handles(msg.type)) return cockpit.handle(msg);
    const done = cockpit.track(msg && msg.type, handleWebviewMessage(msg));
    // what the project looks like after the message: a phase, a gate, a setting changed
    Promise.resolve(done).finally(() => cockpit.refresh(msg && msg.type === 'webview_ready' ? 0 : 300));
    return done;
  };
  for (const msg of earlyMessages.splice(0)) receiveMessage(msg);
  clikeRunChatMessage = handleWebviewMessage;

  // Native tools of the eval sandbox (eval-tools.js): what the REQ declares or runs and the
  // sandbox lacks is installed from CLike's catalog, on the developer's confirmation, before the
  // eval. Never blocks the eval: a failed check or install is reported and the eval runs.
  // A project outside the folders the stack reads (eval answers 403): mounted read-only, on confirmation.
  const declinedMounts = new Set();
  function ensureProjectReadable(...args) { return chatEvalPrep.ensureProjectReadable(chat, ...args); }

  function ensureToolsForEval(...args) { return chatEvalPrep.ensureToolsForEval(chat, ...args); }

  function installReportedTools(...args) { return chatEvalPrep.installReportedTools(chat, ...args); }

  function governAcceptanceChanges(...args) { return chatEvalPrep.governAcceptanceChanges(chat, ...args); }

  // Auto-eval (roadmap §3): after an eval of `/eval REQ --fix`, repair and re-evaluate until the
  // eval passes, the cycles are exhausted or nothing improves. msg.fix carries the loop state.
  // /finalize verification (no flag): run the solution eval profile in the sandbox; while it fails
  // and cycles remain, /finalize runs again with its errors. msg.finalizeVerifyState: loop state.
  // the solution verification of /finalize is running (sandbox eval, local check)
  let finalizeVerifyInFlight = false;

  function continueFinalizeVerify(...args) { return chatRuns.continueFinalizeVerify(chat, ...args); }

  function continueFinalizeVerifyRun(...args) { return chatRuns.continueFinalizeVerifyRun(chat, ...args); }

  function localSolutionCheck(...args) { return chatRuns.localSolutionCheck(chat, ...args); }

  function commitFinalizeEvidence(...args) { return chatRuns.commitFinalizeEvidence(chat, ...args); }

  function listSolutionSmokeFiles(...args) { return chatRuns.listSolutionSmokeFiles(chat, ...args); }

  function offerLocalSolutionRun(...args) { return chatRuns.offerLocalSolutionRun(chat, ...args); }

  function handleAutopilotCommand(...args) { return chatRuns.handleAutopilotCommand(chat, ...args); }

  function startAutopilot(...args) { return chatRuns.startAutopilot(chat, ...args); }

  function methodologyTag(...args) { return chatEvalPrep.methodologyTag(chat, ...args); }

  function continueAutoEval(...args) { return chatRuns.continueAutoEval(chat, ...args); }

  function continueAutoGate(...args) { return chatRuns.continueAutoGate(chat, ...args); }
}

function deactivate() {}
module.exports = { activate, deactivate };
