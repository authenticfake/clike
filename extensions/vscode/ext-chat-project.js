'use strict';
// The chat's project messages: /init (a new CLike project, or CLike added to a folder in place) and /adopt
// (an existing codebase taken into Harper).

const adoptLib = require('./adopt');
const fsSync = require('fs');
const path = require('path');
const vscode = require('vscode');
const { cfg, getWorkspaceRoot } = require('./ext-settings');
const { appendSessionJSONL, nowIso } = require('./ext-session-log');
const { postEvalChecks } = require('./api');
const { request: serviceRequest } = require('./orchestrator-client');
const { getProjectId } = require('./utility');
const { out } = require('./ext-output');
const { ensureDir, isDirEmpty, pathExists, writeFileUtf8, writeJson } = require('./ext-files');
const { PROPOSALS_DIR, copyTemplateTree, mergeGitignore, teamProcessRedirect } = require('./init-merge');
const { isTextFile } = require('./ext-attachments');
const { syncAgentSkills } = require('./agent-skills');
const { CHAT_NEXT } = require('./ext-chat-context');

async function handleAdopt(chat, msg, turn) {
  const { context, ensureToolsForEval, panel } = chat;
  // /adopt: an existing project brought into CLike (adopt.js). Deterministic, no model: the same
  // for cloud and local agents. Writes only CLike's files: .clike/project.json, runs/adopt/, the report.
  // every line of /adopt in the chat and in its history (one write at a time): a reload keeps the outcome
  let saved = Promise.resolve();
  const say = (text) => {
    panel.webview.postMessage({ type: 'echo', message: text });
    // the chat shows the history of the model it uses: the lines are saved under it
    const model = (context.workspaceState.get('clike.uiState') || {}).model || 'auto';
    saved = saved.then(() => appendSessionJSONL('harper', { ts: Date.now(), role: 'system', content: text, model, attachments: [] })).catch(() => {});
  };
  const done = () => panel.webview.postMessage({ type: 'busy', on: false, force: true });
  // what /adopt wrote, in the Files tab (the report opened in the editor)
  const showFiles = (root, rels, open = '') => {
    panel.webview.postMessage({ type: 'files', data: rels.filter((r) => fsSync.existsSync(path.join(root, ...r.split('/')))).map((r) => ({ path: r })), activate: true });
    // a report to read, not to edit: the Markdown preview (read-only), beside the chat
    if (open) {
      const uri = vscode.Uri.file(path.join(root, ...open.split('/')));
      const show = /\.md$/i.test(open)
        ? vscode.commands.executeCommand('markdown.showPreview', uri)
        : vscode.window.showTextDocument(uri, { preview: true, preserveFocus: true });
      Promise.resolve(show).then(() => {}, () => {});
    }
  };
  const ws = getWorkspaceRoot();
  let guard = null;
  const ownFiles = {};
  // CLike never changes a project file: what changed outside its own files and the root README while
  // /adopt ran (an editor, another agent working in the project, or the run) is reported, left as it is
  const reported = new Set();
  const restoreProject = () => {
    let changed = [];
    if (guard) {
      try { changed = adoptLib.guardChanges(ws.fsPath, guard).filter((rel) => !reported.has(rel)); } catch (e) { say(`⚠ /adopt: the project files could not be checked (${String(e?.message || e).slice(0, 200)}).`); }
    }
    for (const rel of changed) reported.add(rel);
    if (changed.length) {
      say(`ℹ /adopt: ${changed.length} project file(s) changed while the adoption ran — left as they are (CLike never changes them; ` +
        `if one is not yours, the adoption's agent wrote it: git diff shows it): ${changed.slice(0, 10).join(', ')}${changed.length > 10 ? ', …' : ''}.`);
    }
    // the survey report and the code map are CLike's own documents: a run that changed them gets them back
    const own = [];
    for (const [rel, text] of Object.entries(ownFiles)) {
      const abs = path.join(ws.fsPath, ...rel.split('/'));
      let now = null;
      try { now = fsSync.readFileSync(abs, 'utf8'); } catch { /* deleted */ }
      if (now !== text) { fsSync.mkdirSync(path.dirname(abs), { recursive: true }); fsSync.writeFileSync(abs, text); own.push(rel); }
    }
    if (own.length) say(`ℹ /adopt: CLike's ${own.join(' and ')} put back as CLike wrote them.`);
  };
  try {
    if (!ws) { say('✖ /adopt: open the project folder in VS Code first.'); return done(); }
    const root = ws.fsPath;
    const projectPath = path.join(root, '.clike', 'project.json');
    if (!fsSync.existsSync(projectPath)) { say('ℹ /adopt: run /init first — it adds CLike to this folder, in place, keeping every file.'); return done(); }
    guard = adoptLib.guardSnapshot(root);
    if (!guard) say('ℹ /adopt: no git here — CLike writes only docs/harper/, .clike/, runs/ and the root README; a change elsewhere cannot be reported.');
    await appendSessionJSONL('harper', { ts: Date.now(), role: 'user', content: `▶ ADOPT${msg.area ? ` --area ${msg.area}` : ''}${msg.dryRun ? ' --dry-run' : ''}`, model: (context.workspaceState.get('clike.uiState') || {}).model || 'auto', attachments: [] });
    say('▶ /adopt: survey of the project (areas, stack, roots, commands, runtimes, CI, documentation, git)…');
    const found = adoptLib.survey(root);
    // the areas as .clike/project.json has them (what the developer corrected or declared stays and is used)
    let meta = {};
    try { meta = JSON.parse(fsSync.readFileSync(projectPath, 'utf8')); } catch { /* template */ }
    const mergedMeta = adoptLib.mergeProjectAreas(meta, found.areas);
    found.areas = adoptLib.effectiveAreas(found.areas, mergedMeta.areas);
    const area = String(msg.area || '').trim();
    const picked = area ? found.areas.filter((a) => a.root === area || a.name === area) : found.areas;
    if (area && !picked.length) {
      say(`✖ /adopt: no area "${area}". Areas: ${found.areas.map((a) => `${a.name} (${a.root})`).join(', ') || 'none'}.`);
      return done();
    }
    say(`ℹ /adopt: ${found.areas.length} area(s) — ${found.areas.map((a) => `${a.root} (${a.stack})`).join(', ') || 'the repository root is one project'}; ` +
      `${found.docs.length} document(s); ${found.ci.length} CI workflow(s); ${found.git ? `${found.git.commits} commit(s)` : 'no git'}.`);
    const reportRel = `docs/harper/ADOPT_${new Date().toISOString().slice(0, 10)}.md`;
    const writeReport = (opts) => {
      fsSync.mkdirSync(path.join(root, 'docs', 'harper'), { recursive: true });
      fsSync.writeFileSync(path.join(root, ...reportRel.split('/')), adoptLib.reportMarkdown(found, { area, ...opts }));
    };
    if (msg.dryRun) {
      writeReport({ dryRun: true });
      say(`✔ /adopt --dry-run: report ${reportRel} (nothing else written).`);
      showFiles(root, [reportRel], reportRel);
      return done();
    }
    // the areas, in CLike's own settings (a root or command the developer corrected stays)
    fsSync.writeFileSync(projectPath, `${JSON.stringify(mergedMeta, null, 2)}\n`);
    // the baseline: the checks each (picked) area already has, as its team runs them, in the sandbox
    let baseline = null;
    const profile = adoptLib.baselineProfile(picked);
    if (profile.checks.length) {
      const full = path.join(root, ...adoptLib.BASELINE_PROFILE.split('/'));
      fsSync.mkdirSync(path.dirname(full), { recursive: true });
      fsSync.writeFileSync(full, `${JSON.stringify(profile, null, 2)}\n`);
      say(`▶ /adopt: baseline in the CLike eval sandbox — ${profile.checks.map((c) => c.id).join(', ')} (installs and test suites: minutes)…`);
      try {
        await ensureToolsForEval(null, { profile: adoptLib.BASELINE_PROFILE });
        baseline = await postEvalChecks(adoptLib.BASELINE_PROFILE, ws, adoptLib.BASELINE_ID, []);
        say(`${baseline?.passed ? '✔' : 'ℹ'} /adopt baseline: ${(baseline?.cases || []).filter((c) => !String(c.name).startsWith('env::')).map((c) => `${c.name} ${c.passed ? 'PASS' : 'FAIL'}`).join(', ')}`);
      } catch (e) {
        say(`⚠ /adopt: the baseline could not run (${String(e?.message || e).slice(0, 300)}); the report says so.`);
      }
    }
    // the code map of every area (the contracts between them too): what exists, by the code
    const mapped = adoptLib.codeMaps(root, found.areas);
    fsSync.mkdirSync(path.join(root, 'docs', 'harper'), { recursive: true });
    fsSync.writeFileSync(path.join(root, ...adoptLib.CODEMAP.split('/')), `${mapped.markdown}\n`);
    // the project memory: the documentation, the code map and the code of the areas adopted now —
    // a cloud model and every later phase cite them by path (a local agent reads the files too)
    let indexed = 0;
    const docItems = adoptLib.memoryItems(root, [...found.docs, adoptLib.CODEMAP]);
    const items = [...docItems, ...adoptLib.sourceItems(root, picked)];
    say(`▶ /adopt: project memory — ${docItems.length} document(s) and ${items.length - docItems.length} source file(s)…`);
    for (let i = 0; i < items.length;) {
      // batches of at most 40 files and ~1.5M characters
      const batch = [];
      let chars = 0;
      while (i < items.length && batch.length < 40 && (chars === 0 || chars + items[i].text.length <= 1500000)) { chars += items[i].text.length; batch.push(items[i]); i += 1; }
      let res = null;
      try {
        const r = await serviceRequest('POST', `${cfg().orchestratorUrl}/v1/rag/index`, { body: { project_id: getProjectId(), items: batch }, timeoutMs: 600000 });
        if (!r.ok) throw new Error(`${r.status} ${String(r.text || '').slice(0, 200)}`);
        res = r.json();
        if (res && res.ok === false) throw new Error(res.error || res.error_type || 'the index was skipped');
      } catch (e) {
        say(`⚠ /adopt: project memory indexing stopped at ${indexed}/${items.length} (${String(e?.message || e).slice(0, 200)}).`);
        break;
      }
      indexed += batch.length;
    }
    writeReport({ baseline, indexed });
    const message = `✔ /adopt survey: areas in .clike/project.json, code map ${adoptLib.CODEMAP}, ${indexed}/${items.length} file(s) in the project memory, ` +
      `baseline ${baseline ? String(baseline.status || (baseline.passed ? 'PASS' : 'FAIL')) : 'not run'}. Report ${reportRel}.`;
    say(message);
    showFiles(root, [reportRel, adoptLib.CODEMAP, '.clike/project.json', adoptLib.BASELINE_PROFILE], reportRel);
    // the analysis: the Harper documents as the project is, the capability REQs — by the model the chat
    // uses (cloud or local agent), through the same cascade as /idea --extend
    const planPath = path.join(root, 'docs', 'harper', 'plan.json');
    let plan = {};
    try { plan = JSON.parse(fsSync.readFileSync(planPath, 'utf8')); } catch { /* the /init template or none */ }
    const notAdoptable = adoptLib.adoptablePlan(plan, picked);
    if (notAdoptable) {
      say(`ℹ /adopt: no analysis — ${notAdoptable}.`);
      return done();
    }
    if (!picked.length) {
      say('ℹ /adopt: no area to analyse (the repository root is one project): declare it as an area in .clike/project.json, then run /adopt again.');
      return done();
    }
    // a run that stopped before its analysis left the baseline REQ of the area: written anew
    const kept = adoptLib.keptReqs(plan, picked);
    const base = adoptLib.baselineReqs(picked, baseline, kept);
    fsSync.mkdirSync(path.dirname(planPath), { recursive: true });
    fsSync.writeFileSync(planPath, `${JSON.stringify({ ...plan, snapshot: { total: kept.length + base.reqs.length }, reqs: [...kept, ...base.reqs] }, null, 2)}\n`);
    for (const [id, ltc] of Object.entries(base.ltcs)) {
      const p = path.join(root, 'runs', 'kit', id, 'ci', 'LTC.json');
      fsSync.mkdirSync(path.dirname(p), { recursive: true });
      fsSync.writeFileSync(p, `${JSON.stringify(ltc, null, 2)}\n`);
    }
    for (const rel of [reportRel, adoptLib.CODEMAP]) {
      try { ownFiles[rel] = fsSync.readFileSync(path.join(root, ...rel.split('/')), 'utf8'); } catch { /* not written */ }
    }
    say(`▶ /adopt: analysis of ${picked.map((a) => a.name).join(', ')} — IDEA, SPEC (with use cases), PLAN with the capability REQs, TECH_CONSTRAINTS, lane guides, HOWTO_RUN and the root README integrated (baseline REQs ${base.reqs.map((r) => r.id).join(', ')} already written)…`);
    done();
    await chat.host.clikeRunChatMessage({
      type: 'harperRun', cmd: 'extend', extendMode: 'adopt', attachments: [],
      __adopt: {
        areas: picked, baselineIds: base.reqs.map((r) => r.id), surveyReport: reportRel, baseline, restoreProject,
        // a second area adds to the documents of the first: what they say stays, the team's README lines too
        adoptedBefore: adoptLib.adoptedAreas({ reqs: kept }), originalReadme: adoptLib.originalReadme(root),
        documents: adoptLib.contextDocuments(root, found, picked, reportRel, 6000, { maps: mapped.maps }),
      },
    });
    restoreProject();
    return;
  } catch (e) {
    say(`✖ /adopt failed: ${String(e?.message || e)}`);
  }
  restoreProject();
  return done();
}

// returns CHAT_NEXT when the message goes on to the next handlers
async function handleHarperInit(chat, msg, turn) {
  const { context, panel } = chat;
  try {
    let name = (msg.name || '').trim();
    const passedPath = (msg.path || '').trim();   // optional positional
    let force = !!msg.force;
    // /init with no parameters: the folder open in VS Code, in place (as /init <name> <parent> --force)
    if (!name && getWorkspaceRoot()) {
      name = path.basename(getWorkspaceRoot().fsPath);
      msg.__inPlace = true;
      force = true;
    }
    out.appendLine(`[harperInit] recv name: ${name} path ${passedPath} force ${force}`);

    out.appendLine(`[harperInit] recv name: ${(!name)}`);

    if (!name) {
      panel.webview.postMessage({ type: 'error', message: 'Project name is required: /init <project_name> [<path>] [--force]' });
      panel.webview.postMessage({ type: 'busy', on: false });
      return;
    }
    const projectId = String(name)
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '')
      .replace(/^-+|-+$/g, '');

    if (!projectId) {
      panel.webview.postMessage({ type: 'error', message: 'Unable to derive a valid project_id from project name.' });
      panel.webview.postMessage({ type: 'busy', on: false });
      return;
    }

    const templateVars = {
      '${project.name}': name,
      '${project.id}': projectId,
      '${project.rag_namespace}': projectId,
    };

    // choose the parent folder (MCP: the open workspace itself, initialized in place)
    let parentUri = null;
    if (msg.__inPlace) {
      parentUri = vscode.Uri.file(path.dirname(getWorkspaceRoot().fsPath));
    } else if (passedPath) {
      parentUri = vscode.Uri.file(path.resolve(passedPath));
    } else {
      const pick = await vscode.window.showOpenDialog({
        canSelectFiles: false, canSelectFolders: true, canSelectMany: false,
        openLabel: 'Select parent folder for new workspace'
      });
      if (!pick || !pick.length) {
        panel.webview.postMessage({ type: 'busy', on: false });
        return;
      }
      parentUri = pick[0];
    }

    const targetDir = path.join(parentUri.fsPath, name);
    const exists = await pathExists(targetDir);
    if (exists && !(await isDirEmpty(targetDir)) && !force) {
      panel.webview.postMessage({ type: 'error', message: `Target not empty: ${targetDir}. Use --force to add CLike to it (existing files are kept).` });
      panel.webview.postMessage({ type: 'busy', on: false });
      return;
    }

    // a repository with its own review / PR / CI process keeps it: CLike's become proposals
    const processRedirect = teamProcessRedirect(targetDir);
    // folder structure
    const docRoot = path.join(targetDir, 'docs', 'harper');
    await ensureDir(path.join(targetDir, '.clike'));

    await ensureDir(path.join(targetDir, 'runs'));
    await ensureDir(docRoot);

    // Copy template files
    //const extRoot = vscode.extensions.getExtension('publisher.clike').extensionPath;
    const extRoot = context.extensionPath;
    
    const templatesDir = path.join(extRoot, 'templates', 'harper-init');
    // Never overwrites: in a non-empty folder (--force) only the missing template files are added.
    const copied = copyTemplateTree(templatesDir, targetDir, { vars: templateVars, isText: isTextFile, redirect: processRedirect });
    if (copied.proposed.length) {
      panel.webview.postMessage({ type: 'echo', message: `ℹ /init: the repository already has its own review / PR / CI process, so CLike did not add ${copied.proposed.join(', ')} — they are proposals in ${PROPOSALS_DIR}/ (copy them if you want them).` });
    }
    // the CLike skills as native skills of the local agents, the CLike rules in CLAUDE.md /
    // AGENTS.md and the eval guard hook (same skills as the cloud prompt)
    try {
      const synced = syncAgentSkills(targetDir);
      if (synced.skills.length) {
        panel.webview.postMessage({ type: 'echo', message: `🧩 /init: ${synced.skills.length} CLike skills installed for the local agents (.claude/skills, .agents/skills), CLike rules in CLAUDE.md and AGENTS.md, eval guard hook in .claude/settings.json.` });
      }
      if (synced.skipped.length) out.appendLine(`[agentSkills] skipped ${JSON.stringify(synced.skipped)}`);
    } catch (e) {
      out.appendLine(`[agentSkills] not installed: ${e?.message || e}`);
    }
    if (copied.kept.length) {
      out.appendLine(`[harperInit] kept ${copied.kept.length} existing file(s): ${copied.kept.join(', ')}`);
      panel.webview.postMessage({ type: 'echo', message: `ℹ /init kept ${copied.kept.length} existing file(s) unchanged (${copied.kept.slice(0, 8).join(', ')}${copied.kept.length > 8 ? ', …' : ''})` });
    }

    // file seed: an existing .gitignore keeps its rules and gets only the missing CLike ones
    const gitignorePath = path.join(targetDir, '.gitignore');
    const clikeIgnoreRules = [
      // no indentation: a leading space is part of a .gitignore pattern
      'node_modules/',
      'dist/',
      '.vscode/',
      '.env',
      '.env.*',
      '!.env.example',
      // runs/kit/<REQ>/ is committed by the phase commits (the REQ candidate): only the
      // eval scratch, installed dependencies and temporary stages are ignored
      'runs/eval/',
      'runs/context/',
      'runs/**/node_modules/',
      'runs/**/.tmp/',
      'runs/**/.npm-cache/',
      'runs/**/.venv/',
      // eval outputs, rewritten at every run: tracked, they keep the tree dirty and block
      // the switch to the next REQ branch
      'runs/**/ci/reports/',
      'runs/**/reports/',
      'local-eval-workspaces/',
      '*.log',
      // CLike local state: chat sessions and telemetry stay on this machine
      '.clike/sessions/',
      '.clike/telemetry/',
      // eval checks served to a local agent during a repair (removed when it ends)
      '.clike/eval-check/',
      '.clike/bin/',
      // the /init hand-off (it names the folder of this machine): local, never in the repository
      '.clike/last_init_summary*.json',
    ];
    const existingIgnore = fsSync.existsSync(gitignorePath) ? fsSync.readFileSync(gitignorePath, 'utf8') : null;
    await writeFileUtf8(gitignorePath, mergeGitignore(existingIgnore, clikeIgnoreRules).text);

    // handoff for the bubble in the new workspace
    const summary = {
      project_name: name,
      created_at: nowIso(),
      targetDir,
      doc_root: 'docs/harper',
      files_created: [
        'README.md',
        '.gitignore',
        '.clike/policy.yaml',
        '.clike/capabilities.yaml',
        '.clike/context.yaml',
        'docs/inputs/',
        'docs/harper/ux/',
        'docs/reference/',
        '.clike/project.json',
        '.clike/skills/eval-contract-writer/SKILL.md',
        '.clike/skills/journey-*/SKILL.md',
        '.clike/skills/gate-risk-reviewer/SKILL.md',
        '.clike/skills/vendor/bmad/README.md',
        '.clike/skills/vendor/bmad/manifest.json',
        '.clike/skills/vendor/bmad/prd-shaping/SKILL.md',
        '.clike/skills/vendor/bmad/epic-framing/SKILL.md',
        '.clike/skills/vendor/bmad/acceptance-modeling/SKILL.md',
        '.clike/skills/vendor/bmad/ux-flow-modeling/SKILL.md',
        '.clike/skills/vendor/bmad/architecture-readiness/SKILL.md',
        '.clike/skills/vendor/bmad/story-readiness/SKILL.md',
        '.clike/skills/vendor/bmad/dev-story-execution/SKILL.md',
        '.clike/skills/vendor/bmad/qa-risk-review/SKILL.md',
        '.clike/skills/vendor/bmad/release-narrative/SKILL.md',
        '.clike/packs/enterprise-onprem/PACK.md',
        '.clike/packs/industrial-manufacturing/PACK.md',
        '.clike/packs/consumer-saas/PACK.md',
        '.clike/design-profiles/enterprise-console/DESIGN.md',
        '.clike/design-profiles/industrial-control-room/DESIGN.md',
        '.github/CODEOWNERS',
        '.github/pull_request_template.md',
        '.github/worflow/clike-ci.yaml',
        'docs/harper/PLAYBOOK.md',
        'docs/harper/IDEA.md',
        'docs/harper/SPEC.md',
        'docs/harper/TECH_CONSTRAINTS.yaml',
        'runs/'
      ],
      next_steps: [
        'Open README.md',
        'Open docs/harper/IDEA.md and complete it',
        'Run /spec to generate SPEC.md from IDEA',
        'Init Git and push to GitHub'
      ]
    };
    await writeJson(path.join(targetDir, '.clike', 'last_init_summary.json'), summary);
    const msgText =
      `✅ CLike: initialized "${name}" at ${targetDir}\n` +
      `doc_root = docs/harper\n` +
      `Files: ${summary.files_created.join(', ')}\n` +
      `Next: open README.md, complete IDEA.md, then /spec`;
    // bubble in the ORIGIN workspace
    panel.webview.postMessage({
      type: 'echo',
      message:msgText
    });

    msg.__outcome = { project: name, project_root: targetDir, files_created: summary.files_created };
    msg.__result = 'ok';
    // open the new workspace in a new window (not when an agent initialized the open one in place)
    if (!msg.__inPlace) await vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(targetDir), true);
    //await context.workspaceState.update('clike.initSummary', msgText);

  } catch (e) {
    console.error('[CLike] harperInit failed:', e);
    panel.webview.postMessage({ type: 'error', message: 'Init failed: ' + String(e?.message || e) });
  }
  return CHAT_NEXT;
}

module.exports = {
  handleAdopt,
  handleHarperInit,
};
