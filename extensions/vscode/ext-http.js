'use strict';
// HTTP to the CLike services (orchestrator, gateway) and the small JSON helpers of the MCP server: timeouts, auth, errors.

const { orchestratorUrl, request: serviceRequest } = require('./orchestrator-client');
const { cfg } = require('./ext-settings');
const { log, out } = require('./ext-output');
const { httpPostJsonLong, logCurrentTimeStandard } = require('./utility');

const HARPER_REQUEST_TIMEOUT_MS = 35 * 60 * 1000; // 35 minutes timeout ...maybe too long

async function callHarper(cmd, payload, headers, opts = {}) {
  const url = orchestratorUrl(`/v1/harper/${cmd}`);

  // Optionally pass opts.timeoutMs to override (e.g. "lightweight" commands)
  const timeoutMs =
    typeof opts.timeoutMs === "number"
      ? opts.timeoutMs
      : HARPER_REQUEST_TIMEOUT_MS;

  try {
    log(
      `[harper] calling ${url} cmd=${cmd} timeout=${timeoutMs}ms (custom http)`
    );
    logCurrentTimeStandard("[harper] calling");

    const res = await httpPostJsonLong(
      url,
      {
        headers,
        body: JSON.stringify(payload),
        signal: opts.signal,
      },
      timeoutMs
    );

    logCurrentTimeStandard("[harper] done");

    if (!res.ok) {
      const text = await res.text().catch(() => "<no body>");
      log(
        `[harper] ${cmd} http error ${res.status}: ${text.slice(0, 500)}`
      );
      throw new Error(
        `orchestrator ${cmd} ${res.status}: ${text.slice(0, 200)}`
      );
    }

    const json = await res.json();
    return json;
  } catch (err) {
    if (opts.signal && opts.signal.aborted) {
      // the chat's Cancel: recognisable, not a generic "fetch failed"
      log(`[harper] ${cmd} cancelled by the user`);
      const cancelled = new Error(`Harper ${cmd} cancelled`);
      cancelled.name = 'AbortError';
      throw cancelled;
    }
    logCurrentTimeStandard("[harper] fetch failed");

    const errMsg =
      typeof err?.message === "string" ? err.message : String(err);
    const causeCode =
      err?.cause && typeof err.cause === "object" ? err.cause.code : undefined;

    log(
      `[harper] fetch failed for ${cmd}: ${errMsg}` +
        (causeCode ? ` (cause.code=${causeCode})` : "") +
        (err?.stack ? `\nSTACK: ${err.stack}` : "")
    );

    throw new Error(`Harper ${cmd} fetch failed: ${errMsg}`);
  }
}

function sendMcpJson(res, status, body) {
  const raw = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(raw),
    'cache-control': 'no-store',
  });
  res.end(raw);
}

async function readRequestJson(req) {
  const chunks = [];
  for await (const chunk of req) {
    chunks.push(Buffer.from(chunk));
  }

  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) {
    return {};
  }

  return JSON.parse(raw);
}

/** ---------- HTTP ---------- */
// Resolves with { ok, status, json | text } or { ok: false, status: 0, error }; never rejects.
async function httpPostJson(urlString, bodyObj, headers = {}) {
  try {
    const res = await serviceRequest('POST', urlString, { body: bodyObj || {}, headers });
    try {
      return { ok: res.ok, status: res.status, json: JSON.parse(res.text || '{}') };
    } catch (_) {
      return { ok: res.ok, status: res.status, text: res.text };
    }
  } catch (error) {
    return { ok: false, status: 0, error };
  }
}

async function postOrchestrator(path, payload = {}) {
  const { orchestratorUrl, optimizeFor } = cfg();
  const url = `${orchestratorUrl}${path}`;
  const base = { optimize_for: optimizeFor, fallback: true };
  const body = { ...base, ...payload };
  const bodyStr = (() => { try { return JSON.stringify(body); } catch { return ''; } })();
  console.log(`[REQ] POST ${url} ct=application/json len=${bodyStr.length} keys=${Object.keys(body).join(',')}`);
  
  out.appendLine(`[REQ] POST ${url} ct=application/json len=${bodyStr.length} keys=${Object.keys(body).join(',')}`);
  const res = await httpPostJson(url, body);
  const keys = res && res.json ? Object.keys(res.json) : (res ? Object.keys(res) : []);
  out.appendLine(`[RES] POST ${url} -> ${res && res.status} keys=${(keys||[]).join(',')}`);
  console.log(`[RES] POST ${url} -> ${res && res.status} keys=${(keys||[]).join(',')}`);
  if (res && res.json && (res.json.detail || res.json.message)) {
    out.appendLine(`[RES] detail: ${(res.json.detail || res.json.message)}`);
  }

  return res;
}

async function postGateway(path, payload = {}) {
  const { gatewayUrl } = cfg();
  const url = `${gatewayUrl}${path}`;
  const b = (() => { try { return JSON.stringify(payload); } catch { return ''; } })();
  out.appendLine(`[http] POST ${url} ct=application/json len=${b.length}`);
  return await httpPostJson(url, payload);
}

// utils
async function getJson(url) {
  try {
    const r = await serviceRequest('GET', url, { timeoutMs: 15000 });
    if (!r.ok) return { status: r.status };
    try { return r.json(); } catch { return { status: r.status }; }
  } catch (e) {
    throw new Error(`GET ${url} failed: ${e.message}`);
  }
}

async function fetchJson(url, { signal } = {}) {
  const res = await serviceRequest('GET', url, { signal });
  if (!res.ok) throw new Error(`GET ${url} -> ${res.status}`);
  return res.json();
}

async function postJson(url, body, { signal } = {}) {
  const res = await serviceRequest('POST', url, { body, signal });
  // the message as before; status and body kept for a readable error (chatErrorText)
  if (!res.ok) throw Object.assign(new Error(`POST ${url} -> ${res.status} ${res.text}`), { status: res.status, body: res.text });
  return res.json();
}

/**
 * What the chat says when a cloud model answers with an error: the provider's own reason (a credit balance too
 * low, a rate limit, an unknown model) in one sentence, not the request and its JSON. Otherwise the error as is.
 */
function chatErrorText(err, model) {
  let detail = '';
  try { detail = JSON.parse(String((err && err.body) || '')).detail || ''; } catch { /* not JSON */ }
  if (detail && typeof detail !== 'string') detail = JSON.stringify(detail);
  if (!detail) return String(err && err.message ? err.message : err);
  const who = model && model !== 'auto' ? `The cloud model ${model}` : 'The cloud model';
  // the gateway's form: provider:status:kind:message
  const m = /^gateway chat failed \((\d+)\):\s*([a-z0-9_-]+):(\d+):[a-z_]*:([\s\S]*)$/i.exec(detail);
  const reason = m ? `${m[2]} ${m[3]}: ${m[4].trim()}` : detail.replace(/^gateway chat failed[^:]*:\s*/i, '').trim();
  return `${who} answered with an error — ${reason}\nChoose another model, or set Execution to agent.`;
}

// Soft timeout on the extension side
async function withTimeout(promise, ms) {
  let to;
  const t = new Promise((_, rej) => {
    to = setTimeout(() => rej(new Error(`Timeout after ${ms}ms`)), ms);
  });
  try {
    return await Promise.race([promise, t]);
  } finally {
    clearTimeout(to);
  }
}

module.exports = {
  chatErrorText,
  fetchJson,
  postJson,
  getJson,
  httpPostJson,
  postGateway,
  postOrchestrator,
  callHarper,
  withTimeout,
  readRequestJson,
  sendMcpJson,
  HARPER_REQUEST_TIMEOUT_MS,
};
