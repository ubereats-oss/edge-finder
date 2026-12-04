const fs = require('node:fs');
const props = require('./nba_props_observation');
const budget = require('./odds_api_monthly_budget');
const { createOddsApiClient, loadEnvFileIfPresent } = require('./odds_api_client');

function due(row, now) {
  return props.closingDue(row, now);
}

async function capture(db, api, now = Date.now(), clock = () => now) {
  const snapshot = await db.collection(props.COLLECTION).where('closingStatus', '==', 'pendente').get();
  const groups = new Map();
  for (const doc of snapshot.docs) {
    const row = doc.data();
    if (!due(row, now)) continue;
    if (!groups.has(row.eventId)) groups.set(row.eventId, []);
    groups.get(row.eventId).push({ row, ref: doc.ref });
  }
  const result = { events: 0, captured: 0, lost: 0, pending: 0, credits: 0, errors: [] };
  for (const [eventId, entries] of groups) {
    const attemptAt = clock();
    const expired = attemptAt > Date.parse(entries[0].row.commenceTime) + props.AFTER_MS;
    let event = null, requestError = null;
    if (!expired) {
      for (const { ref } of entries) await db.runTransaction(async tx => {
        const current = (await tx.get(ref)).data();
        if (current?.closingStatus === 'pendente') tx.update(ref, {
          closingAttempts: (current.closingAttempts || 0) + 1,
          closingLastAttemptAt: new Date(attemptAt).toISOString() });
      });
      try {
        const response = await api.get(`https://api.the-odds-api.com/v4/sports/basketball_nba/events/${encodeURIComponent(eventId)}/odds`,
          { params: { bookmakers: 'pinnacle', markets: 'player_points', oddsFormat: 'decimal' }, timeout: 20000 });
        event = response.data;
        result.events++;
      } catch (error) {
        requestError = error.message;
        result.errors.push({ eventId, reason: requestError });
      }
    }
    for (const { row, ref } of entries) {
      const update = props.closingUpdate(row, event, clock());
      // Releitura transacional: um retry nunca sobrescreve fechamento já capturado.
      await db.runTransaction(async tx => {
        const current = (await tx.get(ref)).data();
        if (current?.closingStatus !== 'pendente') return;
        tx.update(ref, { ...(update || {}), closingLastError: requestError
          || (!update ? 'par Pinnacle da linha original ausente ou sem preço recente' : null) });
      });
      if (update?.closingStatus === 'capturada') result.captured++;
      else if (update?.closingStatus === 'indisponivel') result.lost++;
      else result.pending++;
    }
  }
  result.credits = api?.usage().creditsSpent || 0;
  return result;
}

async function main() {
  loadEnvFileIfPresent();
  const db = budget.database();
  if (process.argv.includes('--plan')) {
    const snapshot = await db.collection(props.COLLECTION).where('closingStatus', '==', 'pendente').get();
    const count = snapshot.docs.filter(doc => due(doc.data(), Date.now())).length;
    console.log(`Props NBA: ${count} indicações na janela de fechamento.`);
    if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `has_event=${count > 0}\n`);
    return;
  }
  const result = await capture(db, createOddsApiClient({ label: 'nba-props-closing' }), Date.now(), Date.now);
  console.log(JSON.stringify(result));
}

module.exports = { due, capture };
if (require.main === module) main().catch(error => { console.error(error.message); process.exitCode = 1; });
