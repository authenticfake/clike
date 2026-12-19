'use strict';
// The chat's Harper phases (harperRun): /idea, /spec, /plan, /kit, /finalize, /extend and the others, run
// by the orchestrator or by the local agent, and the agent commands (/agent-default, /agent-model,
// /agent-session).

const adoptLib = require('./adopt');
const finalizeVerify = require('./finalize-verify');
const fsSync = require('fs');
const path = require('path');
const planReadiness = require('./plan-readiness');
const releaseExtend = require('./release-extend');
const vscode = require('vscode');
const { buildHarperBody, defaultCoreForPhase, getProjectId, getProjectNameFromWorkspace, preIndexRag, readPlanJson, replacePlanStatusSections, runKitCommand, saveKitCommand } = require('./utility');
const { cfg, computeProfileHint, effectiveHistoryScope, explicitProviderForModel, getDefaultExecutionPreference, getDefaultLocalAgentExecutor, getWorkspaceRoot, normalizeAgentDefaultInput, persistLocalAgentDefault } = require('./ext-settings');
const { buildLocalAgentDisplayLabel, detectLocalAgentAvailability, executionPreferenceRequestsLocalAgent, getExecutorConfig, normalizeExecutionPreference, normalizeLocalAgentExecutor, resolveLocalAgentTimeoutMinutes, resolveSelectedLocalAgentExecutor } = require('./local-agent-executors');
const { log, out } = require('./ext-output');
const { agentRunTelemetry, isDocumentLocalAgentPhase, isLocalAgentEligiblePhase, isNoReqLocalAgentPhase, kitEvalChecks, recordFailedAgentRun } = require('./ext-phases');
const { appendSessionJSONL, loadSessionFiltered, loadSessionFilteredHarper } = require('./ext-session-log');
const { clikeGitSync, toFsPath } = require('./git');
const { carryReleaseFields, readPlanText, validateExtendPlan } = require('./extend-guard');
const { applyHarperPatches, keepEveryLine } = require('./harper-patch');
const { callHarper, fetchJson } = require('./ext-http');
const { AGENTS, AGENT_ALIASES, findAgent } = require('./agent-registry');
const { agentModelListMessage, readCodexModelSlugs, validateAgentModel } = require('./agent-model-validation');
const { serviceBaseUrls } = require('./orchestrator-client');
const { evaluateDocumentPhaseInputPreflight, evaluateExtendInputPreflight, shouldFallbackToCloud } = require('./local-agent-write-policy');
const { countProjectSourceFiles, saveGeneratedFiles } = require('./ext-files');
const { partitionAttachments } = require('./ext-attachments');
const { kitBlockers } = require('./cockpit-state');
const { manualRepairRequest, snapshotAcceptanceSurface } = require('./auto-eval');
const { postAcceptanceLock } = require('./api');
const { collectFinalizeRagItems, collectHarperDocsRagItems, collectKitRagItems, pruneKitMemory } = require('./ext-rag');
const { formatHarperError } = require('./harper-canonical-validation');
const { persistTelemetryVSCode } = require('./telemetry');
const { saveRejectedTestFix } = require('./rejected-test-fix');
const { projectScenarioCoverage, projectUseCaseCoverage, scenarioCoverageMessage, useCaseCoverageMessage } = require('./use-case-coverage');
const { CHAT_NEXT } = require('./ext-chat-context');

// returns CHAT_NEXT when the message goes on to the next handlers
async function handleHarperRun(chat, msg, turn) {
  const { context, continueFinalizeVerify, governAcceptanceChanges, handleWebviewMessage, methodologyTag, panel } = chat;
  const { buildModeContract, confirmOrMcp, executeLocalAgentPackage, finalizeCommitMessage, harperCancelled, harperRun, harperSignal, opencodeState, recordFinalizeOutcome, runFeedCost } = chat.host;
  const { activeMode, activeModel } = turn;
  // an auto-eval repair continues the /eval --fix the user started (and its Cancel)
  if (harperSignal(!msg.autoEvalRepair).aborted) {
    panel.webview.postMessage({ type: 'busy', on: false });
    return;
  }
  const runId = (Math.random().toString(16).slice(2) + Date.now().toString(16));
  //log(`[harperRun] inside ${JSON.stringify(msg)}`);
  const phase = msg.cmd;
  // Cancel while the phase ran: its response is dropped (no files written, no commit, no
  // follow-up step); files a local agent wrote before it was stopped stay where they are
  const discardCancelledRun = () => {
    const target = Array.isArray(msg.targets) && msg.targets.length ? ` ${msg.targets.join(' ')}` : '';
    panel.webview.postMessage({ type: 'echo', message:
      `⏹ /${phase}${target} cancelled: the response was discarded, nothing was written or committed` +
      (phase === 'kit' ? ` (files a local agent wrote before the stop stay in runs/kit/, uncommitted).` : '.') });
    msg.__result = 'cancelled';
    harperRun.release();
    panel.webview.postMessage({ type: 'busy', on: false, force: true });
  };
  try {
    if (phase === 'finalize' && !msg.finalizeRepair && !msg.finalizePendingConfirmed) {
      // /finalize integrates what the gates promoted (a REQ not done yet is not in it) and
      // commits on the default branch (a REQ branch not merged there is missing from it).
      const root = getWorkspaceRoot().fsPath;
      const gitSettings = cfg();
      const defaultBranch = gitSettings.gitDefaultBranch || 'main';
      const pending = finalizeVerify.pendingReqs(root);
      const unmerged = finalizeVerify.unmergedReqBranches(root, defaultBranch, gitSettings.gitBranchPrefix || 'feature');
      const problems = [];
      if (pending.length) {
        const list = pending.slice(0, 8).map(r => `${r.id} (${r.status})`).join(', ') + (pending.length > 8 ? ', …' : '');
        problems.push(`${pending.length} REQ(s) not promoted yet: ${list} — /finalize integrates only what the gates promoted.`);
      }
      if (unmerged.length) {
        problems.push(`${unmerged.join(', ')} not merged into ${defaultBranch} — /finalize commits on ${defaultBranch}: ` +
          `merge first (git switch ${defaultBranch} && git merge --no-ff ${unmerged[0]}).`);
      }
      if (problems.length) {
        const go = 'Run /finalize anyway';
        if (!(await confirmOrMcp(msg, problems.join(' '), go))) {
          msg.__outcome = { error: `/finalize not run: ${problems.join(' ')}${msg.__fromMcp ? ' (MCP: pass confirm=true to run it anyway)' : ''}`, code: 'needs_confirmation' };
          panel.webview.postMessage({ type: 'echo', message: `ℹ /finalize not run: ${problems.join(' ')}` });
          panel.webview.postMessage({ type: 'busy', on: false });
          return;
        }
        msg.finalizePendingConfirmed = true;
      }
    }

    if (phase === 'extend' && msg.extendMode === 'cascade' && !msg.__cascade) {
      // /idea --extend: the next release of a delivered project (release-extend.js)
      const root = getWorkspaceRoot().fsPath;
      const baselineInfo = releaseExtend.baselineStatus(root);
      const stop = (text) => {
        msg.__outcome = { error: `/idea --extend not run: ${text}`, code: 'not_run' };
        panel.webview.postMessage({ type: 'echo', message: `ℹ /idea --extend not run: ${text}` });
        panel.webview.postMessage({ type: 'busy', on: false, force: true });
      };
      if (!baselineInfo.hasPlan) {
        return stop('docs/harper/plan.json has no REQs to extend. For a new project run /idea; for a project ' +
          'not built with CLike run /adopt first (it writes the plan of the project as it is), then /idea --extend.');
      }
      const rel = releaseExtend.detectRelease(root, { release: msg.release });
      const inputCheck = releaseExtend.cascadeInputCheck(rel, Array.isArray(msg.attachments) ? msg.attachments.length : 0);
      if (!inputCheck.ok) return stop(inputCheck.message);
      if (baselineInfo.notDone.length) {
        const go = 'Extend anyway';
        const ok = await confirmOrMcp(msg,
          `${baselineInfo.notDone.length} REQ(s) of the current release are not delivered: ` +
          `${baselineInfo.notDone.slice(0, 8).join(', ')}. The new release builds on what is delivered.`, go);
        if (!ok) return stop(`REQs not delivered: ${baselineInfo.notDone.join(', ')}${msg.__fromMcp ? ' (MCP: pass confirm=true to extend anyway)' : ''}`);
      }
      msg.__cascade = { ...rel, baselineInfo, dryRun: !!msg.dryRun, attachments: (msg.attachments || []).map((a) => a?.name || a?.path).filter(Boolean),
        // a project of areas: every new REQ names its area, a new module is declared and registered
        areas: releaseExtend.projectAreas(root),
        // the release's delta of the project inputs and of the BMAD/UX companions the later phases read
        ...releaseExtend.releaseDeltas(root, rel.release) };
      const deltaNames = [msg.__cascade.inputs_delta, ...msg.__cascade.companions.map((c) => c.delta)].filter(Boolean);
      panel.webview.postMessage({ type: 'echo', message: `▶ /idea --extend: ${rel.baseline} → ${rel.release}` +
        ` (inputs: ${[...msg.__cascade.attachments, ...rel.inputs, ...rel.references].join(', ')})${msg.dryRun ? ' — dry run' : ''}` +
        (deltaNames.length ? `\n  release deltas: ${deltaNames.join(', ')}` : '') });
    }

    if (phase === 'finalize') {
      // the developer's own changes, recorded once per round (finalize-verify.js)
      try { finalizeVerify.ensureDirtyBaseline(getWorkspaceRoot().fsPath); } catch (e) { log(`[finalize] baseline: ${e?.message || e}`); }
    }

    if (phase === 'finalize' && !msg.finalizeRepair && chat.finalizeVerifyInFlight) {
      // a second /finalize (or --verify) while the verification runs composed the same sandbox
      // workspace at once (B2B: a false FAIL, then a full agent run nobody needed)
      panel.webview.postMessage({ type: 'echo', message: 'ℹ /finalize: the solution verification is still running — wait for its outcome (or Stop it first).' });
      panel.webview.postMessage({ type: 'busy', on: false });
      return;
    }
    if (phase === 'finalize' && msg.verifyOnly && !msg.finalizeRepair) {
      // /finalize --verify: what the last finalize wrote is verified again (sandbox, the local
      // check, the outcome, the release tag) without a new agent run — no tokens when it passes;
      // the repair agent runs only on a failure, as in a full /finalize
      await appendSessionJSONL(activeMode, { ts: Date.now(), role: 'user', content: '▶ FINALIZE --verify (no agent run)', model: 'auto', attachments: [] });
      panel.webview.postMessage({ type: 'echo', message: '▶ /finalize --verify: the solution verification again, no new agent run.' });
      msg.__result = 'ok';
      harperRun.release();
      panel.webview.postMessage({ type: 'busy', on: false });
      if (cfg().finalizeVerify) await continueFinalizeVerify(msg);
      else recordFinalizeOutcome('ok', 'solution verification off (clike.finalize.verify)');
      return;
    }

    const project_id = getProjectId();
    const { cmd, attachments = [] } = msg;
    const state = context.workspaceState.get('clike.uiState') || {
      mode: 'harper',
      model: 'auto',
      historyScope: 'singleModel',
      executionPreference: getDefaultExecutionPreference(),
      localAgentExecutor: getDefaultLocalAgentExecutor(),
    };

    const executionPreference = normalizeExecutionPreference(
      state.executionPreference || getDefaultExecutionPreference()
    );

    const localAgentExecutor = normalizeLocalAgentExecutor(
      state.localAgentExecutor || getDefaultLocalAgentExecutor()
    );

    state.executionPreference = executionPreference;
    state.localAgentExecutor = localAgentExecutor;

    if (String(cmd || '').trim().toLowerCase() === 'agent-session') {
      // /agent-session [new|new all]: the CLike chat keeps one agent session per (mode, agent)
      const sessions = context.workspaceState.get('clike.agentSessions') || {};
      const action = String(msg.sessionAction || '').trim().toLowerCase();
      const currentMode = String(state.mode || 'harper').toLowerCase();
      let message;
      if (action === 'new' || action === 'new all' || action === 'reset') {
        const keep = action === 'new all' ? {} : Object.fromEntries(
          Object.entries(sessions).filter(([key]) => !key.startsWith(`${currentMode}:`))
        );
        await context.workspaceState.update('clike.agentSessions', keep);
        message = `✔ AGENT-SESSION new ${action === 'new all' ? 'conversation in every mode' : `conversation in ${currentMode}`}: the next message starts a fresh agent session.`;
      } else {
        const lines = Object.entries(sessions).map(([key, s]) => `${key} → ${s.id || 'pending'}${s.at ? ' (' + new Date(s.at).toLocaleString() + ')' : ''}`);
        message = lines.length
          ? `ℹ Agent sessions (resumed message after message): ${lines.join(' · ')}. /agent-session new starts a new one.`
          : 'ℹ No agent session yet: the next message to the agent starts one.';
      }
      await appendSessionJSONL(state.mode || 'harper', { role: 'system', content: message, model: state.model || 'auto' });
      panel.webview.postMessage({ type: 'echo', message });
      panel.webview.postMessage({ type: 'busy', on: false });
      return;
    }

    if (String(cmd || '').trim().toLowerCase() === 'agent-model') {
      // /agent-model [claude|codex|opencode] [model]: show or set the model the local agent runs with
      // (clike.claudeCode.model / clike.localAgent.codex.model / clike.opencode.model, workspace scope).
      const c = vscode.workspace.getConfiguration('clike');
      const agent = String(msg.agentName || '').trim().toLowerCase();
      const target = agent === 'list' ? null : findAgent(agent);
      const aliases = AGENT_ALIASES.join('|');
      const model = String(msg.agentModel || '').trim();
      let message;
      let modelCheck;
      if (agent === 'list') {
        // Model ids from CLike's catalog (the same that fills the cloud model selector).
        let catalog = [];
        try {
          const res = await fetchJson(`${serviceBaseUrls().orchestrator}/v1/models`);
          catalog = (Array.isArray(res?.models) ? res.models : [])
            .filter(m => m && m.enabled !== false && !/embed/i.test(String(m.name || m.id || '')));
        } catch (err) {
          log(`[agent-model] catalog unavailable: ${err?.message || err}`);
        }
        const oc = await opencodeState({ force: true });
        message = agentModelListMessage({ codexModels: readCodexModelSlugs(), catalog, opencode: oc });
      } else if (!agent) {
        const executor = normalizeLocalAgentExecutor(state.localAgentExecutor || getDefaultLocalAgentExecutor());
        const execution = normalizeExecutionPreference(state.executionPreference || getDefaultExecutionPreference());
        const models = AGENTS.map((a) => `${a.label}: ${c.get(a.settings.model, a.defaults.model) || 'CLI default'}`).join(', ');
        message =
          `ℹ Execution: ${execution} · default agent: ${executor === 'auto' ? 'auto' : buildLocalAgentDisplayLabel(executor)} (/agent-default) · ` +
          `models — ${models} (/agent-model ${aliases} <model>). ` +
          `Cloud model: ${state.model || 'auto'} (model selector).`;
      } else if (!target || !model || !/^[A-Za-z0-9._:[\]/@+-]+$/.test(model)) {
        message = `⚠ Usage: /agent-model [${aliases}] [model], e.g. /agent-model claude sonnet`;
      } else if (!(modelCheck = validateAgentModel({
        executorId: target.id,
        model,
        codexModels: readCodexModelSlugs(),
        opencodeModels: target.id === 'opencode' ? (await opencodeState()).models : null,
      })).ok) {
        message = `⚠ ${modelCheck.message}`;
      } else {
        await c.update(target.settings.model, model, vscode.ConfigurationTarget.Workspace);
        message = `✔ AGENT-MODEL ${target.label} → ${model} (chat and Harper phases)`;
      }
      await appendSessionJSONL(state.mode || 'harper', { role: 'system', content: message, model: state.model || 'auto' });
      panel.webview.postMessage({ type: 'echo', message });
      panel.webview.postMessage({ type: 'busy', on: false });
      return;
    }

    if (String(cmd || '').trim().toLowerCase() === 'agent-default') {
      const rawValue = msg?.value || msg?.target || msg?.rawTarget || '';
      log(`[harperRun][agent-default] rawValue=${JSON.stringify(rawValue)}`);

      const requested = normalizeAgentDefaultInput(rawValue);
      log(`[harperRun][agent-default] normalized=${JSON.stringify(requested)}`);

      if (!requested) {
        const usage = `Usage: /agent-default ${AGENT_ALIASES.join('|')}|auto`;
        log(`[harperRun][agent-default] invalid value=${JSON.stringify(rawValue)}`);

        panel.webview.postMessage({
          type: 'echo',
          message: `⚠ ${usage}`
        });
        panel.webview.postMessage({ type: 'busy', on: false });
        return;
      }

      const nextExecutor = normalizeLocalAgentExecutor(requested);
      // /agent-default just sets the preferred local executor. It must NOT
      // change the current mode, so it can be used from Free (Q&A) and
      // Coding as well as Harper.
      const currentUiMode = state.mode || 'harper';
      const nextState = {
        ...state,
        localAgentExecutor: nextExecutor,
      };

      await context.workspaceState.update('clike.uiState', nextState);
      await persistLocalAgentDefault(nextExecutor);

      const label = nextExecutor === 'auto' ? 'auto' : buildLocalAgentDisplayLabel(nextExecutor);

      log(`[harperRun][agent-default] updated localAgentExecutor=${nextExecutor} mode=${currentUiMode}`);
      // OpenCode: say now what keeps it from running, not at the first phase
      const ocProblem = nextExecutor === 'opencode' ? (await opencodeState({ force: true })).problem : '';
      // Execution on cloud: the chat keeps the cloud model, whatever the agent; say how to reach the agent
      const cloudOnly = normalizeExecutionPreference(nextState.executionPreference || getDefaultExecutionPreference()) === 'cloud_only';
      const cloudNote = cloudOnly
        ? `\nℹ Execution is cloud: the chat and the phases use the cloud model. Set Execution to agent for ${nextExecutor === 'auto' ? 'the local agent' : label} to answer.`
        : '';
      const defaultMessage = `✔ AGENT-DEFAULT ${label}` + (ocProblem ? `\n⚠ ${ocProblem}` : '') + cloudNote;

      await appendSessionJSONL(currentUiMode, {
        role: 'system',
        content: defaultMessage,
        model: state.model || 'auto',
      });

      panel.webview.postMessage({
        type: 'echo',
        message: defaultMessage
      });

      panel.webview.postMessage({
        type: 'initState',
        state: {
          ...nextState,
          executionPreference: normalizeExecutionPreference(
            nextState.executionPreference || getDefaultExecutionPreference()
          ),
          localAgentExecutor: nextExecutor,
        }
      });

      panel.webview.postMessage({ type: 'busy', on: false });
      return;
    }

    
    const profileHint = computeProfileHint(activeMode, activeModel);
    const activeProvider = profileHint ? '' : (explicitProviderForModel(activeModel) || '');
    const docRoot = 'docs/harper';
    log(`[harperRun] savedState ...${JSON.stringify(state)}`);
    if (phase === 'kit') {
      log(`[harperRun] kit raw targetReqId=${JSON.stringify(msg?.targetReqId)} raw targets=${JSON.stringify(msg?.targets)} phases=${JSON.stringify(msg?.phases || ['kit'])}`);
    }
    let targets = '';
    let project_name = '';
    const { orchestratorUrl, routes } = cfg();
    var prefixRag = (routes?.orchestrator?.ragIndex) || '/v1/rag/index';
    let urlRag = orchestratorUrl + prefixRag;

    if (phase === 'idea') {
      project_name = msg?.name;
    } else if (phase === 'kit') {
      const explicitTarget = String(msg?.targetReqId || '').trim().toUpperCase();
      const rawTargets = msg?.targets;
      const rawCommand = String(msg?.rawCommand || '').trim();

      const normalizeReq = (value) => {
        return String(value || '')
          .trim()
          .toUpperCase()
          .replace(/[–—]/g, '-')
          .replace(/[,;]+$/, '');
      };

      let rawCommandTarget = '';
      if (rawCommand) {
        const m = rawCommand.match(/\bREQ[-–—_ ]?(\d+)\b/i);
        if (m && m[1]) {
          rawCommandTarget = 'REQ-' + m[1];
        }
      }

      if (explicitTarget) {
        targets = normalizeReq(explicitTarget);
      } else if (Array.isArray(rawTargets) && rawTargets.length > 0) {
        targets = normalizeReq(rawTargets[0]);
      } else if (typeof rawTargets === 'string' && rawTargets.trim()) {
        targets = normalizeReq(rawTargets);
      } else if (rawCommandTarget) {
        targets = normalizeReq(rawCommandTarget);
      } else {
        targets = '';
      }

      log(`[harperRun] normalized kit target='${targets}' explicit=${JSON.stringify(explicitTarget)} raw=${JSON.stringify(rawTargets)} rawCommand=${JSON.stringify(rawCommand)} rawCommandTarget=${JSON.stringify(rawCommandTarget)}`);
    }
    const projectName = getProjectNameFromWorkspace() || project_name; //name form workspace not from chat input!!!

    // Document-phase input preflight: block invalid /idea, /spec, /plan
    // runs BEFORE any orchestrator interaction (no RAG index, no HTTP, no
    // local agent, no cloud fallback). CLike owns this gate.
    if (isDocumentLocalAgentPhase(phase)) {
      const wsrootPre = getWorkspaceRoot();
      let ideaPresent = false;
      let specPresent = false;
      let planPresent = false;
      let planOlderThanSpec = false;
      let sourceFileCount = 0;
      if (wsrootPre) {
        if (phase === 'idea') {
          sourceFileCount = countProjectSourceFiles(wsrootPre.fsPath);
        } else if (phase === 'spec') {
          try {
            await vscode.workspace.fs.stat(vscode.Uri.joinPath(wsrootPre, 'docs', 'harper', 'IDEA.md'));
            ideaPresent = true;
          } catch { /* missing */ }
        } else if (phase === 'plan') {
          let specMtime = 0;
          try {
            specMtime = (await vscode.workspace.fs.stat(vscode.Uri.joinPath(wsrootPre, 'docs', 'harper', 'SPEC.md'))).mtime;
            specPresent = true;
          } catch { /* missing */ }
          try {
            const planMtime = (await vscode.workspace.fs.stat(vscode.Uri.joinPath(wsrootPre, 'docs', 'harper', 'plan.json'))).mtime;
            planPresent = true;
            planOlderThanSpec = specPresent && planMtime < specMtime;
          } catch { /* missing */ }
        }
      }
      const preflight = evaluateDocumentPhaseInputPreflight({
        phase,
        attachmentCount: Array.isArray(attachments) ? attachments.length : 0,
        sourceFileCount,
        ideaPresent,
        specPresent,
        methodology: msg.methodology,
        agent: msg.agent,
        planPresent,
        planOlderThanSpec,
      });
      if (!preflight.ok) {
        log(`[harperRun] document-phase preflight blocked phase=${phase} code=${preflight.code}`);
        try { vscode.window.showErrorMessage(preflight.message); } catch {}
        panel.webview.postMessage({ type: 'error', message: preflight.message });
        panel.webview.postMessage({ type: 'busy', on: false, force: true });
        return;
      }
    }

    // /extend --from attachment requires at least one current attachment.
    // Block BEFORE any orchestrator interaction.
    if (phase === 'extend') {
      const extendPreflight = evaluateExtendInputPreflight({
        fromAttachment: !!msg.fromAttachment,
        attachmentCount: Array.isArray(attachments) ? attachments.length : 0,
      });
      if (!extendPreflight.ok) {
        log(`[harperRun] extend preflight blocked code=${extendPreflight.code}`);
        try { vscode.window.showErrorMessage(extendPreflight.message); } catch {}
        panel.webview.postMessage({ type: 'error', message: extendPreflight.message });
        panel.webview.postMessage({ type: 'busy', on: false, force: true });
        return;
      }
    }
    //RAG
    try {
      //log(`CLike preIndexRag: ${JSON.stringify(attachments)}`);
      const { inline_files, rag_files } =  partitionAttachments(attachments);
      log(`CLike rag_files size: ${rag_files.length} and inline_files size: ${inline_files.length}`);
      if (rag_files.length) {
        const res = await preIndexRag(project_id, rag_files, urlRag, out); 
        log((`CLike preIndexRag: ${JSON.stringify(res)} ${res}`));
      }
    } catch (e) { log(`CLike preIndexRag error: ${e}`); }
    // Core docs per phase
    let core = defaultCoreForPhase(phase);
    // the cascade merges into IDEA too
    if (msg.__cascade || msg.__adopt) core = ['IDEA.md', 'SPEC.md', 'PLAN.md', 'plan.json', 'TECH_CONSTRAINTS.yaml'];
    // Privacy flags. Keeping source code local is the catalog's routing.never_send_source_to_cloud
    // (enforced by the gateway), not a setting of the extension.
    const flags = {
      redaction: true
    };
    //CHAT HARPEr START
    // History of the current MODE
    const historyScope  = effectiveHistoryScope(context);
    // History for a "stateless" conversation: load ONLY the bubbles of the current MODE
    const history = await loadSessionFilteredHarper(activeMode).catch(() => []);
    // Optionally filter by model if you want to send only that model's sub-thread:
    const historyForThisModel = await loadSessionFiltered(activeMode, activeModel); //history.filter(b => !b.model || b.model === activeModel);
    //log((`CLike history: ${JSON.stringify(history)}`));
    
    const source = (historyScope === 'allModels')
    ? history
    : historyForThisModel;
    const _source = source.filter(b => 
      // Condition 1: the role must be 'user' OR 'assistant'
      (b.role === 'user' || b.role === 'assistant') 
    );
  
    var _messages = _source.map(b => ({ role: b.role, content: b.content }));
    let msg_bubble='';
    const _gen={
      temperature: 0.2,
      max_tokens: (msg.__cascade || msg.__adopt ? 64000 : phase === 'plan' ? 45000 : phase === 'spec' ? 10500 : 9999),
      top_p: 0.9,
      stop: ["```.:: END ::.```"],
      presence_penalty: 0.0,
      frequency_penalty: 0.2,
      seed: 42,
      tools:'',
      remote:'',
      response_format:'',
      tool_choice:''
    }
  
    const payload = {
      cmd,
      phase: msg.cmd,
      mode: activeMode,
      model: activeModel,
      ...(activeProvider ? { provider: activeProvider } : {}),
      profileHint,
      executionPreference,
      docRoot,
      core,
      messages: _messages,
      gen: _gen,
      attachments,
      flags,
      runId,
      historyScope: state.historyScope || 'singleModel',
      project_id: project_id,
      project_name: projectName,
      mode_contract: buildModeContract(activeMode, msg.cmd),
    };
    if (msg.methodology) payload.methodology = msg.methodology;
    if (msg.agent) payload.agent = msg.agent;
    if (msg.methodology_context) payload.methodology_context = msg.methodology_context;

    //PATh for PLAN.md
    const wsroot = getWorkspaceRoot();
    let targetReqId;
    let plan;
    let requestedKitPhases = null;

    if (phase === 'kit') {
      plan = await readPlanJson(wsroot);
      if (!plan) {
        vscode.window.showErrorMessage('plan.json not found. Run /plan first.');
        panel.webview.postMessage({ type: 'busy', on: false });
        return;
      }

      targetReqId = await runKitCommand(plan, targets);
      log("happerRun targetReqId", targetReqId);

      if (!targetReqId) {
        panel.webview.postMessage({ type: 'busy', on: false });
        return;
      }
      requestedKitPhases = Array.isArray(msg?.phases) && msg.phases.length
        ? msg.phases
        : null;

      // the plan declares the REQ not ready for its KIT (decisions left open): asked first,
      // an agent run would write no code (MCP: only with confirm; the autopilot parks it before)
      const kitBlocked = (!requestedKitPhases && !msg.acceptanceStage && !msg.autoEvalRepair && !msg.repair)
        ? kitBlockers((plan.reqs || []).find((r) => String(r?.id || '').toUpperCase() === String(targetReqId).toUpperCase()))
        : null;
      if (kitBlocked && !(await confirmOrMcp(msg,
        `${targetReqId} is not ready for its KIT: the plan leaves open ${kitBlocked.blockers.join(', ') || 'decisions'}. ` +
        'An agent asked for the KIT writes no code until they are decided: write them to /spec (text or attachment), then /plan.',
        'Run the KIT anyway'))) {
        msg.__result = 'cancelled';
        panel.webview.postMessage({ type: 'echo', message: `⏸ /kit ${targetReqId} not started: decide ${kitBlocked.blockers.join(', ')} first (/spec <decisions>, then /plan).` });
        panel.webview.postMessage({ type: 'busy', on: false, force: true });
        return;
      }

      // Acceptance-first KIT (clike.kit.acceptanceFirst): the acceptance tests and the eval
      // profile are generated and locked first; this /kit then writes the code against them.
      if (!requestedKitPhases && !msg.acceptanceStage && !msg.autoEvalRepair && !msg.repair && cfg().kitAcceptanceFirst) {
        const stageMsg = {
          type: 'harperRun', cmd: 'kit', targets: [targetReqId], targetReqId,
          attachments: msg.attachments || [], phases: ['acceptance'], acceptanceStage: true,
        };
        panel.webview.postMessage({ type: 'echo', message: `▶ ACCEPTANCE-FIRST ${targetReqId} — stage 1/2: acceptance tests and eval profile` });
        await handleWebviewMessage(stageMsg);
        if (stageMsg.__result !== 'ok') {
          panel.webview.postMessage({ type: 'error', message: `ACCEPTANCE-FIRST ${targetReqId}: the acceptance stage failed; the code KIT was not run.` });
          panel.webview.postMessage({ type: 'busy', on: false, force: true });
          return;
        }
        try {
          const lock = await postAcceptanceLock(wsroot, targetReqId);
          panel.webview.postMessage({ type: 'echo', message: `🔒 ${targetReqId}: ${lock?.files ?? 0} acceptance files locked before the code` });
        } catch (err) {
          panel.webview.postMessage({ type: 'error', message: `ACCEPTANCE-FIRST ${targetReqId}: lock failed: ${err?.message || err}` });
          panel.webview.postMessage({ type: 'busy', on: false, force: true });
          return;
        }
        msg.acceptanceFirst = true;
        msg.__acceptanceBefore = snapshotAcceptanceSurface(wsroot.fsPath, targetReqId);
        panel.webview.postMessage({ type: 'echo', message: `▶ ACCEPTANCE-FIRST ${targetReqId} — stage 2/2: code against the locked tests` });
        harperRun.hold();
      }

      if (requestedKitPhases && requestedKitPhases.length) {
        const normalizedPhases = requestedKitPhases
          .map(p => String(p || '').trim().toLowerCase())
          .filter(Boolean);

        const postKitPhases = ['integrity_eval', 'promotion_hardener', 'promotion_eval'];
        const needsExistingCandidate = normalizedPhases.some(p => postKitPhases.includes(p));

        if (needsExistingCandidate) {
          const reqRoot = vscode.Uri.joinPath(wsroot, 'runs', 'kit', targetReqId);
          const required = [
            vscode.Uri.joinPath(reqRoot, 'src'),
            vscode.Uri.joinPath(reqRoot, 'test'),
            vscode.Uri.joinPath(reqRoot, 'docs', 'TARGET_CONTRACT.json'),
            vscode.Uri.joinPath(reqRoot, 'docs', 'FILE_REQUIREMENTS.json'),
            vscode.Uri.joinPath(reqRoot, 'docs', 'REQ_PROMOTION_MANIFEST.md'),
          ];

          if (normalizedPhases.includes('promotion_hardener') || normalizedPhases.includes('promotion_eval')) {
            required.push(vscode.Uri.joinPath(reqRoot, 'docs', 'INTEGRITY_EVAL.json'));
          }

          const missing = [];
          for (const uri of required) {
            try {
              await vscode.workspace.fs.stat(uri);
            } catch {
              missing.push(vscode.workspace.asRelativePath(uri));
            }
          }

          if (missing.length) {
            const reason =
              `Cannot run ${normalizedPhases.join(', ')} for ${targetReqId}: missing required KIT candidate artifacts in workspace.\n` +
              missing.map(x => `- ${x}`).join('\n');
            log(`[harperRun] kit phase preflight failed for ${targetReqId}: ${reason}`);
            vscode.window.showErrorMessage(reason);
            panel.webview.postMessage({ type: 'busy', on: false });
            return;
          }
        }
      }

      payload["kit"] = {
        targets: [targetReqId],
        ...(requestedKitPhases ? { phases: requestedKitPhases } : {}),
        // a manual /kit --repair carries the latest failures like auto-eval (the cloud sees only the prompt)
        ...(msg.autoEvalRepair ? { repair: msg.autoEvalRepair } : (msg.repair ? { repair: manualRepairRequest(toFsPath(wsroot), targetReqId) || true } : {})),
        ...(msg.acceptanceFirst ? { acceptance_first: true } : {}),
        // a local agent writing the KIT runs its checks in the real eval sandbox before it
        // finishes (a repair asks with its failures instead); the cloud ignores it
        ...(!msg.autoEvalRepair && !msg.repair && kitEvalChecks(cfg().kitAgentEvalChecks) > 0
          ? { eval_check: true, eval_check_max_runs: kitEvalChecks(cfg().kitAgentEvalChecks) }
          : {})
      };
    }
    if (phase === 'finalize' && cfg().finalizeVerify) {
      // the solution eval profile CLike runs after /finalize, the REQs' profiles to derive
      // it from and, in a verification repair, the failures (finalize-verify.js)
      const agentChecks = Number(cfg().autoEvalAgentEvalChecks ?? 8);
      payload["finalize_verify"] = {
        profile: finalizeVerify.SOLUTION_PROFILE,
        req_profiles: finalizeVerify.collectReqEvalProfiles(wsroot.fsPath),
        ...(agentChecks > 0 ? { eval_check: true, eval_check_max_runs: agentChecks } : {}),
        ...(msg.finalizeRepair ? { repair: msg.finalizeRepair } : {}),
      };
    }
    //log(`[harperRun] payload (gen):`,  JSON.stringify(payload.gen));
    msg_bubble = phase==='idea' ? project_id : targets; 
    // Persist the user's input in the MODE session (the model badge is shown at render time)
    await appendSessionJSONL(activeMode, {
      role: 'user',
      content: `▶ ${cmd.toUpperCase()} ${msg_bubble} | mode=${state.mode} model=${state.model} exec=${executionPreference} profile=${profileHint || '—'}${methodologyTag(msg)} core=${JSON.stringify(core)}`,
      model:  state.model || 'auto',
      attachments: Array.isArray(msg.attachments) ? msg.attachments : []
    });
    // Echo pre-run
    panel.webview.postMessage({
      type: 'echo',
      message: `▶ ${cmd.toUpperCase()} ${msg_bubble} | mode=${state.mode} model=${state.model} exec=${executionPreference} profile=${profileHint || '—'}${methodologyTag(msg)} core=${JSON.stringify(core)} attachments=${attachments.length}`
    });
    
    const settings = cfg();
    await chat.host.loginPathReady;
    const localAgentAvailability = detectLocalAgentAvailability(settings);
    log(`[harperRun][agent][settings] ${JSON.stringify({
            localAgentEnabled: settings.localAgentEnabled,
            localAgentPreferredExecutor: settings.localAgentPreferredExecutor,
            claudeCodeEnabled: settings.claudeCodeEnabled,
            claudeCodeCommand: settings.claudeCodeCommand,
            codexEnabled: settings.codexEnabled,
            codexCommand: settings.codexCommand,
          })}`);
    log(`[harperRun][agent][availability] ${JSON.stringify(localAgentAvailability)}`);
    const localAgentRequested = executionPreferenceRequestsLocalAgent(executionPreference);
    const selectedLocalExecutor = resolveSelectedLocalAgentExecutor(
      settings,
      state.localAgentExecutor || 'auto',
      phase
    );
    const localExecutorConfig = selectedLocalExecutor
      ? getExecutorConfig(selectedLocalExecutor, settings)
      : null;
    if (localAgentRequested && !selectedLocalExecutor) {
      const msgNoExecutor =
        `No local agent executor detected locally for phase=${phase}. ` +
        `The request will still be sent to the orchestrator; fallback/package policy is orchestrator-owned.`;

      log(`[harperRun][agent][local] ${msgNoExecutor}`);

      panel.webview.postMessage({
        type: 'echo',
        message: `⚠ ${msgNoExecutor}`
      });
    }
    const _headers = { "Content-Type": "application/json" };
    if (isLocalAgentEligiblePhase(phase) && localAgentRequested && localExecutorConfig && localExecutorConfig.enabled) {
      log(
        `[harperRun][agent] local agent requested; orchestrator will decide package/fallback ` +
        `phase=${phase} req=${targetReqId || 'SOLUTION'} exec=${executionPreference} executor=${selectedLocalExecutor}`
      );
    }

    if (profileHint && typeof profileHint === 'string' && profileHint.trim()) {
      _headers["X-CLike-Profile"] = profileHint.trim();
    }
    //fals is for RAG chucks - TODO: RAG management via attachments is almost oden 70%
    const body = await buildHarperBody(phase, payload, wsroot, out);
    // /extend is append-only: keep the plan as it was, to check the result against it
    // (and to restore it when a local agent already wrote a plan that breaks the rule).
    const extendBefore = phase === 'extend' ? releaseExtend.snapshotDocs(toFsPath(wsroot)) : null;
    // /plan rewrites plan.json: the release fields of its REQs are carried over if dropped (extend-guard.js)
    const planBefore = phase === 'plan' ? readPlanText(toFsPath(wsroot)) : null;
    const extendStartedAt = Date.now();

    if (phase === 'extend') {
      body.extend = {
        anchorReq: msg.anchorReq || '',
        explicitReq: msg.explicitReq || '',
        fromAttachment: !!msg.fromAttachment,
        rawInput: msg.rawInput || '',
        alias: msg.alias || null,
        preserveExistingRequirements: true,
        updateSpecIfNeeded: true,
        updateLaneGuidesIfNeeded: true,
        emitAudit: true,
        ...(msg.__cascade ? {
          mode: 'cascade',
          release: msg.__cascade.release,
          baseline: msg.__cascade.baseline,
          dryRun: !!msg.__cascade.dryRun,
          ...(msg.__cascade.inputs_delta ? { inputs_delta: msg.__cascade.inputs_delta } : {}),
          ...(msg.__cascade.companions && msg.__cascade.companions.length ? { companions: msg.__cascade.companions } : {}),
          ...(msg.__cascade.areas && msg.__cascade.areas.length ? {
            areas: msg.__cascade.areas.map((a) => ({ name: a.name, root: a.root, commands: a.commands || {} })),
          } : {}),
        } : {}),
        // /adopt: the same cascade, describing the project as it is (adopt.js; rules in extend_cascade.py)
        ...(msg.__adopt ? {
          mode: 'adopt',
          areas: msg.__adopt.areas.map((a, i) => ({ name: a.name, root: a.root, baseline_req: msg.__adopt.baselineIds[i] })),
          survey_report: msg.__adopt.surveyReport,
          documents: msg.__adopt.documents,
          ...(msg.__adopt.adoptedBefore.length ? { adopted_before: msg.__adopt.adoptedBefore } : {}),
        } : {}),
      };
      if (msg.__adopt) {
        // a cloud model reads what CLike gives it: the project memory too, with room for it
        body.rag_strategy = 'auto';
        body.rag_top_k = 40;
        body.context_hard_limit = Math.max(Number(body.context_hard_limit || 0), 40000);
      }

      body.gen = {
        ...(body.gen || {}),
        anchorReq: msg.anchorReq || '',
        explicitReq: msg.explicitReq || '',
        rawInput: msg.rawInput || '',
      };
    }

    if (isLocalAgentEligiblePhase(phase)) {
      body.localAgentExecutor = normalizeLocalAgentExecutor(
        selectedLocalExecutor || state.localAgentExecutor || settings.localAgentPreferredExecutor || 'auto'
      );

      body.localAgentCapabilities = detectLocalAgentAvailability(settings);
      body.localAgentTimeoutSeconds = Math.max(
        60,
        resolveLocalAgentTimeoutMinutes(body.localAgentExecutor, settings) * 60
      );

      body.localRuntime = {
        shell: process.env.SHELL || 'zsh',

        // Runtime-neutral contract.
        // The orchestrator and the local agent must infer the implementation
        // stack from SPEC.md, PLAN.md, plan.json, TECH_CONSTRAINTS and
        // repository evidence. Do not force Python as the application runtime.
        implementation_runtime_policy: 'infer_from_project_contracts',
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
    }

    if (phase === 'finalize' && localAgentRequested) {
      body.rag_strategy = 'off';
      body.rag_top_k = 0;
      body.context_hard_limit = Math.min(Number(body.context_hard_limit || 12500), 12500);
    }

    const keys = Object.keys(body.core_blobs);
    log(`[harperRun] body (keys::core_blobs):`,  keys)
    if (phase === 'finalize') {
      if (localAgentRequested) {
        log('[finalize] Skipping automatic RAG pre-index because local agent execution was requested. The agent will inspect the workspace directly.');
        panel.webview.postMessage({
          type: 'echo',
          message: 'ℹ FINALIZE RAG pre-index skipped: local agent will inspect the workspace directly.'
        });
      } else {
        try {
          const items = await collectFinalizeRagItems(wsroot);

          if (items.length) {
            const res = await preIndexRag(project_id, items, urlRag, out, { timeoutMs: 15000 });
            log((`CLike preIndexRag: ${JSON.stringify(res)} ${res}`));
          } else {
            log('[finalize] No source files found for RAG indexing; continuing because finalize also supports document-only and agent-driven workspace inspection.');
            panel.webview.postMessage({
              type: 'echo',
              message: 'ℹ FINALIZE RAG source indexing skipped: no source files found. Continuing with core docs and workspace inspection.'
            });
          }
        } catch (e) {
          log(`ℹ️ RAG index skipped (${e?.message || e}); continuing finalize.`);
          panel.webview.postMessage({
            type: 'echo',
            message: `ℹ FINALIZE RAG indexing skipped: ${e?.message || e}. Continuing.`
          });
        }
      }
    }
    //log(`[harperRun] body (core_blobs):`,  JSON.stringify(body.core_blobs))
    if (activeProvider) _headers["X-CLike-Provider"] = activeProvider
    // the gateway gives /idea and a KIT up to 30 minutes per model call: never give up before it
    const harperTimeout = Math.max(Number(cfg().harperTimeout) || 25, ['idea', 'kit', 'acceptance'].includes(String(cmd)) ? 32 : 0);
    harperRun.hold();
    panel.webview.postMessage({ type: 'busy', on: true });
    let outGateway = await callHarper(cmd, body, _headers, { timeoutMs: 1000 * 60 * harperTimeout, signal: harperSignal() });
    if (harperCancelled()) return discardCancelledRun();
    let _out = outGateway.out;

    // log(`[harperRun][agent][response] ${JSON.stringify({
    //   hasOut: !!_out,
    //   outKeys: _out ? Object.keys(_out) : [],
    //   execution: _out?.execution || null,
    //   hasLocalAgent: !!_out?.local_agent,
    //   localAgentAction: _out?.local_agent?.action || null,
    //   rootHasLocalAgent: !!outGateway?.local_agent,
    // })}`);

     const localAgentPackage = _out?.local_agent || outGateway?.local_agent || null;

    if (isLocalAgentEligiblePhase(phase) && localAgentPackage?.action === 'local_agent_required') {
      try {
        _out = await executeLocalAgentPackage({
          localAgentPackage,
          phase,
          reqId: isNoReqLocalAgentPhase(phase) ? 'SOLUTION' : targetReqId,
          runId,
          executionPreference,
          settings,
          wsroot,
          headers: _headers,
          harperTimeout,
          panel,
          out,
          kitStage: msg.acceptanceStage ? 'acceptance' : null,
        });
      } catch (err) {
        const failMsg = `[harperRun][agent] ${err?.message || String(err)}`;
        log(failMsg);
        await recordFailedAgentRun(wsroot, project_id, runId, phase, err?.message || String(err));
        // an extend the agent did not finish: the documents it changed go back (a broken plan.json stayed behind)
        if (extendBefore) {
          const undone = releaseExtend.restoreFailedRun(toFsPath(wsroot), extendBefore);
          if (undone.restored.length) {
            panel.webview.postMessage({ type: 'echo', message: `↩ ${String(cmd || '').toUpperCase()}: the agent did not finish — ${undone.restored.length} document(s) it changed are restored` +
              (undone.kept ? `; what it wrote is kept in ${undone.kept}/ for comparison.` : '.') });
            log(`[extend] failed run restored: ${undone.restored.join(', ')}`);
          }
        }
        // the developer stopped the agent: no cloud fallback, nothing written
        if (harperCancelled()) return discardCancelledRun();

        if (executionPreference === 'local_agent_only') {
          harperRun.release();
          if (phase === 'finalize') recordFinalizeOutcome('failed', err?.message || String(err));
          panel.webview.postMessage({ type: 'busy', on: false, force: true });
          panel.webview.postMessage({ type: 'error', message: failMsg });
          return;
        }

        const errText = err?.message || String(err);
        const rejectedByNormalizer = /^Orchestrator rejected local-agent result:/i.test(errText);

        if (phase === 'finalize' && rejectedByNormalizer) {
          harperRun.release();
          recordFinalizeOutcome('failed', errText);
          panel.webview.postMessage({ type: 'busy', on: false, force: true });
          panel.webview.postMessage({
            type: 'error',
            message:
              `FINALIZE local agent produced candidate artifacts but CLike rejected them during normalization. ` +
              `Cloud fallback is blocked to avoid overwriting stronger local-agent source artifacts with weaker cloud documentation. ` +
              `Reason: ${errText}`
          });
          return;
        }

        // one rule for every caller (tested in local-agent-write-policy.test.js)
        if (!shouldFallbackToCloud({ executionPreference, cancelled: harperCancelled(), phase, rejectedByNormalizer })) {
          return discardCancelledRun();
        }
        panel.webview.postMessage({
          type: 'echo',
          message: `⚠ Local agent failed. Falling back to current CLike cloud path. Reason: ${errText}`
        });

        const fallbackBody = {
          ...body,
          executionPreference: 'cloud_only',
          localAgentFallbackReason: errText,
          runtimeSelectionGuardrails: [
            'Do not infer implementation language from lane alone.',
            'Use TECH_CONSTRAINTS.yaml, SPEC.md, PLAN.md, plan.json, manifests, scripts, and repository structure as the primary runtime source of truth.',
            'Use repository manifests and existing launchers before creating new runtime entrypoints.',
            'Use Python only when project evidence explicitly identifies Python as the implementation stack.',
            'Use Node/npm only when package.json or project evidence identifies a Node ecosystem.',
            'If this is a fallback after a local-agent failure, generated documentation must explicitly say it is fallback output and must not contradict source files, manifests, run scripts, or boundaries already present in the workspace.',
            'Do not claim source behavior was unchanged if source/config/runtime files are present in collected artifacts or known workspace evidence.',
          ],
        };

        outGateway  = await callHarper(cmd, fallbackBody, _headers, { timeoutMs: 1000 * 60 * harperTimeout, signal: harperSignal() });
        if (harperCancelled()) return discardCancelledRun();
        _out = outGateway.out;
      }
      if (harperCancelled()) return discardCancelledRun();
    }

    const harperFailed =
      _out &&
      (
        _out.ok === false ||
        Boolean(_out.error_code) ||
        (Array.isArray(_out.errors) && _out.errors.length > 0)
      );
    if (harperFailed) {
      panel.webview.postMessage({ type: 'busy', on: false });
      const message = formatHarperError(_out);
      log(`[harperRun] failed ${message.replace(/\n/g, ' | ')}`);
      try {
        vscode.window.showWarningMessage(
          _out.error_code === 'invalid_canonical_artifact'
            ? 'CLike blocked malformed canonical Harper output. See chat for validation details.'
            : 'CLike Harper phase failed. See chat for details.'
        );
      } catch {}
      panel.webview.postMessage({ type: 'error', message });
      msg.__result = 'failed';
      if (cmd === 'finalize') recordFinalizeOutcome('failed', message);
      const commandLabel = String(cmd || '').toUpperCase();
      const failureCode = _out.error_code || 'harper_error';
      await appendSessionJSONL(activeMode, {
        ts: Date.now(),
        role: 'system',
        content: `✖ ${commandLabel} failed — ${failureCode}`,
        model: state.model || 'auto',
        attachments: Array.isArray(msg.attachments) ? msg.attachments : []
      });
      harperRun.release();
      panel.webview.postMessage({ type: 'busy', on: false, force: true });
      return;
    }

    panel.webview.postMessage({ type: 'busy', on: false });
    if (planBefore) {
      const root = toFsPath(wsroot);
      const isAgent = String(_out?.execution?.selected || '').trim() === 'local_agent';
      const returned = (Array.isArray(_out?.files) ? _out.files : []).filter((f) => String(f?.path || '').replace(/^\.?\//, '') === 'docs/harper/plan.json');
      const carry = (text) => carryReleaseFields({ beforeText: planBefore, afterText: text });
      const notes = [];
      for (const f of returned) {
        if (typeof f.content !== 'string') continue;
        const r = carry(f.content);
        f.content = r.planText;
        notes.push(...r.carried);
      }
      if (isAgent) {
        const disk = readPlanText(root);
        const r = disk == null ? null : carry(disk);
        if (r && r.carried.length) {
          fsSync.writeFileSync(path.join(root, 'docs', 'harper', 'plan.json'), r.planText, 'utf8');
          if (!notes.length) notes.push(...r.carried);
        }
      }
      const seen = new Set();
      const lines = notes.filter((c) => !seen.has(c.id) && seen.add(c.id)).map((c) => `${c.id} (${c.fields.join(', ')})`);
      if (lines.length) {
        const message = `ℹ /plan dropped release fields of existing REQs; kept from the plan before the run: ${lines.join('; ')}`;
        panel.webview.postMessage({ type: 'echo', message });
        log(`[plan] ${message}`);
      }
    }
    if (extendBefore) {
      const commandLabel = msg.__adopt ? '/ADOPT' : msg.__cascade ? '/IDEA --EXTEND' : String(cmd || '').toUpperCase();
      const root = toFsPath(wsroot);
      const isAgent = String(_out?.execution?.selected || '').trim() === 'local_agent';
      if (!Array.isArray(_out.files)) _out.files = [];
      // P7: the patches of the documents (plan.patch.json, PLAN/SPEC/IDEA.patch.md) merged first: the checks
      // below read the merged documents (harper-patch.js)
      const patches = applyHarperPatches({ root, files: _out.files, isAgent, refreshPlanMd: replacePlanStatusSections });
      if (patches.applied.length) {
        const said = patches.applied.map((a) => `${a.target.replace('docs/harper/', '')} (+${a.added.length}${a.replaced.length ? `, ${a.replaced.length} REQ(s) replaced` : ''}${a.extended.length ? `, ${a.extended.length} section(s) extended` : ''})`);
        panel.webview.postMessage({ type: 'echo', message: `ℹ ${commandLabel}: patches merged — ${said.join('; ')}` });
        log(`[extend] patches merged: ${JSON.stringify(patches.applied)}`);
      }
      for (const w of [...patches.warnings, ...patches.errors]) panel.webview.postMessage({ type: 'echo', message: `⚠ ${commandLabel}: ${w}` });
      // merge, never regenerate: a document rewritten whole that dropped lines gets them back (a first /adopt
      // writes documents from scratch: nothing earlier to keep)
      if (!msg.__adopt || (msg.__adopt.adoptedBefore || []).length) {
        const kept = keepEveryLine({ root, files: _out.files, isAgent, refreshPlanMd: replacePlanStatusSections,
          before: { 'docs/harper/IDEA.md': extendBefore.idea, 'docs/harper/SPEC.md': extendBefore.spec, 'docs/harper/PLAN.md': extendBefore.planMd } });
        for (const k of kept) {
          panel.webview.postMessage({ type: 'echo', message: `⚠ ${commandLabel}: ${k.target.replace('docs/harper/', '')} was rewritten and dropped ${k.restored} existing line(s): put back in their sections (merge, never regenerate)` });
        }
      }
      const returnedPlan = _out.files.find((f) => String(f?.path || '').replace(/^\.?\//, '') === 'docs/harper/plan.json');
      let verdict;
      if (msg.__adopt) {
        // the same reconcile as the cascade (restore and keep a rejected run aside); adopt.js checks the plan
        const a = msg.__adopt;
        // never a project file: only docs/harper/, CLike's own files and the root README are written and committed
        const writable = adoptLib.writableFiles(_out.files);
        _out.files = writable.kept;
        if (writable.dropped.length) {
          panel.webview.postMessage({ type: 'echo', message: `⚠ /ADOPT: ${writable.dropped.length} file(s) the analysis may not write ignored (it writes docs/harper/ and the root README; the survey report and the code map are CLike's): ${writable.dropped.slice(0, 10).join(', ')}` });
        }
        a.restoreProject();
        verdict = releaseExtend.reconcileExtend({
          root, before: extendBefore, files: _out.files, isAgent, mode: 'adopt',
          cascade: { release: 'v1', adoptedBefore: a.adoptedBefore, originalReadme: a.originalReadme },
          validateExtendPlan, startedAt: extendStartedAt,
          adopt: {
            check: (beforeText, afterText) => adoptLib.checkAdoptedPlan({ beforeText, afterText, areas: a.areas, baselineIds: a.baselineIds, validateExtendPlan, projectAreas: releaseExtend.projectAreas(root) }),
            section: (summary, warnings, docs) => adoptLib.adoptVerificationMarkdown({ areas: a.areas, baselineIds: a.baselineIds, summary, baseline: a.baseline, warnings, docs }),
          },
        });
      } else if (msg.__cascade) {
        verdict = releaseExtend.reconcileExtend({
          root, before: extendBefore, files: _out.files, isAgent, mode: 'cascade',
          cascade: msg.__cascade, validateExtendPlan, startedAt: extendStartedAt,
        });
      } else {
        verdict = validateExtendPlan({
          beforeText: extendBefore.plan,
          afterText: returnedPlan && typeof returnedPlan.content === 'string' ? returnedPlan.content : readPlanText(root),
          anchorReq: msg.anchorReq || '',
          explicitReq: msg.explicitReq || '',
        });
        if (verdict.ok && verdict.restored.length) {
          // Keep the repaired plan: in the files to write (cloud) and on disk (local agent).
          if (returnedPlan) returnedPlan.content = verdict.planText;
          if (isAgent) fsSync.writeFileSync(path.join(root, 'docs', 'harper', 'plan.json'), verdict.planText, 'utf8');
        }
        if (!verdict.ok && isAgent) {
          // The local agent already wrote the workspace: put PLAN.md and plan.json back.
          for (const [rel, text] of [['plan.json', extendBefore.plan], ['PLAN.md', extendBefore.planMd]]) {
            if (text != null) fsSync.writeFileSync(path.join(root, 'docs', 'harper', rel), text, 'utf8');
          }
        }
        if (verdict.ok) {
          const tech = releaseExtend.reconcileExtend({ root, before: extendBefore, files: _out.files, isAgent, mode: 'plan' });
          verdict.warnings.push(...tech.warnings);
        }
      }
      for (const w of verdict.warnings) panel.webview.postMessage({ type: 'echo', message: `⚠ ${commandLabel}: ${w}` });
      if (!verdict.ok) {
        const message = `✖ ${commandLabel} rejected — the plan breaks the extend rules; the documents are restored:\n` +
          verdict.errors.map((e) => `- ${e}`).join('\n') +
          (verdict.kept ? `\nThe documents of this run are kept in ${verdict.kept}/ (compare them, or run the command again).` : '');
        panel.webview.postMessage({ type: 'echo', message });
        await appendSessionJSONL(activeMode, { ts: Date.now(), role: 'system', content: message, model: state.model || 'auto', attachments: [] });
        harperRun.release();
        panel.webview.postMessage({ type: 'busy', on: false, force: true });
        return;
      }
      if (msg.__adopt) {
        const ids = msg.__adopt.baselineIds;
        msg.__extendCommit = {
          files: [...releaseExtend.cascadeCommitFiles(root, 'v1'), ...Object.values(releaseExtend.ADOPT_FILES), adoptLib.CODEMAP, '.clike/project.json', msg.__adopt.surveyReport,
            // what /init added (CLike settings, policies, skills, templates, .gitignore rules) and the baseline profile
            ...adoptLib.clikeOwnFiles(root),
            ...ids.map((id) => `runs/kit/${id}/ci/LTC.json`)],
          message: `docs(harper): adopt ${path.basename(root)} — ${msg.__adopt.areas.length} area(s), ${verdict.delta.length + ids.length} REQ(s)\n\n[harper:adopt] runId=${runId}`,
        };
        // the baseline is the oracle from now on: locked like any acceptance surface
        for (const id of ids) {
          try { await postAcceptanceLock(wsroot, id); } catch (e) { log(`[adopt] lock ${id}: ${e?.message || e}`); }
        }
        const done = verdict.delta.filter((r) => r.status === 'done').length;
        const message = `✔ /adopt: ${msg.__adopt.areas.length} area(s) adopted — ${ids.length} baseline REQ(s) (${ids.join(', ')}), ` +
          `${done} capability REQ(s) done, ${verdict.delta.length - done} open. Review ${verdict.report || 'the EXTEND report'} and ${msg.__adopt.surveyReport}. ` +
          (() => {
            const adoptedNow = new Set([...(msg.__adopt.adoptedBefore || []), ...msg.__adopt.areas.map((x) => x.name)]);
            const left = releaseExtend.projectAreas(toFsPath(wsroot)).map((x) => x.name).filter((n) => n && !adoptedNow.has(n));
            return left.length
              ? `Next: /adopt --area ${left[0]} (still to adopt: ${left.join(', ')}), or /kit an open REQ.`
              : 'Next: /idea --extend for the next release, or /kit an open REQ.';
          })();
        panel.webview.postMessage({ type: 'echo', message });
        await appendSessionJSONL(activeMode, { ts: Date.now(), role: 'system', content: message, model: state.model || 'auto', attachments: [] });
      } else if (msg.__cascade) {
        // the delivered baseline gets its tag before the release changes the documents
        const tag = msg.__cascade.dryRun ? '' : releaseExtend.tagBaseline(root, msg.__cascade.baseline);
        const registered = !msg.__cascade.dryRun && releaseExtend.registerAreas(root, verdict.newAreas);
        if (registered) {
          panel.webview.postMessage({ type: 'echo', message: `✔ /idea --extend: new area(s) in .clike/project.json — ${verdict.newAreas.map((a) => `${a.name} (${a.root})`).join(', ')}` });
        }
        if (!msg.__cascade.dryRun) {
          msg.__extendCommit = {
            files: [...releaseExtend.cascadeCommitFiles(root, msg.__cascade.release), ...(registered ? ['.clike/project.json'] : [])],
            message: releaseExtend.cascadeCommitMessage({ ...msg.__cascade, delta: verdict.delta }, runId),
          };
        }
        const ids = verdict.delta.map((r) => `${r.id} ${r.change}`).join(', ');
        const message = `✔ /idea --extend ${msg.__cascade.baseline} → ${msg.__cascade.release}${msg.__cascade.dryRun ? ' (dry run)' : ''}: ` +
          `${verdict.delta.length} new REQ(s) — ${ids}. Review ${verdict.report}${tag ? `; baseline tagged ${tag}` : ''}.` +
          (msg.__cascade.dryRun ? '' : ` Next: /kit ${verdict.delta[0]?.id || ''}.`);
        panel.webview.postMessage({ type: 'echo', message });
        await appendSessionJSONL(activeMode, { ts: Date.now(), role: 'system', content: message, model: state.model || 'auto', attachments: [] });
      }
    }
    // 3) POST-RUN: persist the outcome (summary + optional echo/text)
    const summary = [
      _out?.echo ? `[echo] ${_out.echo}` : null,
      (Array.isArray(_out?.diffs) && _out.diffs.length) ? `[diffs] ${_out.diffs.length}` : null,
      (Array.isArray(_out?.files) && _out.files.length) ? `[files] ${_out.files.length}` : null,
      _out?.text ? `[text] ${Math.min(String(_out.text).length, 200)} chars` : null
    ].filter(Boolean).join(' • ') || 'no artifacts';
    log(`[harperRun] summary done`);
    // --- PERSIST TELEMETRY (avoid duplicates, one file per run) ---
    try {
      // Local-agent runs report their own executor/model/usage (_out.telemetry);
      // cloud runs are attributed to the selected provider and model.
      const t = _out?.telemetry || {};
      agentRunTelemetry.delete(runId);
      const isAgentRun = t.execution === 'local_agent';
      await persistTelemetryVSCode(wsroot, project_id, runId, phase, {
        ...t,
        provider: isAgentRun ? t.provider : activeProvider,
        model: isAgentRun ? t.model : activeModel,
        usage: _out?.usage || t.usage || {},
        pricing: t.pricing || {},
        files: _out?.files || [],
      });
      runFeedCost({ usage: _out?.usage || t.usage || {}, pricing: t.pricing || _out?.pricing || {} });
    } catch (e) {
      log(`[telemetry] skipped: ${e?.message || e}`);
    }
    log(`[harperRun] telemetry done`);
    await appendSessionJSONL(activeMode, {
      ts: Date.now(),
      role: 'system',
      content: `✔ ${String(cmd || '').toUpperCase()} ${msg_bubble} done — ${summary}`,
      model:  state.model || 'auto',
      attachments: Array.isArray(msg.attachments) ? msg.attachments : []
    });
    panel.webview.postMessage({
      type: 'echo',
      message: `✔ ${String(cmd || '').toUpperCase()} ${String(msg_bubble || '').toUpperCase()} done — ${summary}`
    });

    
    let written = [];
    const executionSelected = String(_out?.execution?.selected || '').trim();

    if (Array.isArray(_out?.files) && _out.files.length) {
      if (executionSelected === 'local_agent') {
        log(
          `[harperRun] local_agent produced ${_out.files.length} file artifact(s); ` +
          `skipping saveGeneratedFiles because the agent already wrote workspace files.`
        );
        // Exception: persist the orchestrator-normalized docs/harper/plan.json
        // for /plan and /extend so the deterministic capability enrichment
        // (structured `capabilities` block + schema_version) reaches disk for
        // /kit, matching the cloud path. Additive superset of the agent's file.
        if (phase === 'plan' || phase === 'extend') {
          const enrichedPlan = _out.files.filter(
            f => String(f?.path || '').replace(/^\.?\//, '') === 'docs/harper/plan.json'
          );
          if (enrichedPlan.length) {
            try {
              await saveGeneratedFiles(enrichedPlan, { phase, runId });
              log(`[harperRun] persisted orchestrator-enriched plan.json for ${phase}`);
            } catch (e) {
              log(`[harperRun] failed to persist enriched plan.json: ${e?.message || e}`);
            }
          }
        }
      } else {
        written = await saveGeneratedFiles(_out.files, { phase, runId });
      }
      panel.webview.postMessage({ type: 'files', data: _out.files });
      log(`[harperRun] written ${written.length} files`);
      // A KIT without its eval profile is incomplete, whoever wrote it (cloud model, Codex,
      // Claude Code): not committed, not evaluated. B2B REQ-026 had only check.py in ci/.
      if (phase === 'kit' && targetReqId &&
          !fsSync.existsSync(path.join(toFsPath(wsroot), 'runs', 'kit', String(targetReqId).toUpperCase(), 'ci', 'LTC.json'))) {
        throw new Error(`KIT_INCOMPLETE: runs/kit/${String(targetReqId).toUpperCase()}/ci/LTC.json is missing: the KIT is not complete ` +
          `(not committed, not evaluated). Run /kit ${targetReqId} again to complete it.`);
      }
      // A cloud repair's rejected changes to locked tests come back from the orchestrator:
      // kept for the developer as for a local agent (rejected-test-fix.js)
      const cloudRejected = _out?.repair?.rejected_tests;
      if (phase === 'kit' && msg.__acceptance && cloudRejected && typeof cloudRejected === 'object') {
        const issues = _out?.repair?.amendments?.rejected || {};
        const saved = saveRejectedTestFix(toFsPath(wsroot), targetReqId, msg.__acceptance.cycle,
          Object.entries(cloudRejected).map(([rel, after]) => ({ rel, before: msg.__acceptance.before[rel], after, issues: issues[rel] || [] })));
        if (saved) msg.__rejectedTestFix = saved;
      }
      // Locked tests a local agent changed are governed (and the rejected ones restored)
      // before the commit: otherwise the commit holds a change CLike then reverts.
      const acceptance = phase === 'kit' && (msg.__acceptance ||
        (msg.acceptanceFirst && msg.__acceptanceBefore ? { before: msg.__acceptanceBefore, failures: [], cycle: 0 } : null));
      if (acceptance && !msg.__acceptanceGoverned) {
        await governAcceptanceChanges(targetReqId, acceptance.before, acceptance.failures, acceptance.cycle, msg);
        msg.__acceptanceGoverned = true;
      }
      const settings = cfg();
      // /adopt: a file naming this machine (the project's absolute path, the home folder) stays out of the commit
      let machineFiles = [];
      if (msg.__adopt && msg.__extendCommit) {
        machineFiles = adoptLib.machinePathFiles(toFsPath(wsroot), [...new Set([..._out.files.map((f) => f.path), ...msg.__extendCommit.files])].map((p) => String(p).replace(/^\.?\//, '')));
        if (machineFiles.length) {
          panel.webview.postMessage({ type: 'echo', message: `⚠ /adopt: ${machineFiles.length} file(s) name a folder of this machine and stay out of the commit (remove the path, then commit them): ${machineFiles.slice(0, 10).join(', ')}` });
        }
      }
      const notMachine = (p) => !machineFiles.includes(String(p).replace(/^\.?\//, ''));
      if (settings.gitAutoCommit) {
         try {
          const synced = await clikeGitSync(
          phase,
          runId,
          targetReqId,
          [..._out.files.map(f => f.path), ...(msg.__extendCommit?.files || []),
            // the finalize closes a release: the Harper documents left out of earlier commits go with it
            ...(phase === 'finalize' ? finalizeVerify.uncommittedHarperDocs(toFsPath(wsroot)) : [])].filter(notMachine),
          { workspaceRoot: toFsPath(wsroot), finalizeOpenPr: (phase === 'finalize'),
            commitMessage: phase === 'finalize' ? finalizeCommitMessage(toFsPath(wsroot), runId) : (msg.__extendCommit?.message || '') },
          settings,
          out
        );
          // committed: the next /finalize records the developer's changes afresh
          if (phase === 'finalize' && synced?.committed) finalizeVerify.clearDirtyBaseline(toFsPath(wsroot));
        } catch (err) {
          log(`[harperRun] gitSync error ${err}`);

        }
      }

    }
    log(`[harperRun] written files done`);
    // every step of every SPEC use case is covered by a REQ (cloud and local agents alike)
    if (phase === 'plan' || phase === 'extend') {
      try {
        const coverage = projectUseCaseCoverage(toFsPath(wsroot));
        if (coverage) {
          panel.webview.postMessage({ type: 'echo', message: useCaseCoverageMessage(coverage) });
          log(`[useCases] ${JSON.stringify({ ...coverage, uncovered: coverage.uncovered.slice(0, 50) })}`);
        }
      } catch (e) {
        log(`[useCases] coverage not computed: ${e?.message || e}`);
      }
      // every journey scenario the SPEC includes is owned by a REQ (proved at eval)
      try {
        const scenarios = projectScenarioCoverage(toFsPath(wsroot));
        if (scenarios) {
          panel.webview.postMessage({ type: 'echo', message: scenarioCoverageMessage(scenarios) });
          log(`[scenarios] ${JSON.stringify(scenarios)}`);
        }
      } catch (e) {
        log(`[scenarios] coverage not computed: ${e?.message || e}`);
      }
      // REQs the plan marks not KIT-ready: the owner's open questions, before any /kit
      try {
        const readiness = planReadiness.planReadiness(await readPlanJson(wsroot));
        const line = planReadiness.planReadinessMessage(readiness);
        if (line) panel.webview.postMessage({ type: 'echo', message: line });
        log(`[kitReadiness] ${JSON.stringify(readiness.notReady)}`);
      } catch (e) {
        log(`[kitReadiness] not computed: ${e?.message || e}`);
      }
    }
    // The Harper artifacts of the phase (IDEA, SPEC, PLAN, inputs, UX/BMAD companions, lane
    // guides, finalize documents) go to the project RAG; unchanged files are not re-embedded.
    if (['idea', 'spec', 'plan', 'extend', 'finalize'].includes(phase)) {
      // in the background: the phase is done, indexing (up to minutes) does not hold the chat
      collectHarperDocsRagItems(wsroot, phase)
        .then((docItems) => docItems.length > 0
          ? preIndexRag(project_id, docItems, urlRag, out, { timeoutMs: 180000 })
            .then((res) => log(`[harperRAG] /${phase}: ${docItems.length} artifacts sent to the RAG of ${project_id} -> ${JSON.stringify(res)}`))
          : null)
        .catch((e) => log(`[harperRAG] /${phase} artifacts not indexed: ${e?.message || e}`));
    }
    if (phase==="kit") {
      await saveKitCommand(wsroot,plan,targetReqId,out)
      // --- KIT RAG indexing: runs/kit/REQ-XXX/src only ---
      const allItems = [];
      const normalizedReq = targetReqId.toUpperCase();
      const items = await collectKitRagItems(wsroot, normalizedReq, { maxFiles: 400, maxBytes: 512*1024 });
      if (items && items.length) {
        allItems.push(...items);
      }
      log(`[harperRAG] indexing ${allItems.length} KIT items for REQ(s): ${normalizedReq}`);

      if (allItems.length) {
        const ragIndexResult = await preIndexRag(project_id, allItems, urlRag, out);
        if (ragIndexResult && ragIndexResult.ok) {
          log(`[harperRAG] indexed ${allItems.length} KIT items for REQ(s): ${normalizedReq}`);
          await pruneKitMemory(project_id, normalizedReq, allItems, 400);
        } else {
          log(`[harperRAG] KIT RAG indexing skipped for REQ(s): ${normalizedReq} -> ${ragIndexResult?.error || 'unknown error'}`);
        }

      } else {
        log('[harperRAG] no KIT RAG items collected (nothing to index)');
      }

    }
    // Tests summary
    if (_out?.tests?.summary) {
      panel.webview.postMessage({ type: 'echo', message: `✅ Tests: ${_out.tests.summary}` });
    }
    // Warnings / Errors
    if (Array.isArray(_out?.warnings) && _out.warnings.length) {
      panel.webview.postMessage({ type: 'echo', message: `⚠ Warnings: ${_out.warnings.join(' | ')}` });
    }
    if (Array.isArray(_out?.errors) && _out.errors.length) {
      panel.webview.postMessage({ type: 'error', message: formatHarperError(_out) });
    }
    msg.__result = 'ok';
    msg.__outcome = {
      files: (Array.isArray(_out?.files) ? _out.files : []).map(f => f.path).filter(Boolean),
      warnings: Array.isArray(_out?.warnings) ? _out.warnings.slice(0, 20) : [],
    };
    if (phase === 'kit' && msg.acceptanceFirst && msg.__acceptanceBefore && !msg.__acceptanceGoverned) {
      // a local agent may have touched the locked tests: govern and restore
      await governAcceptanceChanges(targetReqId, msg.__acceptanceBefore, [], 0);
    }
    if (harperCancelled() && ((phase === 'finalize' && cfg().finalizeVerify) || (phase === 'kit' && cfg().autoEvalAfterKit))) {
      panel.webview.postMessage({ type: 'echo', message: `⏹ /${phase} cancelled: the next step (${phase === 'finalize' ? 'solution verification' : 'auto-eval'}) does not start.` });
    } else if (phase === 'finalize' && cfg().finalizeVerify) {
      harperRun.release();
      await continueFinalizeVerify(msg);
    } else if (phase === 'finalize') {
      recordFinalizeOutcome('ok', 'solution verification off (clike.finalize.verify)');
    }
    const afterKitEval = phase === 'kit' && !msg.autoEvalRepair && !msg.acceptanceStage && !msg.__autopilot && targetReqId && cfg().autoEvalAfterKit;
    if (afterKitEval && !harperCancelled() && chat.host.harperStopAfterStep) {
      panel.webview.postMessage({ type: 'echo', message: `⏸ /kit ${targetReqId}: stopped after the KIT, as you asked; the auto-eval does not start (/eval ${targetReqId} --fix).` });
    } else if (afterKitEval && !harperCancelled()) {
      panel.webview.postMessage({ type: 'echo', message: `↻ AUTO-EVAL ${targetReqId} (clike.autoEval.afterKit)` });
      harperRun.release();
      await handleWebviewMessage({
        type: 'harperEDD', cmd: 'eval', targets: [targetReqId], targetReqId, attachments: [], fix: { hint: '' },
      });
    }
  } catch (e) {
    if (harperCancelled() || e?.name === 'AbortError') {
      discardCancelledRun();
      return;
    }
    panel.webview.postMessage({ type: 'busy', on: false }) 
    panel.webview.postMessage({ type: 'error', message: formatHarperError(e) });
    if (phase === 'finalize') recordFinalizeOutcome('failed', String(e?.message || e));
    if (phase === 'finalize' && msg.finalizeRepair) {
      panel.webview.postMessage({ type: 'echo', message:
        `✖ SOLUTION REPAIR cycle ${msg.finalizeRepair.cycle} could not run (${String(e?.message || e).split('\n')[0]}). ` +
        `The verification stopped: run /finalize again to continue from the current state. Evidence: ${finalizeVerify.EVIDENCE_PATH}` });
    }
  }
  // the repair KIT of an /eval or /gate --fix loop: the loop evaluates it next and ends the run itself
  if (msg.autoEvalRepair) return CHAT_NEXT;
  harperRun.release();
  panel.webview.postMessage({ type: 'busy', on: false, force: true });
  return CHAT_NEXT;
}

module.exports = {
  handleHarperRun,
};
