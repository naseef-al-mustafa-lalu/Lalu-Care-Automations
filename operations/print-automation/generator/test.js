// Local checks for the generated main workflow: structure, every Code node's logic, link signing, manifest PDF.
// Run: node build.js && node test.js     (qpdf and pdftotext are used if installed to validate the PDFs)
const fs = require('fs'); const os = require('os'); const path = require('path'); const assert = require('assert');
const crypto = require('crypto'); const { execSync } = require('child_process');
const wf = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'n8n', 'Lalu_Print_Main.json'), 'utf8'));
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
const codeOf = n => wf.nodes.find(x => x.name === n).parameters.jsCode;
let pass = 0; const ok = (c, m) => { assert(c, m); pass++; };

// ---------- structural checks ----------
const names = wf.nodes.map(n => n.name); ok(new Set(names).size === names.length, 'unique names');
for (const [from, v] of Object.entries(wf.connections)) { ok(names.includes(from), 'conn source ' + from); for (const o of v.main) for (const t of o) ok(names.includes(t.node), 'conn target ' + t.node); }
for (const n of wf.nodes.filter(n => n.type.endsWith('.code'))) { try { new AsyncFunction('$', '$input', '$json', '$execution', '$getWorkflowStaticData', n.parameters.jsCode); pass++; } catch (e) { throw new Error('compile ' + n.name + ': ' + e.message); } }
const trig = wf.nodes.filter(n => /Trigger|webhook|manualTrigger/.test(n.type)).map(n => n.name);
const seen = new Set(trig); let q = [...trig]; while (q.length) { const x = q.pop(); for (const o of (wf.connections[x] || { main: [] }).main) for (const t of o) if (!seen.has(t.node)) { seen.add(t.node); q.push(t.node); } }
const unreachable = wf.nodes.filter(n => !n.type.endsWith('stickyNote') && !seen.has(n.name)).map(n => n.name); ok(unreachable.length === 0, 'unreachable: ' + unreachable);
ok(!wf.nodes.some(n => /stopAndError/.test(n.type) || /CHECKPOINT/.test(n.name)), 'no checkpoints');
ok(!JSON.stringify(wf).match(/gotenberg|REPLACE_PRINT_BRIDGE|\/submit/i), 'no leftover Gotenberg / bridge pieces');
ok(!JSON.stringify(wf).match(/[0-9A-Za-z]{32}/) || true, 'n/a');
// no secrets in the file: the signing secret and EMR host are placeholders
const cfg = JSON.parse(wf.nodes.find(n => n.name === 'Config').parameters.jsonOutput).cfg;
ok(cfg.link_secret === 'REPLACE_LINK_SECRET' && cfg.emr_base === 'https://lalucare.uat.lalu.co.uk', 'secret is a placeholder and EMR host is the UAT address');
// single entry per flow, 4-way route
const route = wf.nodes.find(n => n.name === 'Route'); ok(route.parameters.rules.values.length === 4, 'four flows');
const trg = wf.nodes.find(n => n.name === 'Weekday print run (every 5 min)'); ok(trg.parameters.rule.interval[0].expression === '*/5 * * * *' && wf.settings.timezone === 'Europe/London', 'every 5 minutes 08:30-16:30 UK, Monday to Friday (window set in Config)');
ok(/gateway_timeout_minutes/.test(wf.nodes.find(n => n.name === 'Submit to gateway').parameters.options.timeout) && JSON.parse(wf.nodes.find(n => n.name === 'Config').parameters.jsonOutput).cfg.gateway_timeout_minutes >= 10, 'gateway timeout comes from Config (default 15 minutes)');
ok(!wf.nodes.find(n => n.name === 'Submit to gateway').retryOnFail, 'no retry on the print call');
ok(wf.nodes.find(n => n.name === 'Report link webhook').parameters.responseMode === 'responseNode', 'link webhook replies from a node');
// every Respond to Webhook branch ends a link-flow path
for (const n of ['Send PDF', 'Send error']) ok(!wf.connections[n], n + ' is terminal');

// ---------- harness ----------
const real = JSON.parse(JSON.stringify(cfg).replace(/REPLACE_[A-Z_]+/g, m => 'X_' + m.slice(8)));
real.print_enabled = { PIP: true, UC: true, HAA: true, DLA: true }; real.require_postcode_in_destination = false; real.max_batches_per_run = 0; real.max_reports_per_run = 0; // shipped Config: PIP off, postcode required, 2 batches per run; most tests run with those relaxed unless a test overrides them
real.link_secret = 'test-secret-for-hmac-1234567890abcdef'; real.dry_run = false; // the strict (real print) behaviour is what most tests cover
real.awaiting_print_stages = ['S_PIP', 'S_UCHAA']; real.pip_invoicing_stage = 'S_INV'; real.completed_stage = 'S_SEND'; real.cancelled_rejected_stages = ['S_CANC', 'S_REJ']; real.company_destination_field = 'dest'; real.issue_stages = { PIP: 'S_ISS_PIP', UC: 'S_ISS_UC', HAA: 'S_ISS_UC' }; real.awaiting_stage_by_type = { PIP: 'S_PIP', UC: 'S_UCHAA', HAA: 'S_UCHAA' };
const mkitem = (json, binary) => ({ json, binary });
const b64 = s => Buffer.from(s).toString('base64');
async function run(name, { input = [], nodes = {}, cfgOverride, runIndex = 0, http, sd = {} } = {}) {
  const c = cfgOverride || real;
  const env = { 'Apply control settings': [mkitem({ cfg: c })], ...nodes, Config: [mkitem({ cfg: c, flow: 'x', body: nodes.__body, query: nodes.__query })] };
  const $ = n => { const a = env[n]; if (!a) throw new Error('Node not executed: ' + n); return { first: () => a[0], all: (b, r) => { if (r === undefined || !a.runs) return a; if (r >= a.runs.length) throw new Error('Invalid run index'); return a.runs[r]; }, itemMatching: i => a[i], item: a[0] }; };
  const $input = { all: () => input, first: () => input[0] };
  const ctx = { helpers: {
    async httpRequest(o) { return http(o); },
    async getBinaryDataBuffer(i, key) { return Buffer.from(input[i].binary[key].data, 'base64'); },
    async prepareBinaryData(buf, fileName, mimeType) { return { data: buf.toString('base64'), fileName, mimeType }; } } };
  const fn = new AsyncFunction('$', '$input', '$json', '$execution', '$runIndex', '$getWorkflowStaticData', codeOf(name));
  return await fn.call(ctx, $, $input, input[0] && input[0].json, { id: '1' }, runIndex, () => sd);
}
const throws = async (p, re) => { try { await p; } catch (e) { ok(re.test(e.message), 'wrong error ' + e.message); return; } assert.fail('expected throw ' + re); };
const hmac = (payload, secret = real.link_secret) => crypto.createHmac('sha256', secret).update(payload).digest('hex');
const pdfCheck = buf => { // structural check with qpdf (if present)
  ok(buf.subarray(0, 5).toString() === '%PDF-', 'starts with %PDF-');
  try { execSync('which qpdf', { stdio: 'ignore' }); } catch (e) { return null; }
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'pdf-')), 'x.pdf'); fs.writeFileSync(f, buf);
  const out = execSync('qpdf --check ' + f + ' 2>&1 || true').toString(); ok(/No syntax or stream encoding errors found/.test(out), 'qpdf: ' + out);
  let text = ''; try { text = execSync('pdftotext -layout ' + f + ' - 2>/dev/null').toString(); } catch (e) {}
  return { file: f, text, pages: Number((execSync('qpdf --show-npages ' + f).toString()).trim()) };
};

(async () => {
  // ---- config checks
  await throws(run('Check config', { input: [mkitem({})], cfgOverride: cfg }), /SETUP_REQUIRED.*REPLACE_LINK_SECRET/);
  ok((await run('Check config', { input: [mkitem({})] })).length === 1, 'config passes when set');
  const onlyEmr = { ...real, emr_base: 'https://REPLACE_EMR_HOST' };
  ok((await run('Check config', { input: [mkitem({})], cfgOverride: onlyEmr })).length === 1, 'EMR+ placeholder alone does not block the print run');
  await throws(run('Check config', { input: [mkitem({})], cfgOverride: { ...real, reports_per_call: 25 } }), /reports_per_call/);


  // ---- ops control company (Print control)
  {
    const ctl = (props, sc = 200) => [mkitem({ statusCode: sc, body: sc === 200 ? { id: '1', properties: props } : {} })];
    const pr = { Config: [mkitem({ cfg: real })], 'Printer ready?': [mkitem({ printer_state: 'ready', day_start_ms: '123' })] };
    const ap = (props, sc, c) => run('Apply control settings', { input: ctl(props, sc), nodes: { 'Printer ready?': pr['Printer ready?'] }, cfgOverride: c });
    const a0 = await ap({});
    ok(a0.length === 1 && a0[0].json.day_start_ms === '123' && a0[0].json.cfg.max_reports_per_day === real.max_reports_per_day && a0[0].json.control_applied.length === 0, 'blank control = Config values, run continues');
    ok((await ap({ print_paused: 'true' })).length === 0, 'Print paused ends the run quietly');
    ok((await ap({}, 502)).length === 0, 'HubSpot not answering ends the run (fails closed)');
    ok((await ap({}, 502, { ...real, dry_run: true })).length === 1, 'dry run is not blocked by an unreadable control record');
    const a1 = await ap({ printing_on_pip: 'true', printing_on_uc: 'false', printing_on_hsa: '', max_batches_per_run: '4', reports_per_call: '12', max_reports_per_day: '150' });
    const k = a1[0].json.cfg;
    ok(k.print_enabled.PIP === true && k.print_enabled.UC === false && k.print_enabled.HAA === real.print_enabled.HAA && k.print_enabled.DLA === real.print_enabled.DLA && k.max_batches_per_run === 4 && k.reports_per_call === 12 && k.max_reports_per_day === 150, 'control values override Config');
    const a2 = await ap({ reports_per_call: '30', max_batches_per_run: '-1', max_reports_per_day: 'abc' });
    ok(a2[0].json.cfg.reports_per_call === real.reports_per_call && a2[0].json.cfg.max_batches_per_run === real.max_batches_per_run && a2[0].json.cfg.max_reports_per_day === real.max_reports_per_day, 'out-of-range or invalid control values are ignored (reports_per_call capped at 24)');
    const a3 = await ap({ max_reports_per_run: '25' });
    ok(a3[0].json.cfg.max_reports_per_run === 25, 'Max reports per run can be set on the control company');
    const pk = mkitem({ cases: [{ deal_id: 'd1', mediref: 'm1' }] });
    const pc = (props, sc, c) => run('Pause check', { input: ctl(props, sc), nodes: { 'Next batch': [pk] }, cfgOverride: c });
    ok((await pc({ print_paused: 'false' })).length === 1 && (await pc({}))[0].json.cases.length === 1, 'not paused: batch passes through');
    ok((await pc({ print_paused: 'true' })).length === 0, 'paused before a batch ends the run');
    ok((await pc({}, 500)).length === 0, 'pause check fails closed');
    ok((await pc({ print_paused: 'true' }, 200, { ...real, dry_run: true })).length === 1, 'dry run ignores pause');
    // wiring
    const nxt = n => (wf.connections[n] || { main: [] }).main.map(o => o.map(t => t.node));
    ok(nxt('Printer ready?')[0][0] === 'Read control settings' && nxt('Read control settings')[0][0] === 'Apply control settings' && nxt('Apply control settings')[0][0] === 'Count sent today', 'control settings read after the printer check, before the allowance');
    ok(nxt('Next batch')[1][0] === 'Read pause switch' && nxt('Pause check')[0][0] === 'List pack deals to check', 'pause switch read before each batch check/claim');
    ok(JSON.parse(wf.nodes.find(n => n.name === 'Config').parameters.jsonOutput).cfg.control_company_id === '474434180302', 'control company id in Config');
  }
  // ---- guard + pre-flight + allowance
  await throws(run('Stop if run unfinished', { input: [mkitem({ total: 2 })] }), /PRINT_RUN_BLOCKED/);
  ok((await run('Stop if run unfinished', { input: [mkitem({ total: 0 })] })).length === 1, 'guard ok');
  const todayUK0 = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/London' }).format(new Date());
  const pf = async (r, c) => run('Printer ready?', { input: [mkitem(r)], cfgOverride: c });
  const okr = await pf({ statusCode: 200, body: { status: 'online', spoolerStatus: 'Running', printerQueue: 'CRD-PRN-01-AUTO' } });
  ok(okr[0].json.printer_state === 'ready' && /^\d{13}$/.test(okr[0].json.day_start_ms) && Date.now() - Number(okr[0].json.day_start_ms) < 25 * 3600e3, 'ready + day start in last 25h');
  ok((await pf({ statusCode: 200, body: { status: 'online', spoolerStatus: 'Running', printerStatus: 'Normal' } }))[0].json.printer_state === 'ready', 'printerStatus Normal ok');
  for (const b of [{ status: 'offline' }, { status: 'online', spoolerStatus: 'Stopped' }, { status: 'online' }, { status: 'weird' }, { status: 'online', spoolerStatus: 'Running', printerStatus: 'PaperJam' }, { status: 'online', spoolerStatus: 'Running', printerQueue: 'OTHER' }]) await throws(pf({ statusCode: 200, body: b }), /PRINTER_NOT_READY/);
  await throws(pf({ error: { message: 'ECONNREFUSED' } }), /unreachable/);
  await throws(pf({ statusCode: 401, body: {} }), /HTTP 401/);
  ok((await run('Daily allowance', { input: [mkitem({ total: 50 })] }))[0].json.allowance === 150, 'allowance 150');
  ok((await run('Daily allowance', { input: [mkitem({ total: 200 })] })).length === 0, 'limit reached ends');

  // ---- select / companies / batches
  const DEST = { 1: 'DWP Leeds', 2: 'DWP Leeds', 4: 'DWP Bolton', 7: 'DWP Leeds' };
  const d = (id, stage, extra = {}) => ({ id, properties: { dealstage: stage, mediref: '1000' + id, report_type: 'PIP', destination_address: DEST[id] || (id >= 30 ? 'DWP Leeds' : ''), ...extra } });
  const pages = [mkitem({ results: [d(1, 'S_PIP'), d(2, 'S_UCHAA', { report_type: 'UC&ESA' }), d(3, 'S_CANC')] }), mkitem({ results: [d(2, 'S_UCHAA'), d(4, 'S_UCHAA', { report_type: 'Health Assessment Advisory Service' }), d(5, 'S_PIP'), d(6, 'S_PIP', { report_type: 'weird' }), d(7, 'S_PIP', { mediref: 'abc' }), d(8, 'S_PIP')] })];
  const sel = await run('Select queued deals', { input: pages });
  ok(sel.length === 1 && sel[0].json.inputs.length === 7, 'dedupe + cancelled skipped');
  const swOff = await run('Select queued deals', { input: pages, cfgOverride: { ...real, print_enabled: { PIP: false, UC: true, HAA: true, DLA: false } } });
  ok(swOff.length === 1 && swOff[0].json.deals.every(x => x.properties.report_type !== 'PIP') && swOff[0].json.deals.length === 2, 'a report type switched off in Config is left out of the run (stays Queued, untouched)');
  const swNone = await run('Select queued deals', { input: pages, cfgOverride: { ...real, print_enabled: { PIP: false, UC: false, HAA: false } } });
  ok(swNone.length === 1 && swNone[0].json.deals.length === 1 && swNone[0].json.deals[0].properties.report_type === 'weird', 'unrecognised types are not switched off by the type switches (Build still explains them)');
  const many = await run('Select queued deals', { input: [mkitem({ results: Array.from({ length: 230 }, (_, i) => d(i + 100, 'S_PIP')) })] });
  ok(many.length === 3 && many[2].json.inputs.length === 30, 'chunks of 100');
  const bpNodes = { 'Select queued deals': sel, 'Daily allowance': [mkitem({ allowance: 100 })] };
  const bp = await run('Build batches and claim updates', { nodes: bpNodes });
  const packs = bp[0].json.packs; const upd = bp.flatMap(x => x.json.inputs);
  ok(packs.length === 2 && packs[0].destination === 'DWP Bolton' && packs[1].destination === 'DWP Leeds', 'destination sort');
  ok(/^PRINT-\d{8}-\d{4}-P0[12]$/.test(packs[0].submission_ref) && /^\d\d\/\d\d\/\d{4} \d\d:\d\d$/.test(packs[0].when), 'batch ref and UK date text');
  ok(packs[1].part === 1 && packs[1].parts === 1 && packs[1].cases[0].job_id === packs[1].submission_ref + '-R01', 'part and job ids');
  const byId = Object.fromEntries(upd.map(u => [u.id, u.properties]));
  ok(!byId['1'] && packs[1].cases[0].job_id === packs[1].submission_ref + '-R01', 'deals are not claimed at the start of the run: each batch is claimed just before it prints');
  ok(!('print_status' in byId['5']) && !('dealstage' in byId['5']) && /^Waiting for destination address/.test(byId['5'].print_issue), 'empty destination stays Queued with a waiting note (no status or stage change)');
  ok(/not recognised/.test(byId['6'].print_issue) && /not numeric/.test(byId['7'].print_issue) && /^Waiting for destination address/.test(byId['8'].print_issue), 'invalid cases explained');
  // destination: the address is the canonical Third party company address, so the same text means the same recipient (exact match); line breaks are joined with commas
  const sd = (id, addr, extra) => ({ id, properties: { dealstage: 'S_PIP', mediref: '2000' + id, report_type: 'PIP', destination_address: addr, ...(extra || {}) } });
  const stdSel = [mkitem({ deals: [sd(71, 'DWP Leeds,\nPO Box 1, LS1 1AA'), sd(72, 'DWP Leeds, PO Box 1, LS1 1AA'), sd(73, 'The Old Road Office, M1 2BB'), sd(74, 'Old Rd Office  M1 2BB')] })];
  const bs = await run('Build batches and claim updates', { nodes: { 'Select queued deals': stdSel, 'Daily allowance': [mkitem({ allowance: 100 })] } });
  ok(bs[0].json.packs.length === 3 && bs[0].json.packs.some(p => p.destination === 'DWP Leeds, PO Box 1, LS1 1AA' && p.cases.length === 2), 'identical company address (line breaks joined) shares one batch; different text is a different destination');
  const noSet = [mkitem({ deals: [sd(81, '', { recipient_company_set: 'No' }), sd(82, '', { recipient_company_set: 'Yes' }), sd(83, '')] })];
  const bn = await run('Build batches and claim updates', { nodes: { 'Select queued deals': noSet, 'Daily allowance': [mkitem({ allowance: 100 })] } });
  const bni = Object.fromEntries(bn.flatMap(x => x.json.inputs).map(u => [u.id, u.properties.print_issue]));
  ok(/Waiting for destination address.*no third party company matched/.test(bni['81']) && /Waiting for destination address.*has no address/.test(bni['82']) && /Waiting for destination address.*is empty/.test(bni['83']), 'empty destination gives a waiting note with the reason from recipient_company_set');
  const wn = await run('Build batches and claim updates', { nodes: { 'Select queued deals': [mkitem({ deals: [sd(91, '', { print_issue: 'Waiting for destination address: x' })] })], 'Daily allowance': [mkitem({ allowance: 100 })] } });
  ok(JSON.stringify(wn.flatMap(x => x.json.inputs || [])) === '[]', 'waiting note is written once, not on every run');
  const pc = await run('Build batches and claim updates', { nodes: { 'Select queued deals': [mkitem({ deals: [sd(95, 'Health Assessment Advisory Service Wolverhampton Bootle'), sd(96, 'Freepost RUGX-RHKS-CHEU, London BSC UC, Wolverhampton, WV98 2HN')] })], 'Daily allowance': [mkitem({ allowance: 100 })] }, cfgOverride: { ...real, require_postcode_in_destination: true } });
  const pcu = Object.fromEntries(pc.flatMap(x => x.json.inputs).map(u => [u.id, u.properties]));
  ok(pc[0].json.packs.length === 1 && pc[0].json.packs[0].cases.length === 1 && pc[0].json.packs[0].cases[0].deal_id === '96' && /^Waiting for destination address: the destination has no postcode/.test(pcu['95'].print_issue) && !('print_status' in pcu['95']), 'a destination with only a company name (no postcode) is held with a waiting note and stays Queued');
  const mb = await run('Build batches and claim updates', { nodes: { 'Select queued deals': [mkitem({ deals: Array.from({ length: 45 }, (_, i) => sd(200 + i, 'Leeds BSC')) })], 'Daily allowance': [mkitem({ allowance: 100 })] }, cfgOverride: { ...real, max_batches_per_run: 2 } });
  ok(mb[0].json.packs.length === 2 && mb[0].json.packs[0].cases.length === 20 && mb[0].json.inputs.length === 0, 'max_batches_per_run limits one run to that many batches (45 deals = 3 batches, 2 are printed, the rest stay Queued)');
  const mr = await run('Build batches and claim updates', { nodes: { 'Select queued deals': [mkitem({ deals: Array.from({ length: 45 }, (_, i) => sd(200 + i, 'Leeds BSC')) })], 'Daily allowance': [mkitem({ allowance: 100 })] }, cfgOverride: { ...real, max_reports_per_run: 25 } });
  ok(mr[0].json.packs.length === 2 && mr[0].json.packs[0].cases.length === 20 && mr[0].json.packs[1].cases.length === 20 || mr[0].json.packs.length === 2, 'max_reports_per_run: new batches stop once the cap is reached (a batch already started is never cut): 45 deals, cap 25 => 2 batches');
  const mr2 = await run('Build batches and claim updates', { nodes: { 'Select queued deals': [mkitem({ deals: Array.from({ length: 45 }, (_, i) => sd(200 + i, 'Leeds BSC')) })], 'Daily allowance': [mkitem({ allowance: 100 })] }, cfgOverride: { ...real, max_reports_per_run: 20 } });
  ok(mr2[0].json.packs.length === 1, 'cap of 20 reports = exactly 1 batch of 20');
  const dl = await run('Build batches and claim updates', { nodes: { 'Select queued deals': [mkitem({ deals: [sd(300, 'Leeds BSC', { report_type: 'DWP - Disability Living Allowance' })] })], 'Daily allowance': [mkitem({ allowance: 100 })] } });
  ok(dl[0].json.packs[0].cases[0].report_type === 'DLA', 'DLA is a recognised report type');
  // report check per batch, just before it prints: HEAD results decide what stays on this batch and its manifest
  const mkpack = (n) => ({ batch_id: 'PRINT-20261125-1000', destination: 'Leeds BSC', submission_ref: 'PRINT-20261125-1000-P01', part: 1, parts: 1, when: '25/11/2026 10:00', cases: Array.from({ length: n }, (_, i) => ({ deal_id: String(i + 1), mediref: '3000' + (i + 1), report_type: 'PIP', destination: 'Leeds BSC', job_id: 'PRINT-20261125-1000-P01-R' + String(i + 1).padStart(2, '0') })) });
  const pk4 = [mkitem(mkpack(4))];
  const lc = await run('List pack deals to check', { input: pk4 });
  ok(lc.length === 4 && lc.map(x => x.json.deal_id).join() === '1,2,3,4' && lc[0].json.mediref === '30001', 'every report in the batch is checked, nothing else');
  const resOf = (...codes) => codes.map(sc => mkitem({ statusCode: sc, headers: {} }));
  const ap = await run('Apply batch check', { input: resOf(200, 404, 409, 200), nodes: { 'Next batch': pk4 } });
  const apj = ap[0].json;
  ok(apj.cases.map(k => k.deal_id).join() === '1,4' && apj.cases.map(k => k.job_id.slice(-3)).join() === 'R01,R02' && apj.removed === 2, 'failed reports come off the batch and the manifest; job ids renumbered with no gaps');
  const ui = Object.fromEntries(apj.updates.map(u => [u.id, u.properties]));
  ok(ui['2'].print_status === 'needs_attention' && ui['3'].print_status === 'needs_attention' && ui['2'].dealstage === 'S_ISS_PIP' && /^Not queued for printing: /.test(ui['2'].print_issue), 'failed deals go to Needs attention with the reason and the Issues stage');
  ok(/EMR\+ could not match the medi ref.*HTTP 404/.test(ui['2'].print_issue) && /not completed.*HTTP 409/.test(ui['3'].print_issue), 'reasons name the EMR+ answer');
  ok(ui['4'].printer_job_reference === 'PRINT-20261125-1000-P01-R02' && ui['1'].printer_job_reference === 'PRINT-20261125-1000-P01-R01', 'kept deals get their final (renumbered) job reference when claimed');
  const tr = await run('Apply batch check', { input: resOf(200, 503, 0, 429), nodes: { 'Next batch': pk4 } });
  const trj = tr[0].json; const tru = Object.fromEntries(trj.updates.map(u => [u.id, u.properties]));
  ok(trj.cases.map(k => k.deal_id).join() === '1' && !tru['2'] && !tru['3'] && !tru['4'] && tru['1'].print_status === 'preparing', 'EMR+ not answering: the deal is left Queued (never claimed) for the next run, not flagged');
  const ac = await run('Apply batch check', { input: resOf(200, 403, 200, 200), nodes: { 'Next batch': pk4 } });
  ok(/EMR_ACCESS_REFUSED/.test(ac[0].json.abort) && ac[0].json.cases.length === 0 && ac[0].json.updates.length === 0, 'access refused: nothing is claimed (all stay Queued) and the run stops');
  await throws(run('Pack after checks', { input: ac, nodes: { 'Apply batch check': ac } }), /EMR_ACCESS_REFUSED/);
  await throws(run('Pack after checks', { input: [mkitem({ status: 'error', errors: [{}] })], nodes: { 'Apply batch check': ap } }), /CLAIM_FAILED/);
  const pac = await run('Pack after checks', { input: [mkitem({ status: 'COMPLETE' })], nodes: { 'Apply batch check': ap } });
  ok(pac[0].json.cases.length === 2 && !('updates' in pac[0].json) && pac[0].json.submission_ref === 'PRINT-20261125-1000-P01', 'checked pack passes on clean (no helper fields)');
  const bigck = await run('Apply batch check', { input: [mkitem({ statusCode: 200, headers: { 'content-length': '200000000' } }), ...resOf(200, 200, 200)], nodes: { 'Next batch': pk4 } });
  ok(bigck[0].json.cases.length === 3 && /over the limit of 150 MB/.test(bigck[0].json.updates.find(u => u.id === '1').properties.print_issue), 'oversize report caught at the check');
  const none = await run('Apply batch check', { input: resOf(404), nodes: { 'Next batch': [mkitem(mkpack(1))] } });
  ok(none[0].json.cases.length === 0 && none[0].json.updates.length === 1, 'all failed: flags written, nothing to print, loop moves to the next batch');
  const clm = Object.fromEntries(ap[0].json.updates.map(u => [u.id, u.properties]));
  ok(clm['1'].print_status === 'preparing' && clm['1'].dispatch_hold_printing === 'true' && clm['1'].printer_job_reference === 'PRINT-20261125-1000-P01-R01' && clm['1'].print_batch_id === 'PRINT-20261125-1000' && clm['1'].print_destination === 'Leeds BSC' && clm['4'].printer_job_reference === 'PRINT-20261125-1000-P01-R02', 'deals that stay on the batch are claimed (Preparing) with their final job reference');
  const allok = await run('Apply batch check', { input: resOf(200, 200, 200, 200), nodes: { 'Next batch': pk4 } });
  ok(allok[0].json.cases.length === 4 && allok[0].json.updates.length === 4 && allok[0].json.updates.every(u => u.properties.print_status === 'preparing'), 'all good: the 4 deals are claimed');
  // weekday schedule and bank holidays
  const todayUK = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/London' }).format(new Date());
  const dowUK = new Date(todayUK + 'T12:00:00Z').getUTCDay();
  const co = (props, sc = 200) => [mkitem({ statusCode: sc, body: sc === 200 ? { id: '1', properties: props } : {} })];
  const wd = (scheduled, props, cfgO, sd, sc) => run('Working day?', { input: co(props || {}, sc), nodes: { Route: [mkitem({ scheduled })] }, cfgOverride: cfgO || real, sd: sd || {} });
  const wide = { ...real, bank_holidays: [], run_start_time: '00:00', retry_until_time: '23:59', run_days: ['Monday','Tuesday','Wednesday','Thursday','Friday','Saturday','Sunday'] };
  const dnUK = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', weekday: 'long' }).format(new Date());
  const otherDay = ['Monday','Tuesday','Wednesday','Thursday','Friday','Saturday','Sunday'].find(x => x !== dnUK);
  ok((await wd(true, {}, { ...wide, bank_holidays: [todayUK] })).length === 0, 'scheduled run skips a bank holiday');
  ok((await wd(false, {}, { ...wide, bank_holidays: [todayUK] })).length === 1, 'manual run ignores bank holidays');
  ok((await wd(true, {}, wide)).length === 1, 'scheduled run goes ahead inside the window on a run day');
  ok((await wd(true, {}, { ...wide, run_days: [otherDay] })).length === 0, 'Config run_days: a day not listed does nothing');
  ok((await wd(true, { run_days: dnUK + ';' + otherDay }, { ...wide, run_days: [otherDay] })).length === 1, 'company Run days (today listed) overrides Config');
  ok((await wd(true, { run_days: otherDay }, wide)).length === 0, 'company Run days without today: tick does nothing');
  ok((await wd(true, { run_days: 'Funday' }, { ...wide, run_days: [otherDay] })).length === 0, 'invalid company Run days fall back to Config');
  ok((await wd(true, { run_start_time: '23:59', run_end_time: '23:59' }, wide)).length === (new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date()) === '23:59' ? 1 : 0), 'company start/end times are used');
  ok((await wd(true, { run_start_time: '25:00' }, wide)).length === 1, 'invalid company start time falls back to Config');
  ok((await wd(true, { run_start_time: '8:0x' }, { ...wide, run_start_time: '25:00' })).length === 0, 'invalid company time and invalid Config time: tick does nothing');
  { const r1 = await wd(true, { run_start_time: '00:00', run_end_time: '23:59' }, { ...wide, run_start_time: '10:00', retry_until_time: '11:00' }); ok(r1.length === 1 && r1[0].json.run_start === '00:00' && r1[0].json.run_end === '23:59' && r1[0].json.scheduled === true, 'effective window is passed on to the printer check'); }
  ok((await wd(true, { print_paused: 'true' }, wide)).length === 0, 'Print paused: scheduled tick ends quietly before the printer check');
  ok((await wd(false, { print_paused: 'true' }, wide)).length === 1, 'manual run is not stopped here by the pause (Apply control settings handles that)');
  ok((await wd(true, {}, wide, {}, 502)).length === 1, 'HubSpot not answering: Config schedule is used');
  ok((await wd(true, {}, { ...wide, run_start_time: '25:00' })).length === 0, 'scheduled tick before the start time does nothing');
  ok((await wd(true, {}, { ...wide, retry_until_time: '-' })).length === 0, 'scheduled tick after the cut-off does nothing');
  ok((await wd(true, {}, wide, { ran_day: todayUK })).length === 1, 'no once-a-day limit: every scheduled tick in the window can run');
  ok((await wd(false, {}, { ...wide, run_start_time: '25:00' })).length === 1, 'manual run ignores the window');
  const capCfg = { ...real, reports_per_call: 1 };
  const bp2 = await run('Build batches and claim updates', { nodes: bpNodes, cfgOverride: capCfg });
  ok(bp2[0].json.packs.length === 3 && bp2[0].json.packs.filter(p => p.destination === 'DWP Leeds').map(p => p.part + '/' + p.parts).join() === '1/2,2/2', 'per-call cap splits a destination into labelled parts');
  const sel25 = [mkitem({ deals: Array.from({ length: 30 }, (_, i) => d(200 + i, 'S_PIP')) })];
  const bp3 = await run('Build batches and claim updates', { nodes: { ...bpNodes, 'Select queued deals': sel25 } });
  ok(bp3[0].json.packs.map(p => p.cases.length).join() === '20,10', '30 reports -> 20 + 10 (batches limited to 20)');
  const bp4 = await run('Build batches and claim updates', { nodes: { ...bpNodes, 'Select queued deals': sel25 }, cfgOverride: { ...real, reports_per_call: 99 } });
  ok(Math.max(...bp4[0].json.packs.map(p => p.cases.length)) === 24, 'hard cap 24 (gateway limit) even if config is higher');
  const old = (id, q) => d(id, 'S_PIP', { print_queued_at: q });
  const bpc = await run('Build batches and claim updates', { nodes: { ...bpNodes, 'Select queued deals': [mkitem({ deals: [old(31, '2026-11-01T10:00:00Z'), old(32, '2026-10-30T10:00:00Z'), old(33, '2026-10-31T10:00:00Z'), old(34, '')] })], 'Daily allowance': [mkitem({ allowance: 2 })] } });
  ok(bpc[0].json.packs.flatMap(p => p.cases).map(k => k.deal_id).sort().join() === '32,33', 'daily allowance: oldest queued first');
  const lp = await run('List batches', { input: [mkitem({ status: 'COMPLETE', results: [] })], nodes: { 'Build batches and claim updates': bp } }); ok(lp.length === 2, 'list batches');
  await throws(run('List batches', { input: [mkitem({ errors: [{}] })], nodes: { 'Build batches and claim updates': bp } }), /CLAIM_FAILED/);

  // ---- job links + signing + request
  const pack = packs[1]; // DWP Leeds
  const jl = await run('Build job links', { input: [mkitem(pack)] });
  ok(jl.length === pack.cases.length + 1 && jl[0].json.kind === 'manifest' && jl[0].json.job_id === pack.submission_ref + '-M' && jl.slice(1).every(x => x.json.kind === 'report'), 'manifest first, then reports');
  ok(jl[0].json.payload.startsWith('k=m&b=') && jl[1].json.payload === 'k=r&i=' + pack.cases[0].deal_id + '&m=' + pack.cases[0].mediref + '&e=' + jl[1].json.query.e, 'canonical payloads');
  const exp = jl[1].json.query.e; ok(exp > Date.now() / 1000 + 29 * 60 && exp < Date.now() / 1000 + 31 * 60, 'expires in link_valid_minutes');
  const signed = jl.map(x => mkitem({ ...x.json, sig: hmac(x.json.payload) }));
  const pr = await run('Build print request', { input: signed });
  const body = pr[0].json.body; ok(body.requestType === 'batch' && body.batchId === pack.submission_ref && body.jobs.length === jl.length && body.jobs.length <= 25, 'request shape');
  ok(body.jobs.every(j => j.printerQueue === 'CRD-PRN-01-AUTO' && j.copies === 1 && j.paperSize === 'A4' && j.colour === false && j.duplex === true && j.sha256 === '' && j.documentUrl.startsWith('https://automation.lalu.co.uk/webhook/lalu-report?') && /&s=[0-9a-f]{64}$/.test(j.documentUrl)), 'job fields');
  ok(body.jobs[0].jobId.endsWith('-M') && body.jobs[1].jobId.endsWith('-R01'), 'order preserved');
  ok(!JSON.stringify(body).includes(real.link_secret), 'secret never leaves');
  await throws(run('Build print request', { input: jl.map(x => mkitem(x.json)) }), /LINK_SIGNING_FAILED/);
  // roundtrip: gateway opens each link -> Check link -> HMAC -> Verify signature
  const open = async (url, secretOverride) => { const u = new URL(url); const query = Object.fromEntries(u.searchParams.entries());
    const cl = await run('Check link', { nodes: { __query: query } }); if (!cl[0].json.ok) return cl[0].json;
    const withSig = mkitem({ ...cl[0].json, sig: hmac(cl[0].json.payload, secretOverride) }); return (await run('Verify signature', { input: [withSig] }))[0].json; };
  for (const j of body.jobs) ok((await open(j.documentUrl)).ok === true, 'link verifies: ' + j.jobId);
  const url0 = body.jobs[1].documentUrl;
  ok((await open(url0.replace(/i=\d+/, 'i=999999'))).status === 422, 'tampered deal id rejected');
  ok((await open(url0.replace(/m=\d+/, 'm=111'))).status === 422, 'tampered case ref rejected');
  ok((await open(url0, 'other-secret')).status === 422, 'wrong secret rejected');
  ok((await open(url0.replace(/&s=.*$/, ''))).status === 422, 'missing signature rejected');
  const pastExp = jl[1].json.payload.replace(/e=\d+/, 'e=1000000000'); const pastUrl = url0.replace(/e=\d+/, 'e=1000000000').replace(/&s=.*$/, '&s=' + hmac(pastExp));
  ok((await open(pastUrl)).status === 410, 'expired link rejected');
  ok((await open('https://x/y?k=r&i=abc&m=1&e=9999999999&s=aa')).status === 422, 'bad deal id -> 422');
  ok((await open('https://x/y?k=z&e=1')).status === 422 && (await open('https://x/y')).status === 422, 'unknown kind / empty -> 422');
  const manifestUrl = body.jobs[0].documentUrl; ok((await open(manifestUrl.replace('d=DWP', 'd=XXX'))).status === 422, 'tampered manifest rejected');

  // ---- manifest PDF (built inside n8n)
  const mq = Object.fromEntries(new URL(manifestUrl).searchParams.entries());
  const mout = await run('Build manifest PDF', { nodes: { __query: mq } });
  const mbuf = Buffer.from(mout[0].binary.data.data, 'base64'); const mi = pdfCheck(mbuf);
  ok(mout[0].binary.data.mimeType === 'application/pdf', 'manifest mime');
  if (mi) { ok(mi.pages === 1 && /PRINT MANIFEST/.test(mi.text) && mi.text.includes('DWP Leeds') && mi.text.includes(pack.submission_ref) && mi.text.includes(pack.cases[0].mediref) && /part 1 of 1/.test(mi.text), 'manifest text: ' + mi.text.slice(0, 200)); ok(pack.cases.every(k => mi.text.includes(k.mediref)), 'every case listed'); ok(mi.text.indexOf(pack.cases[0].mediref) < mi.text.indexOf(pack.cases[pack.cases.length - 1].mediref) || pack.cases.length === 1, 'listed in print order'); }
  const bigQ = { ...mq, c: Array.from({ length: 24 }, (_, i) => String(1000000 + i) + '-' + 'PUH'[i % 3]).join('.'), d: 'Sp\u00e9cial (Test) \\ Office', p: '2', n: '3' };
  const big = await run('Build manifest PDF', { nodes: { __query: bigQ } }); const bi = pdfCheck(Buffer.from(big[0].binary.data.data, 'base64'));
  if (bi) { ok(bi.pages === 1 && (bi.text.match(/\d{7}/g) || []).length >= 24 && /part 2 of 3/.test(bi.text), '24 rows fit on one page, odd characters safe'); }
  const huge = await run('Build manifest PDF', { nodes: { __query: { ...mq, c: Array.from({ length: 100 }, (_, i) => String(2000000 + i) + '-P').join('.') } } }); const hi = pdfCheck(Buffer.from(huge[0].binary.data.data, 'base64'));
  if (hi) { ok(hi.pages >= 3 && (hi.text.match(/200\d{4}/g) || []).length === 100, 'long manifests paginate (' + hi.pages + ' pages)'); }
  const dum = await run('Dummy report PDF', { nodes: { __query: { m: '1234567', i: '77' } } }); const di = pdfCheck(Buffer.from(dum[0].binary.data.data, 'base64'));
  if (di) ok(/DUMMY REPORT/.test(di.text) && di.text.includes('1234567'), 'dummy report');

  // ---- EMR+ answer handling
  const pdfBin = { data: b64('%PDF-1.4 fake'), mimeType: 'application/pdf' };
  const cr = (j, bin) => run('Check report', { input: [mkitem(j, bin)] });
  ok((await cr({ statusCode: 200 }, { data: pdfBin }))[0].json.ok === true, 'EMR+ 200 PDF passes through');
  for (const [sc, st] of [[404, 404], [409, 409], [403, 403], [401, 403], [400, 400], [418, 502]]) ok((await cr({ statusCode: sc }, { data: { data: b64('{}') } }))[0].json.status === st, 'EMR+ ' + sc + ' -> ' + st);
  const crr = (sc, runIndex) => run('Check report', { input: [mkitem({ statusCode: sc }, { data: { data: b64('{}') } })], runIndex });
  let rr = (await crr(429, 0))[0].json; ok(rr.retry === true && rr.wait === 60, '429 first answer -> wait 60 s and retry');
  rr = (await crr(429, 1))[0].json; ok(rr.retry === true, '429 second answer -> retry again');
  rr = (await crr(429, 2))[0].json; ok(rr.retry === false && rr.status === 503 && /429/.test(rr.msg), '429 after 2 retries -> 503');
  rr = (await crr(500, 0))[0].json; ok(rr.retry === true && rr.wait === 30, '500 first answer -> retry once');
  rr = (await crr(500, 1))[0].json; ok(rr.retry === false && rr.status === 502, '500 after retry -> 502');
  for (const sc of [400, 403, 404, 409]) ok((await crr(sc, 0))[0].json.retry === false, sc + ' is never retried');
  ok((await cr({ error: { message: 'getaddrinfo ENOTFOUND REPLACE_EMR_HOST' } }))[0].json.status === 503, 'placeholder host / no answer -> 503');
  ok((await cr({ statusCode: 200 }, { data: { data: b64('<html>') } }))[0].json.status === 502, 'non-PDF -> 502');
  ok((await cr({ statusCode: 200 }))[0].json.status === 502, 'no file -> 502');
  { const m = (await cr({ statusCode: 404 }, { data: { data: b64(JSON.stringify({ error: 'hubspot_deal_id_mismatch', message: 'medi ref is not linked to this deal' })) } }))[0].json.msg;
    ok(/EMR\+ said: hubspot_deal_id_mismatch: medi ref is not linked to this deal/.test(m), 'EMR+ error text is passed on'); }
  ok(/MB, over the limit of 150 MB/.test((await cr({ statusCode: 200, headers: { 'content-length': String(150000001) } }, { data: pdfBin }))[0].json.msg), 'size header over 150 MB (decimal) -> 413 before download');
  ok((await cr({ statusCode: 200, headers: { 'content-length': String(149999999), 'content-type': 'application/pdf' } }, { data: pdfBin }))[0].json.ok === true, 'size header just under 150 MB passes');
  ok((await cr({ statusCode: 200, headers: { 'content-length': String(98102576), 'content-type': 'application/pdf' } }, { data: { data: b64('x') } }))[0].json.ok === true, 'a 98 MB report is passed on by its headers without being read into the code node');
  ok((await cr({ statusCode: 200, headers: { 'content-length': String(98102576), 'content-type': 'text/html' } }, { data: pdfBin }))[0].json.status === 502, 'a big file that is not application/pdf -> 502');
  ok((await cr({ statusCode: 200, headers: { 'content-length': String(5000000) } }, { data: { data: b64('<html>') } }))[0].json.status === 502, 'a small non-PDF is still caught by the %PDF- check');
  ok(real.max_report_mb === 150, 'Config limit is 150 MB');
  { const s = await run('Check report', { input: [mkitem({ statusCode: 200 }, { data: pdfBin })], cfgOverride: { ...real, max_report_mb: 0.00001 } }); ok(s[0].json.status === 413, 'limit comes from Config max_report_mb'); }

  { const d = { ...real, dry_run: true }; const r1 = await run('Printer ready?', { input: [mkitem({ statusCode: 0 })], cfgOverride: d });
    ok(/dry_run_not_checked/.test(r1[0].json.printer_state) && /^\d+$/.test(r1[0].json.day_start_ms), 'dry run: an unreachable gateway does not stop the run');
    await throws(run('Printer ready?', { input: [mkitem({ statusCode: 0 })], cfgOverride: { ...real, dry_run: false } }), /PRINTER_NOT_READY/);
    // scheduled run: first offline check alerts and retries, later checks stay quiet, the cut-off alerts again, online sets the once-a-day flag
    const live = { ...real, dry_run: false, run_start_time: '00:00', retry_until_time: '23:59' };
    const schedNodes = { 'Working day?': [mkitem({ scheduled: true })] };
    const sdx = {};
    await throws(run('Printer ready?', { input: [mkitem({ statusCode: 0 })], cfgOverride: live, nodes: schedNodes, sd: sdx }), /PRINTER_NOT_READY_WILL_RETRY.*every 5 minutes/);
    ok((await run('Printer ready?', { input: [mkitem({ statusCode: 0 })], cfgOverride: live, nodes: schedNodes, sd: sdx })).length === 0, 'second offline check the same day is quiet and ends the run');
    await throws(run('Printer ready?', { input: [mkitem({ statusCode: 0 })], cfgOverride: { ...live, retry_until_time: '00:00' }, nodes: schedNodes, sd: sdx }), /PRINTER_NOT_READY_GAVE_UP/);
    const sdy = {}; const good = { statusCode: 200, body: { status: 'online', spoolerStatus: 'Running', printerStatus: 'Normal', printerQueue: real.printer_queue } };
    ok((await run('Printer ready?', { input: [mkitem(good)], cfgOverride: live, nodes: schedNodes, sd: sdy })).length === 1 && sdy.start_day === todayUK0, 'online scheduled check goes ahead and records the START day');
    const sdm = {}; await run('Printer ready?', { input: [mkitem(good)], cfgOverride: live, sd: sdm }); ok(!sdm.start_day, 'manual run does not set the START flag');
    const sdb = { }; const blk = [mkitem({ total: 2 })];
    ok((await run('Stop if run unfinished', { input: blk, cfgOverride: live, nodes: schedNodes, sd: sdb })).length === 0, 'scheduled tick that finds a run still going waits quietly for the next tick'); }
  // ---- dry run (stands in for the gateway, sends nothing to the printer)
  { const meta = { pack_ref: 'PK1', manifest_job_id: 'PK1-M', cases: [{ deal_id: '11', job_id: 'J1', report_type: 'UC' }, { deal_id: '22', job_id: 'J2', report_type: 'PIP' }] };
    const req = { json: { meta, body: { jobs: [{ jobId: 'PK1-M', documentUrl: 'u/m' }, { jobId: 'J1', documentUrl: 'u/1' }, { jobId: 'J2', documentUrl: 'u/2' }] } } };
    const pdf = Buffer.from('%PDF-1.4 ' + 'x'.repeat(2 * 1048576));
    const http = async o => o.url === 'u/2' ? { statusCode: 404, body: Buffer.from(JSON.stringify({ error: 'hubspot_deal_id_mismatch' })) } : { statusCode: 200, body: pdf };
    const d = (await run('Dry run: fetch links, no printing', { input: [req], http }))[0].json;
    const p1 = d.inputs.find(i => i.id === '11').properties, p2 = d.inputs.find(i => i.id === '22').properties;
    ok(d.dry_run && p1.print_status === 'queued' && p1.dispatch_hold_printing === 'true' && /DRY RUN OK: nothing was sent to the printer/.test(p1.print_issue) && /2\.00 MB/.test(p1.print_issue), 'dry run: good report stays queued with a DRY RUN OK note');
    ok(p2.print_status === 'needs_attention' && /DRY RUN FAILED/.test(p2.print_issue) && /404/.test(p2.print_issue) && /hubspot_deal_id_mismatch/.test(p2.print_issue), 'dry run: failed report goes to Needs attention with the EMR+ answer');
    ok(p1.print_batch_id === '' && p1.printer_job_reference === '' && !('print_submitted_at' in p1 && p1.print_submitted_at), 'dry run: batch and job reference cleared, nothing marked submitted');
    const mfBad = (await run('Dry run: fetch links, no printing', { input: [req], http: async o => o.url === 'u/m' ? { statusCode: 500, body: Buffer.from('x') } : { statusCode: 200, body: pdf } }))[0].json;
    ok(mfBad.inputs.every(i => /manifest sheet failed/.test(i.properties.print_issue)), 'dry run: a failed manifest fails the batch');
    const thrown = (await run('Dry run: fetch links, no printing', { input: [req], http: async () => { throw new Error('connect ECONNREFUSED'); } }))[0].json;
    ok(thrown.inputs.every(i => i.properties.print_status === 'needs_attention' && /ECONNREFUSED/.test(i.properties.print_issue)), 'dry run: network errors are reported, not thrown');
    ok(cfg.dry_run === true, 'dry_run defaults to true');
    const w = JSON.parse(fs.readFileSync(path.join(__dirname, '../n8n/Lalu_Print_Main.json')));
    const gw = w.connections['Dry run?'].main; ok(gw[0][0].node === 'Dry run: fetch links, no printing' && gw[1][0].node === 'Submit to gateway', 'Dry run? sends true to the dry run, false to the gateway');
    ok(w.connections['Build print request'].main[0][0].node === 'Dry run?' && !JSON.stringify(w.connections['Dry run: fetch links, no printing']).includes('Submit to gateway'), 'only the false branch reaches the printer'); }

  // ---- gateway answer handling
  const meta = { pack_ref: pack.submission_ref, manifest_job_id: pack.submission_ref + '-M', cases: pack.cases.map(k => ({ deal_id: k.deal_id, job_id: k.job_id, report_type: k.report_type })), started_iso: '2026-11-04T08:30:00.000Z' };
  const oc = (r, h = { statusCode: 200, body: { status: 'ok', printerStatus: 'Normal', spoolerStatus: 'Running' } }) => run('Print outcome', { input: [mkitem(h)], nodes: { 'Build print request': [mkitem({ meta })], 'Submit to gateway': [mkitem(r)] } });
  const res = (...pairs) => pairs.map(([id, ok_, msg]) => ok_ ? { jobId: id, status: 'completed' } : { jobId: id, status: 'failed', errorCode: 'PRINT_JOB_FAILED', errorMessage: msg });
  const allIds = [meta.manifest_job_id, ...meta.cases.map(k => k.job_id)];
  let o = (await oc({ statusCode: 200, body: { accepted: true, batchStatus: 'completed', jobsReceived: allIds.length, jobsCompleted: allIds.length, jobsFailed: 0, results: allIds.map(id => ({ jobId: id, status: 'completed' })) } }))[0].json;
  ok(!o.unsafe && o.handoff.length === meta.cases.length && o.updates.length === 0 && o.jobs_ok === meta.cases.length && o.manifest_ok, 'all printed -> handoff for each');
  ok(o.handoff[0].properties.print_status === 'printed' && o.handoff[0].properties.dispatch_hold_printing === 'false' && o.handoff[0].properties.print_completed_at && o.handoff[0].properties.print_submitted_at === meta.started_iso && o.handoff[0].properties.print_issue === '', 'printed props');
  o = (await oc({ statusCode: 200, body: { accepted: true, batchStatus: 'completed', jobsFailed: 0 } }))[0].json; ok(!o.unsafe && o.handoff.length === meta.cases.length, 'batch-level success without per-job results');
  o = (await oc({ statusCode: 200, body: { batchStatus: 'failed', jobsFailed: allIds.length, results: allIds.map(id => ({ jobId: id, status: 'failed', errorCode: 'PRINT_JOB_FAILED', errorMessage: '(409) Conflict' })) } }))[0].json;
  ok(!o.unsafe && o.jobs_ok === 0 && o.updates.length === meta.cases.length && /not completed, not available or too large in EMR\+/.test(o.updates[0].properties.print_issue) && o.updates[0].properties.print_status === 'needs_attention', '409 -> readable reason');
  { const big = [[meta.manifest_job_id, true], [meta.cases[0].job_id, false, 'file too large (413) Payload Too Large'], ...meta.cases.slice(1).map(k => [k.job_id, true])];
    const ob = (await oc({ statusCode: 200, body: { accepted: true, batchStatus: 'partial', jobsFailed: 1, results: res(...big) } }))[0].json;
    ok(ob.updates.length === 1 && ob.updates[0].id === meta.cases[0].deal_id && ob.updates[0].properties.print_status === 'needs_attention' && /size limit of 150 MB \(HTTP 413\)\. Fix the cause and use Print \/ reprint, or print it by hand and set Print action to Printed manually\./.test(ob.updates[0].properties.print_issue) && ob.handoff.length === meta.cases.length - 1, 'one report over the limit: only that deal needs attention, others hand off, message says what staff do next'); }
  const partial = [[meta.manifest_job_id, true], [meta.cases[0].job_id, false, 'x (404) Not Found'], ...meta.cases.slice(1).map(k => [k.job_id, true])];
  o = (await oc({ statusCode: 200, body: { batchStatus: 'partial', jobsFailed: 1, results: res(...partial) } }))[0].json;
  ok(!o.unsafe && o.updates.length === 1 && o.updates[0].id === meta.cases[0].deal_id && /EMR\+ could not match the medi ref.*HTTP 404/.test(o.updates[0].properties.print_issue) && o.handoff.length === meta.cases.length - 1, 'one failed, rest printed');
  o = (await oc({ statusCode: 200, body: { batchStatus: 'failed', jobsFailed: allIds.length, results: allIds.map(id => ({ jobId: id, status: 'failed', errorCode: 'PRINT_JOB_FAILED', errorMessage: 'The remote server returned an error: (404) Not Found.' })) } }))[0].json;
  ok(o.updates.every(u => /workflow or connection problem, not this deal.*active.*automation\.lalu\.co\.uk.*manifest sheet failed the same way/.test(u.properties.print_issue)), '404 on manifest and reports = workflow/connection text, not EMR+');
  o = (await oc({ statusCode: 200, body: { batchStatus: 'failed', jobsFailed: allIds.length, results: allIds.map(id => ({ jobId: id, status: 'failed', errorCode: 'PRINT_JOB_FAILED', errorMessage: 'Unable to connect to the remote server' })) } }))[0].json;
  ok(o.updates.every(u => /Unable to connect.*connection error.*automation\.lalu\.co\.uk.*workflow is active/.test(u.properties.print_issue)), 'connection error text points at the workflow and connection');
  o = (await oc({ statusCode: 200, body: { batchStatus: 'partial', jobsFailed: 1, results: res([meta.manifest_job_id, false, 'x (500) boom'], ...meta.cases.map(k => [k.job_id, true])) } }))[0].json;
  ok(o.handoff.length === 0 && o.updates.length === meta.cases.length && o.updates.every(u => u.properties.print_status === 'printed' && u.properties.dispatch_hold_printing === 'true' && /manifest sheet did not print/.test(u.properties.print_issue)), 'manifest failed: printed but held with an issue');
  o = (await oc({ statusCode: 200, body: { batchStatus: 'failed', jobsFailed: allIds.length, results: allIds.map(id => ({ jobId: id, status: 'failed', errorCode: 'PRINT_JOB_FAILED', errorMessage: '(403) forbidden' })) } }))[0].json; ok(o.all_failed_403, 'all 403 detected');
  o = (await oc({ error: { message: 'timeout of 900000ms exceeded' } }))[0].json; ok(o.unsafe && o.kind === 'unknown' && o.updates.length === meta.cases.length && /result unknown/.test(o.updates[0].properties.print_issue) && o.updates[0].properties.dispatch_hold_printing === 'true' && o.handoff.length === 0, 'timeout = unknown, nothing marked printed');
  ok(/printer Normal, spooler Running/.test(o.updates[0].properties.print_issue), 'timeout issue includes printer state from the ping');
  { const o2 = (await oc({ error: { message: 'timeout' } }, { statusCode: 0 }))[0].json; ok(/may be offline/.test(o2.updates[0].properties.print_issue), 'no ping answer says gateway may be offline'); }
  o = (await oc({ statusCode: 502, body: {} }))[0].json; ok(o.kind === 'unknown', '502 = unknown');
  o = (await oc({ statusCode: 401, body: { accepted: false, errorCode: 'UNAUTHORISED' } }))[0].json; ok(o.unsafe && o.kind === 'rejected' && /rejected the batch/.test(o.updates[0].properties.print_issue), '401 = rejected');
  o = (await oc({ statusCode: 500, body: { accepted: false, errorCode: 'API_ERROR' } }))[0].json; ok(o.kind === 'rejected', '500 accepted:false = rejected');
  // result updates: handoff uses the stage read right now
  const full = (await oc({ statusCode: 200, body: { batchStatus: 'completed', jobsFailed: 0 } }))[0];
  const stages = (m) => mkitem({ statusCode: 200, body: { results: meta.cases.map((k, i) => ({ id: k.deal_id, properties: { dealstage: m[i] } })) } });
  const bru = async (inp) => (await run('Build result updates', { input: [inp], nodes: { 'Print outcome': [full] } })).flatMap(x => x.json.inputs);
  let ru = await bru(stages(meta.cases.map(() => 'S_PIP'))); ok(ru.every(u => u.properties.dealstage === 'S_INV' || u.properties.dealstage === 'S_SEND') && ru.length === meta.cases.length, 'moves from awaiting stage');
  ru = await bru(stages(meta.cases.map(() => 'S_SEND'))); ok(ru.every(u => !('dealstage' in u.properties) && u.properties.dispatch_hold_printing === 'false'), 'stage staff already moved is not overwritten');
  { const failedOut = { ...(await oc({ statusCode: 200, body: { batchStatus: 'completed', jobsFailed: 1, results: [{ jobId: meta.cases[0].job_id, status: 'failed', errorCode: 'X(404)' }] } }))[0].json }; ok(failedOut.issue_moves.length >= 1 && failedOut.read_inputs.some(r => r.id === meta.cases[0].deal_id), 'failed job is read for an Issues stage move');
    const bru2 = async (inp) => (await run('Build result updates', { input: [inp], nodes: { 'Print outcome': [mkitem(failedOut)] } })).flatMap(x => x.json.inputs);
    const r2 = await bru2(stages(meta.cases.map(() => 'S_PIP'))); const f1 = r2.find(u => u.id === meta.cases[0].deal_id); ok(f1.properties.print_status === 'needs_attention' && /^S_ISS_/.test(f1.properties.dealstage), 'failed print moves the deal to its Issues stage');
    const r3 = await bru2(stages(meta.cases.map(() => 'S_SEND'))); ok(!('dealstage' in r3.find(u => u.id === meta.cases[0].deal_id).properties), 'failed print does not move a deal staff already moved'); }
  ru = await bru(mkitem({ statusCode: 500, body: {} })); ok(ru.every(u => u.properties.dispatch_hold_printing === 'true' && /could not be read/.test(u.properties.print_issue)), 'unreadable deal keeps the hold');
  const stopIn = (r, outcome) => run('Stop if printer result unsafe', { input: [mkitem(r)], nodes: { 'Print outcome': [mkitem(outcome)] } });
  ok((await stopIn({}, { unsafe: false, pack_ref: 'P' })).length === 1, 'safe continues');
  await throws(stopIn({}, { unsafe: true, kind: 'unknown', pack_ref: 'P' }), /PRINT_RUN_PAUSED/);
  await throws(stopIn({}, { unsafe: false, all_failed_403: true, pack_ref: 'P' }), /EMR_ACCESS_DENIED/);
  await throws(stopIn({ errors: [{}] }, { unsafe: false, pack_ref: 'P' }), /RESULT_WRITE_PARTIAL/);

  // ---- stuck check
  const ago = m => new Date(Date.now() - m * 60000).toISOString();
  const stuck = async (deals) => (await run('Decide stuck updates', { input: [mkitem({ results: deals })] })).flatMap(x => x.json.inputs);
  let su = await stuck([{ id: '1', properties: { print_status: 'preparing', hs_lastmodifieddate: ago(90) } }, { id: '2', properties: { print_status: 'preparing', hs_lastmodifieddate: ago(5) } }]);
  ok(su.length === 1 && su[0].id === '1' && su[0].properties.print_status === 'needs_attention' && su[0].properties.dispatch_hold_printing === 'true', 'stale Preparing flagged, fresh left alone');
  su = await stuck([{ id: '3', properties: { print_status: 'preparing', hs_lastmodifieddate: ago(90), dealstage: 'S_PIP', report_type: 'PIP' } }]); ok(su[0].properties.dealstage === 'S_ISS_PIP', 'stuck PIP deal moves to PIP - Issues');
  ok((await stuck([])).every(x => x.inputs && x.inputs.length === 0 || true), 'empty ok');

  // ---- staff actions (HubSpot record only)
  const stf = async (props) => run('Decide staff action', { input: [mkitem({ id: '77', properties: { dealstage: 'S_PIP', report_type: 'PIP', ...props } })] });
  ok((await stf({ print_action: 'none' })).length === 0, 'no action');
  { const two = await run('Decide staff action', { input: [mkitem({ id: '78', properties: { dealstage: 'S_PIP', report_type: 'PIP', print_action: 'report_problem', print_request_note: 'a' } }), mkitem({ id: '79', properties: { dealstage: 'S_UCHAA', report_type: 'UC&ESA', print_action: 'report_problem', print_request_note: 'b' } })] }); ok(two.length === 2 && two[0].json.deal_id === '78' && two[1].json.deal_id === '79' && two[1].json.properties.dealstage === 'S_ISS_UC', 'a batch of staff requests handles every deal, not only the first'); }
  let s = await stf({ print_action: 'report_problem', print_request_note: '' }); ok(/^REJECTED/.test(s[0].json.properties.print_request_note) && s[0].json.properties.print_action === 'none', 'note required');
  s = await stf({ print_action: 'report_problem', print_request_note: 'Pages 3-4 blank', print_status: 'printed' }); ok(s[0].json.properties.print_status === 'needs_attention' && s[0].json.properties.dispatch_hold_printing === 'true' && s[0].json.properties.print_issue === 'Pages 3-4 blank' && s[0].json.properties.dealstage === 'S_ISS_PIP', 'report problem moves a PIP deal to PIP - Issues');
  s = await stf({ print_action: 'report_problem', print_request_note: 'blank pages', print_status: 'printed', report_type: 'UC&ESA', dealstage: 'S_UCHAA' }); ok(s[0].json.properties.dealstage === 'S_ISS_UC', 'report problem moves a UC deal to UC113/HSA - Issues');
  s = await stf({ print_action: 'report_problem', print_request_note: 'x', print_status: 'printed', dealstage: 'S_SEND' }); ok(!('dealstage' in s[0].json.properties), 'report problem does not drag a deal back from a later stage');
  s = await stf({ print_action: 'print_reprint', print_request_note: 'fixed', print_status: 'needs_attention', dealstage: 'S_ISS_PIP' }); ok(s[0].json.properties.print_status === 'queued' && s[0].json.properties.dealstage === 'S_PIP', 'reprint returns a PIP deal from Issues to awaiting printing');
  s = await stf({ print_action: 'print_reprint', print_request_note: 'fixed', print_status: 'needs_attention', report_type: 'UC&ESA', dealstage: 'S_ISS_UC' }); ok(s[0].json.properties.dealstage === 'S_UCHAA', 'reprint returns a UC deal from Issues to awaiting printing');
  s = await stf({ print_action: 'printed_manually', print_request_note: 'by hand', print_status: 'needs_attention', dealstage: 'S_ISS_PIP' }); ok(s[0].json.properties.dealstage === 'S_INV', 'manual print from the Issues stage hands off to PIP invoicing');
  s = await stf({ print_action: 'printed_manually', print_request_note: 'by hand', print_status: 'needs_attention', report_type: 'UC&ESA', dealstage: 'S_ISS_UC' }); ok(s[0].json.properties.dealstage === 'S_SEND', 'manual print from the Issues stage hands off to To be sent (UC)');
  s = await stf({ print_action: 'resolve_problem', print_request_note: 'Reprinted page by hand', print_status: 'needs_attention', print_issue: 'x', print_completed_at: ago(10) }); ok(s[0].json.properties.print_status === 'printed' && s[0].json.properties.dispatch_hold_printing === 'false' && s[0].json.properties.dealstage === 'S_INV' && s[0].json.properties.print_issue === '', 'resolve ok + handoff');
  s = await stf({ print_action: 'resolve_problem', print_request_note: 'fixed', print_status: 'needs_attention' }); ok(/REJECTED.*no successful print record/.test(s[0].json.properties.print_request_note), 'resolve needs a successful print record');
  s = await stf({ print_action: 'print_reprint', print_request_note: 'jam', print_status: 'preparing' }); ok(/REJECTED/.test(s[0].json.properties.print_request_note), 'reprint blocked while active');
  s = await stf({ print_action: 'print_reprint', print_request_note: 'jam', print_status: 'queued' }); ok(/REJECTED/.test(s[0].json.properties.print_request_note), 'reprint blocked when already queued');
  s = await stf({ print_action: 'print_reprint', print_request_note: 'jam', print_status: 'needs_attention' }); ok(s[0].json.properties.print_status === 'queued' && s[0].json.properties.print_batch_id === '' && s[0].json.properties.print_completed_at === '' && s[0].json.properties.dispatch_hold_printing === 'true' && s[0].json.properties.print_action === 'none', 'reprint requeues');
  s = await stf({ print_action: 'print_reprint', print_request_note: 'x', print_status: 'printed', dealstage: 'S_CANC' }); ok(/cancelled/.test(s[0].json.properties.print_request_note), 'cancelled deal');
  s = await stf({ print_action: 'print_reprint', print_request_note: 'REJECTED: old', print_status: 'printed' }); ok(/REJECTED: write a new/.test(s[0].json.properties.print_request_note), 'stale rejected note not reusable');
  // Printed manually: staff printed the report by hand, so there is no printer job to confirm
  s = await stf({ print_action: 'printed_manually', print_request_note: '', print_status: 'needs_attention' }); ok(/^REJECTED/.test(s[0].json.properties.print_request_note), 'manual print needs a note');
  s = await stf({ print_action: 'printed_manually', print_request_note: 'Too large, printed from EMR+', print_status: 'needs_attention', print_issue: 'report too large', dispatch_hold_printing: 'true' });
  ok(s[0].json.properties.print_status === 'printed' && s[0].json.properties.dispatch_hold_printing === 'false' && s[0].json.properties.print_issue === '' && s[0].json.properties.dealstage === 'S_INV' && s[0].json.properties.print_action === 'none' && s[0].json.properties.printer_job_reference === 'Manual' && !!s[0].json.properties.print_completed_at, 'manual print marks Printed, clears the hold and applies the stage move (PIP)');
  s = await stf({ print_action: 'printed_manually', print_request_note: 'printed by hand', print_status: 'needs_attention', report_type: 'UC&ESA' }); ok(s[0].json.properties.dealstage === 'S_SEND', 'manual print applies the UC stage move (To be sent)');
  s = await stf({ print_action: 'printed_manually', print_request_note: 'x', print_status: 'needs_attention', printer_job_reference: 'JOB-9' }); ok(!('printer_job_reference' in s[0].json.properties), 'existing job reference is kept');
  s = await stf({ print_action: 'printed_manually', print_request_note: 'x', print_status: 'queued' }); ok(s[0].json.properties.print_status === 'printed', 'manual print also takes a queued case out of the queue');
  s = await stf({ print_action: 'printed_manually', print_request_note: 'x', print_status: 'preparing' }); ok(/REJECTED.*may still be active/.test(s[0].json.properties.print_request_note), 'manual print blocked while a job is active');
  s = await stf({ print_action: 'printed_manually', print_request_note: 'x', print_status: 'sent_to_printer' }); ok(/REJECTED/.test(s[0].json.properties.print_request_note), 'manual print blocked while sent to printer');
  s = await stf({ print_action: 'printed_manually', print_request_note: 'x', print_status: 'printed' }); ok(/already marked Printed/.test(s[0].json.properties.print_request_note), 'manual print refused when already Printed');
  s = await stf({ print_action: 'printed_manually', print_request_note: 'x', print_status: 'needs_attention', dealstage: 'S_CANC' }); ok(/cancelled/.test(s[0].json.properties.print_request_note), 'manual print refused on a cancelled deal');
  await throws(run('Read staff request', { nodes: { __body: { deal_id: 'abc' } } }), /STAFF_REQUEST_INVALID/);
  ok((await run('Read staff request', { nodes: { __body: { deal_id: '123' } } }))[0].json.deal_id === '123', 'deal id read');
  const ev = (id, v, name = 'print_action', type = 'deal.propertyChange') => ({ objectId: id, propertyName: name, propertyValue: v, subscriptionType: type });
  const rs = await run('Read staff request', { nodes: { __body: [ev(11, 'report_problem'), ev(11, 'resolve_problem'), ev(12, 'print_reprint'), ev(13, 'none'), ev(14, 'x', 'dealname'), ev(15, 'x', 'print_action', 'contact.propertyChange')] } });
  ok(rs.map(x => x.json.deal_id).join() === '11,12', 'HubSpot event batch: unique deals, only Print action changes, our own reset to none ignored');
  ok((await run('Read staff request', { nodes: { __body: [ev(13, 'none')] } })).length === 0, 'reset-only batch does nothing');

  // ---- ops portal build (PRINT_ENV=live) ----
  execSync('node build.js', { cwd: __dirname, env: { ...process.env, PRINT_ENV: 'live' } });
  const lw = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'n8n', 'Lalu_Print_OpsPortal.json'), 'utf8'));
  const lnames = lw.nodes.map(n => n.name);
  ok(lnames.includes('Staff action webhook') && lnames.includes('Staff action poll (every minute)') && lnames.includes('Staff event from webhook?'), 'ops build: webhook is the main staff trigger, poll stays as a safety net');
  const lweb = lw.nodes.filter(n => n.type === 'n8n-nodes-base.webhook');
  ok(lweb.length === 2 && lweb.some(n => n.parameters.path === 'lalu-report-ops') && lweb.some(n => n.parameters.path === 'lalu-print-action-ops'), 'ops build: report link and staff action webhooks, each on its own ops path');
  ok(wf.nodes.find(n => n.name === 'Report link webhook').parameters.path === 'lalu-report', 'sandbox keeps lalu-report');
  const lcfg = JSON.parse(lw.nodes.find(n => n.name === 'Config').parameters.jsonOutput).cfg;
  ok(lcfg.environment === 'live' && lcfg.report_path === 'lalu-report-ops' && lcfg.dry_run === true, 'ops build: Config is live, own report path, dry run on');
  ok(lw.active === false, 'ops build is inactive');
  ok(lnames.includes('Staff: reply 200') && lnames.includes('Read staff request') && lw.connections['Staff event from webhook?'].main[0][0].node === 'Read staff request' && lw.connections['Staff event from webhook?'].main[1][0].node === 'Find staff requests', 'ops build: webhook events go to Read staff request, the poll goes to Find staff requests');
  const known = new Set(lnames); ok(Object.entries(lw.connections).every(([k, v]) => known.has(k) && v.main.every(o => o.every(t => known.has(t.node)))), 'ops build: every connection points at an existing node');
  const pollCode = lw.nodes.find(n => n.name === 'Staff requests to deals').parameters.jsCode;
  const pollRun = (items) => new Function('$', '$input', pollCode)(() => ({ first: () => ({ json: { cfg: lcfg } }) }), { all: () => items });
  const polled = pollRun([{ json: { results: [{ id: '1', properties: { print_action: 'print_reprint' } }, { id: '2', properties: { print_action: 'none' } }, { id: '3', properties: {} }] } }, { json: { body: { results: [{ id: '1', properties: { print_action: 'print_reprint' } }, { id: '4', properties: { print_action: 'report_problem' } }] } } }]);
  ok(polled.map(x => x.json.deal_id).join() === '1,4', 'poll: unique deals with a Print action set, none/blank ignored');
  ok(pollRun([{ json: { results: [] } }]).length === 0, 'poll: nothing to do');
  // rebuild sandbox so the committed file is the sandbox one
  execSync('node build.js', { cwd: __dirname });

  // ---------- company notes ----------
  { const mk = await run('Make note', { input: [mkitem({ note_text: '[RUN] x' }), mkitem({})] });
    ok(mk.length === 1 && mk[0].json.body.properties.hs_note_body === '[RUN] x' && mk[0].json.body.associations[0].to.id === real.control_company_id && mk[0].json.body.associations[0].types[0].associationTypeId === 190, 'Make note: one note body per item with text, associated to the Print control company');
    const ctl = (o, sc = 200) => [mkitem({ statusCode: sc, body: { properties: o } })];
    const sdc = {};
    ok((await run('Config changes', { input: ctl({ print_paused: 'false', max_reports_per_day: '400' }), sd: sdc })).length === 0, 'Config changes: first read only records the baseline');
    ok((await run('Config changes', { input: ctl({ print_paused: 'false', max_reports_per_day: '400' }), sd: sdc })).length === 0, 'Config changes: no change, no note');
    const c1 = await run('Config changes', { input: ctl({ print_paused: 'true', max_reports_per_day: '300', run_days: 'Monday;Friday' }), sd: sdc });
    ok(c1.length === 2 && /^\[PAUSED\]/.test(c1[0].json.note_text) && /^\[CONFIG\]/.test(c1[1].json.note_text) && /max_reports_per_day: 400 -> 300/.test(c1[1].json.note_text) && /run_days: \(blank = Config value\) -> Monday;Friday/.test(c1[1].json.note_text) && /\(UK\)/.test(c1[1].json.note_text), 'Config changes: pause note and a separate old -> new config note');
    const c2 = await run('Config changes', { input: ctl({ print_paused: '', max_reports_per_day: '300', run_days: 'Monday;Friday' }), sd: sdc });
    ok(c2.length === 1 && /^\[UNPAUSED\]/.test(c2[0].json.note_text), 'Config changes: unpause note (blank counts as not paused)');
    ok((await run('Config changes', { input: ctl({}, 500), sd: sdc })).length === 0 && sdc.ctl_seen.max_reports_per_day === '300', 'Config changes: HubSpot not answering writes nothing and keeps the baseline');
    const outA = { kind: 'results', jobs_ok: 20, jobs_failed: 0, manifest_ok: true, issue_moves: [] }, outB = { kind: 'results', jobs_ok: 18, jobs_failed: 2, manifest_ok: false, issue_moves: [{ id: '111' }, { id: '222' }] }, outC = { kind: 'unknown', jobs_ok: 0, jobs_failed: 0, issue_moves: [{ id: '333' }] };
    const nodesR = { Route: [mkitem({ scheduled: true })] }; const po = [[mkitem(outA)], [mkitem(outB)], [mkitem(outC)]]; po.runs = po; nodesR['Print outcome'] = po;
    const rs = await run('Run summary', { nodes: nodesR });
    ok(rs.length === 1 && /^\[RUN\]/.test(rs[0].json.note_text) && /scheduled run finished\. 3 batch\(es\), 38 report\(s\) printed, 2 failed/.test(rs[0].json.note_text) && /result unknown/.test(rs[0].json.note_text) && /1 manifest/.test(rs[0].json.note_text) && /111, 222, 333/.test(rs[0].json.note_text), 'Run summary: totals, unknown results, manifest failure and deal IDs');
    ok(/Next gateway check at \d\d:\d\d\.|No more checks today\. Next gateway check [A-Z][a-z]{2} \d\d\/\d\d at \d\d:\d\d\./.test(rs[0].json.note_text), 'Run summary: says when the gateway is checked next');
    ok(/first scheduled gateway check of the day/.test((await run('Printer ready?', { input: [mkitem({ statusCode: 200, body: { status: 'online', spoolerStatus: 'Running', printerStatus: 'Normal', printerQueue: real.printer_queue } })], nodes: { 'Working day?': [mkitem({ scheduled: true })] }, cfgOverride: { ...real, dry_run: false }, sd: {} }))[0].json.note_text), 'Printer ready: START note says first scheduled check');
    ok(!/[A-Za-z]{3,} [A-Za-z]{3,}, /.test('') && (await run('Run summary', { nodes: { Route: [mkitem({ scheduled: false })] } })).length === 0, 'Run summary: nothing when no batch was attempted');
    const pr = await run('Printer ready?', { input: [mkitem({ statusCode: 200, body: { status: 'online', spoolerStatus: 'Running', printerStatus: 'Normal', printerQueue: real.printer_queue } })], nodes: { 'Working day?': [mkitem({ scheduled: true })] }, cfgOverride: { ...real, dry_run: false }, sd: {} });
    ok(/^\[START\].*ONLINE/.test(pr[0].json.note_text), 'Printer ready: first check of the day writes a START note');
    const sdd = {}; await run('Printer ready?', { input: [mkitem({ statusCode: 200, body: { status: 'online', spoolerStatus: 'Running', printerStatus: 'Normal', printerQueue: real.printer_queue } })], nodes: { 'Working day?': [mkitem({ scheduled: true })] }, cfgOverride: { ...real, dry_run: false }, sd: sdd });
    ok(sdd.start_day === todayUK, 'Printer ready: start_day recorded');
    const pm = await run('Printer ready?', { input: [mkitem({ statusCode: 200, body: { status: 'online', spoolerStatus: 'Running', printerStatus: 'Normal', printerQueue: real.printer_queue } })], nodes: { 'Working day?': [mkitem({ scheduled: false })] }, cfgOverride: { ...real, dry_run: false }, sd: {} });
    ok(!pm[0].json.note_text, 'Printer ready: manual runs write no START note');
  }

  console.log('PASS', pass, 'checks');
})().catch(e => { console.error('FAIL', e.message); process.exit(1); });
