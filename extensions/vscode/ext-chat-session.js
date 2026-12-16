'use strict';
// The chat's session messages: the webview ready (state, history, models), the history scope, the mode and
// model chosen, clearing the session or one bubble, the model list.

const vscode = require('vscode');
const { out } = require('./ext-output');
const { effectiveHistoryScope, getDefaultExecutionPreference, getDefaultLocalAgentExecutor } = require('./ext-settings');
const { normalizeExecutionPreference, normalizeLocalAgentExecutor, reconcileExecutionPreference } = require('./local-agent-executors');
const { clearSession, deleteSessionEntry, loadSession, loadSessionFilteredV2, pruneSessionByModel } = require('./ext-session-log');
const { serviceBaseUrls } = require('./orchestrator-client');
const { fetchJson } = require('./ext-http');

async function handleWebviewReady(chat, msg, turn) {
  const { context, panel } = chat;
  const { orphanRunActive } = chat.host;
  try {
    out.appendLine('[CLike] webview_ready');
    // 1) Saved UI state (no newState here)
    const saved = context.workspaceState.get('clike.uiState') || {
      mode: 'free',
      model: 'auto',
      historyScope: 'singleModel',
      executionPreference: getDefaultExecutionPreference(),
      localAgentExecutor: getDefaultLocalAgentExecutor(),
    };
    const ui = {
      mode: saved.mode || 'free',
      model: saved.model || 'auto',
      historyScope: (saved.historyScope === 'allModels') ? 'allModels' : 'singleModel',
      executionPreference: reconcileExecutionPreference(
        saved.executionPreference,
        getDefaultExecutionPreference()
      ),
      localAgentExecutor: normalizeLocalAgentExecutor(
        saved.localAgentExecutor || getDefaultLocalAgentExecutor()
      ),
    };
    // 2) Persist the reconciled state (so harperRun uses the same value
    // shown in the selector from the first command) and send initState.
    await context.workspaceState.update('clike.uiState', ui);
    panel.webview.postMessage({ type: 'initState', state: ui });
    // 3) Hydrate messages (do not block on errors)
    try {
      const msgs = (ui.historyScope === 'allModels')
        ? await loadSession(ui.mode, 200).catch(() => [])
        : await loadSessionFilteredV2(ui.mode, ui.model, 200).catch(() => []);
      panel.webview.postMessage({ type: 'hydrateSession', messages: msgs });
    } catch (e) {
      out.appendLine('[CLike] hydrate failed: ' + (e?.message || String(e)));
      panel.webview.postMessage({ type: 'hydrateSession', messages: [] });
    }
    // 4) Fetch models with timeout + "auto" fallback
    try {
      const orchestratorUrl = serviceBaseUrls().orchestrator;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 2000);

      const res = await fetchJson(`${orchestratorUrl}/v1/models`, { signal: controller.signal }).catch(() => ({}));
      clearTimeout(timer);
      let models = [];
      if (Array.isArray(res?.models)) {
        const raw = res.models
          .filter(m => (typeof m?.enabled === 'undefined' ? true : !!m.enabled))
          .filter(m => !/embed|embedding|nomic-embed/i.test(String(m?.name || m?.id || m?.model || '')))
          .map(m => m.name || m.id || m.model || 'unknown');

        models = raw;
      } else if (Array.isArray(res?.data)) {
        const raw = res.data.map(m => m.id || m.name || 'unknown');
        models = raw.filter(n => !/embed|embedding|nomic-embed/i.test(n));
      }
      if (!models.length) models = ['auto'];
      // Restore the persisted bubble (if any)

      // }

      panel.webview.postMessage({ type: 'models', models, providers: res?.providers || null });
      out.appendLine('[CLike] models sent: ' + models.join(', '));
    } catch (e) {
      out.appendLine('[CLike] models fetch failed: ' + (e?.message || String(e)));
      panel.webview.postMessage({ type: 'models', models: ['auto'] });
    }
    // 5) A run started in a chat closed since (an /autopilot, an --fix loop) goes on: this chat
    // follows it live (its messages and card come here) and stays busy until it ends
    if (orphanRunActive()) {
      const what = chat.host.autopilotRun ? `/autopilot (now: ${chat.host.autopilotRun.current || 'between steps'})` : 'a CLike run';
      panel.webview.postMessage({ type: 'echo', message: `▶ ${what} started in the chat closed earlier is still running: its messages follow here. Stop it from the run card.` });
      panel.webview.postMessage({ type: 'busy', on: true });
      chat.host.orphanRunFeed.render();
    }
  } catch (e) {
    out.appendLine('[CLike] webview_ready handler crashed: ' + (e?.message || String(e)));
    // Minimal fallback so the webview is not left "empty"
    panel.webview.postMessage({
      type: 'initState',
      state: {
        mode: 'free',
        model: 'auto',
        historyScope: 'singleModel',
        executionPreference: getDefaultExecutionPreference(),
        localAgentExecutor: getDefaultLocalAgentExecutor(),
      }
    });
    panel.webview.postMessage({ type: 'hydrateSession', messages: [] });
    panel.webview.postMessage({ type: 'models', models: ['auto'] });
  }
}

async function handleSetHistoryScope(chat, msg, turn) {
  const { context, panel } = chat;
  const value = (msg.value === 'allModels') ? 'allModels' : 'singleModel';

  // 🔧 save to the SINGLE field used everywhere: historyScope
  const prev = context.workspaceState.get('clike.uiState') || { mode:'free', model:'auto', historyScope:'singleModel' };
  const ui = { ...prev, historyScope: value };
  await context.workspaceState.update('clike.uiState', ui);

  // Immediate re-hydrate consistent with the chosen scope
  const modeCur  = ui.mode  || 'free';
  const modelCur = ui.model || 'auto';
  const msgs = (value === 'allModels')
    ? await loadSession(modeCur, 200).catch(()=>[])
    : await loadSessionFilteredV2(modeCur, modelCur, 200).catch(()=>[]);
  panel.webview.postMessage({ type: 'hydrateSession', messages: msgs });

  // NO initState here (avoids combo bounce)
  vscode.window.setStatusBarMessage(`CLike: history scope = ${value}`, 2000);
}

async function handleFetchModels(chat, msg, turn) {
  const { orchestratorUrl, panel } = chat;
  const res = await fetchJson(`${orchestratorUrl}/v1/models`);
  let models = [];
  if (Array.isArray(res?.models)) {
    let raw = res.models
      .filter(m => (typeof m?.enabled === 'undefined' ? true : !!m.enabled))
      .map(m => m.name || m.id || m.model || 'unknown');

    const filtered = raw.filter(n => !/embed|embedding|nomic-embed/i.test(n));
    models = filtered.length ? filtered : raw;
  } else if (Array.isArray(res?.data)) {
    let raw = res.data.map(m => m.id || 'unknown');
    const filtered = raw.filter(n => !/embed|embedding|nomic-embed/i.test(n));
    models = filtered.length ? filtered : raw;
  }
  panel.webview.postMessage({ type: 'models', models, providers: res?.providers || null });
}

async function handleUiChanged(chat, msg, turn) {
  const { context, panel } = chat;
  const prev = context.workspaceState.get('clike.uiState') || {
    mode: 'free',
    model: 'auto',
    historyScope: 'singleModel',
    executionPreference: getDefaultExecutionPreference(),
    localAgentExecutor: getDefaultLocalAgentExecutor(),
  };

  const newState = {
    ...prev,
    ...(typeof msg.mode !== 'undefined' ? { mode: msg.mode } : {}),
    ...(typeof msg.model !== 'undefined' ? { model: msg.model } : {}),
    ...(typeof msg.executionPreference !== 'undefined'
      ? { executionPreference: normalizeExecutionPreference(msg.executionPreference) }
      : {}),
    ...(typeof msg.localAgentExecutor !== 'undefined'
      ? { localAgentExecutor: normalizeLocalAgentExecutor(msg.localAgentExecutor) }
      : {}),  
  };

  if (!newState.executionPreference) {
    newState.executionPreference = getDefaultExecutionPreference();
  }
  if (!newState.localAgentExecutor) {
    newState.localAgentExecutor = getDefaultLocalAgentExecutor();
  }
  await context.workspaceState.update('clike.uiState', newState);

  // If ONLY the model changed, do NOT re-hydrate the chat
  if (prev.mode === newState.mode && prev.model !== newState.model) {
    const scope = (newState.historyScope === 'allModels') ? 'allModels' : 'singleModel';
    if (scope === 'singleModel') {
      const modeCur  = newState.mode  || 'free';
      const modelCur = newState.model || 'auto';
      const msgs = await loadSessionFilteredV2(modeCur, modelCur, 200).catch(() => []);
      panel.webview.postMessage({ type: 'hydrateSession', messages: msgs });
    }
   
  }
  // If the mode changed (or both), re-hydrate based on the scope
  const scope   = (newState.historyScope === 'allModels') ? 'allModels' : 'singleModel';
  const modeCur = newState.mode || 'free';
  const modelCur= newState.model || 'auto';

  const msgs = (scope === 'allModels')
    ? await loadSession(modeCur).catch(() => [])
    : await loadSessionFilteredV2(modeCur, modelCur, 200).catch(() => []);

  panel.webview.postMessage({ type: 'hydrateSession', messages: msgs });
}

async function handleClearSession(chat, msg, turn) {
  const { context, panel } = chat;
  const st = context.workspaceState.get('clike.uiState') 
        || {  mode: 'free',
              model: 'auto',
              historyScope: 'singleModel',
              executionPreference: getDefaultExecutionPreference(),
              localAgentExecutor: getDefaultLocalAgentExecutor(),
            };
  const modeCur   = msg.mode  || st.mode  || 'free';
  const modelCur  = msg.model || st.model || 'auto';

  const scope = effectiveHistoryScope(context);  //  UI ONLY
  if (scope === 'allModels') {
    // delete the whole MODE (entire file)
    await clearSession(modeCur);
    panel.webview.postMessage({ type: 'hydrateSession', messages: [] });
    vscode.window.setStatusBarMessage(`CLike: cleared ALL messages in mode "${modeCur}"`, 2500);
  } else {
   // singleModel → clean ONLY the current model's lines
    await pruneSessionByModel(modeCur, modelCur);
    // NEW: after cleanup, immediately show the mode's other conversations
    const msgs = await loadSessionFilteredV2(modeCur, modelCur, 200).catch(() => []);
    // Hydrate the webview with the remaining messages (all other models)
    // do NOT touch historyScope automatically: keep the one chosen in the combo
    panel.webview.postMessage({ type: 'hydrateSession', messages: msgs});
    vscode.window.setStatusBarMessage(`CLike: cleared messages for model "${modelCur}" in mode "${modeCur}"`, 2500);

  }
}

async function handleDeleteBubble(chat, msg, turn) {
  const { context, panel } = chat;
  const ui = context.workspaceState.get('clike.uiState') || {
    mode: 'free',
    model: 'auto',
    historyScope: 'singleModel',
    executionPreference: getDefaultExecutionPreference(),
    localAgentExecutor: getDefaultLocalAgentExecutor(),

  };

  const modeCur  = msg.mode  || ui.mode  || 'free';
  const modelCur = msg.model || ui.model || 'auto';
  const role     = msg.role  || '';
  const content  = msg.content || '';

  const ok = await deleteSessionEntry(modeCur, role, content, modelCur);
  if (!ok) {
    panel.webview.postMessage({
      type: 'error',
      message: 'Unable to delete message from session history.'
    });
    panel.webview.postMessage({ type: 'busy', on: false });
    return;
  }

  // Reload the history based on the current scope (Model vs All models)
  const scope = (ui.historyScope === 'allModels') ? 'allModels' : 'singleModel';
  let msgs;
  if (scope === 'allModels') {
    msgs = await loadSession(modeCur, 200).catch(() => []);
  } else {
    msgs = await loadSessionFilteredV2(modeCur, modelCur, 200).catch(() => []);
  }

  panel.webview.postMessage({ type: 'hydrateSession', messages: msgs });
  panel.webview.postMessage({ type: 'busy', on: false });
  return;
}

module.exports = {
  handleWebviewReady,
  handleSetHistoryScope,
  handleFetchModels,
  handleUiChanged,
  handleClearSession,
  handleDeleteBubble,
};
