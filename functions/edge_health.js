const { summarize, monthlyUsed, brasilDay } = require('./odds_api_monthly_budget');
const { report: clvReport } = require('./placard_value');
const { isAnnulled } = require('./market_integrity');
const { pruneCloudStateLines } = require('./tunnelbear_retention');
const { classifyCycle, groupedIssues, sanitizeReason } = require('./local_cycle_health');
const { cycleOrigin } = require('./local_cycle_origin');
const observationHealth = require('./observation_health');
const observationPolicy = require('./observation_policy');
const nbaPropsObservation = require('./nba_props_observation');

const DAY_MS = 24 * 3600000;
const reportDay = (now = new Date()) => brasilDay(now);
function scheduledSlots(now) {
  const start = now - DAY_MS;
  const first = Math.ceil((start - 50 * 60000) / 3600000) * 3600000 + 50 * 60000;
  const slots = [];
  for (let at = first; at < now; at += 3600000) slots.push(at);
  return slots;
}
const OCT_START = '2026-10-01T03:00:00.000Z';
const OCT_END = '2026-11-01T03:00:00.000Z';
const HOUSE_NAMES = { placard: 'Placard', betano: 'Betano', bwin: 'Bwin', lebull: 'LeBull',
  esc_online: 'ESC Online', goldenpark: 'GoldenPark', retabet: 'Retabet', betclic: 'Betclic' };
const number = value => Number.isFinite(value) ? value.toFixed(2).replace('.', ',') : 'não sei';
function octoberReview(cycles, opportunities, budget) {
  const inOctober = value => Date.parse(value) >= Date.parse(OCT_START) && Date.parse(value) < Date.parse(OCT_END);
  const monthCycles = cycles.filter(row => inOctober(row.startedAt));
  const sent = opportunities.filter(row => inOctober(row.telegramSentAt) && !isAnnulled(row));
  const stats = clvReport(sent);
  const lines = ['Levantamento de outubro (Brasília):'];
  for (const [key, name] of Object.entries(HOUSE_NAMES)) {
    const rows = sent.filter(row => String(row.bookmaker || 'Placard').toLowerCase().replace(/\s+/g, '_') === key);
    const mean = clvReport(rows).mean;
    const success = monthCycles.filter(row => Number(row.gamesByHouse?.[key] || 0) > 0).length;
    lines.push(`${name}: ${rows.length} indicações; CLV ${number(mean)}%; ${success} ciclos com jogos.`);
  }
  lines.push(`CLV médio: ${number(stats.mean)}%; IC 95% [${number(stats.lower)}%; ${number(stats.upper)}%]; n=${stats.n}, eventos=${stats.nEvents}. Bootstrap por evento (4.000 reamostragens).`);
  const run = monthCycles.filter(row => ['read_with_games', 'disconnect_warning'].includes(classifyCycle(row).kind)).length;
  const skipped = monthCycles.filter(row => classifyCycle(row).kind === 'skipped').length;
  const empty = monthCycles.filter(row => classifyCycle(row).kind === 'no_eligible').length;
  const latest = monthCycles.slice().sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt))[0];
  const vpn = latest?.vpnMonthlySpentMB ?? budget.vpn?.spentMB;
  const estimated = monthCycles.filter(row => row.estimated).length;
  lines.push(`VPN: ${number(vpn)} MB usados (${estimated} ciclos com estimativa marcada); créditos usados: ${number(monthlyUsed(budget))}.`);
  lines.push(`Ciclos: ${run} rodados; ${skipped} pulados; ${monthCycles.length - run - skipped - empty} com falha. Fonte: registros recebidos.`);
  if (empty) lines.push(`Sem jogo elegível na Betano: ${empty}.`);
  return lines.join('\n');
}
function composeHealth({ cycles = [], runs = [], opportunities = [], budget = {}, priorErrors = [], octoberBudget = {},
  nflEntries = null, nflError = null, nbaSample = null, nbaPropsEntries = null, nbaPropsError = null,
  nbaPropsRound = null }, now = Date.now()) {
  const start = now - DAY_MS;
  const allRecent = cycles.filter(row => Date.parse(row.startedAt) >= start && Date.parse(row.startedAt) < now);
  const recent = allRecent.filter(row => cycleOrigin(row) === 'scheduler');
  const manual = allRecent.filter(row => ['manual', 'test'].includes(cycleOrigin(row)));
  const unknown = allRecent.filter(row => cycleOrigin(row) === 'unknown');
  const complete = recent.filter(row => ['read_with_games', 'disconnect_warning'].includes(classifyCycle(row).kind));
  const skipped = recent.filter(row => classifyCycle(row).kind === 'skipped');
  const empty = recent.filter(row => classifyCycle(row).kind === 'no_eligible');
  const failed = recent.filter(row => ['vpn_failed', 'other_failed'].includes(classifyCycle(row).kind));
  const missing = scheduledSlots(now).filter(slot => !recent.some(row =>
    Math.abs(Date.parse(row.startedAt) - slot) <= 15 * 60000));
  const houses = [...new Set(recent.flatMap(row => Object.entries(row.gamesByHouse || {})
    .filter(([, games]) => games > 0).map(([house]) => house)))].sort();
  const workflowRuns = runs.filter(row => Date.parse(row.created_at) >= start && Date.parse(row.created_at) < now);
  const success = workflowRuns.filter(row => row.conclusion === 'success').length;
  const workflowFailures = workflowRuns.filter(row => row.status === 'completed' && row.conclusion !== 'success');
  const sent = opportunities.filter(row => Date.parse(row.telegramSentAt) >= start
    && Date.parse(row.telegramSentAt) < now).length;
  const latest = recent.slice().sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt))[0];
  const usedCredits = monthlyUsed(budget);
  const remainingCredits = summarize(budget).totalRemaining;
  const issues = groupedIssues(recent, [
    ...priorErrors.map(error => ({ category: /Telegram/i.test(error) ? 'Telegram'
      : /GitHub/i.test(error) ? 'GitHub' : /Retenção/i.test(error) ? 'retenção de estados' : 'erro externo', originalError: error })),
    ...workflowFailures.map(row => ({ category: 'Placard x Pinnacle', originalError: row.conclusion })),
  ]);
  const describe = row => row.examples.length <= 1
    ? `${row.count}× ${row.category} — ${row.example || 'motivo original não preservado'}`
    : `${row.count}× ${row.category}\n${row.examples.map(item => `  ${item.count}× ${item.reason}`).join('\n')}`;
  const errors = issues.filter(row => !row.warning).map(describe);
  const warnings = issues.filter(row => row.warning).map(describe);
  const lines = [`Saúde Edge Finder — ${brasilDay(new Date(now))}, últimas 24 horas`];
  if (!recent.length) lines.push('⚠️ computador desligado ou coleta parada — nenhum registro de ciclo local chegou.');
  lines.push(`Ciclos locais: ${complete.length + empty.length} rodados; ${skipped.length} pulados; ${failed.length} com falha; ${missing.length} ausentes.`);
  lines.push(`Sem jogo elegível na Betano: ${empty.length} (incluídos nos rodados).`);
  lines.push(`Ciclos manuais: ${manual.filter(row => cycleOrigin(row) === 'manual').length}; testes: ${manual.filter(row => cycleOrigin(row) === 'test').length}; origem não comprovada: ${unknown.length}.`);
  if (manual.length || unknown.length) {
    lines.push('Fora da contagem do Agendador:');
    for (const cycle of [...manual, ...unknown]) {
      const label = { manual: 'manual', test: 'manual/teste', unknown: 'origem não comprovada' }[cycleOrigin(cycle)];
      const at = new Intl.DateTimeFormat('pt-BR', { timeZone: 'America/Sao_Paulo',
        day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }).format(new Date(cycle.startedAt));
      const cause = classifyCycle(cycle);
      lines.push(`${label} ${at}: ${cause.category}${cause.originalError ? ` — ${cause.originalError}` : ''}`);
    }
  }
  if (skipped.length) {
    const reasons = new Map();
    for (const row of skipped) {
      const reason = sanitizeReason(row.pauseReason || row.reason) || 'motivo não registrado';
      reasons.set(reason, (reasons.get(reason) || 0) + 1);
    }
    lines.push(`Pulados: ${[...reasons].map(([reason, count]) => `${count}× ${reason}`).join(' | ')}.`);
  }
  lines.push(`Casas com jogos: ${houses.join(', ') || 'nenhuma'}.`);
  lines.push(`Placard x Pinnacle: ${success} execuções com sucesso; ${workflowFailures.length} sem sucesso.`);
  lines.push(`Indicações enviadas: ${sent}.`);
  lines.push(`Créditos no mês: ${number(usedCredits)} usados; ${number(remainingCredits)} restantes.`);
  const month = brasilDay(new Date(now)).slice(0, 7);
  const monthLatest = allRecent.filter(row => (row.vpnBudgetMonth || brasilDay(new Date(row.startedAt)).slice(0, 7)) === month)
    .sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt))[0];
  lines.push(`VPN no mês: ${number(monthLatest?.vpnMonthlySpentMB ?? budget.vpn?.spentMB)} MB usados.`);
  if (brasilDay(new Date(now)) === '2026-11-01') lines.push(octoberReview(cycles, opportunities, octoberBudget));
  if (warnings.length) lines.push('Avisos:', ...warnings);
  lines.push('Erros por categoria:', ...(errors.length ? errors : ['nenhum registrado']));
  for (const summary of [...new Set(recent.map(row => row.tunnelBear?.screenSummary).filter(Boolean))].slice(-5)) lines.push('Tela TunnelBear: ' + sanitizeReason(summary));
  if (issues.some(row => row.category === 'TunnelBear pede login')) lines.push('TunnelBear pede login: abrir o TunnelBear e fazer login.');
  if (observationPolicy.nfl && nflEntries !== null) lines.push(observationHealth.nflHealth(nflEntries, now).text);
  else if (observationPolicy.nfl && nflError) lines.push('NFL (observação): não confirmado — histórico central indisponível.');
  if (nbaPropsEntries !== null) lines.push(nbaPropsObservation.health(nbaPropsEntries, now,
    nbaPropsRound ? { ...nbaPropsRound, reason: sanitizeReason(nbaPropsRound.reason || '') } : null).text);
  else if (observationPolicy.nbaPlayerPoints && nbaPropsError) lines.push('Props NBA (observação): não confirmado — registro indisponível.');
  const sampleLine = observationHealth.sampleHealth(nbaSample, now);
  if (sampleLine) lines.push(sampleLine);
  const text = lines.join('\n');
  return { text, messages: splitHealthMessages(text), issues, warnings, counts: { run: complete.length + empty.length,
    noEligible: empty.length, disconnectWarnings: recent.filter(row => classifyCycle(row).kind === 'disconnect_warning').length,
    skipped: skipped.length, failed: failed.length, missing: missing.length,
    manual: manual.filter(row => cycleOrigin(row) === 'manual').length,
    tests: manual.filter(row => cycleOrigin(row) === 'test').length, unknown: unknown.length,
    workflowSuccess: success, workflowFailed: workflowFailures.length, sent }, errors,
    missingSlots: missing.map(at => new Date(at).toISOString()) };
}
function splitHealthMessages(text, limit = 3900) {
  const messages = []; let current = '';
  for (let line of String(text).split('\n')) {
    while (line.length > limit) {
      if (current) { messages.push(current); current = ''; }
      messages.push(line.slice(0, limit)); line = line.slice(limit);
    }
    if (current.length + line.length + 1 > limit) { messages.push(current); current = ''; }
    current += (current ? '\n' : '') + line;
  }
  if (current) messages.push(current);
  return messages;
}
async function sendHealthReport(ref, report, send) {
  const messages = report.messages || splitHealthMessages(report.text);
  const messageIds = report.messageIds || [];
  for (let index = report.nextMessageIndex || 0; index < messages.length; index++) {
    const messageId = await send(messages[index]);
    messageIds.push(messageId);
    await ref.set({ messages, messageIds, nextMessageIndex: index + 1 }, { merge: true });
  }
  await ref.set({ status: 'sent', messageId: messageIds.at(-1) || null,
    sentAt: new Date().toISOString() }, { merge: true });
}
async function loadHealth(db, token, now = Date.now(), fetchImpl = fetch, { readOnly = false } = {}) {
  const since = new Date(now - DAY_MS).toISOString();
  const october = brasilDay(new Date(now)) === '2026-11-01';
  const dataSince = october ? OCT_START : since;
  const errors = [];
  try { if (!readOnly) await pruneCloudStateLines(db, now); }
  catch { errors.push('Retenção de estados TunnelBear pendente'); }
  const [cycles, opportunities, budget, reports, alerts, octoberBudget] = await Promise.all([
    db.collection('_local_cycle_health').where('startedAt', '>=', dataSince).get(),
    db.collection('_placard_opportunities').where('telegramSentAt', '>=', dataSince).get(),
    db.collection('_odds_api_budget').doc(brasilDay(new Date(now)).slice(0, 7)).get(),
    db.collection('_edge_health_reports').orderBy('generatedAt', 'desc').limit(3).get(),
    db.collection('_edge_budget_alerts').where('failedAt', '>=', since).get(),
    october ? db.collection('_odds_api_budget').doc('2026-10').get() : Promise.resolve(null),
  ]);
  const vpn = budget.data()?.vpn;
  const loginPending = vpn?.tunnelBear?.failure?.code === 'LoginRequired' || vpn?.operatorIssue === 'login';
  if (!readOnly && loginPending && vpn.loginReminderDay !== brasilDay(new Date(now))) {
    // Reuse the existing budget-document notification trigger; no new schedule.
    await db.collection('_odds_api_budget').doc(brasilDay(new Date(now)).slice(0, 7))
      .set({ vpn: { loginReminderDay: brasilDay(new Date(now)) } }, { merge: true });
  }
  let runs = [];
  try {
    for (let page = 1; ; page++) {
      const response = await fetchImpl(`https://api.github.com/repos/ubereats-oss/edge-finder/actions/workflows/placard_value.yml/runs?per_page=100&page=${page}`, {
        headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json',
          'User-Agent': 'Edge-Finder-health' }, signal: AbortSignal.timeout(15000) });
      if (!response.ok) throw new Error(`GitHub HTTP ${response.status}`);
      const batch = (await response.json()).workflow_runs || [];
      runs.push(...batch);
      if (batch.length < 100 || Date.parse(batch.at(-1).created_at) < Date.parse(since)) break;
    }
  } catch (error) { errors.push(`consulta GitHub: ${error.message}`); }
  for (const report of reports.docs) {
    const row = report.data();
    if (row.status === 'send_failed') errors.push(`Telegram anterior: ${row.error || 'falha sem detalhe'}`);
  }
  for (const alert of alerts.docs) errors.push(`Aviso Telegram ${alert.id}: ${alert.data().error}`);
  let nflEntries = null, nflError = null, nbaSample = null, nbaPropsEntries = null, nbaPropsError = null, nbaPropsRound = null;
  if (observationPolicy.nfl) {
    try { nflEntries = await observationHealth.loadNflLedger(token, fetchImpl); }
    catch (error) { nflError = error.message; }
  }
  try {
    nbaPropsEntries = (await db.collection(nbaPropsObservation.COLLECTION)
      .select('apiSport', 'eventId', 'comparedAt', 'commenceTime', 'closingStatus', 'clvPct', 'annulled', 'status').get())
      .docs.map(doc => doc.data());
  } catch (error) { nbaPropsError = error.message; }
  try {
    nbaPropsRound = (await db.collection(nbaPropsObservation.DAILY_COLLECTION).orderBy('date', 'desc').limit(1)
      .select('date', 'status', 'reason', 'games', 'synchronizedPairs', 'credits', 'uncertainCredits', 'roundMB', 'roundMBEstimated').get())
      .docs[0]?.data() || null;
  } catch { nbaPropsRound = { status: 'não confirmado', reason: 'registro da rodada indisponível' }; }
  try { nbaSample = (await db.collection('system').doc('nbaPropsSampleHealth').get()).data() || null; }
  catch { nbaSample = { attempts: [{ status: 'failed', reason: 'estado da amostragem indisponível' }] }; }
  return composeHealth({ cycles: cycles.docs.map(doc => doc.data()), runs,
    opportunities: opportunities.docs.map(doc => doc.data()), budget: budget.data() || {}, priorErrors: errors,
    octoberBudget: octoberBudget?.data() || {}, nflEntries, nflError, nbaSample, nbaPropsEntries, nbaPropsError, nbaPropsRound }, now);
}
module.exports = { scheduledSlots, composeHealth, loadHealth, reportDay, octoberReview, splitHealthMessages, sendHealthReport };
