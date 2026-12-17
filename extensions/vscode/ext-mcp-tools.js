'use strict';
// The tools of the extension's operational MCP server (names, descriptions, input schemas).

const { AGENT_ALIASES } = require('./agent-registry');

function extensionMcpToolsList() {
  return [
    {
      name: 'clike_extension_status',
      description: 'Read local CLike extension operational state and next Harper action.',
      inputSchema: {
        type: 'object',
        properties: {},
      },
    },
    {
      name: 'harper_next_action',
      description: 'The next eligible REQ: an in-progress one, else the first open REQ whose dependencies are done; blocked when every open REQ waits for dependencies; finalize_only when all are done.',
      inputSchema: {
        type: 'object',
        properties: {},
      },
    },
    {
      name: 'harper_run_phase',
      description: 'Run a CLike Harper phase through the governed extension flow (same lock, gate and write policy as the chat) and return its outcome: files written and warnings, or the eval/gate verdict. Waits up to wait_seconds (default 50); a longer run returns status=running and a run_id for harper_run_status. await=false only dispatches.',
      inputSchema: {
        type: 'object',
        properties: {
          phase: { type: 'string', enum: ['idea', 'spec', 'plan', 'kit', 'eval', 'gate', 'finalize'] },
          req_id: { type: 'string' },
          text: { type: 'string', description: 'request text, as typed after the command in the chat' },
          extend: { type: 'boolean', description: 'with phase idea: /idea --extend, the next release (inputs from docs/inputs/vN/)' },
          release: { type: 'string', description: 'with extend: target release, e.g. v2' },
          dry_run: { type: 'boolean', description: 'with extend: write only the EXTEND report' },
          attachments: { type: 'array', items: { type: 'string' }, description: 'workspace-relative files to attach (e.g. docs/inputs/brief.docx). /idea needs a source: these attachments, or the files already in docs/inputs/ (docs/reference/ for background)' },
          methodology: { type: 'string', enum: ['bmad'] },
          agent: { type: 'string', description: 'BMAD role (analyst, pm, architect, ux, developer, qa, tech-writer)' },
          confirm: { type: 'boolean', description: 'answer yes to the confirmations the chat would ask (e.g. /finalize with REQs not promoted); without it such a run stops with the reason' },
          wait_seconds: { type: 'number' },
          await: { type: 'boolean', description: 'false: start and return the run_id at once' },
        },
        required: ['phase'],
      },
    },
    {
      name: 'eval_run',
      description: 'Run the canonical eval of a REQ in the CLike sandbox and return the verdict and failed checks. fix=true runs the governed auto-eval (KIT repair from the real failures, tests locked) and returns the report of the last eval plus auto_eval {outcome: pass|stopped, cycles, reason}; hint guides the repair.',
      inputSchema: {
        type: 'object',
        properties: {
          req_id: { type: 'string' },
          fix: { type: 'boolean' },
          hint: { type: 'string' },
          wait_seconds: { type: 'number' },
        },
        required: ['req_id'],
      },
    },
    {
      name: 'gate_check',
      description: 'Run the CLike promotion gate of a REQ (checks, regression of promoted REQs, required outputs) and return the decision. No overrides from MCP.',
      inputSchema: {
        type: 'object',
        properties: { req_id: { type: 'string' }, wait_seconds: { type: 'number' } },
        required: ['req_id'],
      },
    },
    {
      name: 'harper_run_status',
      description: 'Status and outcome of a phase started with harper_run_phase / eval_run / gate_check (status running|done|failed).',
      inputSchema: {
        type: 'object',
        properties: { run_id: { type: 'string' } },
        required: ['run_id'],
      },
    },
    {
      name: 'harper_init',
      description: '/init of the folder open in VS Code, in place: creates docs/harper, .clike, runs and the Harper templates; existing files are kept. Run it once, in a folder under CLIKE_PROJECTS_DIR.',
      inputSchema: { type: 'object', properties: {} },
    },
    {
      name: 'cancel_run',
      description: 'Cancel a phase started over MCP (same as the chat Cancel): the running agent or request is stopped.',
      inputSchema: {
        type: 'object',
        properties: { run_id: { type: 'string' } },
        required: ['run_id'],
      },
    },
    {
      name: 'harper_autopilot',
      description: 'The /autopilot of the chat: every REQ of the plan unattended, in dependency order (kit, eval with fix, gate), with the executor configured in VS Code and the same locks, gate and audit. A REQ that needs the developer is parked with its reason and the independent REQs go on; quota/rate limits wait and retry. start returns at once (it runs for hours); status: running, current step, promoted, parked with reasons, next; stop: after the current step. Report: runs/autopilot/report.md. It stops before finalize.',
      inputSchema: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['start', 'status', 'stop'] },
          max_reqs: { type: 'number', description: 'with start: stop after this many promoted REQs (0 = all)' },
          executor: { type: 'string', enum: ['cloud', ...AGENT_ALIASES], description: 'with start: the KIT/repair executor for this run (default: as configured in VS Code; restored at the end)' },
          methodology: { type: 'string', enum: ['bmad'], description: 'with start: BMAD developer for the KIT, QA advisory for the eval' },
        },
        required: ['action'],
      },
    },
    {
      name: 'harper_kit_next',
      description: 'Find the next eligible REQ and dispatch /kit <REQ-ID>. If all REQs are done, returns finalize_only.',
      inputSchema: {
        type: 'object',
        properties: {},
      },
    },
    {
      name: 'harper_continue_loop',
      description: 'Continue the Harper loop on the next eligible REQ with phase kit/eval/gate, or finalize if all REQs are done.',
      inputSchema: {
        type: 'object',
        properties: {
          phase: { type: 'string', enum: ['kit', 'eval', 'gate'] },
        },
      },
    },
    {
      name: 'rag_reindex',
      description: 'Reindex workspace files into RAG using the extension collector. Default glob is docs/**/*.',
      inputSchema: {
        type: 'object',
        properties: {
          glob: { type: 'string' },
        },
      },
    },
    {
      name: 'rag_docs_status',
      description: 'Check whether docs/* content exists in project RAG.',
      inputSchema: {
        type: 'object',
        properties: {
          project_id: { type: 'string' },
        },
      },
    },
    {
      name: 'rag_docs_reindex_if_empty',
      description: 'If docs RAG context is empty, reindex docs/**/* through the extension.',
      inputSchema: {
        type: 'object',
        properties: {
          project_id: { type: 'string' },
        },
      },
    },
  ];
}

module.exports = {
  extensionMcpToolsList,
};
