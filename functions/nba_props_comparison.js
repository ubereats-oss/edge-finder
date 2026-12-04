const crypto = require('node:crypto');
const { fairProbabilities, normalize } = require('./placard_value');
const integrity = require('./market_integrity');
const policy = require('./observation_policy');

// Os dois lados são os preços realmente observados da casa; nunca fabricar o lado ausente.
function evaluate(rows, now) {
  return rows.map(row => {
    const at = Date.parse(row.observedAt), refAt = Date.parse(row.pinnacleAt);
    const probability = fairProbabilities([row.pinnacleOver, row.pinnacleUnder]);
    const p = probability?.[row.side === 'Over' ? 0 : 1];
    const counterparts = rows.filter(other => other.eventId === row.eventId
      && normalize(other.player) === normalize(row.player) && other.line === row.line
      && other.observedAt === row.observedAt);
    const sides = ['Over', 'Under'].map(side => counterparts.find(other => other.side === side)).filter(Boolean);
    let assessment = integrity.assessMarket(sides.map(side => ({ selection: side.side,
      sourceOdds: side.odds, probability: probability?.[side.side === 'Over' ? 0 : 1],
      pinnacleOdds: side.side === 'Over' ? row.pinnacleOver : row.pinnacleUnder, line: row.line })), 2);
    const oneSided = row.market === 'player_points' && sides.length === 1 && probability !== null
      && Array.isArray(probability) && probability.length === 2 && row.odds > 1;
    if (oneSided) {
      const difference = 100 * (row.odds * p - 1);
      const approved = Number.isFinite(difference) && difference <= assessment.limitPct;
      assessment = { ...assessment, approved, reason: approved ? null : integrity.REASON,
        detail: approved ? null : 'diferença acima do limite calibrado',
        oneSidedMarket: true, scope: 'nba_player_points',
        exceptionVersion: policy.nbaPointsRuleVersion,
        marketLabel: 'mercado de um lado', pinnaclePairVerified: true };
    }
    const ceiling = integrity.assessPositiveEdge(row.odds, p);
    const age = now - at, referenceAge = now - refAt;
    const fresh = Number.isFinite(age) && age >= 0 && age <= 120000
      && Number.isFinite(referenceAge) && referenceAge >= 0 && referenceAge <= 120000
      && Math.abs(at - refAt) <= 120000;
    const edge = Number.isFinite(p) ? (row.odds * p - 1) * 100 : null;
    const reason = row.market !== 'player_points' ? 'mercado_fora_do_escopo'
      : !fresh ? 'precos_acima_120s' : !assessment.approved ? assessment.detail
      : !ceiling.approved ? integrity.EDGE_REASON : !(edge >= 1) ? 'sem_valor' : null;
    return { ...row, probability: p ?? null, fair: p > 0 ? 1 / p : null, edge,
      marketIntegrity: assessment, marketIntegrityVersion: assessment.version,
      ceiling, approved: reason === null, reason };
  });
}

function observation(row, event) {
  const identity = [event.id, normalize(row.player), row.market, row.line, row.side];
  return { id: crypto.createHash('sha256').update(JSON.stringify(identity)).digest('hex'),
    apiSport: 'basketball_nba', eventId: event.id, sourceEventId: row.eventId,
    game: row.game, bookmaker: 'Betano', player: row.player, market: 'player_points',
    line: row.line, side: row.side, selection: `${row.player} ${row.side} ${row.line}`,
    commenceTime: event.commence_time, sourceOdds: row.odds, probability: row.probability,
    fairOdds: row.fair, edgePct: row.edge, comparedAt: row.observedAt,
    pinnacleAt: row.pinnacleAt, marketIntegrity: row.marketIntegrity,
    marketIntegrityVersion: row.marketIntegrityVersion, sourceIdentityVerified: true,
    oneSidedMarket: row.marketIntegrity.oneSidedMarket === true,
    marketLabel: row.marketIntegrity.oneSidedMarket ? 'mercado de um lado' : 'mercado completo',
    observationRuleVersion: policy.nbaPointsRuleVersion,
    observationOnly: true, closingStatus: 'pendente', closingAttempts: 0 };
}

module.exports = { evaluate, observation };
