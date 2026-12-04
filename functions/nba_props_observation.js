const { fairProbabilities, normalize, report } = require('./placard_value');

const COLLECTION = '_nba_props_observation';
const DAILY_COLLECTION = '_nba_props_observation_daily';
const BEFORE_MS = 5 * 60000;
const AFTER_MS = 5 * 60000;
const MAX_AGE_MS = 120000;
const CAPTURE_ATTEMPTS = 2;

function closingState(row, now = Date.now()) {
  if (Number.isFinite(row.clvPct) && row.closingStatus === 'capturada') return 'capturado';
  if (row.closingStatus === 'indisponivel' || Date.parse(row.commenceTime) + AFTER_MS < now) return 'perdido';
  return 'pendente';
}

function reserve(rows, now = Date.now()) {
  const open = rows.filter(row => closingState(row, now) === 'pendente');
  const events = new Set(open.map(row => row.eventId));
  return { openCount: open.length, eventCount: events.size, marketCount: events.size,
    amount: events.size * CAPTURE_ATTEMPTS, attempts: CAPTURE_ATTEMPTS,
    costSource: 'props_nba:player_points,pinnacle,uma chamada por evento' };
}

function health(rows, now = Date.now(), round = null) {
  const counts = { capturado: 0, pendente: 0, perdido: 0 };
  for (const row of rows) counts[closingState(row, now)]++;
  const recent = rows.filter(row => Date.parse(row.comparedAt) >= now - 86400000
    && Date.parse(row.comparedAt) < now).length;
  const score = report(rows);
  const percent = n => Number.isFinite(n) ? `${n.toFixed(2).replace('.', ',')}%` : 'não disponível';
  const interval = Number.isFinite(score.lower) && Number.isFinite(score.upper)
    ? `[${percent(score.lower)}; ${percent(score.upper)}]` : 'não disponível';
  let roundText = ' Rodada diária: sem registro.';
  if (round) {
    const status = { complete: 'concluída', failed: 'falhou', running: 'em andamento',
      credit_limit: 'interrompida pelo limite de créditos' }[round.status] || 'não confirmado';
    roundText = ` Última rodada ${round.date || 'sem data'}: ${status}`;
    if (round.status === 'complete') {
      const games = Array.isArray(round.games) ? round.games.filter(game => game.read).length : 'não disponível';
      const mb = Number.isFinite(round.roundMB) ? `${round.roundMBEstimated ? '~' : ''}${round.roundMB.toFixed(2)} MB` : 'MB não disponíveis';
      roundText += `, ${games} jogos, ${round.synchronizedPairs ?? 'não disponível'} pares, ${round.credits ?? 'não disponível'} créditos`;
      if (round.uncertainCredits) roundText += ` (+${round.uncertainCredits} não confirmados)`;
      roundText += `, ${mb}`;
    } else if (round.reason) roundText += `: ${String(round.reason).replace(/\s+/g, ' ').slice(0, 140)}`;
    roundText += '.';
  }
  return { recent, closing: counts, score,
    text: `Props NBA (observação): ${recent} indicações nas últimas 24 h; fechamentos: ${counts.capturado} capturados, ${counts.pendente} pendentes, ${counts.perdido} perdidos; placar acumulado: ${score.n} com CLV, CLV médio ${percent(score.mean)}, IC95 ${interval}.${roundText}` };
}

function closingUpdate(row, event, now = Date.now()) {
  const start = Date.parse(row.commenceTime);
  if (!Number.isFinite(start) || now > start + AFTER_MS) return {
    closingStatus: 'indisponivel', closingReason: 'janela de fechamento encerrada',
    originalLine: row.line, closingLine: null, closingCheckedAt: new Date(now).toISOString() };
  if (start - now > BEFORE_MS) return null;
  const market = event?.bookmakers?.find(b => b.key === 'pinnacle')?.markets?.find(m => m.key === 'player_points');
  if (!market) return null;
  const updatedAt = Date.parse(market.last_update);
  if (!Number.isFinite(updatedAt) || updatedAt > now || updatedAt > start || now - updatedAt > MAX_AGE_MS) return null;
  const player = market.outcomes.filter(o => normalize(o.description) === normalize(row.player));
  const pair = ['Over', 'Under'].map(side => player.find(o => o.name === side && o.point === row.line));
  if (pair.some(o => !o)) {
    if (player.some(o => o.point === row.line)) return null;
    const lines = [...new Set(player.map(o => o.point).filter(Number.isFinite))].sort((a, b) => Math.abs(a - row.line) - Math.abs(b - row.line));
    return lines.length ? { closingStatus: 'indisponivel', closingReason: 'linha original ausente; linha Pinnacle alterada',
      originalLine: row.line, closingLine: lines[0], closingAvailableLines: lines,
      closingUpdatedAt: market.last_update, closingCheckedAt: new Date(now).toISOString() } : null;
  }
  const probabilities = fairProbabilities(pair.map(o => o.price));
  if (!probabilities) return null;
  const probability = probabilities[row.side === 'Over' ? 0 : 1];
  return { closingStatus: 'capturada', closingReason: null, originalLine: row.line, closingLine: row.line,
    closingFairOdds: 1 / probability, closingProbability: probability,
    clvPct: (row.sourceOdds * probability - 1) * 100,
    closingUpdatedAt: market.last_update, closingCapturedAt: new Date(now).toISOString(), closingSource: 'pinnacle' };
}

function closingDue(row, now) {
    const start = Date.parse(row.commenceTime);
    const last = Date.parse(row.closingLastAttemptAt || '');
    return Number.isFinite(start) && start - now <= BEFORE_MS
      && (start + AFTER_MS < now || (row.closingAttempts || 0) === 0
        || ((row.closingAttempts || 0) < CAPTURE_ATTEMPTS && now >= start - 60000
          && (!Number.isFinite(last) || now - last >= 60000)));
}

async function dispatchClosingIfDue(db, dispatch, now = Date.now()) {
  const snap = await db.collection(COLLECTION).where('closingStatus', '==', 'pendente').get();
  const due = snap.docs.map(doc => doc.data()).some(row => closingDue(row, now));
  if (!due) return false;
  const ref = db.collection('system').doc('nbaPropsClosingScheduler');
  const claimed = await db.runTransaction(async tx => {
    const prior = (await tx.get(ref)).data() || {};
    if (now - (prior.lastDispatchAt || 0) < 60000) return false;
    tx.set(ref, { lastDispatchAt: now }, { merge: true });
    return true;
  });
  if (!claimed) return false;
  await dispatch();
  return true;
}

module.exports = { COLLECTION, DAILY_COLLECTION, BEFORE_MS, AFTER_MS, MAX_AGE_MS,
  CAPTURE_ATTEMPTS, closingState, reserve, health, closingUpdate, closingDue, dispatchClosingIfDue };
