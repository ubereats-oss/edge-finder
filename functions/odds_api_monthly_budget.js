// Saldo real por chave; reserva variável para indicações já enviadas.
// Sem evidência de custo/indicações, preserva a reserva antiga de 1.000.
const crypto = require('crypto');
const axios = require('axios');
const closingRules = require('./closing_odds_rules');
const nbaProps = require('./nba_props_observation');

// Espelho do ledger NFL; os workflows serializados reservam antes de publicar
// novas indicações e só liberam a reserva depois de persistir o fechamento.
function nflClosingReserve(entries, now = Date.now()) {
  if (!Array.isArray(entries)) throw new Error('Espelho de fechamentos NFL inválido.');
  const groups = new Map();
  let openCount = 0;
  for (const e of entries) {
    if (e.esporte !== 'americanfootball/nfl' || !closingRules.isClosingOddsEligible(e)) continue;
    const start = Date.parse(e.commenceTime);
    if (!Number.isFinite(start) || start < now - closingRules.CLOSING_ODDS_CAPTURE_WINDOW_AFTER_MS) continue;
    const key = `${e.eventId || e.game}|${e.commenceTime}`;
    if (!groups.has(key)) groups.set(key, new Set());
    groups.get(key).add(e.market);
    openCount++;
  }
  const marketCount = [...groups.values()].reduce((sum, markets) => sum + markets.size, 0);
  return { openCount, eventCount: groups.size, marketCount, amount: marketCount * 2,
    attempts: 2, costSource: 'model_ledger_nfl:mercados distintos por evento, região us' };
}

const CLOSING_RESERVE = 800;
const READING_MARGIN = 200;
const MONTHLY_SPEND_CAP = 5000;
const MONTHLY_READ_CAP = MONTHLY_SPEND_CAP - CLOSING_RESERVE;
const SCHEMA_VERSION = 3;
const PENDING_TTL_MS = 2 * 60 * 1000;
const API_ROOT = 'https://api.the-odds-api.com/v4';

function closingReserve(evidence) {
  if (evidence?.mode === 'variable' && Number.isSafeInteger(evidence.openCount) && evidence.openCount >= 0
      && Number.isFinite(evidence.maxClosingCost) && evidence.maxClosingCost > 0
      && Number.isSafeInteger((evidence.openCount + 1) * evidence.maxClosingCost * 2)) {
    const propsAmount = evidence.nbaPropsReserve?.amount ?? 0;
    if (!Number.isSafeInteger(propsAmount) || propsAmount < 0) throw new Error('Reserva props NBA inválida.');
    const { nflReserve: ignoredNflReserve, ...activeEvidence } = evidence;
    return { ...activeEvidence, amount: (evidence.openCount + 1) * evidence.maxClosingCost * 2 + propsAmount, reason: null };
  }
  return { mode: 'fallback', amount: CLOSING_RESERVE + READING_MARGIN,
    reason: evidence?.reason || 'Custo real dos fechamentos ou indicações abertas indisponível.' };
}

function stateReserve(state) {
  return closingReserve(state.syncComplete === false
    ? { reason: 'Saldo real indisponível; limites anteriores preservados.' } : state.dynamicReserve);
}

function reserveFromRecords(opportunities, closingCosts, observedAt = new Date().toISOString(), nbaPropsReserve = null) {
  if (!Array.isArray(opportunities) || !Array.isArray(closingCosts))
    return closingReserve({ reason: 'Indicações abertas ou custos de fechamento não puderam ser obtidos.' });
  const costs = closingCosts.filter(cost => Number.isFinite(cost) && cost > 0);
  if (!costs.length) return closingReserve({ reason: 'Nenhum custo real positivo de captura de fechamento registrado.' });
  const openCount = opportunities.filter(row => (row.telegramSentAt || row.telegramMessageId)
    && row.annulled !== true && row.status !== 'anulada' && row.closingStatus !== 'anulada'
    && row.closingStatus !== 'capturada' && !row.closingCapturedAt).length;
  return closingReserve({ mode: 'variable', openCount, maxClosingCost: Math.max(...costs), observedAt,
    costSource: 'results/placard_current/runs:budget.lastClosingCredits', ...(nbaPropsReserve ? { nbaPropsReserve } : {}) });
}

async function readReserveEvidence(db, reader = { get: query => query.get() }, prior = {}) {
  try {
    const opportunities = await reader.get(db.collection('_placard_opportunities')
      .select('telegramSentAt', 'telegramMessageId', 'annulled', 'status', 'closingStatus', 'closingCapturedAt'));
    const captures = await reader.get(db.collection('results').doc('placard_current').collection('runs')
      .where('budget.lastClosingCredits', '>', 0).orderBy('budget.lastClosingCredits', 'desc').limit(1));
    const costs = captures.docs.map(doc => doc.data().budget?.lastClosingCredits);
    // Também protege custos maiores observados antes da publicação do resumo.
    if (Number.isFinite(prior.maxClosingRequestCost) && prior.maxClosingRequestCost > 0)
      costs.push(prior.maxClosingRequestCost);
    const props = await reader.get(db.collection(nbaProps.COLLECTION)
      .where('closingStatus', '==', 'pendente').select('eventId', 'commenceTime', 'closingStatus', 'clvPct'));
    return reserveFromRecords(opportunities.docs.map(doc => doc.data()), costs,
      new Date().toISOString(), nbaProps.reserve(props.docs.map(doc => doc.data())));
  } catch (error) {
    return closingReserve({ reason: `Consulta de indicações/custos indisponível: ${safeError(error)}.` });
  }
}

function database() {
  const admin = require('firebase-admin');
  if (!admin.apps.length) {
    const projectId = 'odds-app-edge';
    if (process.env.GITHUB_ACTIONS === 'true') {
      const account = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
      if (account.project_id !== projectId) throw new Error('Projeto Firebase divergente.');
      admin.initializeApp({projectId, credential: admin.credential.cert(account)});
    } else {
      if (!process.env.K_SERVICE && process.env.GOOGLE_APPLICATION_CREDENTIALS) {
        throw new Error('Use o login ADC sem arquivo de chave.');
      }
      admin.initializeApp({projectId, credential: admin.credential.applicationDefault()});
    }
  }
  return admin.firestore();
}

function estimateCost(url, params = {}) {
  const pathname = new URL(url).pathname;
  if (/\/sports\/?$/.test(pathname) || /\/events\/?$/.test(pathname)) return 0;
  if (/\/scores\/?$/.test(pathname)) return params.daysFrom ? 2 : 1;
  if (!/\/odds\/?$/.test(pathname)) throw new Error('Endpoint sem custo conhecido; chamada bloqueada.');
  const markets = new Set(String(params.markets || 'h2h').split(',').filter(Boolean)).size;
  const regions = params.bookmakers
    ? Math.ceil(new Set(String(params.bookmakers).split(',').filter(Boolean)).size / 10)
    : new Set(String(params.regions || 'us').split(',').filter(Boolean)).size;
  return markets * regions * (pathname.includes('/historical/') ? 10 : 1);
}

function keyFingerprint(key) {
  return crypto.createHash('sha256').update(key).digest('hex');
}

function parseHeaders(headers = {}) {
  const remaining = Number(headers['x-requests-remaining']);
  const used = Number(headers['x-requests-used']);
  const last = Number(headers['x-requests-last']);
  if (!Number.isFinite(remaining) || remaining < 0) throw new Error('The Odds API não informou x-requests-remaining; saldo indisponível e chamada bloqueada.');
  return {
    remaining,
    used: Number.isFinite(used) && used >= 0 ? used : null,
    last: Number.isFinite(last) && last >= 0 ? last : null,
  };
}

function safeError(error) {
  if (error.response?.status) return `HTTP ${error.response.status}`;
  if (error.code) return `rede ${String(error.code).slice(0, 40)}`;
  return 'falha sem resposta válida';
}

function monthId(now = new Date()) {
  return brasilDay(now).slice(0, 7);
}
function brasilDay(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Sao_Paulo',
    year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(now);
  const value = Object.fromEntries(parts.map(part => [part.type, part.value]));
  return `${value.year}-${value.month}-${value.day}`;
}
function daysRemaining(day) {
  const [year, month, date] = day.split('-').map(Number);
  return new Date(Date.UTC(year, month, 0)).getUTCDate() - date + 1;
}
function dailyReadBudget(state, now = new Date(), availableOverride = null) {
  const day = brasilDay(now);
  const usage = state.dailyUsage?.[day] || {};
  const spentToday = Number(usage.total || 0);
  const readingSpent = Math.max(0, spentToday - Number(usage.closing || 0));
  const pendingToday = Object.values(state.pendingRequests || {}).filter(row =>
    brasilDay(new Date(row.createdAt)) === day);
  const pendingCost = pendingToday.reduce((sum, row) => sum + Number(row.cost || 0), 0);
  const pendingReading = pendingToday.filter(row => !/closing/i.test(row.label))
    .reduce((sum, row) => sum + Number(row.cost || 0), 0);
  const available = availableOverride ?? summarize(state).available;
  const allowance = Math.max(0, available - stateReserve(state).amount);
  return { day, daysRemaining: daysRemaining(day), allowance,
    spent: readingSpent + pendingReading,
    remaining: allowance };
}

function monthRef(db, month = monthId()) {
  return db.collection('_odds_api_budget').doc(month);
}

function pendingCostForKey(pendingRequests, fingerprint) {
  return Object.values(pendingRequests || {}).reduce((sum, row) =>
    sum + (row.keyFingerprint === fingerprint ? Number(row.cost || 0) : 0), 0);
}

function monthlyUsed(state = {}) {
  const balances = state.keyFingerprints?.length
    ? state.keyFingerprints.map(fingerprint => state.keyBalances?.[fingerprint]).filter(Boolean)
    : Object.values(state.keyBalances || {});
  return balances.reduce((sum, row) => sum + Number(row.used || 0), 0);
}

function summarize(state = {}) {
  const active = state.keyFingerprints?.length
    ? state.keyFingerprints.map(fingerprint => state.keyBalances?.[fingerprint]).filter(Boolean)
    : Object.values(state.keyBalances || {});
  const balances = active;
  const totalRemaining = balances.reduce((sum, row) => sum + Number(row.remaining || 0), 0);
  const pendingCredits = Object.values(state.pendingRequests || {}).reduce((sum, row) => sum + Number(row.cost || 0), 0);
  const available = Math.max(0, totalRemaining - pendingCredits);
  return {
    totalRemaining,
    pendingCredits,
    available,
    closingReserve: stateReserve(state).amount,
    dynamicReserve: stateReserve(state),
    readingAvailable: Math.max(0, available - stateReserve(state).amount),
    lastSyncedAt: state.lastSyncedAt || null,
    keyCount: balances.length,
    syncComplete: state.syncComplete === true,
    dailyUsage: state.dailyUsage || {},
    dailyReadBudget: dailyReadBudget(state, new Date(), available),
    keyStatuses: (state.keyFingerprints || []).map((fingerprint, index) => {
      const row = state.keyBalances?.[fingerprint] || {};
      const difference = Number(row.suspiciousDifference || 0);
      return { index: index + 1, status: difference > 0 ? 'uso externo suspeito' : 'normal',
        difference, apiUsed: row.used ?? null, systemUsed: row.systemUsed ?? 0,
        baselineUsed: row.baselineUsed ?? null, remaining: row.remaining ?? null };
    }),
  };
}

function removeExpiredPending(pendingRequests, now) {
  return Object.fromEntries(Object.entries(pendingRequests || {}).filter(([, row]) => {
    const created = Date.parse(row.createdAt || '');
    return Number.isFinite(created) && now - created <= PENDING_TTL_MS;
  }));
}

function updateObservation(previous, observation, observedAt) {
  if (!previous || observation.used === null || previous.used === null || previous.used === undefined) {
    return { ...previous, ...observation, observedAt };
  }
  // x-requests-used é cumulativo até a virada mensal. Ignora respostas antigas
  // que terminem depois de uma resposta mais recente da mesma chave.
  if (observation.used < previous.used) return previous;
  return { ...previous, ...observation, observedAt };
}

function trackUsage(previous, observation, observedAt, ownCost = 0) {
  const next = updateObservation(previous, observation, observedAt);
  const baselineUsed = previous?.baselineUsed ?? observation.used ?? null;
  const systemUsed = Number(previous?.systemUsed || 0) + ownCost;
  const difference = baselineUsed === null || next.used === null
    ? 0 : Math.max(0, next.used - baselineUsed - systemUsed);
  return { ...next, baselineUsed, systemUsed,
    suspiciousDifference: Math.max(Number(previous?.suspiciousDifference || 0), difference) };
}

function planReservation(state, keys, cost, label, excludedIndexes = new Set()) {
  const fingerprints = keys.map(keyFingerprint);
  const realBalancesAvailable = state.schemaVersion === SCHEMA_VERSION && state.syncComplete === true
    && fingerprints.every(fingerprint => Number.isFinite(state.keyBalances?.[fingerprint]?.remaining));
  const pendingRequests = removeExpiredPending(state.pendingRequests, Date.now());
  const candidates = keys.map((key, index) => {
    const fingerprint = fingerprints[index];
    const known = state.keyBalances?.[fingerprint]?.remaining;
    const remaining = (Number.isFinite(known) ? known : Infinity)
      - pendingCostForKey(pendingRequests, fingerprint);
    return { key, index, fingerprint, remaining };
  }).filter(row => row.remaining >= cost && !excludedIndexes.has(row.index))
    .sort((a, b) => b.remaining - a.remaining);
  const pendingCost = Object.values(pendingRequests).reduce((sum, row) => sum + Number(row.cost || 0), 0);
  const available = Math.max(0, summarize({ ...state, pendingRequests }).totalRemaining - pendingCost);
  const closing = /closing/i.test(label);
  if (realBalancesAvailable) {
    const requiredFloor = closing ? 0 : closingReserve(state.dynamicReserve).amount;
    if (available - cost < requiredFloor || !candidates.length) {
      throw new Error(`Saldo real insuficiente: total=${available}, reserva_fechamentos=${requiredFloor}, disponível_leituras=${Math.max(0, available - requiredFloor)}, custo=${cost} (${label}).`);
    }
  } else {
    const spent = monthlyUsed(state) + pendingCost;
    const monthlyLimit = closing ? MONTHLY_SPEND_CAP : MONTHLY_READ_CAP;
    if (spent + cost > monthlyLimit || !candidates.length) {
      throw new Error(`Teto mensal de ${closing ? 'créditos totais' : 'leituras'} atingido no modo sem saldo real: usado=${spent}, limite=${monthlyLimit}, custo=${cost} (${label}).`);
    }
  }
  return { ...candidates[0], availableAfter: realBalancesAvailable ? available - cost : null,
    balanceMode: realBalancesAvailable ? 'real' : 'limite_antigo' };
}

async function refreshBalances(keys, { httpGet = axios.get, db = database(), now = Date.now() } = {}) {
  if (!keys?.length) throw new Error('Sem chaves The Odds API para reconciliar os saldos.');
  const observations = [];
  const failures = [];
  for (let index = 0; index < keys.length; index++) {
    try {
      const response = await httpGet(`${API_ROOT}/sports`, {
        timeout: 15000,
        params: { apiKey: keys[index] },
      });
      observations.push({ fingerprint: keyFingerprint(keys[index]), index,
        ...parseHeaders(response.headers), });
    } catch (error) {
      const headers = error.response?.headers;
      if (headers?.['x-requests-remaining'] !== undefined) {
        try {
          observations.push({ fingerprint: keyFingerprint(keys[index]), index, ...parseHeaders(headers) });
        } catch (headerError) {
          failures.push(`chave ${index + 1}: ${safeError(headerError)}`);
        }
      } else failures.push(`chave ${index + 1}: ${safeError(error)}`);
    }
  }

  const ref = monthRef(db, monthId(new Date(now)));
  const observedAt = new Date(now).toISOString();
  const fingerprints = keys.map(keyFingerprint);
  const dynamicReserve = await readReserveEvidence(db, { get: query => query.get() });
  await db.runTransaction(async tx => {
    const snap = await tx.get(ref);
    const prior = snap.data() || {};
    const sameMonth = prior.month === monthId(new Date(now));
    const keyBalances = sameMonth
      ? Object.fromEntries(fingerprints.filter(fingerprint => prior.keyBalances?.[fingerprint])
        .map(fingerprint => [fingerprint, prior.keyBalances[fingerprint]]))
      : {};
    for (const observation of observations) {
      const priorBalance = keyBalances[observation.fingerprint];
      keyBalances[observation.fingerprint] = {
        ...trackUsage(priorBalance, observation, observedAt),
        index: observation.index,
      };
    }
    const pendingRequests = sameMonth
      ? Object.fromEntries(Object.entries(removeExpiredPending(prior.pendingRequests, now))
        .filter(([, row]) => fingerprints.includes(row.keyFingerprint)))
      : {};
    const doc = {
      schemaVersion: SCHEMA_VERSION,
      ...(prior.vpn ? { vpn: prior.vpn } : {}),
      month: monthId(new Date(now)),
      closingReserve: dynamicReserve.amount,
      dynamicReserve,
      maxClosingRequestCost: Number(prior.maxClosingRequestCost || 0),
      keyFingerprints: fingerprints,
      keyBalances,
      pendingRequests,
      dailyUsage: sameMonth ? (prior.dailyUsage || {}) : {},
      lastSyncedAt: observedAt,
      syncComplete: failures.length === 0 && observations.length === fingerprints.length,
      syncFailureCount: failures.length,
      updatedAt: observedAt,
    };
    const totals = summarize(doc);
    doc.totalRemaining = totals.totalRemaining;
    doc.available = totals.available;
    doc.readingAvailable = totals.readingAvailable;
    tx.set(ref, doc);
  });

  if (failures.length) throw new Error(`Saldo real incompleto (${observations.length}/${keys.length} chaves): ${failures.join(' | ')}`);
  return summarize((await ref.get()).data() || {});
}

async function reserve(url, params, label, keys, excludedIndexes = new Set(), options = {}) {
  const cost = estimateCost(url, params);
  if (!cost) return null;
  const db = options.db || database();
  const ref = monthRef(db);
  const reservationId = crypto.randomUUID();
  let selected;
  let rejected;
  let evidence;

  await db.runTransaction(async tx => {
    rejected = null;
    const snap = await tx.get(ref);
    const state = snap.data() || {};
    evidence = await readReserveEvidence(db, tx, state);
    const pendingRequests = removeExpiredPending(state.pendingRequests, Date.now());
    try { selected = planReservation({ ...state, dynamicReserve: evidence, pendingRequests }, keys, cost, label, excludedIndexes); }
    catch (error) {
      rejected = error;
      tx.set(ref, { dynamicReserve: evidence, closingReserve: evidence.amount,
        updatedAt: new Date().toISOString() }, { merge: true });
      return;
    }
    pendingRequests[reservationId] = { keyFingerprint: selected.fingerprint, cost, label, createdAt: new Date().toISOString() };
    tx.set(ref, { pendingRequests, dynamicReserve: evidence, closingReserve: evidence.amount,
      updatedAt: new Date().toISOString() }, { merge: true });
  });

  console.log(`[reserva-fechamentos] reserva=${evidence.amount}; modo=${evidence.mode}; abertas=${evidence.openCount ?? 'indisponível'}; custo_max=${evidence.maxClosingCost ?? 'indisponível'}; motivo=${evidence.reason || 'calculada'}; saldo_apos=${selected?.availableAfter ?? 'indisponível'}`);
  if (rejected) throw rejected;

  return { ref, cost, id: reservationId, keyIndex: selected.index,
    keyFingerprint: selected.fingerprint, label };
}

async function reconcile(reservation, headers) {
  if (!reservation) return null;
  const observation = parseHeaders(headers);
  const observedAt = new Date().toISOString();
  let result;
  await database().runTransaction(async tx => {
    const snap = await tx.get(reservation.ref);
    const state = snap.data() || {};
    const keyBalances = { ...(state.keyBalances || {}) };
    const previous = keyBalances[reservation.keyFingerprint] || {};
    keyBalances[reservation.keyFingerprint] = {
      ...trackUsage(previous, observation, observedAt, observation.last ?? reservation.cost), index: reservation.keyIndex,
    };
    const pendingRequests = { ...(state.pendingRequests || {}) };
    delete pendingRequests[reservation.id];
    const dailyUsage = { ...(state.dailyUsage || {}) };
    const day = brasilDay(new Date(observedAt));
    const entry = { ...(dailyUsage[day] || { total: 0, closing: 0, placardScan: 0, otherRead: 0, requests: 0 }) };
    const usedDelta = observation.used !== null && previous.used !== null && previous.used !== undefined
      ? Math.max(0, observation.used - previous.used) : null;
    const remainingDelta = Number.isFinite(previous.remaining)
      ? Math.max(0, previous.remaining - observation.remaining) : null;
    const actualCost = observation.last ?? usedDelta ?? remainingDelta ?? reservation.cost;
    entry.total += actualCost;
    entry.closing += /closing/i.test(reservation.label) ? actualCost : 0;
    entry.placardScan += reservation.label === 'placard-scan' ? actualCost : 0;
    entry.otherRead += /closing/i.test(reservation.label) || reservation.label === 'placard-scan' ? 0 : actualCost;
    entry.requests += 1;
    dailyUsage[day] = entry;
    const maxClosingRequestCost = /closing/i.test(reservation.label)
      ? Math.max(Number(state.maxClosingRequestCost || 0), actualCost) : Number(state.maxClosingRequestCost || 0);
    const doc = { ...state, keyBalances, pendingRequests, dailyUsage, maxClosingRequestCost, updatedAt: observedAt };
    result = summarize(doc);
    tx.set(reservation.ref, { keyBalances, pendingRequests, dailyUsage, maxClosingRequestCost,
      totalRemaining: result.totalRemaining, available: result.available,
      readingAvailable: result.readingAvailable, lastResponseAt: observedAt,
      lastResponseKeyIndex: reservation.keyIndex, lastResponseRemaining: observation.remaining,
      lastResponseUsed: observation.used, lastResponseCost: actualCost,
      updatedAt: observedAt }, { merge: true });
  });
  return { ...result, actualCost: observation.last ?? reservation.cost };
}

async function recordUnreservedResponse(key, index, headers) {
  const observation = parseHeaders(headers);
  const ref = monthRef(database());
  const fingerprint = keyFingerprint(key);
  const observedAt = new Date().toISOString();
  let result;
  await database().runTransaction(async tx => {
    const snap = await tx.get(ref);
    const state = snap.data() || {};
    if (state.schemaVersion !== SCHEMA_VERSION || !state.keyBalances?.[fingerprint]) return;
    const keyBalances = { ...state.keyBalances,
      [fingerprint]: { ...trackUsage(state.keyBalances[fingerprint], observation, observedAt, observation.last ?? 0), index } };
    const doc = { ...state, keyBalances };
    result = summarize(doc);
    tx.set(ref, { keyBalances, totalRemaining: result.totalRemaining, available: result.available,
      readingAvailable: result.readingAvailable, lastResponseAt: observedAt,
      lastResponseKeyIndex: index, lastResponseRemaining: observation.remaining,
      lastResponseUsed: observation.used, lastResponseCost: observation.last ?? 0,
      updatedAt: observedAt }, { merge: true });
  });
  return result;
}

async function releaseQuotaRejected(reservation) {
  if (!reservation) return;
  await database().runTransaction(async tx => {
    const snap = await tx.get(reservation.ref);
    const state = snap.data() || {};
    const keyBalances = { ...(state.keyBalances || {}) };
    const prior = keyBalances[reservation.keyFingerprint] || {};
    keyBalances[reservation.keyFingerprint] = { ...prior, remaining: 0, observedAt: new Date().toISOString() };
    const pendingRequests = { ...(state.pendingRequests || {}) };
    delete pendingRequests[reservation.id];
    const result = summarize({ ...state, keyBalances, pendingRequests });
    tx.set(reservation.ref, { keyBalances, pendingRequests, totalRemaining: result.totalRemaining,
      available: result.available, readingAvailable: result.readingAvailable, updatedAt: new Date().toISOString() }, { merge: true });
  });
}

module.exports = {
  reserve, reconcile, refreshBalances, releaseQuotaRejected, estimateCost,
  recordUnreservedResponse, summarize, planReservation, keyFingerprint, parseHeaders,
  database, CLOSING_RESERVE, READING_MARGIN, SCHEMA_VERSION,
  MONTHLY_SPEND_CAP, MONTHLY_READ_CAP, monthlyUsed, trackUsage, brasilDay, daysRemaining, dailyReadBudget,
  closingReserve, reserveFromRecords, readReserveEvidence, nflClosingReserve,
};
