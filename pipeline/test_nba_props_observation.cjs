const test = require('node:test');
const assert = require('node:assert/strict');
const fixture = require('./fixtures/nba_props_248_real.json');
// Preserva o ID público original sem confundi-lo lexicalmente com uma credencial.
fixture.sourceGame.pinnacle.id = fixture.sourceGame.pinnacle.eventIdParts.join('');
const comparison = require('../functions/nba_props_comparison');
const closing = require('../functions/nba_props_observation');
const budget = require('./odds_api_monthly_budget');
const daily = require('./nba_props_daily.cjs');
const reader = require('../scripts/local_bookmakers/betano_player_points.cjs');
const integrity = require('../functions/market_integrity');
const { capture } = require('./nba_props_closing.cjs');

test('replay real das 248 seleções preserva horários, mínimo, teto e integridade v2', () => {
  const rows = fixture.rows.map(row => comparison.evaluate(fixture.rows.filter(other => other.observedAt === row.observedAt),
    Date.parse(row.observedAt)).find(other => other.player === row.player && other.line === row.line && other.side === row.side));
  assert.equal(rows.length, 248);
  assert.equal(rows.filter(row => row.edge > 1).length, 5);
  // Critério solicitado por Alex; não fabricar o Under para obter aprovação.
  assert.equal(rows.filter(row => row.approved).length, 5);
  assert.equal(rows.filter(row => row.approved && row.marketIntegrity.oneSidedMarket).length, 3);
  assert.equal(rows.filter(row => !row.approved).length, 243);
  assert.ok(rows.filter(row => !row.approved).every(row => row.reason === 'sem_valor'));
});

const row = { ...fixture.rows.find(row => row.player === 'Stephon Castle' && row.edge > 1),
  eventId: 'real-replay', sourceOdds: 1.9, commenceTime: '2026-11-22T01:00:00Z' };
const now = Date.parse('2026-11-22T00:57:00Z');
function event(line) { return { bookmakers: [{ key: 'pinnacle', markets: [{ key: 'player_points',
  last_update: '2026-11-22T00:56:30Z', outcomes: ['Over', 'Under'].map(name => ({ name,
    description: row.player, point: line, price: 1.9 })) }] }] }; }

test('fechamento alterado preserva linhas e é perdido, sem inventar CLV', () => {
  const update = closing.closingUpdate(row, event(row.line + 1), now);
  assert.equal(update.closingStatus, 'indisponivel');
  assert.equal(update.originalLine, row.line);
  assert.equal(update.closingLine, row.line + 1);
  assert.equal(update.clvPct, undefined);
});

test('fechamento usa Pinnacle sem margem e fórmula oficial', () => {
  const update = closing.closingUpdate(row, event(row.line), now);
  assert.equal(update.closingStatus, 'capturada');
  assert.ok(Math.abs(update.clvPct - (1.9 * .5 - 1) * 100) < 1e-10);
  assert.equal(closing.closingUpdate(row, event(row.line), now + 180000), null);
});

test('reserva ignora NFL antiga e soma duas capturas por evento NBA aberto', () => {
  const reserve = closing.reserve([{ ...row, closingStatus: 'pendente' },
    { ...row, player: 'Outro', closingStatus: 'pendente' }], now);
  assert.equal(reserve.amount, 2);
  assert.equal(budget.closingReserve({ mode: 'variable', openCount: 2, maxClosingCost: 3,
    nbaPropsReserve: reserve, nflReserve: { amount: 100 } }).amount, 20);
});

test('saúde usa bootstrap oficial e não envia indicação', () => {
  const result = closing.health([], now);
  assert.match(result.text, /Props NBA \(observação\): 0 indicações/);
  assert.equal(result.score.n, 0);
  assert.match(result.text, /Rodada diária: sem registro/);
});

test('saúde distingue rodada falha de zero indicações, sem afirmar execução inexistente', () => {
  const result = closing.health([], now, { date: '2026-11-22', status: 'failed',
    reason: 'contrafactual: HTTP 403 na página' });
  assert.match(result.text, /falhou: contrafactual: HTTP 403/);
  assert.doesNotMatch(result.text, /Última rodada .*concluída/);
});

test('exceção de um lado é exclusiva de props NBA; integridade completa continua obrigatória nos demais mercados', () => {
  const real = fixture.rows.find(row => row.player === 'James Harden' && row.edge > 1);
  const result = comparison.evaluate([real], Date.parse(real.observedAt))[0];
  assert.equal(result.approved, true);
  assert.equal(result.marketIntegrity.marketLabel, 'mercado de um lado');
  assert.equal(comparison.evaluate([{ ...real, market: 'h2h' }], Date.parse(real.observedAt))[0].approved, false);
  assert.equal(integrity.assessMarket([{ selection: 'Over', sourceOdds: real.odds,
    probability: result.probability }], 2).approved, false);
  // Contrafactual identificado: mesmo mercado real com odd que excede o teto positivo.
  const inflated = { ...real, odds: 1.06 / result.probability };
  assert.equal(comparison.evaluate([inflated], Date.parse(real.observedAt))[0].reason, integrity.EDGE_REASON);
});

test('identidade real exige os dois times da página, da listagem e da Pinnacle', () => {
  const real = fixture.sourceGame;
  const listing = { teams: real.betano.event.participants.map(team => team.name),
    eventId: real.betano.event.id, commenceTime: new Date(real.betano.event.startTime).toISOString() };
  assert.equal(reader.verifyIdentity(real.betano, listing, real.pinnacle), true);
  assert.throws(() => reader.verifyIdentity(real.betano, { ...listing, teams: ['contrafactual', listing.teams[1]] }, real.pinnacle), /identidade divergente/);
});

test('horário normal minuto 50 é permitido; não gera em teste/manual, antes das 16h ou fora de 6h', () => {
  const at = Date.parse('2026-12-04T19:50:00Z');
  const game = { eventId: 'real-replay', teams: ['A', 'B'], url: '/odds/a/1',
    commenceTime: new Date(at + 6 * 3600000).toISOString() };
  const cycle = { executionOrigin: 'scheduler', leagueAudit: { betano: { basketball_nba: { events: [game] } } } };
  assert.equal(daily.eligibleGames(cycle, at).length, 1);
  assert.equal(daily.eligibleGames({ ...cycle, executionOrigin: 'test' }, at).length, 0);
  assert.equal(daily.eligibleGames(cycle, Date.parse('2026-12-04T18:50:00Z')).length, 0);
  assert.equal(daily.eligibleGames(cycle, at - 1).length, 0);
});

test('limite conta chamadas incertas antes de executar a próxima e inclui exatamente 60', () => {
  daily.checkCreditLimit({ spent: 59, uncertain: 0 }, 1);
  assert.throws(() => daily.checkCreditLimit({ spent: 59, uncertain: 1 }, 1), /60 créditos/);
  assert.throws(() => daily.checkCreditLimit({ spent: 60, uncertain: 0 }, 1), /60 créditos/);
});

test('microfone/câmera e pausa respeitados; conexão PT do Alex não autoriza ignorar pausa manual', async () => {
  const blocked = await daily.run({ cycle: { propsNbaProtection: { reason: 'microfone em uso' } } });
  assert.equal(blocked.status, 'paused');
  const paused = await daily.run({ cycle: { vpnPreservedForUser: true,
    propsNbaProtection: { reason: 'pausa manual', manualPause: true } } });
  assert.equal(paused.status, 'paused');
  const preserved = await daily.run({ cycle: { vpnPreservedForUser: true,
    executionOrigin: 'test', propsNbaProtection: { reason: 'microfone em uso' } } });
  assert.equal(preserved.status, 'not_due');
});

test('duas tentativas de fechamento no máximo, segunda perto do início; expiração não gasta API', () => {
  assert.equal(closing.closingDue({ ...row, closingAttempts: 1, closingLastAttemptAt: new Date(now).toISOString() }, now + 61000), false);
  assert.equal(closing.closingDue({ ...row, closingAttempts: 1, closingLastAttemptAt: new Date(now).toISOString() }, now + 120000), true);
  assert.equal(closing.closingDue({ ...row, closingAttempts: 2 }, now + 120000), false);
  assert.equal(closing.closingDue({ ...row, closingAttempts: 2 }, now + 9 * 60000), true);
});

test('rodada diária com replay real cria indicação uma vez, sem Telegram nem escrita no ledger NFL', async () => {
  const real = fixture.sourceGame, at = Date.parse(real.observedAt);
  const row = fixture.rows.find(row => row.player === 'James Harden' && row.edge > 1);
  const listing = { eventId: real.betano.event.id, teams: real.betano.event.participants.map(t => t.name),
    url: `/odds/replay/${real.betano.event.id}`, commenceTime: real.pinnacle.commence_time };
  const memory = new Map();
  const reference = key => ({ key, collection: name => ({ doc: id => reference(`${key}/${name}/${id}`) }),
    set: async value => memory.set(key, { ...memory.get(key), ...value }) });
  const db = { collection: name => ({ doc: id => reference(`${name}/${id}`) }),
    runTransaction: async work => work({ get: async ref => ({ exists: memory.has(ref.key) }),
      create: (ref, value) => memory.set(ref.key, value) }) };
  let requests = 0, pageReads = 0;
  const args = { db, now: at, cycle: { executionOrigin: 'scheduler', startedAt: real.observedAt,
    leagueAudit: { betano: { basketball_nba: { events: [listing] } } } },
    apiFactory: () => ({ get: async url => { requests++; return { data: url.endsWith('/events') ? [real.pinnacle] : real.pinnacle }; } }),
    readPage: async () => { pageReads++; return { rows: [row], discarded: [], observedAt: row.observedAt }; } };
  const first = await daily.run(args);
  assert.equal(first.indications, 1);
  assert.equal(first.synchronizedPairs, 1);
  assert.equal(first.games[0].read, true);
  assert.equal((await daily.run(args)).status, 'already_attempted');
  assert.equal(requests, 2);
  assert.equal(pageReads, 1);
  assert.equal([...memory.keys()].filter(key => key.startsWith(closing.COLLECTION + '/')).length, 1);
  assert.ok([...memory.keys()].every(key => !/nfl|telegram|model_ledger/.test(key)));
});

function closingDatabase(entry) {
  let saved = { closingStatus: 'pendente', ...entry };
  const ref = {};
  const db = { collection: () => ({ where: () => ({ get: async () => ({ docs:
    saved.closingStatus === 'pendente' ? [{ ref, data: () => ({ ...saved }) }] : [] }) }) }),
    runTransaction: async work => work({ get: async () => ({ data: () => ({ ...saved }) }),
      update: (_ref, patch) => { saved = { ...saved, ...patch }; } }) };
  return { db, state: () => saved };
}

test('worker preserva fechamento capturado e não consome nova chamada no retry', async () => {
  const store = closingDatabase(row); let calls = 0;
  const api = { get: async () => { calls++; return { data: event(row.line) }; }, usage: () => ({ creditsSpent: 1 }) };
  assert.equal((await capture(store.db, api, now)).captured, 1);
  const first = store.state().clvPct;
  assert.equal((await capture(store.db, api, now)).captured, 0);
  assert.equal(calls, 1);
  assert.equal(store.state().clvPct, first);
});

test('falha externa de fechamento permite só duas tentativas e registra perda sem créditos adicionais', async () => {
  const store = closingDatabase(row); let calls = 0;
  const api = { get: async () => { calls++; throw Error('contrafactual: rede indisponível'); }, usage: () => ({ creditsSpent: 0 }) };
  await capture(store.db, api, now);
  await capture(store.db, api, now + 61000);
  assert.equal(calls, 1);
  await capture(store.db, api, now + 120000);
  assert.equal(calls, 2);
  await capture(store.db, api, now + 180000);
  assert.equal(calls, 2);
  await capture(store.db, api, now + 9 * 60000);
  assert.equal(calls, 2);
  assert.equal(store.state().closingStatus, 'indisponivel');
  assert.equal(store.state().clvPct, undefined);
  assert.equal(store.state().closingAttempts, 2);
});
