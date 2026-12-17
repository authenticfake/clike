'use strict';
// The extension's settings: the snapshot every handler reads (cfg), the execution and agent defaults,
// the checks of settings put where VS Code ignores them, the workspace root.

const vscode = require('vscode');
const { serviceBaseUrls } = require('./orchestrator-client');
const { normalizeExecutionPreference, normalizeLocalAgentExecutor } = require('./local-agent-executors');
const { AGENTS, findAgent } = require('./agent-registry');
const { out } = require('./ext-output');
const { readCodexModelSlugs, validateAgentModel } = require('./agent-model-validation');
const { generateServiceToken } = require('./service-auth');

// Machine-scoped CLike settings (binaries, agent permissions, service URLs, Git commit/push)
// are read by VS Code only from User settings, so an opened project cannot turn them on. A value
// put in the project's .vscode/settings.json is silently ignored: say so, and offer to apply it
// in User settings (an explicit choice of the developer).
const reportedIgnoredSettings = new Set();
const MCP_EXTENSION_TOKEN_SECRET = 'clike.mcpExtensionToken';

// Chat state: per mode -> array of bubbles. Each bubble: { role: 'user'|'assistant', text, model, ts }

function getWorkspaceRoot() {
    const workspaceFolders = vscode.workspace.workspaceFolders;

    if (!workspaceFolders || workspaceFolders.length === 0) {
        // Handle the case where no folder is open
        return null; 
    }
    
    // Return the URI of the first open folder (the workspace root)
    return workspaceFolders[0].uri; 
}

// --- profile hint for routing (used when model === 'auto') ---
function computeProfileHint(mode, model) {
  try {
    const m = String(mode || 'free').toLowerCase();

    const fixed = String(model || 'auto').toLowerCase() !== 'auto' ;
    if (fixed) return null; // explicit model → no hint
    if (m === 'harper') return 'plan.fast';
    if (m === 'coding') return 'code.strict';
    return null;
  } catch { return null; }
}

function getDefaultExecutionPreference() {
  try {
    const cfg = vscode.workspace.getConfiguration('clike');
    return normalizeExecutionPreference(cfg.get('execution.defaultPreference', 'local_agent_only'));
  } catch {
    return 'local_agent_only';
  }
}

function getDefaultLocalAgentExecutor() {
  try {
    const cfg = vscode.workspace.getConfiguration('clike');
    return normalizeLocalAgentExecutor(
      cfg.get('localAgent.preferredExecutor', 'gpt_codex')
    );
  } catch {
    return 'auto';
  }
}

function normalizeAgentDefaultInput(value) {
  const raw = String(value || '').trim().toLowerCase();
  if (raw === 'auto') return 'auto';
  const agent = findAgent(raw);
  return agent ? agent.id : '';
}

async function persistLocalAgentDefault(executorId) {
  const normalized = normalizeLocalAgentExecutor(executorId);
  const cfg = vscode.workspace.getConfiguration('clike');
  await cfg.update('localAgent.preferredExecutor', normalized, vscode.ConfigurationTarget.Workspace);
  return normalized;
}

// Rejects an invalid agent model before the agent starts (every run, until fixed).
function assertAgentModelValid(executorId, executorConfig) {
  const check = validateAgentModel({
    executorId,
    model: executorConfig?.model,
    codexModels: readCodexModelSlugs(),
  });
  if (check.ok) return;
  const error = new Error(`${check.code}: ${check.message}`);
  error.code = check.code;
  throw error;
}

function machineScopedSettingKeys() {
  const config = require('./package.json')?.contributes?.configuration;
  const groups = Array.isArray(config) ? config : [config];
  return groups
    .flatMap((g) => Object.entries(g?.properties || {}))
    .filter(([, spec]) => spec?.scope === 'machine')
    .map(([key]) => key.replace(/^clike\./, ''));
}

function reportIgnoredWorkspaceSettings() {
  const c = vscode.workspace.getConfiguration('clike');
  for (const key of machineScopedSettingKeys()) {
    const inspected = c.inspect(key) || {};
    const projectValue = inspected.workspaceFolderValue !== undefined ? inspected.workspaceFolderValue : inspected.workspaceValue;
    if (projectValue === undefined || JSON.stringify(projectValue) === JSON.stringify(inspected.globalValue)) continue;
    const id = `${key}=${JSON.stringify(projectValue)}`;
    if (reportedIgnoredSettings.has(id)) continue;
    reportedIgnoredSettings.add(id);
    const effective = inspected.globalValue !== undefined ? inspected.globalValue : inspected.defaultValue;
    const message =
      `CLike: "clike.${key}": ${JSON.stringify(projectValue)} is in this project's settings, but VS Code applies it ` +
      `only from User settings, so CLike uses ${JSON.stringify(effective)}.`;
    out.appendLine(`[CLike][settings] ${message}`);
    vscode.window.showWarningMessage(message, 'Apply in User settings', 'Open User Settings').then(async (choice) => {
      if (choice === 'Apply in User settings') {
        await c.update(key, projectValue, vscode.ConfigurationTarget.Global);
        vscode.window.showInformationMessage(`CLike: clike.${key} = ${JSON.stringify(projectValue)} set in User settings.`);
      } else if (choice === 'Open User Settings') {
        vscode.commands.executeCommand('workbench.action.openSettings', `clike.${key}`);
      }
    });
  }
}

// Settings check at activation and on change: an invalid model shows an error now,
// not only when the next run fails.
function reportInvalidAgentModels() {
  const c = vscode.workspace.getConfiguration('clike');
  const codexModels = readCodexModelSlugs();
  for (const { id: executorId, settings: { model: key } } of AGENTS) {
    const check = validateAgentModel({ executorId, model: c.get(key, ''), codexModels });
    if (check.ok) continue;
    out.appendLine(`[CLike][agent-model] ${check.message}`);
    const fix = check.suggestion ? `Use "${check.suggestion}"` : null;
    vscode.window
      .showErrorMessage(`CLike: ${check.message}`, ...[fix, 'Open Settings'].filter(Boolean))
      .then(async (choice) => {
        if (choice === fix) {
          const inspected = c.inspect(key) || {};
          const target = inspected.workspaceFolderValue !== undefined
            ? vscode.ConfigurationTarget.WorkspaceFolder
            : inspected.workspaceValue !== undefined
              ? vscode.ConfigurationTarget.Workspace
              : vscode.ConfigurationTarget.Global;
          await c.update(key, check.suggestion, target);
        } else if (choice === 'Open Settings') {
          vscode.commands.executeCommand('workbench.action.openSettings', `clike.${key}`);
        }
      });
  }
}

function cfgChat() {
  const c = vscode.workspace.getConfiguration();
  return {
    dir: c.get('clike.chat.persistDir', '.clike/sessions'),
    maxMem: c.get('clike.chat.maxInMemoryMessages', 50),
    autoWrite: c.get('clike.chat.autoWriteGeneratedFiles', true),
  };
}

function effectiveHistoryScope(context) {
  try {
    const ui = context.workspaceState.get('clike.uiState') || {};
    return (ui.historyScope === 'allModels') ? 'allModels' : 'singleModel';
  } catch {
    return 'singleModel';
  }
}

// The value the user set (any scope), or undefined when only the package default applies.
function explicitSetting(c, key) {
  const i = typeof c.inspect === 'function' ? c.inspect(key) : null;
  if (!i) return c.get(key);
  return i.workspaceFolderValue ?? i.workspaceValue ?? i.globalValue;
}

function cfg() {
  const c = vscode.workspace.getConfiguration('clike');

  const routes = c.get('routes', {
    orchestrator: {
      code: '/agent/code',
      ragIndex: '/v1/rag/index',
      ragReIndex: '/v1/rag/reindex',
      ragSearch: '/v1/rag/search',
      health: '/health',
      chat: '/v1/chat',
      generate: '/v1/generate'
    },
    gateway: {
      models: '/v1/models',
      chatCompletions: '/v1/chat/completions',
      health: '/health'
    }
  });

  return {
    orchestratorUrl: serviceBaseUrls().orchestrator,
    gatewayUrl: serviceBaseUrls().gateway,

    optimizeFor: c.get('optimizeFor', 'capability'),
    harperTimeout: c.get('harperTimeout', 25),
    autoEvalMaxCycles: c.get('autoEval.maxCycles', 2),
    autoEvalExtraCyclesOnProgress: c.get('autoEval.extraCyclesOnProgress', 3),
    autoEvalAgentEvalChecks: c.get('autoEval.agentEvalChecks', 8),
    kitAgentEvalChecks: c.get('kit.agentEvalChecks', 6),
    evalToolsInstall: c.get('evalTools.install', 'ask'),
    finalizeVerify: c.get('finalize.verify', true),
    finalizeVerifyMaxCycles: c.get('finalize.verifyMaxCycles', 3),
    finalizeLocalCheck: c.get('finalize.localCheck', 'ask'),
    finalizeLocalCheckTimeoutMinutes: c.get('finalize.localCheckTimeoutMinutes', 30),
    autoEvalAfterKit: c.get('autoEval.afterKit', false),
    agentChatApprovals: c.get('agentChat.approvals', 'auto'),
    kitAcceptanceFirst: c.get('kit.acceptanceFirst', false),
    
    localAgentEnabled: c.get('localAgent.enabled', true),
    localAgentPreferredExecutor: c.get('localAgent.preferredExecutor', 'gpt_codex'),
    localAgentAllowEval: c.get('localAgent.allowEval', true),
    localAgentRestrictToKitPhases: c.get('localAgent.restrictToKitPhases', true),
    localAgentTimeoutMinutes: c.get('localAgent.timeoutMinutes', 30),

    claudeCodeEnabled: c.get('claudeCode.enabled', true),
    claudeCodeRestrictToKitPhases: c.get('claudeCode.restrictToKitPhases', true),
    claudeCodeEnableEval: c.get('claudeCode.enableEval', false),
    claudeCodeCommand: c.get('claudeCode.command', 'claude'),
    claudeCodeModel: c.get('claudeCode.model', 'opus'),
    claudeCodeEffort: c.get('claudeCode.effort', ''),
    claudeCodePermissionMode: c.get('claudeCode.permissionMode', 'acceptEdits'),
    claudeCodePrintModeFlag: c.get('claudeCode.printModeFlag', '-p'),
    // executor-specific timeouts apply only when set; otherwise localAgent.timeoutMinutes
    claudeCodeTimeoutMinutes: explicitSetting(c, 'claudeCode.timeoutMinutes'),

    codexEnabled: c.get('localAgent.codex.enabled', true),
    codexCommand: c.get('localAgent.codex.command', 'codex'),
    codexModel: c.get('localAgent.codex.model', 'gpt-5.5'),
    codexReasoningEffort: c.get('localAgent.codex.reasoningEffort', 'high'),
    codexSandboxMode: c.get('localAgent.codex.sandboxMode', 'auto'),
    codexTimeoutMinutes: explicitSetting(c, 'localAgent.codex.timeoutMinutes'),

    // the MCP servers an agent may load in a Harper phase run (agent-mcp-isolation.js)
    phaseMcpServers: c.get('localAgent.phaseMcpServers', ['figma']),

    opencodeEnabled: c.get('opencode.enabled', true),
    opencodeCommand: c.get('opencode.command', 'opencode'),
    opencodeModel: c.get('opencode.model', ''),
    opencodeVariant: c.get('opencode.variant', ''),
    opencodeTimeoutMinutes: explicitSetting(c, 'opencode.timeoutMinutes'),

    requireCleanGit: c.get('apply.requireCleanGit', false),
    backup: c.get('apply.backup', true),
    dryRunPreview: c.get('apply.dryRunPreview', false),

    gitAutoCommit: c.get('git.autoCommit', false),
    gitMergeOnGate: c.get('git.gitMergeOnGate', false),
    gitDeleteBranchOnMerge: c.get('git.gitDeleteBranchOnMerge', false),
    gitReturnToFeatureAfterMerge: c.get('git.gitReturnToFeatureAfterMerge', false),
    gitRemoteUrl: c.get('git.remoteUrl', ''),
    gitCommitMessage: c.get('git.commitMessage', 'clike: apply patch (AI)'),
    gitOpenPR: c.get('git.openPR', false),
    gitAutoPush: c.get('git.autoPush', false),
    gitRemote: c.get('git.remote', 'origin'),
    gitDefaultBranch: c.get('git.defaultBranch', 'main'),
    gitConventionalCommits: c.get('git.conventionalCommits', true),
    gitPushRebase: c.get('git.pushRebase', false),
    gitBranchPrefix: c.get('git.branchPrefix', 'feature'),
    gitTagPrefix: c.get('git.tagPrefix', 'harper'),
    gitPrPerReqDraftEnabled: c.get('git.prPerReqDraft.enabled', false),
    gitPrPerReqDraftUseGhCli: c.get('git.prPerReqDraft.useGhCli', true),
    gitPrBodyPath: c.get('git.prBodyPath', 'docs/harper/PR_BODY.md'),

    mcpExtensionServerEnabled: c.get('mcp.extensionServerEnabled', false),
    mcpExtensionServerHost: c.get('mcp.extensionServerHost', '127.0.0.1'),
    mcpExtensionServerPort: c.get('mcp.extensionServerPort', 55742),
    mcpExtensionServerToken: c.get('mcp.extensionServerToken', ''),

    routes,
  };
}

// The local MCP server always requires a token: the explicit setting wins
// (legacy), otherwise a random token is generated once and kept in SecretStorage.
async function getExtensionMcpToken(context) {
  const override = String(cfg().mcpExtensionServerToken || '').trim();
  if (override) return override;
  let token = await context.secrets.get(MCP_EXTENSION_TOKEN_SECRET);
  if (!token) {
    token = generateServiceToken();
    await context.secrets.store(MCP_EXTENSION_TOKEN_SECRET, token);
  }
  return token;
}

function explicitProviderForModel(model) {
  const m = String(model || '').trim();
  if (!m || m === 'auto') return '';
  if (m.includes(':')) {
    return m.split(':', 1)[0].trim().toLowerCase();
  }
  return '';
}

module.exports = {
  cfg,
  cfgChat,
  explicitSetting,
  getDefaultExecutionPreference,
  getDefaultLocalAgentExecutor,
  persistLocalAgentDefault,
  normalizeAgentDefaultInput,
  effectiveHistoryScope,
  machineScopedSettingKeys,
  reportIgnoredWorkspaceSettings,
  reportInvalidAgentModels,
  assertAgentModelValid,
  getWorkspaceRoot,
  getExtensionMcpToken,
  computeProfileHint,
  explicitProviderForModel,
  reportedIgnoredSettings,
  MCP_EXTENSION_TOKEN_SECRET,
};
