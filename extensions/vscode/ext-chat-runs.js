'use strict';
// The chat's chained runs: /autopilot, the auto-eval and auto-gate loops after a KIT, and the verification
// after /finalize (the solution's checks, the evidence committed, the release offered).

const autopilot = require('./autopilot');
const finalizeLocalCheck = require('./finalize-local-check');
const finalizeVerify = require('./finalize-verify');
const fsSync = require('fs');
const path = require('path');
const planReadiness = require('./plan-readiness');
const vscode = require('vscode');
const { cfg, getWorkspaceRoot } = require('./ext-settings');
const { INTERRUPTED_RETRIES, annotateIntermittentFailures, collectRepairFiles, epicMaxCycles, evalInterrupted, evalPassed, fixCycleMethodology, inputsFingerprint, nextAutoEvalStep, nextAutoGateStep, ownFailureCount, readEarlierReports, repairNotesMarkdown, snapshotAcceptanceSurface, targetedRegressionReqs, writeRepairNotes } = require('./auto-eval');
const { log, out } = require('./ext-output');
const { getEvalTools, postEvalChecks } = require('./api');
const { saveGeneratedFiles } = require('./ext-files');
const { clikeGitSync, toFsPath } = require('./git');
const { readPlanJson } = require('./utility');
const { kitBlockers } = require('./cockpit-state');
const { rejectedTestFixMessage } = require('./rejected-test-fix');

async function continueFinalizeVerify(chat, msg) {
  const { continueFinalizeVerifyRun } = chat;
  chat.finalizeVerifyInFlight = true;
  try {
    return await continueFinalizeVerifyRun(msg);
  } finally {
    chat.finalizeVerifyInFlight = false;
  }
}

async function continueFinalizeVerifyRun(chat, msg) {
  const { commitFinalizeEvidence, ensureToolsForEval, handleWebviewMessage, installReportedTools, localSolutionCheck, offerLocalSolutionRun, panel } = chat;
  const { harperCancelled, offerRelease, recordFinalizeOutcome, stopAfterStepRequested } = chat.host;
  const settings = cfg();
  const ws = getWorkspaceRoot();
  const say = (text) => panel.webview.postMessage({ type: 'echo', message: text });
  const prev = msg.finalizeVerifyState || {};
  const state = {
    cycle: Number(prev.cycle || 0),
    maxCycles: Math.max(1, Number(settings.finalizeVerifyMaxCycles || 3)),
    extraCycles: Math.max(0, Number(settings.autoEvalExtraCyclesOnProgress ?? 3)),
    lastFailureCount: prev.lastFailureCount,
    lastOwnFailureCount: prev.lastOwnFailureCount,
    hint: String(prev.hint || ''),
    lastSignature: prev.lastSignature || '',
    lastKitOk: msg.__result === 'ok',
    history: Array.isArray(prev.history) ? prev.history : [],
  };
  let report;
  if (!fsSync.existsSync(path.join(ws.fsPath, ...finalizeVerify.SOLUTION_PROFILE.split('/')))) {
    report = finalizeVerify.missingProfileReport();
  } else {
    say(`▶ SOLUTION EVAL ${finalizeVerify.SOLUTION_PROFILE} in the CLike eval sandbox (canonical tree)…`);
    try {
      const toolOpts = { profile: finalizeVerify.SOLUTION_PROFILE };
      await ensureToolsForEval(null, toolOpts);
      report = await postEvalChecks(finalizeVerify.SOLUTION_PROFILE, ws, finalizeVerify.SOLUTION_EVAL_ID, []);
      if (await installReportedTools(null, report, toolOpts)) {
        report = await postEvalChecks(finalizeVerify.SOLUTION_PROFILE, ws, finalizeVerify.SOLUTION_EVAL_ID, []);
      }
    } catch (e) {
      say(`✖ SOLUTION EVAL could not run: ${e?.message || e}`);
      recordFinalizeOutcome('failed', `the solution eval could not run: ${e?.message || e}`);
      return;
    }
  }
  report = finalizeVerify.withReportCheck(ws.fsPath, report);
  const failing = (Array.isArray(report?.cases) ? report.cases : [])
    .filter(c => c && !c.passed && c.blocking !== false).map(c => String(c.name));
  state.history = [...state.history, { cycle: state.cycle, status: String(report?.status || (report?.passed ? 'PASS' : 'FAIL')), failing }];
  const writeEvidence = async () => {
    try {
      await saveGeneratedFiles([{ path: finalizeVerify.EVIDENCE_PATH, content: finalizeVerify.solutionEvalMarkdown(report, {
        cycle: state.cycle, history: state.history, gates: finalizeVerify.gateEvidence(ws.fsPath) }) }]);
    } catch (e) {
      log(`[finalizeVerify] evidence not written: ${e?.message || e}`);
    }
  };
  await writeEvidence();
  const step = nextAutoEvalStep(state, report);
  log(`[finalizeVerify] cycle=${state.cycle}/${state.maxCycles} action=${step.action} reason=${step.reason}`);
  const verdict = String(report?.status || (report?.passed ? 'PASS' : 'FAIL')).toUpperCase();
  if (step.action === 'pass' || step.action === 'stop') {
    await commitFinalizeEvidence(ws, settings, step.action === 'pass' ? verdict : 'FAIL');
  }
  if (step.action === 'pass') {
    // the developer's default start (containers) is what the sandbox cannot run: checked here
    const local = await localSolutionCheck(ws, settings, msg, say);
    if (local && !local.ok) {
      const failure = finalizeLocalCheck.localCheckFailure(local);
      if (state.cycle < state.maxCycles && !harperCancelled() && !stopAfterStepRequested(say, 'LOCAL CHECK')) {
        const cycle = state.cycle + 1;
        say(`↻ SOLUTION REPAIR cycle ${cycle}/${state.maxCycles} — the local check failed on this machine (${local.rel}, exit ${local.code})`);
        await handleWebviewMessage({
          type: 'harperRun', cmd: 'finalize', targets: [], attachments: [],
          finalizeRepair: { cycle, max_cycles: state.maxCycles, failures: [failure], files: finalizeVerify.collectSolutionFiles(ws.fsPath), hint: state.hint },
          finalizeVerifyState: { ...state, cycle, lastSignature: `local:${local.code}`, lastFailureCount: 1, lastOwnFailureCount: 1 },
          finalizePendingConfirmed: true,
        });
        return;
      }
      recordFinalizeOutcome('failed', `local check failed on this machine: ${local.rel} exit ${local.code}`);
      say(`✖ /finalize: the sandbox verification passed but ${local.rel} failed on this machine (exit ${local.code}). ` +
        `Run /finalize again to repair it. Output: ${finalizeLocalCheck.REPORT_PATH}`);
      return;
    }
    recordFinalizeOutcome('ok', step.reason);
    say(`✔ SOLUTION EVAL PASS (${step.reason}): the integrated solution installs, builds, is configured, starts and answers. ` +
      `What /finalize did, how to start and see it, and what is still to provide: ${finalizeVerify.REPORT_PATH}. Evidence: ${finalizeVerify.EVIDENCE_PATH}`);
    // the release: tag vN on the finalize commit, notes from the documents, publication on request
    // not awaited: the publication question waits for the developer, the chat is free meanwhile
    offerRelease(ws, settings, verdict, msg, say).catch(e => log(`[release] ${e?.message || e}`));
    // not awaited: the notification waits for the developer, the chat is free meanwhile
    offerLocalSolutionRun(ws).catch(e => log(`[finalizeVerify] local run offer: ${e?.message || e}`));
    return;
  }
  if (step.action === 'stop') {
    const names = (step.failures || []).map(f => f.name).slice(0, 8).join(', ');
    recordFinalizeOutcome('failed', `solution eval stopped: ${step.reason}`);
    say(`✖ SOLUTION EVAL stopped: ${step.reason}.` + (names ? ` Failing: ${names}.` : '') +
      ` Run /finalize again to continue (it repairs from the current state). Report: ${finalizeVerify.REPORT_PATH}. Evidence: ${finalizeVerify.EVIDENCE_PATH}`);
    return;
  }
  if (stopAfterStepRequested(say, 'SOLUTION VERIFICATION')) {
    recordFinalizeOutcome('failed', 'the solution verification was stopped before it passed');
    say(`Run /finalize again to continue (it repairs from the current state). Evidence: ${finalizeVerify.EVIDENCE_PATH}`);
    return;
  }
  const cycle = state.cycle + 1;
  say(`↻ SOLUTION REPAIR cycle ${cycle}/${state.maxCycles} — ${step.reason}`);
  await handleWebviewMessage({
    type: 'harperRun',
    cmd: 'finalize',
    targets: [],
    attachments: [],
    finalizeRepair: {
      cycle,
      max_cycles: state.maxCycles,
      failures: step.failures,
      files: finalizeVerify.collectSolutionFiles(ws.fsPath),
      hint: state.hint,
    },
    finalizeVerifyState: { ...state, cycle, lastSignature: step.signature, lastFailureCount: (step.failures || []).length, lastOwnFailureCount: ownFailureCount(step.failures) },
    finalizePendingConfirmed: true,
  });
}

// scripts/check_solution_local on this machine after the sandbox verification passed (setting
// clike.finalize.localCheck): null when not run, else its result, saved in runs/finalize/LOCAL_CHECK.md.
async function localSolutionCheck(chat, ws, settings, msg, say) {
  const mode = String(settings.finalizeLocalCheck || 'ask');
  const script = finalizeLocalCheck.localCheckScript(ws.fsPath);
  if (mode === 'off' || !script) return null;
  if (mode === 'ask') {
    if (msg && (msg.__fromMcp || msg.__unattended)) {
      say(`ℹ LOCAL CHECK not run (it needs your confirmation, clike.finalize.localCheck=ask): run ${script.rel} to check the local start.`);
      return null;
    }
    const go = 'Run local check';
    // modal: a notification hides itself after a few seconds and the finalize waited on it for hours
    say(`⏸ LOCAL CHECK: waiting for your answer in the VS Code dialog (run ${script.rel} on this machine, or skip).`);
    const choice = await vscode.window.showInformationMessage(
      `The solution passed in the CLike sandbox. Check it on this machine too? ${script.rel} builds and starts it as you ` +
      'start it (containers when installed), runs the smoke and stops it — a running local stack is stopped.', { modal: true }, go, 'Skip');
    if (choice !== go) {
      say(`ℹ LOCAL CHECK skipped: the default local start is not verified on this machine (${script.rel}).`);
      return null;
    }
  }
  say(`▶ LOCAL CHECK ${script.rel} on this machine (build, start, smoke, stop — a few minutes; output in the CLike log)…`);
  const before = finalizeLocalCheck.visibleUntracked(ws.fsPath);
  const ran = await finalizeLocalCheck.runLocalCheck(ws.fsPath, script, {
    timeoutMs: Math.max(5, Number(settings.finalizeLocalCheckTimeoutMinutes || 30)) * 60000,
    onData: (text) => out.append(text),
  });
  const result = finalizeLocalCheck.withLeftovers(ran, before, finalizeLocalCheck.visibleUntracked(ws.fsPath));
  let report = '';
  try { report = finalizeLocalCheck.writeLocalCheckReport(ws.fsPath, result); } catch (e) { log(`[finalize] local check report: ${e?.message || e}`); }
  say(result.ok
    ? `✔ LOCAL CHECK PASS on this machine (${Math.round(result.ms / 1000)} s). ${report}`
    : `✖ LOCAL CHECK FAIL on this machine (exit ${result.code}${result.timedOut ? ', timed out' : ''}). ${report}`);
  return result;
}

// The verification's own files (the profile, its smoke scripts, the evidence, the report the last
// repair updated) are committed when the loop ends: the finalize commit ran before them.
async function commitFinalizeEvidence(chat, ws, settings, status = '') {
  const { listSolutionSmokeFiles } = chat;
  const { finalizeCommitMessage } = chat.host;
  if (!settings.gitAutoCommit) return;
  const files = [finalizeVerify.SOLUTION_PROFILE, finalizeVerify.EVIDENCE_PATH, finalizeVerify.REPORT_PATH,
    ...listSolutionSmokeFiles(ws.fsPath)];
  const runId = `verify-${Date.now().toString(16)}`;
  try {
    await clikeGitSync('finalize', runId, null, files,
      { workspaceRoot: ws.fsPath, finalizeOpenPr: false, commitMessage: finalizeCommitMessage(ws.fsPath, runId, status || 'evidence') }, settings, out);
  } catch (e) {
    log(`[finalizeVerify] evidence not committed: ${e?.message || e}`);
  }
}

function listSolutionSmokeFiles(chat, root) {
  const out = [];
  const walk = (dir) => {
    let entries = [];
    try { entries = fsSync.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full);
      else if (e.isFile() && out.length < 200) out.push(path.relative(root, full).split(path.sep).join('/'));
    }
  };
  walk(path.join(root, 'ci', 'solution'));
  return out;
}

// After a passing verification: the developer can have the local configuration created and the
// solution started on this machine, in a terminal they see (scripts written by /finalize).
async function offerLocalSolutionRun(chat, ws) {
  const win = process.platform === 'win32';
  const script = (name) => {
    const rel = `scripts/${name}.${win ? 'ps1' : 'sh'}`;
    return fsSync.existsSync(path.join(ws.fsPath, ...rel.split('/'))) ? rel : '';
  };
  const setup = script('setup_local');
  const start = script('start_solution_local');
  if (!setup && !start) return;
  const configure = 'Configure locally';
  const run = 'Configure and start';
  const choices = [setup && configure, start && run].filter(Boolean);
  const choice = await vscode.window.showInformationMessage(
    `The solution passed the CLike verification. Prepare it on this machine (${[setup, start].filter(Boolean).join(', ')})? ` +
    `Values only you can give are listed in ${finalizeVerify.REPORT_PATH}.`, { modal: true }, ...choices);
  if (!choice) return;
  const command = (rel) => win ? `powershell -ExecutionPolicy Bypass -File ${rel}` : `bash ${rel}`;
  const steps = [setup && command(setup), choice === run && start && command(start)].filter(Boolean);
  const terminal = vscode.window.createTerminal({ name: 'CLike solution', cwd: ws.fsPath });
  terminal.show();
  terminal.sendText(steps.join(win ? '; ' : ' && '));
}

// /autopilot [N] | stop | status: the REQs of the plan unattended (autopilot.js decides, the
// chat handlers run every step exactly as when the developer types them).
async function handleAutopilotCommand(chat, msg) {
  const { panel, startAutopilot } = chat;
  const { autopilotSnapshot, externalRun, harperRun } = chat.host;
  const say = (text) => panel.webview.postMessage({ type: 'echo', message: text });
  const action = String(msg.action || 'start');
  if (action === 'stop') {
    if (!chat.host.autopilotRun) return say('Autopilot is not running.');
    chat.host.autopilotRun.stop = 'graceful';
    return say(`⏸ AUTOPILOT: stops after the current step (${chat.host.autopilotRun.current || 'between steps'}). Cancel stops it now.`);
  }
  if (action === 'status') {
    const snap = autopilotSnapshot();
    if (!snap.started_at) return say(snap.message);
    return say(`AUTOPILOT ${snap.running ? `running: ${snap.current}` : `ended: ${snap.outcome}`}; promoted ${snap.promoted.join(', ') || 'none'}; ` +
      `parked ${snap.parked.map((p) => `${p.req_id} (${p.step}: ${p.reason})`).join(', ') || 'none'}. Report: ${snap.report}`);
  }
  const refuse = (text) => { msg.__refused = text; say(text); };
  if (chat.host.autopilotRun) return refuse('Autopilot is already running (/autopilot status, /autopilot stop).');
  // claimed in the same step as the check (the start awaits before the run exists); freed however it ends
  const releaseRun = harperRun.busy ? null : externalRun.tryAcquire('autopilot');
  if (!releaseRun) return refuse('A Harper phase is running: start /autopilot when it ends.');
  try {
    return await startAutopilot(msg, say, refuse);
  } finally {
    releaseRun();
  }
}

async function startAutopilot(chat, msg, say, refuse) {
  const { context, handleWebviewMessage, panel } = chat;
  const { chatTaps, harperCancelled } = chat.host;
  const ws = getWorkspaceRoot();
  if (!ws) return refuse('No workspace open.');
  if (String(vscode.workspace.getConfiguration('clike').get('gate.autoPromote', 'merge')) === 'ask') {
    return refuse('✖ AUTOPILOT not started: clike.gate.autoPromote is "ask" and nobody answers the promotion choice. Set it to "merge" (or "off" to promote yourself).');
  }
  const settings = vscode.workspace.getConfiguration('clike');
  const waitMin = Math.max(1, Number(settings.get('autopilot.quotaWaitMinutes', 30)));
  const waitRetries = Math.max(0, Number(settings.get('autopilot.quotaRetries', 8)));
  const statePath = path.join(ws.fsPath, ...autopilot.STATE_REL.split('/'));
  const reportRel = autopilot.REPORT_REL;
  let saved = null;
  try { saved = JSON.parse(fsSync.readFileSync(statePath, 'utf8')); } catch { /* first run */ }
  // An interrupted run (VS Code closed, crash: never ended) resumes with its own options.
  const interrupted = !!(saved && saved.running);
  const opts = interrupted && (msg.resume || (!msg.executor && !msg.methodology && !msg.max)) ? (saved.options || {}) : msg;
  const maxReqs = Math.max(0, Number(opts.max || 0));
  let override;
  try {
    override = autopilot.executorState(opts.executor);
    autopilot.methodologyFields(opts.methodology, 'kit');
  } catch (err) {
    return refuse(`✖ AUTOPILOT not started: ${err.message}.`);
  }
  const methodology = String(opts.methodology || '').trim().toLowerCase();
  const fingerprintOf = (reqId) => { try { return inputsFingerprint(ws.fsPath, reqId); } catch { return ''; } };
  // REQs parked by an earlier run stay parked until their inputs change (the developer fixed them)
  // the environment the REQs were parked in: a newer CLike or other sandbox tools retry them
  let installedTools = '';
  try { installedTools = Object.keys((await getEvalTools(ws))?.installed || {}).sort().join(','); } catch { /* unknown: inputs only */ }
  const parkEnv = installedTools ? `${context.extension?.packageJSON?.version || ''}|${installedTools}` : '';
  const { kept, released } = autopilot.keptParked(saved && saved.parked, fingerprintOf, parkEnv);
  const run = chat.host.autopilotRun = { stop: null, current: '', startedAt: Date.now(), reqs: [], waits: [],
    parked: new Set(Object.keys(kept)), parkedInfo: { ...kept }, released, resumed: interrupted,
    executor: String(opts.executor || '').trim().toLowerCase() || '', methodology,
    options: { max: maxReqs, executor: String(opts.executor || ''), methodology } };
  // --executor: the chat execution state for this run (kit, repairs and eval pre-passes read it),
  // restored at the end; what it replaced is kept in the state file, so a resumed run restores it too
  const showUiState = (st) => { try { panel.webview.postMessage({ type: 'initState', state: st }); } catch { /* the chat only shows it */ } };
  const currentUi = context.workspaceState.get('clike.uiState');
  const replaced = interrupted && saved.replaced ? saved.replaced
    : override ? Object.fromEntries(Object.keys(override).map((k) => [k, currentUi && k in currentUi ? currentUi[k] : null])) : null;
  run.replaced = override ? replaced : null;
  if (override) {
    const next = { ...(currentUi || { mode: 'harper', model: 'auto', historyScope: 'singleModel' }), ...override };
    await context.workspaceState.update('clike.uiState', next);
    showUiState(next);
  }
  const writeReport = () => {
    try {
      fsSync.mkdirSync(path.dirname(statePath), { recursive: true });
      fsSync.writeFileSync(path.join(ws.fsPath, ...reportRel.split('/')), autopilot.autopilotReportMarkdown(run));
      fsSync.writeFileSync(statePath, JSON.stringify({
        version: 1, running: !run.endedAt, started_at: new Date(run.startedAt).toISOString(), current: run.current,
        options: run.options, replaced: run.replaced, parked: run.parkedInfo, outcome: run.outcome || null,
        reqs: run.reqs.map(({ req_id, result, step, reason, cycles, ms, review_required }) => ({ req_id, result, step, reason, cycles, ms, review_required })),
      }, null, 2));
    } catch (err) { log(`[autopilot] report not written: ${err?.message || err}`); }
  };
  // where an in-progress REQ resumes: no KIT → kit, last eval passed on these inputs → gate, else eval
  const stepOf = (reqId) => {
    const evals = readEarlierReports(ws.fsPath, reqId).filter((r) => r.phase === 'eval');
    let lastEval = null;
    if (evals.length) {
      const last = evals[evals.length - 1];
      try {
        const rep = JSON.parse(fsSync.readFileSync(path.join(ws.fsPath, 'runs', 'eval', reqId, `report_${reqId}_${last.ts}.json`), 'utf8'));
        lastEval = { status: rep.status, inputs: rep.inputs_fingerprint };
      } catch { lastEval = { status: '', inputs: last.inputs }; }
    }
    return autopilot.resumeStep({
      hasKit: fsSync.existsSync(path.join(ws.fsPath, 'runs', 'kit', reqId, 'ci', 'LTC.json')),
      lastEval, fingerprint: fingerprintOf(reqId),
    });
  };
  const sleep = async (ms) => {
    const end = Date.now() + ms;
    while (Date.now() < end && !run.stop) await new Promise((resolve) => setTimeout(resolve, Math.min(5000, end - Date.now())));
  };
  // one step through the chat handler; what the chat says is kept for the reason of a failure
  const runStep = async (reqId, step) => {
    const transcript = [];
    const untap = chatTaps.add((m) => {
      if (m && (m.type === 'error' || m.type === 'echo') && m.message) transcript.push(String(m.message).split('\n')[0].slice(0, 300));
    });
    const stepMsg = step === 'kit'
      ? { type: 'harperRun', cmd: 'kit', targets: [reqId], targetReqId: reqId, attachments: [], __autopilot: true, __unattended: true,
        ...autopilot.methodologyFields(methodology, 'kit') }
      : { type: 'harperEDD', cmd: step, targets: [reqId], targetReqId: reqId, attachments: [], argument: reqId,
        path: `runs/kit/${reqId}/ci/LTC.json`, __autopilot: true, __unattended: true, ...(step === 'eval' ? { fix: { hint: '' } } : {}),
        ...autopilot.methodologyFields(methodology, step) };
    try {
      await handleWebviewMessage(stepMsg);
    } catch (err) {
      transcript.push(String(err?.message || err));
    } finally {
      untap();
    }
    const cancelled = harperCancelled();
    return { outcome: autopilot.stepOutcome(step, stepMsg), transcript, cancelled };
  };
  say(`▶ AUTOPILOT ${interrupted ? 'resumed (the last run was interrupted)' : 'started'}${maxReqs ? ` (at most ${maxReqs} REQ)` : ''}: /kit → /eval --fix → /gate for each REQ, executor ${run.executor || 'as configured'}${methodology ? `, methodology ${methodology}` : ''}. ` +
    `A REQ that needs you is parked and the others go on.` +
    (run.parked.size ? ` Still parked (unchanged since): ${[...run.parked].join(', ')}.` : '') +
    (released.length ? ` Retried (changed since parked): ${released.join(', ')}.` : '') +
    ` /autopilot stop · /autopilot status · report: ${reportRel}`);
  try {
    while (!run.stop) {
      if (maxReqs && run.reqs.filter((r) => r.result === 'promoted').length >= maxReqs) { run.outcome = `${maxReqs} REQ promoted, as requested`; break; }
      const plan = await readPlanJson(ws);
      const next = autopilot.nextAutopilotReq(plan?.reqs, run.parked, stepOf);
      if (next.action === 'finalize_only') { run.outcome = 'every REQ is done'; run.next = '/finalize'; break; }
      if (next.action === 'blocked') {
        run.outcome = 'no REQ can go on';
        run.next = `Parked REQs need you: ${[...run.parked].join(', ') || 'none'} (fix them, then /autopilot: a changed REQ is retried). Waiting: ` +
          next.waiting.filter((w) => !w.parked).map((w) => `${w.req_id} (on ${w.waiting_for.join(', ') || '—'})`).join(', ');
        break;
      }
      const reqId = next.req_id;
      // never build again a REQ this run promoted (its promotion is on a branch the run is not on)
      if (run.reqs.some((r) => r.req_id === reqId && /^promoted/.test(String(r.result)))) {
        run.outcome = 'stopped: a promoted REQ is not merged';
        run.next = autopilot.notMergedReason(plan, reqId);
        say(`⏸ AUTOPILOT stopped: ${run.next}`);
        break;
      }
      // the plan itself says the REQ cannot be built yet (decisions left open): no agent run for
      // nothing; parked for this run only, so the next /autopilot checks it again
      const blockedBy = next.step === 'kit'
        ? kitBlockers((plan?.reqs || []).find((r) => String(r?.id || '').toUpperCase() === reqId)) : null;
      if (blockedBy) {
        const reason = `not ready for its KIT: the plan leaves open ${blockedBy.blockers.join(', ') || 'decisions'} — ` +
          'write the decisions to /spec (text or attachment), then /plan';
        run.reqs.push({ req_id: reqId, startedAt: Date.now(), result: 'parked', step: 'kit', reason, cycles: 0, ms: 0 });
        run.parked.add(reqId);
        say(`⏸ AUTOPILOT ${reqId} parked before its KIT: ${reason}.`);
        writeReport();
        continue;
      }
      const entry = { req_id: reqId, startedAt: Date.now(), result: 'running', cycles: 0 };
      run.reqs.push(entry);
      if (next.step !== 'kit') say(`ℹ AUTOPILOT ${reqId} resumes at ${next.step}${next.step === 'gate' ? ' (its last eval passed on the current files)' : ' (its KIT is there)'}.`);
      for (const step of autopilot.STEPS.slice(autopilot.STEPS.indexOf(next.step))) {
        run.current = `${step} ${reqId}`;
        entry.step = step;
        writeReport();
        let attempt = 0;
        let res;
        while (true) {
          res = await runStep(reqId, step);
          const text = res.transcript.slice(-12).join('\n');
          const transient = res.outcome.ok || res.cancelled ? null : autopilot.transientFailure(text);
          if (!transient || attempt >= waitRetries || run.stop) break;
          attempt += 1;
          const why = transient === 'quota' ? 'provider quota/rate limit' : 'CLike services not answering';
          run.waits.push({ req_id: reqId, step, minutes: waitMin, reason: `${why}: ${(text.split('\n').filter(Boolean).pop() || '').slice(0, 140)}` });
          say(`⏳ AUTOPILOT ${reqId} ${step}: ${why} — retry ${attempt}/${waitRetries} in ${waitMin} min.`);
          writeReport();
          await sleep(waitMin * 60000);
        }
        if (res.cancelled) { run.stop = 'cancel'; }
        if (step === 'eval' && res.outcome.cycles !== undefined) entry.cycles = res.outcome.cycles;
        if (run.stop === 'cancel') { entry.result = 'cancelled'; entry.reason = 'cancelled'; entry.messages = res.transcript.slice(-3); break; }
        if (!res.outcome.ok) {
          entry.result = 'parked';
          entry.reason = res.outcome.reason;
          entry.messages = res.transcript.filter((t) => /✖|stopped|blocked|failed|cannot|missing|required/i.test(t)).slice(-3);
          run.parked.add(reqId);
          run.parkedInfo[reqId] = { step, reason: entry.reason, fingerprint: fingerprintOf(reqId), env: parkEnv, at: new Date().toISOString() };
          say(`⏸ AUTOPILOT ${reqId} parked at ${step}: ${res.outcome.reason}. Going on with the REQs that do not depend on it.`);
          break;
        }
        if (step === 'gate') {
          entry.result = 'promoted';
          entry.review_required = !!res.outcome.review_required;
          delete run.parkedInfo[reqId];
          say(`✔ AUTOPILOT ${reqId} promoted${entry.review_required ? ' (REVIEW: the repair fixed locked tests, check them)' : ''}.`);
          // the promotion must be on the branch the run goes on with, else the next pick rebuilds it
          let branch = '';
          try { branch = require('child_process').execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: toFsPath(ws), stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim(); } catch { /* not a repo */ }
          const notMerged = autopilot.notMergedReason(await readPlanJson(ws), reqId, branch);
          if (notMerged) {
            entry.result = 'promoted_not_merged';
            entry.reason = notMerged;
            run.stop = 'not-merged';
            run.outcome = 'stopped: a promoted REQ is not merged';
            run.next = notMerged;
            say(`⏸ AUTOPILOT stopped: ${notMerged}`);
            break;
          }
        }
        if (run.stop) break;
      }
      entry.ms = Date.now() - entry.startedAt;
      writeReport();
      if (run.stopAfterReq && !run.stop) {
        run.stop = 'after-req';
        say(`⏸ AUTOPILOT: stopped after ${reqId}, as you asked.`);
      }
    }
    if (run.stop === 'graceful') run.outcome = run.stopByCard ? 'stopped after the current step, as asked' : 'stopped by /autopilot stop';
    if (run.stop === 'after-req') run.outcome = 'stopped after the current REQ, as asked';
    if (run.stop === 'cancel') run.outcome = 'cancelled';
  } catch (err) {
    run.outcome = `stopped on an error: ${err?.message || err}`;
  } finally {
    run.endedAt = Date.now();
    writeReport();
    if (override && replaced) {
      // only the keys this run set go back; a change made in the chat meanwhile to others stays
      const current = context.workspaceState.get('clike.uiState') || {};
      const restored = { ...current };
      for (const [key, value] of Object.entries(replaced)) {
        if (value === null || value === undefined) delete restored[key];
        else restored[key] = value;
      }
      await context.workspaceState.update('clike.uiState', restored);
      showUiState(restored);
    }
    chat.host.lastAutopilotRun = run;
    chat.host.autopilotRun = null;
  }
  const promoted = run.reqs.filter((r) => r.result === 'promoted').map((r) => r.req_id);
  say(`■ AUTOPILOT ended — ${run.outcome}. Promoted: ${promoted.join(', ') || 'none'}; parked: ${[...run.parked].join(', ') || 'none'}.${run.next ? ` Next: ${run.next}` : ''} Report: ${reportRel}`);
}

async function continueAutoEval(chat, msg, report, reqId) {
  const { governAcceptanceChanges, handleWebviewMessage, panel } = chat;
  const { harperCancelled, stopAfterStepRequested } = chat.host;
  const settings = cfg();
  const state = {
    cycle: Number(msg.fix.cycle || 0),
    maxCycles: Math.max(1, Number(msg.fix.maxCycles || settings.autoEvalMaxCycles || 2)),
    extraCycles: Math.max(0, Number(msg.fix.extraCycles ?? settings.autoEvalExtraCyclesOnProgress ?? 3)),
    lastFailureCount: msg.fix.lastFailureCount,
    lastOwnFailureCount: msg.fix.lastOwnFailureCount,
    hint: String(msg.fix.hint || ''),
    lastSignature: msg.fix.lastSignature || '',
    lastKitOk: msg.fix.lastKitOk,
  };
  // an epic (C3) is delivered feature by feature: one repair cycle per planned feature at least
  try { state.maxCycles = epicMaxCycles(await readPlanJson(getWorkspaceRoot()), reqId, state.maxCycles); } catch { /* plan unreadable */ }
  const say = (text) => panel.webview.postMessage({ type: 'echo', message: text });
  // A targeted re-eval (this REQ's checks, the regression of the REQs that failed) that passes
  // is confirmed by the full eval, in the same cycle: only a full eval is the REQ's verdict.
  if (Array.isArray(msg.regressionReqs) && msg.regressionReqs.length && evalPassed(report)) {
    say(`↻ AUTO-EVAL ${reqId}: the targeted re-eval passed (regression of ${msg.regressionReqs.join(', ')}); full eval to confirm`);
    const fullMsg = {
      type: 'harperEDD', cmd: 'eval', targets: [reqId], targetReqId: reqId, attachments: [],
      ...fixCycleMethodology(msg).eval,
      fix: msg.fix,
    };
    await handleWebviewMessage(fullMsg);
    if (fullMsg.__report) msg.__report = fullMsg.__report;
    return;
  }
  // the call to the eval broke before any verdict (timeout, disconnection, sleep): the same eval
  // again, once, in the same cycle; a repair has nothing to work on
  const interrupted = Number(msg.fix.interrupted || 0);
  if (evalInterrupted(report) && interrupted < INTERRUPTED_RETRIES && !stopAfterStepRequested(say, `AUTO-EVAL ${reqId}`)) {
    say(`↻ AUTO-EVAL ${reqId}: the eval was interrupted before a verdict (${String(report?.summary || '').split('\n').find((l) => /^Report:/.test(l)) || 'no checks ran'}); running it again`);
    const againMsg = {
      type: 'harperEDD', cmd: 'eval', targets: [reqId], targetReqId: reqId, attachments: [],
      ...fixCycleMethodology(msg).eval,
      fix: { ...msg.fix, interrupted: interrupted + 1 },
    };
    await handleWebviewMessage(againMsg);
    if (againMsg.__report) msg.__report = againMsg.__report;
    return;
  }
  const step = nextAutoEvalStep(state, report);
  log(`[autoEval] ${reqId} cycle=${state.cycle}/${state.maxCycles} action=${step.action} reason=${step.reason}`);
  // The outcome travels back to the caller (MCP eval_run) with the report of the last eval.
  const finish = (outcome) => {
    msg.__report = { ...(msg.__report || {}), auto_eval: { outcome, cycles: state.cycle, reason: step.reason } };
  };
  if (step.action === 'pass') {
    say(`✔ AUTO-EVAL ${reqId}: ${step.reason}. Next: /gate ${reqId}`);
    finish('pass');
    return;
  }
  if (step.action === 'stop') {
    const names = (step.failures || []).map(f => f.name).slice(0, 8).join(', ');
    say(
      `✖ AUTO-EVAL ${reqId} stopped: ${step.reason}.` +
      (names ? ` Failing: ${names}.` : '') +
      ` Re-run /eval ${reqId} --fix "<hint>" to continue with guidance, or fix the code manually.`
    );
    finish('stopped');
    return;
  }
  // The plan says the REQ waits for the owner's answers: a repair without them writes no code
  // either (ShortLink: KIT and repairs left a readiness handoff, the same checks failed). Stop and
  // say what to answer; --fix "<your decisions>" gives them to the repair and goes on.
  if (!state.hint.trim()) {
    let waiting = [];
    try { waiting = planReadiness.blockersOf(await readPlanJson(getWorkspaceRoot()), reqId); } catch { waiting = []; }
    if (waiting.length) {
      step.reason = planReadiness.notReadyReason(waiting);
      say(`✖ AUTO-EVAL ${reqId} stopped before a repair: ${step.reason}. Or give the answers to the repair: /eval ${reqId} --fix "<your decisions>".`);
      finish('stopped');
      return;
    }
  }
  if (stopAfterStepRequested(say, `AUTO-EVAL ${reqId}`)) {
    say(`Re-run /eval ${reqId} --fix to go on with the repair cycles.`);
    finish('stopped');
    return;
  }
  const cycle = state.cycle + 1;
  say(`↻ AUTO-EVAL ${reqId}: repair cycle ${cycle}/${state.maxCycles} — ${step.reason}`);
  // Failures that passed in earlier runs of this REQ on the same code are flagged as nondeterministic.
  const repairFailures = annotateIntermittentFailures(step.failures, readEarlierReports(getWorkspaceRoot().fsPath, reqId), inputsFingerprint(getWorkspaceRoot().fsPath, reqId));
  const intermittent = repairFailures.filter((f) => f.intermittent).map((f) => f.name);
  if (intermittent.length) say(`ℹ AUTO-EVAL ${reqId}: ${intermittent.join(', ')} passed in earlier runs: repairing it as a nondeterministic failure`);
  try {
    const notes = writeRepairNotes(getWorkspaceRoot().fsPath, 'eval', reqId, repairNotesMarkdown({
      reqId, phase: 'eval', cycle, maxCycles: state.maxCycles, reason: step.reason, hint: state.hint, failures: repairFailures,
    }));
    say(`ℹ AUTO-EVAL ${reqId}: what the repair receives (hint and CLike diagnosis): ${notes}`);
  } catch (err) {
    log(`[autoEval] repair notes not written: ${err?.message || err}`);
  }
  const loopMethodology = fixCycleMethodology(msg);
  const kitMsg = {
    type: 'harperRun',
    cmd: 'kit',
    targets: [reqId],
    targetReqId: reqId,
    attachments: [],
    ...loopMethodology.kit,
    autoEvalRepair: {
      cycle,
      max_cycles: state.maxCycles,
      failures: repairFailures,
      files: collectRepairFiles(getWorkspaceRoot().fsPath, reqId),
      hint: state.hint,
      // a local agent may re-run the failed checks in the sandbox while it repairs
      ...(Number(settings.autoEvalAgentEvalChecks ?? 8) > 0
        ? { eval_check: true, eval_check_max_runs: Number(settings.autoEvalAgentEvalChecks ?? 8) }
        : {}),
    },
  };
  const wsPath = getWorkspaceRoot().fsPath;
  const acceptanceBefore = snapshotAcceptanceSurface(wsPath, reqId);
  kitMsg.__acceptance = { before: acceptanceBefore, failures: step.failures, cycle };
  await handleWebviewMessage(kitMsg);
  if (!kitMsg.__acceptanceGoverned) await governAcceptanceChanges(reqId, acceptanceBefore, step.failures, cycle, kitMsg);
  if (kitMsg.__rejectedTestFix) {
    // the repair says a locked test is wrong: the developer decides, no more cycles on the code
    say(rejectedTestFixMessage(reqId, kitMsg.__rejectedTestFix));
    step.reason = `the repair proposed a change to a locked test (${kitMsg.__rejectedTestFix.patch})`;
    finish('stopped');
    return;
  }
  if (harperCancelled()) {
    say(`⏹ AUTO-EVAL ${reqId} cancelled at repair cycle ${cycle}.`);
    finish('cancelled');
    return;
  }
  if (stopAfterStepRequested(say, `AUTO-EVAL ${reqId} after repair cycle ${cycle}`)) {
    say(`The repair is not evaluated yet: /eval ${reqId} --fix evaluates it and goes on.`);
    finish('stopped');
    return;
  }
  const evalMsg = {
    type: 'harperEDD',
    cmd: 'eval',
    targets: [reqId],
    targetReqId: reqId,
    attachments: [],
    ...loopMethodology.eval,
    // after a repair of regression failures: the regression of those REQs first (minutes, not
    // the whole set); its pass is confirmed by a full eval above
    ...(targetedRegressionReqs(step.failures).length ? { regressionReqs: targetedRegressionReqs(step.failures) } : {}),
    fix: { ...state, cycle, lastSignature: step.signature, lastKitOk: kitMsg.__result === 'ok', lastFailures: step.failures, lastFailureCount: (step.failures || []).length, lastOwnFailureCount: ownFailureCount(step.failures) },
  };
  await handleWebviewMessage(evalMsg);
  if (evalMsg.__report) msg.__report = evalMsg.__report;
}

// `/gate REQ --fix`: the gate re-runs the checks; when they fail, the same KIT repair as
// /eval --fix (same locked tests, governance and cycle bounds), then a full gate again. A
// repaired candidate is promoted only by a gate that ran on it.
async function continueAutoGate(chat, msg, report, reqId) {
  const { governAcceptanceChanges, handleWebviewMessage, panel } = chat;
  const { harperCancelled, stopAfterStepRequested } = chat.host;
  const settings = cfg();
  const state = {
    cycle: Number(msg.fix.cycle || 0),
    maxCycles: Math.max(1, Number(msg.fix.maxCycles || settings.autoEvalMaxCycles || 2)),
    extraCycles: Math.max(0, Number(msg.fix.extraCycles ?? settings.autoEvalExtraCyclesOnProgress ?? 3)),
    lastFailureCount: msg.fix.lastFailureCount,
    lastOwnFailureCount: msg.fix.lastOwnFailureCount,
    hint: String(msg.fix.hint || ''),
    lastSignature: msg.fix.lastSignature || '',
    lastKitOk: msg.fix.lastKitOk,
  };
  const step = nextAutoGateStep(state, report);
  const say = (text) => panel.webview.postMessage({ type: 'echo', message: text });
  log(`[autoGate] ${reqId} cycle=${state.cycle}/${state.maxCycles} action=${step.action} reason=${step.reason}`);
  const finish = (outcome) => {
    msg.__report = { ...(msg.__report || {}), auto_gate: { outcome, cycles: state.cycle, reason: step.reason } };
  };
  if (step.action === 'pass') {
    say(`✔ AUTO-GATE ${reqId}: ${step.reason}.`);
    finish('pass');
    return;
  }
  if (step.action === 'stop') {
    const names = (step.failures || []).map(f => f.name).slice(0, 8).join(', ');
    say(
      `✖ AUTO-GATE ${reqId} stopped: ${step.reason}.` +
      (names ? ` Failing: ${names}.` : '') +
      ` Re-run /gate ${reqId} --fix "<hint>" to continue with guidance, or fix the code manually.`
    );
    finish('stopped');
    return;
  }
  if (stopAfterStepRequested(say, `AUTO-GATE ${reqId}`)) {
    say(`Re-run /gate ${reqId} --fix to go on with the repair cycles.`);
    return;
  }
  const cycle = state.cycle + 1;
  say(`↻ AUTO-GATE ${reqId}: repair cycle ${cycle}/${state.maxCycles} — ${step.reason}`);
  // Failures that passed in earlier runs of this REQ on the same code are flagged as nondeterministic.
  const repairFailures = annotateIntermittentFailures(step.failures, readEarlierReports(getWorkspaceRoot().fsPath, reqId), inputsFingerprint(getWorkspaceRoot().fsPath, reqId));
  const intermittent = repairFailures.filter((f) => f.intermittent).map((f) => f.name);
  if (intermittent.length) say(`ℹ AUTO-GATE ${reqId}: ${intermittent.join(', ')} passed in earlier runs: repairing it as a nondeterministic failure`);
  try {
    const notes = writeRepairNotes(getWorkspaceRoot().fsPath, 'gate', reqId, repairNotesMarkdown({
      reqId, phase: 'gate', cycle, maxCycles: state.maxCycles, reason: step.reason, hint: state.hint, failures: repairFailures,
    }));
    say(`ℹ AUTO-GATE ${reqId}: what the repair receives (hint and CLike diagnosis): ${notes}`);
  } catch (err) {
    log(`[autoGate] repair notes not written: ${err?.message || err}`);
  }
  const kitMsg = {
    type: 'harperRun',
    cmd: 'kit',
    targets: [reqId],
    targetReqId: reqId,
    attachments: [],
    autoEvalRepair: {
      cycle,
      max_cycles: state.maxCycles,
      failures: repairFailures,
      files: collectRepairFiles(getWorkspaceRoot().fsPath, reqId),
      hint: state.hint,
      ...(Number(settings.autoEvalAgentEvalChecks ?? 8) > 0
        ? { eval_check: true, eval_check_max_runs: Number(settings.autoEvalAgentEvalChecks ?? 8) }
        : {}),
    },
  };
  const acceptanceBefore = snapshotAcceptanceSurface(getWorkspaceRoot().fsPath, reqId);
  kitMsg.__acceptance = { before: acceptanceBefore, failures: step.failures, cycle };
  await handleWebviewMessage(kitMsg);
  if (!kitMsg.__acceptanceGoverned) await governAcceptanceChanges(reqId, acceptanceBefore, step.failures, cycle, kitMsg);
  if (kitMsg.__rejectedTestFix) {
    panel.webview.postMessage({ type: 'echo', message: rejectedTestFixMessage(reqId, kitMsg.__rejectedTestFix).replace('AUTO-EVAL', 'AUTO-GATE') });
    return;
  }
  if (harperCancelled()) {
    panel.webview.postMessage({ type: 'echo', message: `⏹ AUTO-GATE ${reqId} cancelled at repair cycle ${cycle}.` });
    return;
  }
  if (stopAfterStepRequested((text) => panel.webview.postMessage({ type: 'echo', message: text }), `AUTO-GATE ${reqId} after repair cycle ${cycle}`)) {
    panel.webview.postMessage({ type: 'echo', message: `The repair is not gated yet: /gate ${reqId} --fix checks it and goes on.` });
    return;
  }
  const gateMsg = {
    type: 'harperEDD',
    cmd: 'gate',
    targets: [reqId],
    targetReqId: reqId,
    attachments: [],
    ...(msg.promote ? { promote: msg.promote } : {}),
    fix: { ...state, cycle, lastSignature: step.signature, lastKitOk: kitMsg.__result === 'ok', lastFailures: step.failures, lastFailureCount: (step.failures || []).length, lastOwnFailureCount: ownFailureCount(step.failures) },
  };
  await handleWebviewMessage(gateMsg);
  if (gateMsg.__report) msg.__report = gateMsg.__report;
}

module.exports = {
  continueFinalizeVerify,
  continueFinalizeVerifyRun,
  localSolutionCheck,
  commitFinalizeEvidence,
  listSolutionSmokeFiles,
  offerLocalSolutionRun,
  handleAutopilotCommand,
  startAutopilot,
  continueAutoEval,
  continueAutoGate,
};
