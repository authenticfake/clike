// OpenCode and CLike's model catalog. The orchestrator turns the catalog's local models into OpenCode
// configuration (GET /v1/agents/opencode/config, clike.opencode_config.v1); CLike passes it in
// OPENCODE_CONFIG_CONTENT whenever it starts OpenCode, so `clike/<catalog name>` is an OpenCode model
// with the catalog's sampling and limits, and nothing is written in the user's own OpenCode files.
// The same environment lists the models (`opencode models`), so the Agent model menu shows exactly
// what OpenCode accepts: its own providers and the catalog's.
'use strict';

const { execFile } = require('child_process');

const TTL_MS = 60 * 1000;
let configCache = { at: 0, doc: null };
let modelsCache = { at: 0, key: '', result: null };

/** The catalog's OpenCode configuration ({config, models}), cached for a minute; null when unavailable. */
async function fetchOpencodeConfig(fetchJson, orchestratorUrl, { force = false } = {}) {
  if (!force && configCache.doc && Date.now() - configCache.at < TTL_MS) return configCache.doc;
  try {
    const doc = await fetchJson(`${orchestratorUrl}/v1/agents/opencode/config`);
    if (doc && doc.schema_version === 'clike.opencode_config.v1' && doc.config && typeof doc.config === 'object') {
      configCache = { at: Date.now(), doc };
      return doc;
    }
  } catch {
    // services down: OpenCode still runs with its own providers
  }
  return configCache.doc;
}

/**
 * What OpenCode may do in a chat mode, as its permission configuration (the same governance as the other
 * agents): Free reads only; Coding and Harper free text write only under the output root; no command,
 * no web fetch. A path pattern is relative to the project (a git repository); elsewhere it matches
 * nothing and every write is refused.
 */
function opencodeModePermission(mode, outputRoot = '') {
  const root = String(outputRoot || '').replace(/\\/g, '/').replace(/^\.?\/+|\/+$/g, '');
  const writable = (mode === 'coding' || mode === 'harper') && root && !root.split('/').includes('..');
  // the generated area (generated/), not only this message's folder: a conversation goes on improving the
  // files of an earlier message, and a smaller model reuses that folder (denied, it retried for minutes)
  const area = root.split('/')[0];
  return {
    edit: writable ? { '*': 'deny', [`${area}/**`]: 'allow' } : 'deny',
    bash: 'deny',
    webfetch: 'deny',
  };
}

/**
 * OPENCODE_CONFIG_CONTENT with the catalog's providers. A value the user already exports is kept and
 * wins on a provider clash (their providers are theirs); one that is not JSON is left alone, untouched.
 * A `permission` from CLike (the chat mode's governance) always wins: it is not the user's to widen; so do
 * the `mcp` servers a Harper phase run leaves out.
 */
function opencodeEnv(doc, baseEnv = process.env, { permission = null, mcp = null } = {}) {
  const ours = (doc && doc.config && doc.config.provider) || {};
  if (!Object.keys(ours).length && !permission && !mcp) return {};
  let theirs = {};
  const existing = String((baseEnv && baseEnv.OPENCODE_CONFIG_CONTENT) || '').trim();
  if (existing) {
    try {
      theirs = JSON.parse(existing);
    } catch {
      return {};
    }
    if (!theirs || typeof theirs !== 'object' || Array.isArray(theirs)) return {};
  }
  const merged = { ...theirs, provider: { ...ours, ...(theirs.provider || {}) } };
  if (permission) merged.permission = permission;
  // a Harper phase run: the MCP servers left out (agent-mcp-isolation.js) win over the user's entries
  if (mcp) merged.mcp = { ...(theirs.mcp || {}), ...mcp };
  return { OPENCODE_CONFIG_CONTENT: JSON.stringify(merged) };
}

/**
 * The models OpenCode accepts with this environment: {models: [...]} | {error: 'not_installed' | 'failed', detail}.
 * Cached for a minute per command and configuration.
 */
function listOpencodeModels({ command = 'opencode', env = {}, force = false, run = execFile } = {}) {
  const key = `${command}\n${env.OPENCODE_CONFIG_CONTENT || ''}`;
  if (!force && modelsCache.result && modelsCache.key === key && Date.now() - modelsCache.at < TTL_MS) {
    return Promise.resolve(modelsCache.result);
  }
  return new Promise((resolve) => {
    run(command, ['models'], { env: { ...process.env, ...env }, timeout: 20000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => {
      let result;
      if (err && err.code === 'ENOENT') {
        result = { error: 'not_installed', detail: `${command} is not on the PATH` };
      } else if (err) {
        result = { error: 'failed', detail: String(err.message || err).slice(0, 300) };
      } else {
        const models = String(stdout || '').split(/\r?\n/).map((l) => l.trim()).filter((l) => /^[\w.-]+\/\S+$/.test(l));
        // the catalog's first: they are the ones CLike configured
        models.sort((a, b) => Number(!a.startsWith('clike')) - Number(!b.startsWith('clike')));
        result = { models };
      }
      // only a list is kept: a missing OpenCode is looked for again next time (just installed, PATH fixed)
      if (result.models) modelsCache = { at: Date.now(), key, result };
      resolve(result);
    });
  });
}

/** One line for the user when OpenCode cannot be used, or ''. */
function opencodeProblem(result, command = 'opencode') {
  if (!result || !result.error) return '';
  if (result.error === 'not_installed') {
    return `OpenCode is not installed (${command} is not on the PATH): install it with \`npm i -g opencode-ai\`, ` +
      'or set clike.opencode.command to its path.';
  }
  return `OpenCode did not list its models (${result.detail}): run \`${command} models\` in a terminal to see why.`;
}

function _resetForTests() {
  configCache = { at: 0, doc: null };
  modelsCache = { at: 0, key: '', result: null };
}

module.exports = { fetchOpencodeConfig, opencodeEnv, opencodeModePermission, listOpencodeModels, opencodeProblem, _resetForTests };
