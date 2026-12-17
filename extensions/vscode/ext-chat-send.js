'use strict';
// The chat's conversation messages: a message sent (cloud model or local agent, with its approvals) and
// Apply of the last run's changes.

const { log, out } = require('./ext-output');
const { getHarperSlashCommandName, shouldBlockHarperSlashFromGenericChatMessage } = require('./slash-parser');
const { cfg, cfgChat, computeProfileHint, effectiveHistoryScope, explicitProviderForModel, getDefaultExecutionPreference, getWorkspaceRoot } = require('./ext-settings');
const { appendSessionJSONL, loadSessionFiltered, loadSessionFilteredHarper } = require('./ext-session-log');
const { partitionAttachments } = require('./ext-attachments');
const { getProjectId, preIndexRag } = require('./utility');
const { buildLocalAgentDisplayLabel, describeLocalAgentUnavailability, executionPreferenceRequestsLocalAgent, getExecutorConfig, localAgentSupportsPhase, normalizeExecutionPreference, normalizeLocalAgentExecutor, resolveSelectedLocalAgentExecutor } = require('./local-agent-executors');
const { newSession, resumesAgentSession, sessionKey } = require('./agent-chat');
const { chatErrorText, postJson, withTimeout } = require('./ext-http');
const { saveGeneratedFiles } = require('./ext-files');
const { CHAT_NEXT } = require('./ext-chat-context');

// returns CHAT_NEXT when the message goes on to the next handlers
async function handleSendChat(chat, msg, turn) {
  const { context, panel } = chat;
  const { askAgentChatApproval, buildModeContract, localAgentBadge, runLocalChatAgent } = chat.host;
  log((`CLike: ${msg.type}`));
   // cancel any previous request
  if (chat.host.inflightController) { chat.host.inflightController.abort(); chat.host.inflightController = null; }
  chat.host.inflightController = new AbortController();
  panel.webview.postMessage({ type: 'busy', on: true });

  if (shouldBlockHarperSlashFromGenericChatMessage(msg)) {
    const commandName = getHarperSlashCommandName(msg.prompt) || 'unknown';
    out.appendLine(`[CLike] Blocked Harper slash command from generic chat route: /${commandName}`);
    panel.webview.postMessage({
      type: 'error',
      message: 'Harper slash command was blocked from generic chat routing. Please retry; this is a routing guard.',
    });
    panel.webview.postMessage({ type: 'busy', on: false, force: true });
    chat.host.inflightController = null;
    return;
  }

  const cur = context.workspaceState.get('clike.uiState') || { mode: 'free', model: 'auto' };
  const activeMode  = msg.mode  || cur.mode  || 'free';
  const activeModel = msg.model || cur.model || 'auto';
  
  const activeProvider = explicitProviderForModel(activeModel) || '';
  out.appendLine(`CLike: ${msg.type} (${activeMode} ${activeModel} ${activeProvider})`);
  
  // Persist the user's input in the MODE session (the model badge is shown at render time)
  await appendSessionJSONL(activeMode, {
    role: 'user',
    content: String(msg.prompt || ''),
    model: activeModel,
    provider:activeProvider,
    attachments: Array.isArray(msg.attachments) ? msg.attachments : []
  });

  // Partition attachments ONLY HERE (N.B.: no global variables!)
  const atts = Array.isArray(msg.attachments) ? msg.attachments : [];
  const { inline_files, rag_files } =  partitionAttachments(atts);
  log(`CLike: ${inline_files.length} inline_files, ${rag_files.length} rag_files`);
  // History of the current MODE
  const historyScope  = effectiveHistoryScope(context);
  // History for a "stateless" conversation: load ONLY the bubbles of the current MODE
  const history = await loadSessionFilteredHarper(activeMode).catch(() => []);
  //log((`CLike historyForThisModel: ${historyForThisModel}`));
  const historyForThisModel = await loadSessionFiltered(activeMode, activeModel, 200);

  //log((`CLike history: ${JSON.stringify(history)}`));
  const source = (historyScope === 'allModels')
  ? history
  : historyForThisModel;

 
  // CLike's own summary of an agent's Coding turn ("Generated N file(s) under …") is a note, not an answer to
  // imitate: a smaller model copied it as its reply instead of writing the files
  const asNote = (text) => {
    const m = /^Generated (\d+) file\(s\) under ([^\n]+?)\/?:\n([\s\S]*)$/.exec(String(text || ''));
    return m ? `[CLike note: in that turn the agent wrote these files on disk: ${m[3].replace(/^- /gm, '').split('\n').filter(Boolean).join(', ')}]` : text;
  };
  const messages = source.map(b => ({ role: b.role, content: b.role === 'assistant' ? asNote(b.content) : b.content }));
  const projectId = getProjectId();
  const { orchestratorUrl, routes } = cfg();
  try { 
    if (rag_files) {
      var urlOrch = (routes?.orchestrator?.ragIndex) ||  '/v1/rag/index';
      let urlOrchestrator = orchestratorUrl + urlOrch;
      const res = await preIndexRag(projectId, rag_files, urlOrchestrator, out); 
      log((`CLike preIndexRag: ${JSON.stringify(res)} ${res}`));
    }
    
  } catch (e) { log(`CLike preIndexRag error: ${e}`); }

  // payload
  const executionPreference = normalizeExecutionPreference(
    cur.executionPreference || getDefaultExecutionPreference()
  );

  // Local-agent pre-resolution (free/coding): the extension owns CLI
  // availability; the orchestrator only assembles the prompt package.
  const settingsLA = cfg();
  const localPhase = (msg.type === 'sendGenerate') ? 'coding' : 'free';
  let effectivePref = executionPreference;
  let selectedLocalExecutor = null;
  if (executionPreferenceRequestsLocalAgent(executionPreference)) {
    await chat.host.loginPathReady;
    selectedLocalExecutor = resolveSelectedLocalAgentExecutor(
      settingsLA, cur.localAgentExecutor || 'auto', localPhase
    );
    if (!selectedLocalExecutor) {
      if (executionPreference === 'local_agent_only') {
        panel.webview.postMessage({
          type: 'error',
          message: describeLocalAgentUnavailability(settingsLA, localPhase),
        });
        panel.webview.postMessage({ type: 'busy', on: false, force: true });
        chat.host.inflightController = null;
        return;
      }
      // prefer_local_agent with no installed agent: fall back to cloud.
      effectivePref = 'cloud_only';
    }
    // the chosen agent does not serve this chat (off, not found): say who answers instead
    const chosen = normalizeLocalAgentExecutor(cur.localAgentExecutor || 'auto');
    if (chosen !== 'auto' && chosen !== selectedLocalExecutor && !localAgentSupportsPhase(chosen, localPhase, settingsLA)) {
      const instead = selectedLocalExecutor ? buildLocalAgentDisplayLabel(selectedLocalExecutor) : `the cloud model (${cur.model || 'auto'})`;
      panel.webview.postMessage({
        type: 'echo',
        message: `ℹ ${buildLocalAgentDisplayLabel(chosen)} runs the Harper phases; the ${localPhase === 'coding' ? 'Coding' : 'Free'} chat is answered by ${instead}.`,
      });
    }
  }

  // Native agent chat (H1): one agent session per (mode, agent), resumed message after message.
  const agentSessions = context.workspaceState.get('clike.agentSessions') || {};
  const agentChatMode = msg.type === 'sendGenerate' ? 'coding' : activeMode;
  // OpenCode on a local model writes each turn from the conversation, not from a resumed session (agent-chat.js)
  const agentSessionKeyValue = selectedLocalExecutor
    && resumesAgentSession(selectedLocalExecutor, agentChatMode, (getExecutorConfig(selectedLocalExecutor, settingsLA) || {}).model)
    ? sessionKey(agentChatMode, selectedLocalExecutor)
    : '';
  const agentSession = agentSessionKeyValue
    ? (agentSessions[agentSessionKeyValue] || newSession(selectedLocalExecutor))
    : null;

  const basePayload = {
      mode: activeMode,
      project_id: projectId,
      model: activeModel,
      ...(activeProvider ? { provider: activeProvider } : {}),
      messages,
      inline_files,
      rag_files,
      attachments: atts,
      max_tokens: 4000,
      gen: { api: "responses" }, // openai responses API
      profileHint: computeProfileHint(activeMode, activeModel),
      executionPreference: effectivePref,
      localAgentExecutor: selectedLocalExecutor || normalizeLocalAgentExecutor(cur.localAgentExecutor || 'auto'),
      mode_contract: buildModeContract(activeMode),
      // the agent holds the conversation: the orchestrator sends only the new turn
      ...(agentSession && agentSession.started ? { agentSessionResume: true } : {}),
  };

  // (fixed ternary)
  const payload = (msg.type === 'sendChat')
  ? basePayload
  : { ...basePayload, max_tokens: 5100 };

  const url = (msg.type === 'sendChat')
    ? `${orchestratorUrl}/v1/chat`
    : `${orchestratorUrl}/v1/generate`;

  log((`CLike: ${payload.inline_files?.length} inline_files, ${payload.rag_files?.length} rag_files}`));
  
  //log((`CLike payload: ${JSON.stringify(payload)} url: ${url}`));

  try {
    const res = await withTimeout(
      postJson(url, payload, { signal: chat.host.inflightController.signal }),
      600000
    );

    // Provider unavailable (missing API key / unreachable local runtime):
    // the orchestrator returns a clean 200 envelope; surface it in the Text
    // panel as an error rather than as an assistant bubble.
    if (res && res.ok === false && res.text) {
      panel.webview.postMessage({ type: 'error', message: res.text });
      panel.webview.postMessage({ type: 'busy', on: false, force: true });
      chat.host.inflightController = null;
      return;
    }

    // Local-agent execution: the orchestrator returned a prompt package;
    // spawn the codex/claude CLI here and render the result like the cloud
    // path (free -> answer bubble + Text synthesis; coding -> synthesis
    // bubble + Files tab).
    if (res && res.local_execution) {
      try {
        const chatExecutor = selectedLocalExecutor || normalizeLocalAgentExecutor(cur.localAgentExecutor || 'auto');
        panel.webview.postMessage({ type: 'agentStream', event: { kind: 'start', label: localAgentBadge(chatExecutor) } });
        let localOut;
        try {
          localOut = await runLocalChatAgent({
            pkg: res,
            executorId: chatExecutor,
            settings: settingsLA,
            wsrootUri: getWorkspaceRoot(),
            out,
            session: agentSession,
            onEvent: (event) => panel.webview.postMessage({ type: 'agentStream', event }),
            onSpawn: (child) => { chat.host.activeChatAgentChild = child; },
            askApproval: askAgentChatApproval,
          });
        } catch (err) {
          // a session that cannot be resumed (expired, deleted) starts again next time
          if (agentSessionKeyValue) {
            delete agentSessions[agentSessionKeyValue];
            await context.workspaceState.update('clike.agentSessions', agentSessions);
          }
          throw err;
        } finally {
          chat.host.activeChatAgentChild = null;
          panel.webview.postMessage({ type: 'agentStream', event: { kind: 'end' } });
        }
        if (agentSessionKeyValue && localOut.sessionId) {
          agentSessions[agentSessionKeyValue] = { id: localOut.sessionId, started: true, at: Date.now() };
          await context.workspaceState.update('clike.agentSessions', agentSessions);
        }
        // Live bubble label: agent badge plus the model actually used.
        const liveBadge = localOut.model ? `${localOut.badge} · ${localOut.model}` : localOut.badge;
        // approvals off: files the agent changed outside the output root, said once (CLike never commits them)
        const outside = Array.isArray(localOut.outsideWrites) ? localOut.outsideWrites : [];
        if (outside.length) {
          const shown = outside.slice(0, 12).join(', ') + (outside.length > 12 ? `, … (${outside.length} in all)` : '');
          panel.webview.postMessage({ type: 'echo', message:
            `⚠ ${localOut.badge} also changed files outside generated/: ${shown}. Review them (git status); ` +
            'clike.agentChat.approvals = ask makes the agent ask before each edit and denies writes there.' });
        }
        if (localOut.mode === 'coding') {
          // Clean bubble (agent badge + file list), Files tab populated and
          // active. Files are already on disk, so no Apply/base64 preview.
          // Persist with activeModel (like the cloud path and the user
          // message) so the entry survives the per-model history filter on
          // reload; agentModel records which model the CLI actually used.
          await appendSessionJSONL(activeMode, { role: 'assistant', content: localOut.synthesis, model: activeModel, agentModel: localOut.model || '' });
          panel.webview.postMessage({ type: 'chatResult', data: { model: liveBadge, text: localOut.synthesis } });
          panel.webview.postMessage({ type: 'files', data: localOut.files, activate: true });
        } else {
          await appendSessionJSONL(activeMode, { role: 'assistant', content: localOut.answer, model: activeModel, agentModel: localOut.model || '' });
          panel.webview.postMessage({ type: 'chatResult', data: { model: liveBadge, text: localOut.answer } });
          panel.webview.postMessage({ type: 'text', text: localOut.synthesis });
          if (Array.isArray(localOut.files) && localOut.files.length) {
            panel.webview.postMessage({ type: 'files', data: localOut.files, activate: true });
          }
        }
      } catch (e) {
        panel.webview.postMessage({ type: 'error', message: String(e?.message || e) });
      } finally {
        panel.webview.postMessage({ type: 'busy', on: false, force: true });
        chat.host.inflightController = null;
      }
      return;
    }

    // Save last run (needed for Apply)
    if (res?.run_dir || res?.audit_id) {
      await context.workspaceState.update('clike.lastRun', { run_dir: res.run_dir, audit_id: res.audit_id });
    }

    if (msg.type === 'sendChat') {
      const modelName = res?.model || activeModel;
      const text = (res && (res.text || res.content))
        ? (res.text || res.content)
        : JSON.stringify(res, null, 2);

      await appendSessionJSONL(activeMode, {
        role: 'assistant',
        content: text,
        model: modelName
      });

      panel.webview.postMessage({ type: 'chatResult', data: res });
    } else {
      // generate: optional autowrite (if enabled in cfgChat)
      const { autoWrite } = cfgChat?.() || { autoWrite: false };
      if (autoWrite && Array.isArray(res.files) && res.files.length) {
        await saveGeneratedFiles(res.files, { phase: 'apply', runId: res.runId || res.run_id });
       
      }
      // Local cache of the last generate's files (needed for Apply fallback)
      try {
        await context.workspaceState.update('clike.lastFiles', Array.isArray(res?.files) ? res.files : []);
      } catch (e) {
          out.appendLine('[CLike] cache lastFiles failed: ' + (e?.message || String(e)));
      }
      const summary = Array.isArray(res.files) && res.files.length
        ? 'Generated files:\n' + res.files.map(f => '- ' + f.path).join('\n')
        : JSON.stringify(res, null, 2);

      await appendSessionJSONL(activeMode, {
        role: 'assistant',
        content: summary,
        model: activeModel
      });
      

      panel.webview.postMessage({ type: 'generateResult', data: res });
    }

  } catch (err) {
    const emsg = chatErrorText(err, activeModel);
    //await appendSessionJSONL(activeMode, { role: 'assistant', content: `Error: ${emsg}`, model: activeModel });
    panel.webview.postMessage({ type: 'error', message: emsg });
  } finally {
    panel.webview.postMessage({ type: 'busy', on: false });
    chat.host.inflightController = null;
  }
  return CHAT_NEXT;
}

// returns CHAT_NEXT when the message goes on to the next handlers
async function handleApply(chat, msg, turn) {
  const { context, lastRun, panel } = chat;
  const selection = msg.selection || { apply_all: true };
  const wantPaths = Array.isArray(selection?.paths) ? selection.paths : null;
  const lastFiles = context.workspaceState.get('clike.lastFiles') || [];
  if (!Array.isArray(lastFiles) || !lastFiles.length) {
    panel.webview.postMessage({ type: 'error', message: 'Nothing to apply: no generated files cached.' });
    panel.webview.postMessage({ type: 'busy', on: false });
    return;
  }

  // Filter by the selected paths (if any), otherwise apply everything
  const chosen = wantPaths
    ? lastFiles.filter(f => f && f.path && wantPaths.includes(f.path))
    : lastFiles;

  if (!chosen.length) {
    panel.webview.postMessage({ type: 'error', message: 'No files selected to apply.' });
    panel.webview.postMessage({ type: 'busy', on: false });
    return;
  }

  try {
    const paths = await saveGeneratedFiles(chosen, { phase: 'apply', runId: lastRun?.runId || lastRun?.run_id || lastRun?.audit_id });
    // Clear the cache to avoid accidental re-apply
    try { await context.workspaceState.update('clike.lastFiles', []); } catch {}
    panel.webview.postMessage({ type: 'applyResult', data: { applied: paths } });
  } catch (e) {
    panel.webview.postMessage({ type: 'error', message: 'Apply (local) failed: ' + (e?.message || String(e)) });
  }
  panel.webview.postMessage({ type: 'busy', on: false });
  return CHAT_NEXT;
}

module.exports = {
  handleSendChat,
  handleApply,
};
