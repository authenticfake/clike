'use strict';
// Which Harper phases a local agent runs, and the eval summaries and telemetry of their runs.

const { reportCounts } = require('./cockpit-state');
const { persistTelemetryVSCode } = require('./telemetry');
const { log } = require('./ext-output');

// Harper phases that can run through the orchestrator-owned local-agent package
// path. Early document phases (idea/spec/plan) and the existing
// kit/finalize/extend actuator phases share the exact same dispatch.
const LOCAL_AGENT_ELIGIBLE_PHASES = new Set([
  'idea',
  'spec',
  'plan',
  'kit',
  'finalize',
  'extend',
]);
// Local-agent phases that are not REQ-scoped. They operate on the solution as a
// whole and use 'SOLUTION' as the agent req id.
const NO_REQ_LOCAL_AGENT_PHASES = new Set([
  'idea',
  'spec',
  'plan',
  'finalize',
  'extend',
]);
// Local-agent phases whose only outputs are canonical Harper documents under
// docs/harper. They share the extend-style collection/validation flow.
const DOCUMENT_LOCAL_AGENT_PHASES = new Set(['idea', 'spec', 'plan']);
/** Modal confirmation, or for an MCP / autopilot run the caller's confirm flag (nobody is there to click). */
// The usage of each local-agent run, by run id, until the run ends: a run CLike rejects or that fails
// after the agent worked is recorded in the telemetry too (its tokens and time were spent). A finalize
// rejected after 35 minutes of agent work left no telemetry line.
const agentRunTelemetry = new Map();

function isLocalAgentEligiblePhase(phase) {
  return LOCAL_AGENT_ELIGIBLE_PHASES.has(String(phase || '').trim().toLowerCase());
}

function isNoReqLocalAgentPhase(phase) {
  return NO_REQ_LOCAL_AGENT_PHASES.has(String(phase || '').trim().toLowerCase());
}

function isDocumentLocalAgentPhase(phase) {
  return DOCUMENT_LOCAL_AGENT_PHASES.has(String(phase || '').trim().toLowerCase());
}

// clike.kit.agentEvalChecks as the orchestrator accepts it: a whole number 0..12 (a value edited by
// hand out of range or with a fraction would make every /kit fail with 422)
function kitEvalChecks(value) {
  const n = Math.floor(Number(value ?? 6));
  return Number.isFinite(n) ? Math.min(12, Math.max(0, n)) : 6;
}

function summarizeEvalReport(report) {
  const r = report || {};
  return {
    status: r.status || null,
    gate: r.gate || null,
    reason_code: r.reason_code || null,
    passed: r.passed ?? null,
    counts: reportCounts(r),
    failed_checks: (Array.isArray(r.cases) ? r.cases : []).filter(c => !c.passed).map(c => c.name),
    regression_failures: r.regression_failures || [],
    review_required: !!r.review_required,
  };
}

async function recordFailedAgentRun(wsroot, projectId, runId, phase, errText) {
  const t = agentRunTelemetry.get(runId);
  agentRunTelemetry.delete(runId);
  if (!t) return;
  const rejected = /^Orchestrator rejected local-agent result:/i.test(String(errText || ''));
  try {
    await persistTelemetryVSCode(wsroot, projectId, runId, phase, {
      ...t,
      outcome: { status: rejected ? 'REJECTED' : 'FAILED', reason: String(errText || '').slice(0, 300) },
    });
  } catch (e) {
    log(`[telemetry] failed agent run not recorded: ${e?.message || e}`);
  }
}

module.exports = {
  isDocumentLocalAgentPhase,
  isLocalAgentEligiblePhase,
  isNoReqLocalAgentPhase,
  kitEvalChecks,
  summarizeEvalReport,
  recordFailedAgentRun,
  LOCAL_AGENT_ELIGIBLE_PHASES,
  NO_REQ_LOCAL_AGENT_PHASES,
  DOCUMENT_LOCAL_AGENT_PHASES,
  agentRunTelemetry,
};
