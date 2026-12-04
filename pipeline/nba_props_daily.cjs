const axios = require('axios');
const { brasilDay } = require('./odds_api_monthly_budget');
const { createOddsApiClient } = require('./odds_api_client');
const props = require('../functions/nba_props_observation');
const { evaluate, observation } = require('../functions/nba_props_comparison');
const { namesEqual } = require('../functions/placard_value');

const LIMIT = 60;
function eligibleGames(cycle, now) {
  const local = new Date(now - 10800000);
  if (cycle.executionOrigin !== 'scheduler' || local.getUTCHours() < 16) return [];
  const events = cycle.leagueAudit?.betano?.basketball_nba?.events || [];
  return [...new Map(events.filter(row => row.url && row.eventId && row.teams?.length === 2
    && Date.parse(row.commenceTime) > now + 600000
    && Date.parse(row.commenceTime) <= now + 6 * 3600000)
    .map(row => [String(row.eventId), row])).values()];
}

function checkCreditLimit(meter, cost) {
  if (!Number.isSafeInteger(cost) || cost < 0 || meter.spent + meter.uncertain + cost > LIMIT)
    throw Error('Props NBA: limite diário de 60 créditos; chamada não executada.');
}

async function run({ db, cycle, readPage, now = Date.now(), apiFactory = createOddsApiClient }) {
  const protection = cycle.propsNbaProtection;
  if (protection?.manualPause || (protection?.reason && !cycle.vpnPreservedForUser))
    return { status: 'paused', reason: protection.reason };
  const games = eligibleGames(cycle, now);
  if (!games.length) return { status: 'not_due', reason: 'origem/horário/jogos fora da rodada diária' };
  const day = brasilDay(new Date(now));
  const ref = db.collection(props.DAILY_COLLECTION).doc(day);
  const claimed = await db.runTransaction(async tx => {
    if ((await tx.get(ref)).exists) return false;
    tx.create(ref, { date: day, status: 'running', startedAt: new Date(now).toISOString(),
      cycleStartedAt: cycle.startedAt, runtimeSha: cycle.runtimeSha || null,
      origin: cycle.executionOrigin, creditLimit: LIMIT, credits: 0, uncertainCredits: 0 });
    return true;
  });
  if (!claimed) return { status: 'already_attempted', date: day };
  const result = { date: day, attempted: true, status: 'complete', games: [], synchronizedPairs: 0,
    indications: 0, discarded: {}, credits: 0, uncertainCredits: 0 };
  const meter = { spent: 0, uncertain: 0 };
  const oldPermission = process.env.ALLOW_LIVE_ODDS_API;
  const marker = `nba-props-${day}-${process.pid}`;
  const requestInterceptor = axios.interceptors.request.use(async config => {
    if (config.nbaPropsMeter !== marker) return config;
    const url = new URL(config.url);
    const paid = /\/events\/[^/]+\/odds\/?$/.test(url.pathname);
    if (url.hostname !== 'api.the-odds-api.com' || (paid &&
        (config.params?.markets !== 'player_points' || config.params?.bookmakers !== 'pinnacle')))
      throw Error('Props NBA: parâmetros fora do escopo autorizado.');
    const cost = paid ? 1 : 0;
    checkCreditLimit(meter, cost);
    meter.uncertain += cost;
    config.nbaPropsUpperCost = cost;
    await ref.set({ credits: meter.spent, uncertainCredits: meter.uncertain }, { merge: true });
    return config;
  });
  const account = async response => {
    if (response?.config?.nbaPropsMeter === marker && response.headers?.['x-requests-last'] !== undefined) {
      const cost = Number(response.headers['x-requests-last']);
      if (!Number.isFinite(cost) || cost < 0) throw Error('Props NBA: custo da resposta inválido.');
      meter.uncertain -= response.config.nbaPropsUpperCost || 0;
      meter.spent += cost;
      await ref.set({ credits: meter.spent, uncertainCredits: meter.uncertain }, { merge: true });
    }
    return response;
  };
  const responseInterceptor = axios.interceptors.response.use(account, async error => {
    await account(error.response);
    throw error;
  });
  try {
    process.env.ALLOW_LIVE_ODDS_API = '1';
    const api = apiFactory({ label: 'nba-props-observation' });
    const events = (await api.get('https://api.the-odds-api.com/v4/sports/basketball_nba/events',
      { timeout: 20000, nbaPropsMeter: marker })).data;
    for (const game of games) {
      const record = { game: game.teams.join(' - '), sourceEventId: game.eventId, synchronizedPairs: 0 };
      result.games.push(record);
      try {
        const matches = events.filter(event => Math.abs(Date.parse(event.commence_time) - Date.parse(game.commenceTime)) <= 600000
          && ((namesEqual(game.teams[0], event.home_team) && namesEqual(game.teams[1], event.away_team))
            || (namesEqual(game.teams[1], event.home_team) && namesEqual(game.teams[0], event.away_team))));
        if (matches.length !== 1) throw Error('evento_sem_correspondencia_ou_ambiguo');
        checkCreditLimit(meter, 1);
        const event = matches[0];
        const price = (await api.get(`https://api.the-odds-api.com/v4/sports/basketball_nba/events/${encodeURIComponent(event.id)}/odds`,
          { timeout: 20000, nbaPropsMeter: marker,
            params: { bookmakers: 'pinnacle', markets: 'player_points', oddsFormat: 'decimal' } })).data;
        if (price.id !== event.id || price.sport_key !== 'basketball_nba')
          throw Error('props NBA: resposta Pinnacle com identidade divergente');
        const read = await readPage(game, price);
        const rows = evaluate(read.rows, Date.parse(read.observedAt));
        record.read = true;
        record.eventId = event.id;
        record.synchronizedPairs = rows.length;
        await ref.collection('games').doc(String(game.eventId)).set({ game: record.game,
          eventId: event.id, observedAt: read.observedAt, rows, discarded: read.discarded });
        result.synchronizedPairs += rows.length;
        for (const rejected of [...read.discarded, ...rows.filter(row => !row.approved)])
          result.discarded[rejected.reason] = (result.discarded[rejected.reason] || 0) + 1;
        for (const row of rows.filter(row => row.approved)) {
          const entry = observation(row, event);
          const target = db.collection(props.COLLECTION).doc(entry.id);
          const written = await db.runTransaction(async tx => {
            if ((await tx.get(target)).exists) return false;
            tx.create(target, entry);
            return true;
          });
          if (written) result.indications++;
        }
      } catch (error) {
        record.reason = error.message;
        if (/limite diário/.test(error.message)) { result.status = 'credit_limit'; break; }
      }
    }
    if (!result.games.some(game => game.read)) {
      result.status = 'failed'; result.reason = 'Nenhum jogo de props NBA lido; consultar motivos por jogo.';
    }
  } catch (error) { result.status = 'failed'; result.reason = error.message; }
  finally {
    axios.interceptors.request.eject(requestInterceptor);
    axios.interceptors.response.eject(responseInterceptor);
    if (oldPermission === undefined) delete process.env.ALLOW_LIVE_ODDS_API;
    else process.env.ALLOW_LIVE_ODDS_API = oldPermission;
    result.credits = meter.spent; result.uncertainCredits = meter.uncertain;
    result.finishedAt = new Date().toISOString();
    await ref.set(result, { merge: true });
  }
  return result;
}

module.exports = { run, eligibleGames, checkCreditLimit, LIMIT };
