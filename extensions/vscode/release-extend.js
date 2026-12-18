'use strict';
// /idea --extend: the release cascade of an existing project (IDEA → SPEC → PLAN delta).
// Deterministic side of the command: which release is targeted, whether the baseline is delivered,
// whether the agent merged the documents instead of rewriting them, and the verification section
// CLike appends to the EXTEND report. The agent rules live in orchestrator/services/extend_cascade.py.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const useCases = require('./use-case-coverage');

const RELEASE_RE = /^v(\d+)$/i;
const DOC_FILES = { idea: 'docs/harper/IDEA.md', spec: 'docs/harper/SPEC.md', tech: 'docs/harper/TECH_CONSTRAINTS.yaml' };
const PLAN_FILES = { plan: 'docs/harper/plan.json', planMd: 'docs/harper/PLAN.md' };
const CHANGE_TYPES = new Set(['ADDED', 'MODIFIED', 'REMOVED']);

const releaseNumber = (name) => Number((String(name || '').trim().match(RELEASE_RE) || [])[1] || 0);
const read = (root, rel) => { try { return fs.readFileSync(path.join(root, ...rel.split('/')), 'utf8'); } catch { return null; } };

/** The docs/inputs|reference/vN releases that hold files (an empty folder made in advance is no release). */
function releaseFolders(root) {
  const found = new Set();
  for (const base of ['inputs', 'reference']) {
    let entries = [];
    try { entries = fs.readdirSync(path.join(root, 'docs', base), { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      if (e.isDirectory() && RELEASE_RE.test(e.name) && filesUnder(path.join(root, 'docs', base, e.name)).length) {
        found.add(releaseNumber(e.name));
      }
    }
  }
  return [...found].sort((a, b) => a - b);
}

function filesUnder(dir) {
  const out = [];
  const walk = (d) => {
    let entries = [];
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (e.name.startsWith('.')) continue;
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p); else out.push(p);
    }
  };
  walk(dir);
  return out;
}

// What a release writes besides IDEA, SPEC and PLAN (rules in orchestrator services/extend_cascade.py): the delta of
// the project inputs /idea derived (docs/harper/inputs/) and of the BMAD/UX companions — every later phase reads
// them (the KIT too: ux/ is its UI reference), so a release that leaves them as they were is invisible to them.
const INPUTS_DIR = 'docs/harper/inputs';
const DELTA_RE = /^docs\/harper\/(?:inputs\/RELEASE_v\d+\.md|(?:bmad|ux)\/releases\/v\d+\/[^/]+\.md)$/;
const INPUT_DELTA_SECTIONS = ['Requirements', 'Edge cases', 'Journeys', 'Test scenarios', 'Decisions', 'Coverage'];
// finalize companions are written again by /finalize at the end of the release
const COMPANION_SKIP = new Set(['releases', 'finalize']);
const INPUT_ID_ROW_RE = /^\|\s*((?:N?FR|EC)-[A-Z]{2,4}-\d+|E2E-\d+|TS-\d+|D-\d+)\s*\|(.*)$/gm;

const posixRel = (root, abs) => path.relative(root, abs).split(path.sep).join('/');
const headingOutline = (text) => String(text || '').split(/\r?\n/).filter((l) => /^#{1,2}\s+\S/.test(l)).map((l) => l.replace(/^#+\s+/, '').trim()).slice(0, 20);

/** The release deltas this cascade writes: { inputs_delta, companions: [{ delta, files: [{ path, outline }] }] }. */
function releaseDeltas(root, release) {
  if (!RELEASE_RE.test(String(release || ''))) return { inputs_delta: '', companions: [] };
  const inputs_delta = read(root, `${INPUTS_DIR}/REQUIREMENTS.md`) != null ? `${INPUTS_DIR}/RELEASE_${release}.md` : '';
  const companionsOf = (dir) => filesUnder(dir).map((f) => posixRel(root, f))
    .filter((rel) => /\.md$/i.test(rel) && !rel.split('/').includes('releases')).sort()
    .map((rel) => ({ path: rel, outline: headingOutline(read(root, rel)) }));
  const companions = [];
  let groups = [];
  try {
    groups = fs.readdirSync(path.join(root, 'docs', 'harper', 'bmad'), { withFileTypes: true })
      .filter((e) => e.isDirectory() && !e.name.startsWith('.') && !COMPANION_SKIP.has(e.name)).map((e) => e.name).sort();
  } catch { /* no BMAD companions */ }
  for (const group of groups) {
    const files = companionsOf(path.join(root, 'docs', 'harper', 'bmad', group));
    if (files.length) companions.push({ delta: `docs/harper/bmad/releases/${release}/BMAD_${group.toUpperCase()}.md`, files });
  }
  const ux = companionsOf(path.join(root, 'docs', 'harper', 'ux'));
  if (ux.length) companions.push({ delta: `docs/harper/ux/releases/${release}/UX.md`, files: ux });
  return { inputs_delta, companions };
}

/** The release delta files on disk (to tell the ones a rejected or dry run wrote from the earlier ones). */
function listDeltas(root) {
  const out = filesUnder(path.join(root, 'docs', 'harper', 'inputs'));
  for (const dir of ['bmad', 'ux']) out.push(...filesUnder(path.join(root, 'docs', 'harper', dir, 'releases')));
  return out.map((f) => posixRel(root, f)).filter((rel) => DELTA_RE.test(rel));
}

/**
 * The deltas the run wrote, checked: written, with their sections, and no input ID of an earlier release
 * defined again without `changed in vN` / `withdrawn in vN`. Returns { warnings, deltas: [{ path, ok, issue }] }.
 */
function checkReleaseDeltas(root, cascade, current) {
  const warnings = [];
  const deltas = [];
  const release = cascade.release || 'the release';
  const note = (deltaPath, issue) => { deltas.push({ path: deltaPath, ok: !issue, issue }); if (issue) warnings.push(`${deltaPath}: ${issue}`); };
  if (cascade.inputs_delta) {
    const text = current(cascade.inputs_delta);
    if (text == null) {
      note(cascade.inputs_delta, `not written — /spec, /plan and the next release read docs/harper/inputs/ without ${release}`);
    } else {
      const missing = INPUT_DELTA_SECTIONS.filter((name) => !new RegExp(`^##\\s+${name}\\b`, 'im').test(text));
      const earlier = new Set();
      for (const f of filesUnder(path.join(root, ...INPUTS_DIR.split('/')))) {
        const rel = posixRel(root, f);
        if (rel === cascade.inputs_delta || !/\.md$/i.test(rel)) continue;
        for (const m of String(read(root, rel) || '').matchAll(INPUT_ID_ROW_RE)) earlier.add(m[1]);
      }
      const redefined = [...String(text).matchAll(INPUT_ID_ROW_RE)]
        .filter((m) => earlier.has(m[1]) && !/changed in|withdrawn/i.test(m[2])).map((m) => m[1]);
      note(cascade.inputs_delta, [
        missing.length ? `sections missing: ${missing.join(', ')}` : '',
        redefined.length ? `IDs of earlier releases defined again without \`changed in ${release}\` or \`withdrawn in ${release}\` (a new item takes a new ID): ${[...new Set(redefined)].slice(0, 10).join(', ')}` : '',
      ].filter(Boolean).join('; '));
    }
  }
  for (const c of cascade.companions || []) {
    const text = current(c.delta);
    if (text == null) { note(c.delta, `not written — the later phases read ${c.files.length} companion(s) as the previous release left them`); continue; }
    // a section per companion, titled with its file name or its path (`## PRD.md`, `## docs/harper/bmad/spec/PRD.md`)
    const headings = String(text).split(/\r?\n/).filter((l) => /^##\s/.test(l)).map((l) => l.replace(/[`*]/g, ''));
    const missing = c.files.map((f) => path.posix.basename(f.path)).filter((name) => {
      const re = new RegExp(`(^##\\s+|[\\s/])${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(\\s|$)`, 'i');
      return !headings.some((h) => re.test(h));
    });
    note(c.delta, missing.length ? `no section for: ${missing.join(', ')}` : '');
  }
  return { warnings, deltas };
}

/** Highest `release` already in plan.json (REQs without one belong to v1). */
function planRelease(planText) {
  let reqs = [];
  try { const p = JSON.parse(planText || ''); reqs = Array.isArray(p.reqs) ? p.reqs : Array.isArray(p.req) ? p.req : []; } catch { return 0; }
  if (!reqs.length) return 0;
  return Math.max(1, ...reqs.map((r) => releaseNumber(r && r.release)));
}

/**
 * The release this cascade targets and its inputs. Explicit `--release vN` wins; otherwise the
 * highest docs/inputs|reference/vN folder above what the plan already holds; otherwise the next one.
 */
function detectRelease(root, { release = '', planText = null } = {}) {
  const delivered = planRelease(planText ?? read(root, PLAN_FILES.plan));
  const folders = releaseFolders(root);
  const explicit = releaseNumber(release);
  const highest = folders.length ? folders[folders.length - 1] : 0;
  const target = explicit || (highest > delivered ? highest : Math.max(delivered, 1) + 1);
  const rel = (p) => path.relative(root, p).split(path.sep).join('/');
  return {
    release: `v${target}`,
    baseline: `v${Math.max(1, Math.min(delivered || 1, target - 1))}`,
    inputs: filesUnder(path.join(root, 'docs', 'inputs', `v${target}`)).map(rel),
    references: filesUnder(path.join(root, 'docs', 'reference', `v${target}`)).map(rel),
    folders: folders.map((n) => `v${n}`),
  };
}

/**
 * The release needs its own input: files in docs/inputs/<release>/ or attachments of the run (as
 * /idea needs an attachment). The text of the command adds to them, it does not replace them.
 */
function cascadeInputCheck(rel, attachmentCount) {
  if (rel.inputs.length || Number(attachmentCount) > 0) return { ok: true };
  return {
    ok: false,
    message: `no input for ${rel.release}: put the new requirements in docs/inputs/${rel.release}/ ` +
      `(background in docs/reference/${rel.release}/) or attach them.`,
  };
}

/** What the baseline is: REQs not delivered and the last solution verification. */
function baselineStatus(root) {
  let reqs = [];
  try { const p = JSON.parse(read(root, PLAN_FILES.plan) || ''); reqs = Array.isArray(p.reqs) ? p.reqs : p.req || []; } catch { /* no plan */ }
  const notDone = reqs.filter((r) => r && String(r.status || 'open').toLowerCase() !== 'done').map((r) => `${r.id} (${r.status || 'open'})`);
  const evidence = read(root, 'docs/harper/SOLUTION_EVAL.md');
  const solution = evidence ? ((evidence.match(/\b(PASS|FAIL)\b/) || [])[1] || 'unknown') : 'not run';
  return { hasPlan: reqs.length > 0, total: reqs.length, notDone, solution };
}

const LANE_DIR = 'docs/harper/lane-guides';
const ADOPT_FILES = { readme: 'README.md', howto: 'docs/harper/HOWTO_RUN.md' };
const listDir = (root, rel, re) => { try { return fs.readdirSync(path.join(root, ...rel.split('/'))).filter((n) => re.test(n)); } catch { return []; } };

/**
 * The documents the cascade may change, as they are before the run; with the lane guides and the
 * names of the EXTEND reports already there (a rejected run must not leave its own behind).
 */
function snapshotDocs(root) {
  const docs = Object.fromEntries(Object.entries({ ...DOC_FILES, ...PLAN_FILES }).map(([k, rel]) => [k, read(root, rel)]));
  docs.laneGuides = Object.fromEntries(listDir(root, LANE_DIR, /\.md$/i).map((n) => [`${LANE_DIR}/${n}`, read(root, `${LANE_DIR}/${n}`)]));
  docs.reports = listDir(root, 'docs/harper', /^EXTEND_.+\.md$/);
  docs.deltas = listDeltas(root);
  // /adopt also integrates the root README and writes the run guide
  for (const [k, rel] of Object.entries(ADOPT_FILES)) docs[k] = read(root, rel);
  return docs;
}

function sections(markdown) {
  const out = new Map();
  let current = '(preamble)';
  let body = [];
  const flush = () => out.set(current, crypto.createHash('sha1').update(body.join('\n').trim()).digest('hex'));
  for (const line of String(markdown || '').split(/\r?\n/)) {
    const m = line.match(/^(#{1,3})\s+(.+?)\s*$/);
    if (m) { flush(); current = `${m[1]} ${m[2]}`; body = []; } else body.push(line);
  }
  flush();
  return out;
}

/**
 * Merge check of one Markdown document: every heading of the earlier release must still be there.
 * Returns { ok, missing, added, changed }.
 */
function compareMarkdown(before, after) {
  if (before == null) return { ok: true, missing: [], added: [], changed: [] };
  if (after == null) return { ok: false, missing: ['(the whole document)'], added: [], changed: [] };
  const a = sections(before);
  const b = sections(after);
  const missing = [...a.keys()].filter((h) => h !== '(preamble)' && !b.has(h));
  const added = [...b.keys()].filter((h) => !a.has(h));
  const changed = [...a.keys()].filter((h) => b.has(h) && a.get(h) !== b.get(h));
  return { ok: missing.length === 0, missing, added, changed };
}

/** The lines of `before` no longer in `after` (blank lines aside; spaces normalized): an integration loses none. */
function missingLines(before, after) {
  const norm = (l) => l.trim().replace(/\s+/g, ' ');
  const kept = new Set(String(after || '').split(/\r?\n/).map(norm));
  return [...new Set(String(before || '').split(/\r?\n/).map(norm).filter((l) => l && !kept.has(l)))];
}

/**
 * The README lines an /adopt must keep: every line of the team's README before CLike (`original`), and
 * every line the README has now in the team's own sections (a heading the original has) — what the
 * team added after the adoption too. CLike's own sections (the headings it added) may be updated.
 */
function teamReadme(original, current) {
  if (original == null) return current;
  const own = new Set([...sections(original).keys()]);
  const kept = [];
  let heading = '(preamble)';
  for (const line of String(current || '').split(/\r?\n/)) {
    const m = line.match(/^(#{1,3})\s+(.+?)\s*$/);
    if (m) heading = `${m[1]} ${m[2]}`;
    if (own.has(heading) && heading !== '(preamble)') kept.push(line);
  }
  return `${original}\n${kept.join('\n')}`;
}

/** TECH_CONSTRAINTS changes only by addition: every earlier non-empty line is still there. */
function compareAdditive(before, after) {
  if (before == null) return { ok: true, missing: [] };
  if (after == null) return { ok: false, missing: ['(the whole file)'] };
  const kept = new Set(String(after).split(/\r?\n/).map((l) => l.trimEnd()));
  const missing = String(before).split(/\r?\n/).map((l) => l.trimEnd()).filter((l) => l.trim() && !l.trim().startsWith('#') && !kept.has(l));
  return { ok: missing.length === 0, missing };
}

/**
 * Delta rules on the new REQs of the cascade (existing REQs are checked by validateExtendPlan).
 * `ltcChecks(reqId)` returns the check ids of runs/kit/<REQ>/ci/LTC.json (or null when unknown).
 * Missing `release` is filled in (returned in `planText`); the rest are errors or warnings.
 */
function validateDelta({ beforeText, planText, release, ltcChecks = () => null, testOwner = () => '', areas = [] }) {
  const errors = [];
  const warnings = [];
  let plan;
  try { plan = JSON.parse(planText); } catch (e) { return { ok: false, errors: [`plan.json is not valid JSON: ${e.message}`], warnings, planText, delta: [] }; }
  const key = Array.isArray(plan.reqs) ? 'reqs' : 'req';
  const reqs = Array.isArray(plan[key]) ? plan[key] : [];
  let before = [];
  try { const p = JSON.parse(beforeText || ''); before = Array.isArray(p.reqs) ? p.reqs : p.req || []; } catch { /* nothing before */ }
  const byId = new Map(before.map((r) => [String(r.id), r]));
  const delta = reqs.filter((r) => r && !byId.has(String(r.id)));
  let filled = false;
  for (const r of delta) {
    const id = r.id;
    if (!r.release) { r.release = release; filled = true; }
    else if (r.release !== release) errors.push(`${id}: release is ${r.release}, this cascade is ${release}`);
    const change = String(r.change || '').toUpperCase();
    if (!CHANGE_TYPES.has(change)) { errors.push(`${id}: change must be ADDED, MODIFIED or REMOVED`); continue; }
    if (r.change !== change) { r.change = change; filled = true; }
    const targets = (field) => (Array.isArray(r[field]) ? r[field].map(String) : []);
    for (const field of ['amends', 'retires']) {
      for (const t of targets(field)) {
        const target = byId.get(t);
        if (!target) errors.push(`${id}: ${field} ${t}, which is not a delivered REQ`);
        else if (String(target.status || '').toLowerCase() === 'in_progress') errors.push(`${id}: ${field} ${t}, which is in progress (re-plan it instead)`);
      }
    }
    if (change === 'MODIFIED' && !targets('amends').length) errors.push(`${id}: MODIFIED needs amends: ["REQ-x"]`);
    if (change === 'REMOVED' && !targets('retires').length) errors.push(`${id}: REMOVED needs retires: ["REQ-x"]`);
    if (change === 'ADDED' && (targets('amends').length || targets('retires').length)) warnings.push(`${id}: ADDED with amends/retires — should it be MODIFIED or REMOVED?`);
    const list = Array.isArray(r.supersedes) ? r.supersedes : [];
    for (let i = 0; i < list.length; i += 1) {
      const s = list[i];
      let ref = String((s && s.check) || s || '');
      let m = ref.match(/^(REQ-\d+)#(.+)$/);
      if (!m && ref) {
        // a test id without its REQ (test project: "test/v2/req-016.states.test.tsx::…"): the
        // amended REQ that owns it is the prefix — its number in the path, its KIT tests, or the
        // only REQ amended; the work of the run is not lost for a format CLike can complete
        const owner = supersedesOwner(ref, targets('amends'), testOwner);
        if (owner) {
          const fixed = `${owner}#${ref}`;
          list[i] = s && typeof s === 'object' ? { ...s, check: fixed } : fixed;
          warnings.push(`${id}: supersedes "${ref}" completed as ${fixed}`);
          ref = fixed;
          m = ref.match(/^(REQ-\d+)#(.+)$/);
          filled = true;
        }
      }
      if (!m) {
        errors.push(`${id}: supersedes "${ref}" is not REQ-x#<check or test id>` +
          (targets('amends').length ? ` and its REQ is not clear among ${targets('amends').join(', ')}` : ' (no amends)'));
        continue;
      }
      if (!targets('amends').includes(m[1])) errors.push(`${id}: supersedes a check of ${m[1]}, which it does not amend`);
      const known = ltcChecks(m[1]);
      if (Array.isArray(known) && !known.includes(m[2]) && !/[/:.]/.test(m[2])) {
        errors.push(`${id}: supersedes ${ref}, but ${m[1]}'s LTC has no check "${m[2]}" (checks: ${known.join(', ') || 'none'})`);
      }
      if (!s || !s.reason) warnings.push(`${id}: supersedes ${ref} without a reason`);
    }
    if (change === 'MODIFIED' && !(Array.isArray(r.supersedes) && r.supersedes.length)) {
      warnings.push(`${id}: MODIFIED without supersedes — the regression of ${targets('amends').join(', ')} will keep every check`);
    }
  }
  if (!delta.length) errors.push('the cascade added no REQ');
  const newAreas = checkAreas(delta, areas, errors, warnings);
  return { ok: errors.length === 0, errors, warnings, delta, newAreas, planText: filled ? `${JSON.stringify(plan, null, 2)}\n` : planText };
}

/**
 * A project of areas (.clike/project.json "areas"): every new REQ names the area it changes — `area`, or
 * `areas` for a journey across them — an existing one or a new module declared once with `new_area`
 * ({ root, source, tests, commands, runtime }). Returns the new areas (to register); without areas, nothing.
 */
function checkAreas(delta, areas, errors, warnings) {
  const known = (Array.isArray(areas) ? areas : []).filter((a) => a && a.name);
  if (!known.length) return [];
  const names = new Set(known.map((a) => String(a.name)));
  const roots = new Set(known.map((a) => String(a.root || '').replace(/\/+$/, '')));
  const added = new Map();
  for (const r of delta) {
    const decl = r.new_area && typeof r.new_area === 'object' ? r.new_area : null;
    if (!decl) continue;
    const name = String(decl.name || r.area || '').trim();
    const root = String(decl.root || '').trim().replace(/^\.?\//, '').replace(/\/+$/, '');
    if (!name) { errors.push(`${r.id}: new_area without a name (set "area" or new_area.name)`); continue; }
    if (names.has(name)) { errors.push(`${r.id}: new_area ${name} is an existing area: name it in "area" only`); continue; }
    if (!root || root.startsWith('/') || root.split('/').includes('..')) { errors.push(`${r.id}: new_area ${name} needs a repository folder as root (e.g. "${name}")`); continue; }
    if (roots.has(root) || [...roots].some((x) => x && (root.startsWith(`${x}/`) || x.startsWith(`${root}/`)))) {
      errors.push(`${r.id}: new_area ${name} root ${root} overlaps an existing area`); continue;
    }
    const commands = decl.commands && typeof decl.commands === 'object' ? decl.commands : {};
    if (!commands.check && !commands.test) warnings.push(`${r.id}: new area ${name} has no check or test command — its checks will not run until .clike/project.json has one`);
    added.set(name, {
      name, root,
      source: Array.isArray(decl.source) && decl.source.length ? decl.source.map(String) : [root],
      tests: Array.isArray(decl.tests) ? decl.tests.map(String) : [],
      commands,
      ...(decl.runtime && typeof decl.runtime === 'object' && Object.keys(decl.runtime).length ? { runtime: decl.runtime } : {}),
    });
  }
  const list = [...names].join(', ');
  for (const r of delta) {
    const own = (Array.isArray(r.areas) ? r.areas : [r.area]).map((x) => String(x || '').trim()).filter(Boolean);
    if (!own.length) { errors.push(`${r.id}: no area — this project has areas (${list}): "area": "<name>", "areas" for a journey across them, or a new module with "new_area"`); continue; }
    for (const a of own) if (!names.has(a) && !added.has(a)) errors.push(`${r.id}: area ${a} is not an area of the project (${list}) and no new REQ declares it with new_area`);
  }
  return [...added.values()];
}

/** The areas of .clike/project.json ([] for a project without areas). */
function projectAreas(root) {
  try {
    const meta = JSON.parse(fs.readFileSync(path.join(root, '.clike', 'project.json'), 'utf8'));
    return Array.isArray(meta.areas) ? meta.areas : [];
  } catch { return []; }
}

/** The new modules of a release added to .clike/project.json (an area already there stays as it is). */
function registerAreas(root, newAreas) {
  if (!newAreas || !newAreas.length) return false;
  const file = path.join(root, '.clike', 'project.json');
  let meta = {};
  try { meta = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* none */ }
  const areas = Array.isArray(meta.areas) ? meta.areas : [];
  const fresh = newAreas.filter((a) => !areas.some((x) => x.name === a.name || x.root === a.root));
  if (!fresh.length) return false;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify({ ...meta, areas: [...areas, ...fresh] }, null, 2)}\n`);
  return true;
}

/** The amended REQ a test id without prefix belongs to: its number in the path, its KIT tests, the only one. */
function supersedesOwner(ref, amends, testOwner = () => '') {
  if (!amends.length) return '';
  const nums = [...String(ref).matchAll(/req[-_]?0*(\d+)/gi)].map((x) => Number(x[1]));
  const byNumber = amends.filter((a) => nums.includes(Number(a.replace(/\D/g, ''))));
  if (byNumber.length === 1) return byNumber[0];
  const owned = testOwner(ref, amends);
  if (owned && amends.includes(owned)) return owned;
  return amends.length === 1 ? amends[0] : '';
}

/**
 * Check ids of a REQ's eval profile (runs/kit/<REQ>/ci/LTC.json), or null when there is none: every
 * section that names checks (test project: REQ-032 declares `commands` and `external_checks`, its
 * `keycloak` check was refused as unknown).
 */
function ltcCheckIds(root, reqId) {
  try {
    const ltc = JSON.parse(fs.readFileSync(path.join(root, 'runs', 'kit', reqId, 'ci', 'LTC.json'), 'utf8'));
    return ['setup', 'checks', 'commands', 'external_checks']
      .flatMap((k) => (Array.isArray(ltc[k]) ? ltc[k] : []))
      .map((c) => String((c && c.id) || '')).filter(Boolean);
  } catch { return null; }
}

/** The amended REQ whose KIT holds the test file of `ref` (runs/kit/<REQ>/test/…), or ''. */
function kitTestOwner(root, ref, amends) {
  const file = String(ref).split('::')[0].replace(/^\.?\//, '');
  const rest = file.replace(/^tests?\//, '');
  const hits = amends.filter((a) => ['test', 'tests'].some((t) => fs.existsSync(path.join(root, 'runs', 'kit', a, t, ...rest.split('/')))));
  return hits.length === 1 ? hits[0] : '';
}

/**
 * What the commit of a passing cascade holds besides the files the run returned: the lane guides
 * (a run may leave them as they are, already up to date) and the release's own inputs and
 * references, so the release is in git with what it was made from. Ignored paths are dropped by
 * the commit itself.
 */
function cascadeCommitFiles(root, release) {
  const out = listDir(root, LANE_DIR, /\.md$/i).map((n) => `${LANE_DIR}/${n}`);
  const walk = (rel) => {
    let entries = [];
    try { entries = fs.readdirSync(path.join(root, ...rel.split('/')), { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (e.name.startsWith('.')) continue;
      if (e.isDirectory()) walk(`${rel}/${e.name}`);
      else if (e.isFile()) out.push(`${rel}/${e.name}`);
    }
  };
  if (/^v\d+$/.test(String(release || ''))) {
    for (const dir of ['docs/inputs', 'docs/reference', 'docs/harper/bmad/releases', 'docs/harper/ux/releases']) walk(`${dir}/${release}`);
    if (read(root, `${INPUTS_DIR}/RELEASE_${release}.md`) != null) out.push(`${INPUTS_DIR}/RELEASE_${release}.md`);
    // the UI references the release brings (prototypes, mockups, images in docs/harper/ux/): the KIT builds from
    // them, so they are in git with the release — a pilot's v2 prototype stayed untracked
    const ux = [];
    for (const f of filesUnder(path.join(root, 'docs', 'harper', 'ux'))) {
      const rel = posixRel(root, f);
      if (!rel.split('/').includes('releases') && !/\.md$/i.test(rel)) ux.push(rel);
    }
    out.push(...ux);
  }
  return out;
}

/** The commit message of a passing cascade: the release and its new REQs. */
function cascadeCommitMessage({ release, baseline, delta = [] }, runId) {
  const ids = delta.map((r) => `${r.id} ${r.change}`).join(', ');
  return `docs(harper): release ${release} from ${baseline}${ids ? ` — ${ids}` : ''}\n\n[harper:extend] runId=${runId}`;
}

/**
 * `/eval REQ --supersede "REQ-x#<check id | path::test>" "<why>"`: the developer declares, during the
 * release, a check or test of a delivered REQ that the open REQ changes on purpose (B2B REQ-037: a
 * REQ-015 test pinned the exact session fields the release extends; the cascade had not named it,
 * and a repair may not touch plan.json). The REQ must be open or in progress; the target REQ is
 * delivered; the check is in its LTC, or the test file is in its KIT (or the project) and names the
 * test. The amended REQ joins `amends` (an ADDED REQ becomes MODIFIED). Recorded in
 * runs/extend/declared-supersedes.jsonl. Returns { ok, message, changed }.
 */
function declareSupersede(root, reqId, ref, reason, { author = '', now = new Date() } = {}) {
  const fail = (message) => ({ ok: false, message, changed: false });
  const id = String(reqId || '').toUpperCase();
  const text = String(ref || '').trim();
  // a reason typed over two lines, or with its quotes still on (chat input): one clean line
  const why = String(reason || '').replace(/\s+/g, ' ').trim().replace(/^(["'])([\s\S]*)\1$/, '$2').replace(/^["']|["']$/g, '').trim();
  const m = /^(REQ-[A-Za-z0-9_-]+)#(.+)$/i.exec(text);
  if (!m) return fail(`"${text}" is not REQ-x#<check id> or REQ-x#<path>::<test>`);
  if (why.length < 10) return fail('say why the release changes it (at least 10 characters)');
  const target = m[1].toUpperCase();
  const what = m[2].trim();
  const planPath = path.join(root, 'docs', 'harper', 'plan.json');
  let plan;
  try { plan = JSON.parse(fs.readFileSync(planPath, 'utf8')); } catch { return fail('docs/harper/plan.json cannot be read'); }
  const reqs = Array.isArray(plan.reqs) ? plan.reqs : [];
  const req = reqs.find((r) => String(r.id).toUpperCase() === id);
  const other = reqs.find((r) => String(r.id).toUpperCase() === target);
  if (!req) return fail(`${id} is not in the plan`);
  if (String(req.status || '').toLowerCase() === 'done') return fail(`${id} is delivered: a declared change belongs to an open REQ`);
  if (!other || String(other.status || '').toLowerCase() !== 'done') return fail(`${target} is not a delivered REQ`);
  if (target === id) return fail(`${id} cannot supersede its own checks`);
  if (what.includes('::')) {
    const [file, ...names] = what.split('::');
    const rel = file.replace(/^\.?\//, '');
    const found = [path.join(root, 'runs', 'kit', target, ...rel.split('/')), path.join(root, ...rel.split('/'))].find((p) => fs.existsSync(p));
    if (!found) return fail(`${rel} is neither in runs/kit/${target}/ nor in the project`);
    const last = names.join('::').split(/::| > /).pop().trim();
    if (last && !fs.readFileSync(found, 'utf8').includes(last)) return fail(`${rel} has no test "${last}"`);
  } else {
    const checks = ltcCheckIds(root, target);
    if (!checks || !checks.includes(what)) return fail(`${target}'s LTC has no check "${what}" (checks: ${(checks || []).join(', ') || 'none'})`);
  }
  req.supersedes = Array.isArray(req.supersedes) ? req.supersedes : [];
  const ref2 = `${target}#${what}`;
  if (req.supersedes.some((s) => String(s && typeof s === 'object' ? s.check : s) === ref2)) {
    return { ok: true, message: `${id} already supersedes ${ref2}`, changed: false };
  }
  const notes = [];
  req.amends = Array.isArray(req.amends) ? req.amends : [];
  if (!req.amends.map((a) => String(a).toUpperCase()).includes(target)) { req.amends.push(target); notes.push(`amends ${target}`); }
  if (String(req.change || '').toUpperCase() !== 'MODIFIED') { notes.push(`change ${req.change || '—'} → MODIFIED`); req.change = 'MODIFIED'; }
  req.supersedes.push({ check: ref2, reason: why });
  fs.writeFileSync(planPath, `${JSON.stringify(plan, null, 2)}\n`, 'utf8');
  try {
    const log = path.join(root, 'runs', 'extend', 'declared-supersedes.jsonl');
    fs.mkdirSync(path.dirname(log), { recursive: true });
    fs.appendFileSync(log, `${JSON.stringify({ at: now.toISOString(), req: id, supersedes: ref2, reason: why, author, also: notes })}\n`);
  } catch { /* the plan holds the declaration */ }
  return { ok: true, changed: true, message: `${id} now supersedes ${ref2}${notes.length ? ` (${notes.join(', ')})` : ''}: recorded in runs/extend/declared-supersedes.jsonl` };
}

/** Keeps a rejected cascade's documents under runs/extend/rejected/<ts>/ (nothing is lost); '' on failure. */
function keepRejected(root, files, now = new Date()) {
  try {
    const dir = `runs/extend/rejected/${now.toISOString().replace(/[:.]/g, '-')}`;
    for (const [rel, text] of files) {
      if (typeof text !== 'string') continue;
      const out = path.join(root, ...dir.split('/'), ...rel.split('/'));
      fs.mkdirSync(path.dirname(out), { recursive: true });
      fs.writeFileSync(out, text, 'utf8');
    }
    return dir;
  } catch { return ''; }
}

/**
 * A local agent's /extend, /idea --extend or /adopt run that failed before CLike checked it (a required output
 * missing, the agent stopped, a timeout): the documents it changed go back to what they were, the patches and
 * the EXTEND report it left go, and what it wrote is kept under runs/extend/rejected/ for comparison (a local
 * model left a broken plan.json behind). Returns { restored: [paths], kept: dir or '' }.
 */
function restoreFailedRun(root, before) {
  if (!before) return { restored: [], kept: '' };
  const tracked = { ...DOC_FILES, ...PLAN_FILES, ...ADOPT_FILES };
  const changed = Object.entries(tracked).filter(([k, rel]) => read(root, rel) !== (before[k] ?? null)).map(([, rel]) => rel);
  const lanes = [...new Set([...Object.keys(before.laneGuides || {}), ...listDir(root, LANE_DIR, /\.md$/i).map((n) => `${LANE_DIR}/${n}`)])]
    .filter((rel) => read(root, rel) !== ((before.laneGuides || {})[rel] ?? null));
  const reports = listDir(root, 'docs/harper', /^EXTEND_.+\.md$/).filter((n) => !(before.reports || []).includes(n)).map((n) => `docs/harper/${n}`);
  const patches = listDir(root, 'docs/harper', /\.patch\.(md|json)$/).map((n) => `docs/harper/${n}`);
  const all = [...changed, ...lanes, ...reports, ...patches];
  if (!all.length) return { restored: [], kept: '' };
  const kept = keepRejected(root, all.map((rel) => [rel, read(root, rel)]));
  const put = (rel, text) => {
    const abs = path.join(root, ...rel.split('/'));
    if (text == null) { try { fs.unlinkSync(abs); } catch { /* absent */ } } else fs.writeFileSync(abs, text, 'utf8');
  };
  for (const [k, rel] of Object.entries(tracked)) if (changed.includes(rel)) put(rel, before[k] ?? null);
  for (const rel of lanes) put(rel, (before.laneGuides || {})[rel] ?? null);
  for (const rel of [...reports, ...patches]) put(rel, null);
  return { restored: all, kept };
}

/** The section CLike appends to the EXTEND report: facts it checked itself. */
function verificationMarkdown({ release, baseline, inputs = [], references = [], attachments = [], baselineInfo, docs = {}, delta = [], restored = [], warnings = [], dryRun = false, tag = '' }) {
  const cell = (v) => String(v ?? '').replace(/\|/g, '/').replace(/\n/g, ' ');
  const list = (v) => (Array.isArray(v) && v.length ? v.map((x) => (x && x.check) || x).join(', ') : '—');
  const docLine = (label, d) => (!d ? `- ${label}: unchanged` : d.missing && d.missing.length
    ? `- ${label}: **restored** (the run dropped: ${d.missing.join('; ')})`
    : `- ${label}: ${d.added?.length || 0} section(s) added, ${d.changed?.length || 0} changed${d.added?.length ? ` — new: ${d.added.join('; ')}` : ''}`);
  return [
    '',
    `## CLike verification (${new Date().toISOString().slice(0, 10)})`,
    '',
    dryRun ? '**Dry run:** only this report was kept; IDEA, SPEC, PLAN and plan.json are unchanged.\n' : null,
    `- Release: **${release}**, from baseline ${baseline}${tag ? ` (tag \`${tag}\`)` : ''}`,
    baselineInfo ? `- Baseline: ${baselineInfo.total} REQ(s), ${baselineInfo.notDone.length ? `not delivered: ${baselineInfo.notDone.join(', ')}` : 'all delivered'}; last solution verification: ${baselineInfo.solution}` : null,
    `- Release inputs: ${[...attachments.map((a) => `${a} (attachment)`), ...inputs, ...references].join(', ') || 'none'}`,
    docLine('IDEA.md', docs.idea),
    docLine('SPEC.md', docs.spec),
    docs.useCases ? `- Use cases: ${docs.useCases.total}${docs.useCases.added.length ? ` (new: ${docs.useCases.added.join(', ')})` : ' (none new)'}` : '- Use cases: none in SPEC.md',
    docs.tech ? (docs.tech.missing?.length ? `- TECH_CONSTRAINTS.yaml: **restored** (lines removed: ${docs.tech.missing.length})` : '- TECH_CONSTRAINTS.yaml: extended') : '- TECH_CONSTRAINTS.yaml: unchanged',
    restored.length ? `- Existing REQs restored (read-only): ${restored.join('; ')}` : '- Existing REQs: unchanged',
    ...(docs.deltas || []).map((d) => `- ${d.path}: ${d.ok ? 'written' : `**${d.issue}**`}`),
    '',
    '| REQ | Change | Title | Amends / retires | Supersedes | Depends on |',
    '|---|---|---|---|---|---|',
    ...delta.map((r) => `| ${cell(r.id)} | ${cell(r.change)} | ${cell(r.title)} | ${cell(list([...(r.amends || []), ...(r.retires || [])]))} | ${cell(list(r.supersedes))} | ${cell(list(r.dependsOn))} |`),
    '',
    ...(warnings.length ? ['Warnings:', '', ...warnings.map((w) => `- ${w}`), ''] : []),
    'Next: review this report, then `/kit` the new REQs in order; `/eval --fix` and `/gate` as usual, `/finalize` at the end of the release.',
    '',
  ].filter((l) => l !== null).join('\n');
}

/**
 * PLAN.md sections that index every REQ must list the new ones too, wherever the agent put their
 * detail: the REQ-IDs table (rebuilt from plan.json, as CLike does on every status change), the
 * dependency graph (`- REQ-x <- deps`), and the per-REQ bullet sections (`**REQ-x** — ...`), which
 * get a pointer to the REQ's own subsection. Returns { text, added: ["section: REQ-x", ...] }.
 */
function syncPlanMd(md, planText) {
  let reqs = [];
  try { const p = JSON.parse(planText || ''); reqs = Array.isArray(p.reqs) ? p.reqs : p.req || []; } catch { return { text: md, added: [] }; }
  if (md == null || !reqs.length) return { text: md, added: [] };
  const added = [];
  const lines = String(md).split('\n');
  const sections = [];
  lines.forEach((l, i) => { if (/^## /.test(l)) sections.push(i); });
  const bounds = (start) => { const next = sections.find((i) => i > start); return [start, next === undefined ? lines.length : next]; };
  const cell = (v) => String(v ?? '').replace(/\|/g, '/').replace(/\n/g, ' ');
  const edits = [];
  for (const start of sections) {
    const heading = lines[start].replace(/^##\s+/, '').trim();
    const [, end] = bounds(start);
    const body = lines.slice(start + 1, end);
    const has = (id) => body.some((l) => l.includes(id));
    if (/^REQ[- ]IDs table$/i.test(heading)) {
      const tableEnd = body.findIndex((l, i) => i > 0 && !l.startsWith('|') && body[i - 1].startsWith('|'));
      const tableStart = body.findIndex((l) => l.startsWith('|'));
      if (tableStart < 0) continue;
      const rows = reqs.map((r) => `| ${cell(r.id)} | ${cell(r.title)} | ${cell((Array.isArray(r.acceptance) ? r.acceptance.map((a) => String(a).trim()) : [r.acceptance || '']).join('<br/>'))} | ${cell((r.dependsOn || []).join(', '))} | ${cell(r.track)} | ${cell(r.status)} |`);
      const missing = reqs.filter((r) => !has(`| ${r.id} |`)).map((r) => r.id);
      if (!missing.length) continue;
      const stop = tableEnd < 0 ? body.length : tableEnd;
      edits.push({ from: start + 1 + tableStart + 2, to: start + 1 + stop, insert: rows });
      missing.forEach((id) => added.push(`${heading}: ${id}`));
      continue;
    }
    if (body.some((l) => /^- REQ-\d+ <- /.test(l))) {
      const last = start + 1 + body.map((l) => /^- REQ-\d+ <- /.test(l)).lastIndexOf(true);
      const missing = reqs.filter((r) => !body.some((l) => l.startsWith(`- ${r.id} <- `)));
      if (missing.length) {
        edits.push({ from: last + 1, to: last + 1, insert: missing.map((r) => `- ${r.id} <- ${(r.dependsOn || []).join(', ') || 'none'}`) });
        missing.forEach((r) => added.push(`${heading}: ${r.id}`));
      }
      continue;
    }
    const bulletIds = body.filter((l) => /^\*\*REQ-\d+\*\*/.test(l)).length;
    if (bulletIds >= 2) {
      const missing = reqs.filter((r) => !body.some((l) => l.startsWith(`**${r.id}**`)));
      if (!missing.length) continue;
      const prefix = heading.replace(/\s*\(.*\)\s*$/, '');
      let insertAt = end;
      while (insertAt > start + 1 && !lines[insertAt - 1].trim()) insertAt -= 1;
      const pointer = (r) => {
        const sub = `### ${prefix} — ${r.id}`;
        const where = lines.includes(sub) ? `\`${sub}\`` : `the ${r.id} section`;
        return ['', `**${r.id}** — see ${where}${r.release ? ` (Release ${r.release})` : ''}.`];
      };
      edits.push({ from: insertAt, to: insertAt, insert: missing.flatMap(pointer) });
      missing.forEach((r) => added.push(`${heading}: ${r.id}`));
    }
  }
  edits.sort((a, b) => b.from - a.from).forEach((e) => lines.splice(e.from, e.to - e.from, ...e.insert));
  return { text: lines.join('\n'), added };
}

const norm = (p) => String(p || '').replace(/\\/g, '/').replace(/^\.?\//, '');

/**
 * Check the result of an extend run against the documents as they were, and repair or reject it.
 * `files`: the files the run returned (cloud: CLike writes them; local agent: already on disk).
 * mode 'plan' (/extend): only TECH_CONSTRAINTS is protected (not an /extend output).
 * mode 'cascade' (/idea --extend): plan rules (validateExtendPlan + validateDelta), merged IDEA/SPEC,
 * additive TECH_CONSTRAINTS, dry run, and CLike's verification section in the EXTEND report.
 * mode 'adopt' (/adopt): the documents of the project as it is, written over the /init templates —
 * `adopt.check(beforeText, afterText)` checks the plan ({ ok, errors, warnings, planText, summary }),
 * `adopt.section(summary, warnings)` is CLike's verification; rejection and restore as the cascade.
 * Returns { ok, errors, warnings, delta, restored, docs, report } and updates `files` / the disk.
 */
function reconcileExtend({ root, before, files, isAgent, mode = 'plan', cascade = {}, adopt = null, validateExtendPlan, startedAt = 0 }) {
  const find = (rel) => files.find((f) => norm(f && f.path) === rel);
  const keyOf = Object.fromEntries(Object.entries({ ...DOC_FILES, ...PLAN_FILES }).map(([k, rel]) => [rel, k]));
  // what the run leaves for `rel`: the returned file, else the disk (local agent) or the unchanged original (cloud)
  const current = (rel) => {
    const f = find(rel);
    if (f && typeof f.content === 'string') return f.content;
    if (isAgent) return read(root, rel);
    return rel in keyOf ? before[keyOf[rel]] : null;
  };
  const put = (rel, text) => {
    const f = find(rel);
    if (f) f.content = text;
    if (isAgent) {
      if (text == null) { try { fs.unlinkSync(path.join(root, ...rel.split('/'))); } catch { /* absent */ } }
      else fs.writeFileSync(path.join(root, ...rel.split('/')), text, 'utf8');
    }
  };
  const newDeltas = () => (isAgent ? listDeltas(root).filter((rel) => !(before.deltas || []).includes(rel)) : []);
  const restoreAll = () => {
    for (const [k, rel] of Object.entries({ ...DOC_FILES, ...PLAN_FILES })) {
      if (current(rel) !== before[k]) put(rel, before[k]);
    }
    for (const rel of newDeltas()) put(rel, null);
    for (let i = files.length - 1; i >= 0; i -= 1) if (!/^docs\/harper\/EXTEND_[^/]+\.md$/.test(norm(files[i] && files[i].path))) files.splice(i, 1);
  };
  const warnings = [];
  const tech = compareAdditive(before.tech, current(DOC_FILES.tech) ?? before.tech);
  if (mode !== 'cascade' && mode !== 'adopt') {
    if (current(DOC_FILES.tech) !== before.tech) {
      put(DOC_FILES.tech, before.tech);
      warnings.push('TECH_CONSTRAINTS.yaml is not an /extend output: restored (use /idea --extend for a new release)');
    }
    return { ok: true, errors: [], warnings, delta: [], restored: [], docs: {}, report: null };
  }

  if (mode === 'cascade') {
    // the companions and the base inputs are never rewritten by a release: only its delta files are written
    const allowed = new Set([cascade.inputs_delta, ...(cascade.companions || []).map((c) => c.delta)].filter(Boolean));
    for (let i = files.length - 1; i >= 0; i -= 1) {
      const rel = norm(files[i] && files[i].path);
      if (/^docs\/harper\/(?:inputs|bmad|ux)\//.test(rel) && !allowed.has(rel)) {
        files.splice(i, 1);
        warnings.push(`${rel} ignored: a release writes its delta (${[...allowed].join(', ') || 'none for this project'}), never the earlier inputs or companions`);
      }
    }
  }
  const adopting = mode === 'adopt';
  const checked = adopting ? adopt.check(before.plan, current(PLAN_FILES.plan)) : null;
  const verdict = adopting
    ? { ok: checked.ok, errors: checked.errors, warnings: checked.warnings, planText: checked.planText, restored: [] }
    : validateExtendPlan({ beforeText: before.plan, afterText: current(PLAN_FILES.plan) });
  const delta = adopting ? { ok: checked.ok, errors: [], warnings: [], delta: checked.summary, planText: checked.planText } : verdict.ok
    ? validateDelta({ beforeText: before.plan, planText: verdict.planText, release: cascade.release, ltcChecks: (id) => ltcCheckIds(root, id),
      testOwner: (ref, amends) => kitTestOwner(root, ref, amends), areas: cascade.areas || [] })
    : { ok: false, errors: [], warnings: [], delta: [], planText: null };
  const errors = [...verdict.errors, ...delta.errors];
  warnings.push(...verdict.warnings, ...delta.warnings);
  if (errors.length) {
    // local agent: lane guides it changed and the EXTEND report it wrote are on disk too
    const lanes = isAgent && before.laneGuides
      ? [...new Set([...Object.keys(before.laneGuides), ...listDir(root, LANE_DIR, /\.md$/i).map((n) => `${LANE_DIR}/${n}`)])]
        .filter((rel) => read(root, rel) !== (before.laneGuides[rel] ?? null))
      : [];
    const reports = isAgent && Array.isArray(before.reports)
      ? listDir(root, 'docs/harper', /^EXTEND_.+\.md$/).filter((n) => !before.reports.includes(n)).map((n) => `docs/harper/${n}`)
      : [];
    const adoptExtra = adopting ? Object.values(ADOPT_FILES) : [];
    const deltaFiles = [cascade.inputs_delta, ...(cascade.companions || []).map((c) => c.delta)].filter(Boolean);
    const kept = keepRejected(root, [...Object.values({ ...DOC_FILES, ...PLAN_FILES }), ...lanes, ...reports, ...adoptExtra, ...deltaFiles].map((rel) => [rel, current(rel)]));
    restoreAll();
    for (const rel of [...lanes, ...reports]) put(rel, rel in (before.laneGuides || {}) ? before.laneGuides[rel] : null);
    for (const [k, rel] of adopting ? Object.entries(ADOPT_FILES) : []) if (current(rel) !== before[k]) put(rel, before[k]);
    return { ok: false, errors, warnings, delta: [], restored: verdict.restored, docs: {}, report: null, kept };
  }
  if (delta.planText !== current(PLAN_FILES.plan)) put(PLAN_FILES.plan, delta.planText);

  const docs = {};
  if (adopting) {
    // the root README is integrated, never replaced: every existing section stays (else it is put back)
    const readme = current(ADOPT_FILES.readme);
    if (readme == null && before.readme != null && isAgent) {   // cloud: a README not returned is unchanged
      put(ADOPT_FILES.readme, before.readme);
      warnings.push('README.md was deleted by the run: restored — integrate, never replace');
    } else if (readme == null || readme === before.readme) {
      warnings.push('README.md was not integrated: run /adopt again, or /finalize integrates it');
    } else {
      // and every existing line, word for word: the team's content is never rewritten or lost
      // the team's lines: of the README before CLike's first adoption (CLike's own sections are updated for a new area)
      const original = cascade.originalReadme != null ? teamReadme(cascade.originalReadme, before.readme) : before.readme;
      docs.readme = { ...compareMarkdown(before.readme, readme), lost: missingLines(original, readme) };
      if (docs.readme.lost.length) docs.readme.ok = false;
      if (!docs.readme.ok) {
        put(ADOPT_FILES.readme, before.readme);
        warnings.push(docs.readme.missing.length
          ? `README.md dropped existing sections (${docs.readme.missing.join('; ')}): restored — integrate, never replace`
          : `README.md changed or dropped ${docs.readme.lost.length} existing line(s) (e.g. "${docs.readme.lost[0].slice(0, 120)}"): restored — integrate, never replace`);
      } else if (!/made with clike/i.test(readme)) {
        warnings.push('README.md has no "Made with CLike" section');
      }
    }
    if (!current(ADOPT_FILES.howto)) warnings.push('docs/harper/HOWTO_RUN.md was not written: the run guide is missing');
    else docs.howto = { ok: true };
  }
  // adopt writes IDEA, SPEC and TECH_CONSTRAINTS over the templates; a later area adds to what the earlier ones wrote
  const addsToEarlier = adopting && Array.isArray(cascade.adoptedBefore) && cascade.adoptedBefore.length > 0;
  const mergedDocs = adopting ? (addsToEarlier ? { idea: DOC_FILES.idea, spec: DOC_FILES.spec, howto: ADOPT_FILES.howto } : {})
    : { idea: DOC_FILES.idea, spec: DOC_FILES.spec };
  for (const [key, rel] of Object.entries(mergedDocs)) {
    const after = current(rel);
    if (after == null || after === before[key]) continue;
    docs[key] = compareMarkdown(before[key], after);
    if (!docs[key].ok) {
      put(rel, before[key]);
      warnings.push(addsToEarlier
        ? `${rel} dropped sections of the earlier adoption (${cascade.adoptedBefore.join(', ')}: ${docs[key].missing.join('; ')}): restored — add the new area, never rewrite`
        : `${rel} dropped sections of the earlier release (${docs[key].missing.join('; ')}): restored — merge, never rewrite`);
    }
  }
  // the lane guide of an area adopted before keeps its sections
  for (const [rel, text] of addsToEarlier ? Object.entries(before.laneGuides || {}) : []) {
    const after = current(rel);
    if ((after == null && !isAgent) || after === text) continue;   // cloud: a guide not returned is unchanged
    const cmp = compareMarkdown(text, after);
    if (!cmp.ok) {
      put(rel, text);
      warnings.push(`${rel} dropped sections (${cmp.missing.join('; ')}): restored — the lane guide of an area adopted before is extended, never rewritten`);
    }
  }
  // the journeys of the release are use cases of the SPEC, as /spec writes them
  const ucBefore = useCases.specUseCases(before.spec);
  const specAfter = current(DOC_FILES.spec) ?? before.spec;
  const ucAfter = useCases.specUseCases(specAfter);
  const ucSection = (text) => String(useCases.useCasesSection(text) || '').trim();
  if (delta.delta.length && !ucAfter) {
    warnings.push(`SPEC.md has no ## Use Cases: the journeys of ${cascade.release || 'the release'} are not written as UC-nn with steps (as /spec does) — the plan's use-case coverage and the finalize have nothing to follow`);
  } else if (delta.delta.length && ucSection(before.spec) === ucSection(specAfter)) {
    warnings.push(`SPEC.md ## Use Cases unchanged: no use case of ${cascade.release || 'the release'} added or updated for its ${delta.delta.length} new REQ(s)`);
  }
  if (ucAfter) {
    const added = Object.keys(ucAfter).filter((id) => !(ucBefore && ucBefore[id]));
    docs.useCases = { total: Object.keys(ucAfter).length, added };
  }
  if ((!adopting || addsToEarlier) && current(DOC_FILES.tech) !== before.tech) {
    docs.tech = tech;
    if (!tech.ok) {
      put(DOC_FILES.tech, before.tech);
      warnings.push(`${DOC_FILES.tech} removed earlier lines: restored — it changes only by addition`);
    }
  }
  if (mode === 'cascade') {
    const checkedDeltas = checkReleaseDeltas(root, cascade, current);
    warnings.push(...checkedDeltas.warnings);
    docs.deltas = checkedDeltas.deltas;
  }
  if (!cascade.dryRun) {
    const synced = syncPlanMd(current(PLAN_FILES.planMd), current(PLAN_FILES.plan));
    if (synced.added.length) {
      put(PLAN_FILES.planMd, synced.text);
      if (!find(PLAN_FILES.planMd) && !isAgent) files.push({ path: PLAN_FILES.planMd, content: synced.text });
      warnings.push(`PLAN.md index sections did not list the new REQs: CLike added ${synced.added.length} entr${synced.added.length === 1 ? 'y' : 'ies'} (${[...new Set(synced.added.map((a) => a.split(':')[0]))].join('; ')})`);
    }
  }
  if (cascade.dryRun) restoreAll();

  // the EXTEND report of this run: returned (cloud) or the newest on disk (local agent)
  let report = files.map((f) => norm(f && f.path)).find((p) => /^docs\/harper\/EXTEND_[^/]+\.md$/.test(p)) || null;
  if (!report && isAgent) {
    const dir = path.join(root, 'docs', 'harper');
    let names = [];
    try { names = fs.readdirSync(dir).filter((n) => /^EXTEND_.+\.md$/.test(n)); } catch { /* none */ }
    const fresh = names.map((n) => ({ n, t: fs.statSync(path.join(dir, n)).mtimeMs })).filter((x) => x.t >= startedAt).sort((a, b) => b.t - a.t);
    if (fresh.length) report = `docs/harper/${fresh[0].n}`;
  }
  const ids = delta.delta.map((r) => r.id);
  if (!report) {
    report = `docs/harper/EXTEND_${new Date().toISOString().slice(0, 10)}_${ids[0] || 'NONE'}_${ids[ids.length - 1] || 'NONE'}.md`;
    files.push({ path: report, content: `# EXTEND ${cascade.release}\n\nThe run returned no report; CLike wrote its verification.\n` });
    warnings.push('the run returned no EXTEND report: CLike wrote one with its verification only');
  }
  const section = adopting ? adopt.section(delta.delta, warnings, docs)
    : verificationMarkdown({ ...cascade, docs, delta: delta.delta, restored: verdict.restored, warnings });
  const text = current(report) ?? (find(report) || {}).content ?? '';
  const merged = `${String(text).replace(/\s+$/, '')}\n${section}`;
  if (find(report)) find(report).content = merged; else files.push({ path: report, content: merged });
  if (isAgent) fs.writeFileSync(path.join(root, ...report.split('/')), merged, 'utf8');
  return { ok: true, errors: [], warnings, delta: delta.delta, newAreas: delta.newAreas || [], restored: verdict.restored, docs, report };
}

/**
 * The tag marking the delivered baseline: the release tag `v1` a passing /finalize created
 * (release-publish.js), else an annotated `harper/v1` on HEAD, once; '' when not a git repo.
 */
function tagBaseline(root, baseline) {
  const tag = `harper/${baseline}`;
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  try {
    git('rev-parse', '--verify', 'HEAD');
    for (const existing of [baseline, tag]) {
      try { git('rev-parse', '--verify', `refs/tags/${existing}`); return existing; } catch { /* not there */ }
    }
    try {
      git('tag', '-a', tag, '-m', `Harper baseline ${baseline}: delivered before the next release cascade`);
    } catch {
      git('tag', tag); // no committer identity configured: a lightweight tag still marks the baseline
    }
    return tag;
  } catch { return ''; }
}

module.exports = {
  ADOPT_FILES,
  missingLines,
  teamReadme,
  checkAreas,
  projectAreas,
  registerAreas,
  reconcileExtend,
  restoreFailedRun,
  keepRejected,
  syncPlanMd,
  tagBaseline,
  kitTestOwner,
  DOC_FILES,
  PLAN_FILES,
  releaseNumber,
  detectRelease,
  baselineStatus,
  cascadeInputCheck,
  releaseDeltas,
  checkReleaseDeltas,
  listDeltas,
  DELTA_RE,
  snapshotDocs,
  cascadeCommitFiles,
  declareSupersede,
  cascadeCommitMessage,
  compareMarkdown,
  compareAdditive,
  validateDelta,
  ltcCheckIds,
  verificationMarkdown,
};
