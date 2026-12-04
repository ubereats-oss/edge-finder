const { quotes, compare } = require('./nba_props_sample_core.cjs');
const { fairProbabilities, namesEqual } = require('../../functions/placard_value');

function verifyIdentity(data, listing, pinnacle) {
  const teams = (data?.event?.participants || []).map(team => team.name);
  const same = expected => teams.length === 2 && expected.length === 2
    && ((namesEqual(teams[0], expected[0]) && namesEqual(teams[1], expected[1]))
      || (namesEqual(teams[0], expected[1]) && namesEqual(teams[1], expected[0])));
  if (!same(listing.teams) || !same([pinnacle.home_team, pinnacle.away_team])
    || String(data.event.id) !== String(listing.eventId)
    || data.event.sportId !== 'BASK' || data.event.leagueName !== 'NBA'
    || !Number.isFinite(Number(data.event.startTime))
    || Number(data.event.startTime) !== Date.parse(listing.commenceTime)
    || Math.abs(Date.parse(pinnacle.commence_time) - Date.parse(listing.commenceTime)) > 600000)
    throw Error('props NBA: identidade divergente entre página, listagem e Pinnacle');
  return true;
}

async function read(context, listing, pinnacle) {
  const url = new URL(listing.url, 'https://www.betano.pt');
  if (url.origin !== 'https://www.betano.pt' || !/^\/odds\//.test(url.pathname))
    throw Error('props NBA: endereço fora da página de jogo Betano');
  const page = await context.newPage();
  try {
    const response = await page.goto(url.href, { waitUntil: 'domcontentloaded', timeout: 25000 });
    await page.waitForTimeout(1500);
    try {
      await page.getByText('Jogadores', { exact: true }).first().click({ timeout: 3000 });
      await page.waitForTimeout(1000);
    } catch { /* Algumas páginas já exibem as props no estado inicial. */ }
    const data = await page.evaluate(() => window.initial_state?.data);
    const text = await page.locator('body').innerText();
    const observedAt = new Date().toISOString();
    if (response?.status() !== 200 || /verify you are human|just a moment|access denied/i.test(text))
      throw Error(`props NBA: página bloqueada (${response?.status() ?? 'sem resposta'})`);
    verifyIdentity(data, listing, pinnacle);
    if (!quotes(data, text).length) throw Error('props NBA: página sem mercados de pontos');
    return { ...compare(data, text, pinnacle, observedAt, fairProbabilities), observedAt,
      sourceIdentityVerified: true };
  } finally { await page.close().catch(() => {}); }
}

module.exports = { read, verifyIdentity, quotes };
