'use strict';
// The chat's /eval and /gate (harperEDD): the REQ's tests run in the sandbox, the gate's verdict, the
// --fix, --accept, --promote and --supersede paths, and the hand-off to the auto-eval and auto-gate loops.

const fsSync = require('fs');
const releaseExtend = require('./release-extend');
const vscode = require('vscode');
const { cfg, getDefaultExecutionPreference, getWorkspaceRoot } = require('./ext-settings');
const { detectLocalAgentAvailability, normalizeExecutionPreference, normalizeLocalAgentExecutor, resolveLocalAgentTimeoutMinutes, resolveSelectedLocalAgentExecutor } = require('./local-agent-executors');
const { log, out } = require('./ext-output');
const { buildHarperBody, defaultCoreForPhase, getProjectId, getProjectNameFromWorkspace, preIndexRag, readPlanJson, runEvalGateCommand, saveEvalCommand, saveGateCommand } = require('./utility');
const { appendSessionJSONL } = require('./ext-session-log');
const { handleEval, handleGate } = require('./commands/harper');
const { attachBmadQaAdvisory, buildEffectiveEvalMethodologyContext } = require('./bmad-advisory');
const { summarizeEvalReport } = require('./ext-phases');
const { clikeGitSync, toFsPath } = require('./git');
const { callHarper } = require('./ext-http');
const { postAcceptanceLock, postGateOverride } = require('./api');
const { snapshotAcceptanceSurface } = require('./auto-eval');
const { persistTelemetryVSCode } = require('./telemetry');
const { collectKitRagItems, pruneKitMemory } = require('./ext-rag');
const { CHAT_NEXT } = require('./ext-chat-context');

// returns CHAT_NEXT when the message goes on to the next handlers
async function handleHarperEDD(chat, msg, turn) {
  const { continueAutoEval, continueAutoGate, ensureToolsForEval, governAcceptanceChanges, installReportedTools, methodologyTag, panel } = chat;
  const { acceptAcceptanceEdit, buildModeContract, executeLocalAgentPackage, harperRun, harperSignal, runFeedCost } = chat.host;
  const { activeMode, state } = turn;
  let targets, targetReqId
  const phase = msg.cmd;
  // a --fix cycle continues the phase the user started (and its Cancel)
  const harperAbort = harperSignal(!(msg.fix && Number(msg.fix.cycle || 0) > 0));
  if (harperAbort.aborted) {
    panel.webview.postMessage({ type: 'busy', on: false });
    return;
  }
  const gateMethodologyError = 'Gate is CLike-owned. Methodology flags are not accepted for /gate.';
  if (
    phase === 'gate' &&
    (msg.methodology || msg.agent || msg.methodology_context)
  ) {
    log('[harperEDD][gate] rejected methodology context for CLike-owned gate');
    vscode.window.showErrorMessage(gateMethodologyError);
    panel.webview.postMessage({ type: 'error', message: gateMethodologyError });
    panel.webview.postMessage({ type: 'busy', on: false });
    return;
  }
  const ws_root= getWorkspaceRoot()
  //log(`[harperEDD] ws_root: ${ws_root}`)
  const runId = (Math.random().toString(16).slice(2) + Date.now().toString(16));
  const executionPreference = normalizeExecutionPreference(
    state.executionPreference || getDefaultExecutionPreference()
  );
  log(`[harperEDD] runId ...`,  runId);
  const mode = (msg.running) ? msg.running : 'auto'
  const modeContent = (msg.modeContent) ? msg.modeContent : 'pass'
  const isManual = msg.running === 'manual' && msg.modeContent === 'pass' ? true : false

  const plan = await readPlanJson(ws_root);
 
  if (phase === 'eval' || phase === 'gate') {
    const explicitTarget = String(msg?.targetReqId || '').trim().toUpperCase();

    if (explicitTarget) {
      targets = explicitTarget;
    } else if (Array.isArray(msg?.targets) && msg.targets.length > 0) {
      targets = String(msg.targets[0] || '').trim().toUpperCase();
    } else if (typeof msg?.targets === 'string' && msg.targets.trim()) {
      targets = msg.targets.trim().toUpperCase();
    } else {
      targets = '';
    }
  }
  targetReqId = await runEvalGateCommand (plan, targets)
  if (!targetReqId) {
      panel.webview.postMessage({ type: 'busy', on: false });
      return;
    }
  targets = targetReqId
  msg.path =  "runs/kit/" + targets+"/ci/LTC.json"
  log("harperEDD targetReqId", targetReqId)
  
  if (!targets && !targetReqId){
    vscode.window.showErrorMessage('REQ-ID not found. Run /eval REQ-ID ... /gate REQ-ID');
    panel.webview.postMessage({ type: 'busy', on: false });
    return;
  }
  if (phase === 'eval' && msg.supersede) {
    // /eval REQ --supersede: the developer declares a change of the release, then the eval runs
    let author = '';
    try { author = require('child_process').execFileSync('git', ['config', 'user.name'], { cwd: ws_root.fsPath, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim(); } catch { /* none */ }
    const declared = releaseExtend.declareSupersede(ws_root.fsPath, targets, msg.supersede.ref, msg.supersede.reason, { author });
    panel.webview.postMessage({ type: 'echo', message: `${declared.ok ? '✔' : '✖'} /eval ${targets} --supersede: ${declared.message}` });
    await appendSessionJSONL(activeMode, { ts: Date.now(), role: 'system', content: `${declared.ok ? '✔' : '✖'} SUPERSEDE ${targets}: ${declared.message}`, model: state.model || 'auto', attachments: [] });
    if (!declared.ok) {
      panel.webview.postMessage({ type: 'busy', on: false, force: true });
      return;
    }
  }
  if (phase === 'eval' && msg.accept) {
    // /eval REQ --accept: the developer accepts a deliberate edit of the locked tests / ci
    await acceptAcceptanceEdit(ws_root, targets, String(msg.accept.reason || ''));
    return;
  }
  await appendSessionJSONL(activeMode, {
    role: 'user',
    content: `▶ ${phase.toUpperCase()} ${targets} ${mode} ${modeContent} | mode=${state.mode} model=${state.model} exec=${executionPreference}${methodologyTag(msg)}`,
    model:  state.model || 'auto',
    attachments: Array.isArray(msg.attachments) ? msg.attachments : []
  });
  // Echo pre-run
  panel.webview.postMessage({
    type: 'echo',
    message: `▶ ${phase.toUpperCase()} ${targets} ${mode} ${modeContent} | mode=${state.mode} model=${state.model} exec=${executionPreference}${methodologyTag(msg)}`
  });
  const path_ltc_json = msg.path
  log(`[harperEDD] path_ltc_json: ${path_ltc_json}`)
  const ltcUri = vscode.Uri.joinPath(ws_root, path_ltc_json);
  log(`[harperEDD] ltcUri: ${ltcUri}`);
  
  
  try {
    const stats = fsSync.statSync(ltcUri.fsPath);
    if (!stats.isFile() && !isManual) {
        vscode.window.showErrorMessage('LTC.json not found. Run /kit REQ-ID to generate source and tests and /eval REQ-ID -> /gate REQ-ID');
        panel.webview.postMessage({ type: 'busy', on: false });
        return;
    }
      // ... code to continue
  } catch (error) {
    // Handle the case where the file does not exist at all (fs.statSync would throw)
    vscode.window.showErrorMessage(`File LTC.json not found at: ${ltcUri.fsPath}`);
    panel.webview.postMessage({ type: 'busy', on: false });
    return;
  }
  var report = {}

  harperRun.hold();
  panel.webview.postMessage({ type: 'busy', on: true });
  try {

  var files_git = []
  let callGit =true;
  const settings = cfg();
  await chat.host.loginPathReady;
  const localAgentAvailability = detectLocalAgentAvailability(settings);
  log(`[harperEDD][agent][availability] ${JSON.stringify(localAgentAvailability)}`);
  const selectedLocalExecutor = resolveSelectedLocalAgentExecutor(
      settings,
      state.localAgentExecutor || 'auto',
      phase
  );

  switch (msg.cmd) {
    case 'eval': {
      // The eval right after an auto-eval repair runs without the pre-pass: the repair already
      // changed (and checked in the sandbox) the candidate; a pre-pass would change it again
      // unverified (it once undid a repair that had made the unit tests pass).
      const afterRepair = !!msg.fix && Number(msg.fix.cycle || 0) > 0;
      // clike.localAgent.allowEval = false: straight to the canonical eval, no pre-pass
      const evalAgentPrepassRequested =
        settings.localAgentAllowEval !== false &&
        executionPreference !== 'cloud_only' && !!selectedLocalExecutor && !afterRepair;

      if (evalAgentPrepassRequested) {
        log(
          `[harperEDD][agent] local eval pre-pass requested; ` +
          `canonical CLike eval will still run afterwards req=${targets} ` +
          `executor=${selectedLocalExecutor}`
        );

        const evalHeaders = { "Content-Type": "application/json" };
        const evalProjectId = getProjectId();
        const evalProjectName = getProjectNameFromWorkspace();

        const evalPayload = {
          cmd: 'eval',
          phase: 'eval',
          mode: 'harper',
          model: state.model || 'auto',
          profileHint: null,
          executionPreference: 'prefer_local_agent',
          docRoot: 'docs/harper',
          core: defaultCoreForPhase('eval'),
          messages: [],
          gen: {
            temperature: 0.2,
            max_tokens: 9999,
            top_p: 0.9,
            stop: ["````END```"],
            presence_penalty: 0,
            frequency_penalty: 0.2,
            seed: 42,
            tools: "",
            remote: "",
            response_format: "",
            tool_choice: "",
          },
          attachments: [],
          flags: {
            redaction: true,
          },
          runId,
          historyScope: state.historyScope || 'singleModel',
          project_id: evalProjectId,
          project_name: evalProjectName,
          mode_contract: buildModeContract(activeMode, 'eval'),
          eval: {
            targets: [targets],
            ltc_path: path_ltc_json,
            canonical_eval_after_prepass: true,
          },
        };
        if (msg.methodology) evalPayload.methodology = msg.methodology;
        if (msg.agent) evalPayload.agent = msg.agent;
        if (msg.methodology_context) evalPayload.methodology_context = msg.methodology_context;

        const evalBody = await buildHarperBody('eval', evalPayload, ws_root, out);

        evalBody.localAgentExecutor = normalizeLocalAgentExecutor(
          selectedLocalExecutor || state.localAgentExecutor || settings.localAgentPreferredExecutor || 'auto'
        );

        evalBody.localAgentCapabilities = detectLocalAgentAvailability(settings);
        evalBody.localAgentTimeoutSeconds = Math.max(
          60,
          resolveLocalAgentTimeoutMinutes(evalBody.localAgentExecutor, settings) * 60
        );

        evalBody.localRuntime = {
          shell: process.env.SHELL || 'zsh',

          // Runtime-neutral contract.
          // Eval must follow the LTC/HOWTO and repository-native commands.
          implementation_runtime_policy: 'infer_from_ltc_howto_and_project_contracts',
          dependency_strategy: 'use_existing_project_scripts_or_report_blocked',
          package_install_policy: 'never_install_global_packages',

          // Optional tool hints only. These are helpers, not implementation rules.
          tool_hints: {
              node: 'node',
              npm: 'npm',
              python: 'python3',
              java: 'java',
              go: 'go',
              ruby: 'ruby',
              rust: 'rustc',
              php: 'php',
              dotnet: 'dotnet',
              kubectl: 'kubectl',
          },
        };

        

        try {
          const evalPrepassGateway = await callHarper('eval', evalBody, evalHeaders, {
            timeoutMs: 1000 * 60 * cfg().harperTimeout,
            signal: harperAbort,
          });

          const evalPrepassOut = evalPrepassGateway.out;
          const evalLocalAgentPackage =
            evalPrepassOut?.local_agent || evalPrepassGateway?.local_agent || null;

          log(`[harperEDD][agent][eval-response] ${JSON.stringify({
                  hasOut: !!evalPrepassOut,
                  execution: evalPrepassOut?.execution || null,
                  hasLocalAgent: !!evalPrepassOut?.local_agent,
                  localAgentAction: evalPrepassOut?.local_agent?.action || null,
                })}`);

          if (evalLocalAgentPackage?.action === 'local_agent_required') {
            // The pre-pass agent repairs the candidate: lock the acceptance surface first
            // (idempotent) and govern what it changed in test/ and ci/ afterwards, as the
            // --fix repair does; otherwise its edits make the canonical eval ACCEPTANCE_TAMPERED.
            let prepassAcceptanceBefore = null;
            try {
              await postAcceptanceLock(ws_root, targets);
              prepassAcceptanceBefore = snapshotAcceptanceSurface(getWorkspaceRoot().fsPath, targets);
            } catch (err) {
              log(`[harperEDD][agent] acceptance lock before the eval pre-pass failed: ${err?.message || err}`);
            }
            const evalAgentOut = await executeLocalAgentPackage({
              localAgentPackage: evalLocalAgentPackage,
              phase: 'eval',
              reqId: targets,
              runId,
              executionPreference,
              settings,
              wsroot: ws_root,
              headers: evalHeaders,
              harperTimeout: cfg().harperTimeout,
              panel,
              out,
            });
            try {
              await persistTelemetryVSCode(ws_root, getProjectId(), runId, 'eval', {
                ...(evalAgentOut?.telemetry || {}),
                files: evalAgentOut?.files || [],
              });
              runFeedCost(evalAgentOut?.telemetry || {});
            } catch (e) {
              log(`[telemetry] eval pre-pass skipped: ${e?.message || e}`);
            }
            if (prepassAcceptanceBefore) {
              // Evidence for test fixes: the failures of the previous eval of the --fix loop.
              await governAcceptanceChanges(targets, prepassAcceptanceBefore, msg?.fix?.lastFailures || [], 'eval pre-pass');
            }
          } else {
            log(
              `[harperEDD][agent] eval pre-pass did not return local_agent package; ` +
              `continuing with canonical eval req=${targets}`
            );
          }
        } catch (err) {
          const failMsg = `[harperEDD][agent] eval pre-pass failed: ${err?.message || String(err)}`;
          log(failMsg);
          if (harperAbort.aborted) {
            // Cancel: no canonical eval after the stopped pre-pass
            panel.webview.postMessage({ type: 'echo', message: `⏹ /eval ${targets} cancelled: the eval was stopped.` });
            panel.webview.postMessage({ type: 'busy', on: false, force: true });
            return;
          }

          if (executionPreference === 'local_agent_only') {
            panel.webview.postMessage({ type: 'busy', on: false });
            panel.webview.postMessage({ type: 'error', message: failMsg });
            return;
          }

          panel.webview.postMessage({
            type: 'echo',
            message: `⚠ Local eval pre-pass failed. Continuing with canonical CLike eval. Reason: ${err?.message || String(err)}`
          });
        }
      }
      else {
        log(
          `[harperEDD][agent] local eval pre-pass skipped; ` +
          `reason=${afterRepair ? 'after_auto_eval_repair' : executionPreference === 'cloud_only' ? 'cloud_only' : 'no_local_executor_available'} ` +
          `req=${targets}`
        );
      }
      log("[harperEDD] Calling canonical eval for req:" + targets + " in: " + ws_root);
      if (!isManual) await ensureToolsForEval(targets);
      const evalOptions = Array.isArray(msg.regressionReqs) && msg.regressionReqs.length ? { regressionReqs: msg.regressionReqs } : {};
      report = await handleEval(path_ltc_json, ws_root, targets, mode, modeContent, harperAbort, evalOptions);
      if (!harperAbort.aborted && !isManual && await installReportedTools(targets, report)) {
        report = await handleEval(path_ltc_json, ws_root, targets, mode, modeContent, harperAbort, evalOptions);
      }
      if (harperAbort.aborted) {
        panel.webview.postMessage({ type: 'echo', message: `⏹ /eval ${targets} cancelled: the eval was stopped.` });
        panel.webview.postMessage({ type: 'busy', on: false, force: true });
        return;
      }
      const evalMethodologyContext = buildEffectiveEvalMethodologyContext(
        msg.methodology_context || {
          methodology: msg.methodology,
          agent: msg.agent,
        }
      );
      report = attachBmadQaAdvisory(report, targets, evalMethodologyContext);
      if (report?.bmad_advisory) {
        panel.webview.postMessage({
          type: 'echo',
          message: `ℹ BMAD QA advisory only. Canonical CLike EvalRunner remains authoritative. Suggested next command: ${report.bmad_advisory.suggested_next_command}`
        });
      }
      const reportFile = await saveEvalCommand(ws_root, plan, targets, report, out);
      msg.__report = summarizeEvalReport(report);
      files_git.push(toFsPath(reportFile));

      break;
    }
    case 'gate': {
      if (isManual) {
        // WP6: the override is decided and audited by the orchestrator, never produced here.
        const reason = await vscode.window.showInputBox({
          title: `Manual gate override for ${targets}`,
          prompt: 'Why are you promoting without a passing gate? (recorded in the audit log)',
          ignoreFocusOut: true,
          validateInput: (v) => (v && v.trim().length >= 10 ? null : 'At least 10 characters'),
        });
        if (!reason) {
          panel.webview.postMessage({ type: 'echo', message: `Gate override for ${targets} cancelled.` });
          panel.webview.postMessage({ type: 'busy', on: false });
          harperRun.release();
          return;
        }
        let author = '';
        try {
          author = require('child_process')
            .execFileSync('git', ['config', 'user.name'], { cwd: ws_root.fsPath, stdio: ['ignore', 'pipe', 'ignore'] })
            .toString().trim();
        } catch {}
        report = await postGateOverride(ws_root, targets, reason.trim(), author || require('os').userInfo().username);
      } else {
        await ensureToolsForEval(targets);
        const gateOpts = { promote: false, reqId: targets, mode: mode, result: modeContent, signal: harperAbort };
        report = await handleGate(path_ltc_json, ws_root, targets, gateOpts);
        if (!harperAbort.aborted && await installReportedTools(targets, report)) {
          report = await handleGate(path_ltc_json, ws_root, targets, gateOpts);
        }
        if (harperAbort.aborted) {
          panel.webview.postMessage({ type: 'echo', message: `⏹ /gate ${targets} cancelled: the gate was stopped.` });
          panel.webview.postMessage({ type: 'busy', on: false, force: true });
          return;
        }
      }

      if (report?.executor === 'reused_eval') {
        const at = report.reused_eval_at ? new Date(report.reused_eval_at * 1000).toLocaleTimeString() : '';
        panel.webview.postMessage({ type: 'echo', message: `⚡ GATE ${targets}: nothing changed since the passing eval${at ? ` of ${at}` : ''} — its verdict is reused (no second run); acceptance integrity and required outputs checked now.` });
      }
      msg.__report = summarizeEvalReport(report);
      const { report_file, filesToCommit, planFiles, promotion, keptDone } = await saveGateCommand(
        ws_root,
        plan,
        targets,
        report,
        out,
        { promote: msg.promote || undefined }
      );
      if (promotion) {
        panel.webview.postMessage({
          type: 'echo',
          message: `${promotion.promoted ? '✔' : '⚠'} PROMOTION ${promotion.summary}` +
            (promotion.report ? `\nReport: ${vscode.workspace.asRelativePath(promotion.report)}` : ''),
        });
        msg.__report = { ...(msg.__report || {}), promotion };
      }

      if (keptDone) {
        panel.webview.postMessage({ type: 'echo', message: `ℹ ${targets} stays done: this KIT was not promoted, the promoted code is unchanged. A KIT written before later releases replaces what they promoted: to change a finished REQ, plan a new one (/idea --extend).` });
      }
      log("report_file, filesToCommit, planFiles", report_file, filesToCommit, planFiles);

      const gateVerdict = String(report?.gate || '').trim().toLowerCase();
      const reportFs = report_file ? toFsPath(report_file) : '';

      const committedTargets = Array.isArray(filesToCommit)
        ? filesToCommit.map(p => toFsPath(p)).filter(Boolean)
        : String(filesToCommit || '')
            .split(',')
            .map(s => s.trim())
            .filter(Boolean)
            .map(p => toFsPath(p));

      const planTargets = Array.isArray(planFiles)
        ? planFiles.map(p => toFsPath(p)).filter(Boolean)
        : [];

      files_git = [...new Set(
        [reportFs, ...planTargets, ...committedTargets].filter(Boolean)
      )];

      log(`[harperEDD] gate verdict=${gateVerdict} files_git=${files_git.length}`);

      if (gateVerdict !== 'pass') {
        callGit = false;
      }
      break;
    }
  }
  
  if (phase === 'eval') {
    try {
      const evalProjectId = getProjectId();
      const { orchestratorUrl } = cfg();
      const urlRag = `${orchestratorUrl}/v1/rag/index`;
      const evalRagItems = await collectKitRagItems(ws_root, targets, {
        maxFiles: 700,
        maxBytes: 512 * 1024,
      });

      log(`[harperEDD][RAG] indexing ${evalRagItems.length} candidate items after /eval for ${targets}`);

      if (evalRagItems.length) {
        await preIndexRag(evalProjectId, evalRagItems, urlRag, out);
        log(`[harperEDD][RAG] indexed ${evalRagItems.length} candidate items after /eval for ${targets}`);
        await pruneKitMemory(evalProjectId, targets, evalRagItems, 700);
      }
    } catch (err) {
      log(`[harperEDD][RAG] eval indexing skipped: ${err?.message || err}`);
    }
  }
  log(`[harperEDD] gitSync ${callGit}`)
  if (callGit) {
    //const changedFilesSafe = (files_git || []).map(sanitize).filter(Boolean);

    const settings = cfg(); 
    var wsRoot = getWorkspaceRoot();
    if (settings.gitAutoCommit) {
      try {
          await clikeGitSync(
          phase,
          runId,
          targets,
          files_git,
          {
            workspaceRoot: toFsPath(wsRoot),
            finalizeOpenPr: (phase === 'finalize'),
            // a gate that passed but left promotion conflicts does not reach the default branch
            skipMergeOnGate: phase === 'gate' && msg.__report?.promotion?.promoted === false,
          },
          settings,
          out
        );
      } catch (err) {
        log(`[harperEDD] gitSync error ${err}`);
      }
    }
  }
  // Persist the user's input in the MODE session (the model badge is shown at render time)
  // ✔ only for a passing verdict: a failed eval or gate is not shown as done
  const summaryIcon = ['PASS', 'PASS_WITH_WARNINGS'].includes(String(report.status || '').toUpperCase()) ? '✔' : '✖';
  await appendSessionJSONL(activeMode, {
    role: 'system',
    content: `${summaryIcon} ${String(report.summary || '')}`,
    model:  state.model || 'auto',
  });
  panel.webview.postMessage({ type: 'echo', message: `${summaryIcon} ${report.summary}` } );
  } finally {
    // Every exit (cancel, error, early return) releases the run: MCP and /autopilot check it.
    harperRun.release();
  }
  // A --fix loop goes on (repair, eval again) as the same run: the chat stays busy and the run held until the
  // loop ends. Released and shown idle in between, the chat took a /gate that ran beside the repair (18/12).
  const continuesFix = (phase === 'eval' || phase === 'gate') && msg.fix && !isManual;
  if (continuesFix) {
    harperRun.hold();
    try {
      if (phase === 'eval') await continueAutoEval(msg, report, targets);
      else await continueAutoGate(msg, report, targets);
    } finally {
      harperRun.release();
    }
  }
  panel.webview.postMessage({ type: 'busy', on: false, force: true });
  return CHAT_NEXT;
}

module.exports = {
  handleHarperEDD,
};
