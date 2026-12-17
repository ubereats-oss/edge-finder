'use strict';

const MODEL_URL =
  'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash-lite:generateContent';
const MAX_PROMPT_BYTES = 64 * 1024;

async function evaluateEdgeWithGemini(req, res, {
  verifyIdToken,
  ownerEmail,
  readKey,
  request = fetch,
}) {
  res.set('Cache-Control', 'no-store');
  if (req.method !== 'POST') {
    return res.set('Allow', 'POST').status(405).json({ error: 'Método inválido.' });
  }

  const authorization = /^Bearer (\S+)$/i.exec(req.get('Authorization') ?? '');
  if (!authorization) {
    return res.status(401).json({ error: 'Autenticação necessária.' });
  }

  let user;
  try {
    user = await verifyIdToken(authorization[1]);
  } catch {
    return res.status(401).json({ error: 'Sessão inválida.' });
  }
  if (user?.email_verified !== true || user.email !== ownerEmail) {
    return res.status(403).json({ error: 'Conta sem acesso.' });
  }

  const { prompt } = req.body ?? {};
  if (typeof prompt !== 'string' || !prompt.trim() ||
      Buffer.byteLength(prompt, 'utf8') > MAX_PROMPT_BYTES) {
    return res.status(400).json({ error: 'Solicitação inválida.' });
  }

  try {
    const key = readKey()?.trim();
    if (!key) {
      return res.status(503).json({ error: 'Avaliação por IA indisponível.' });
    }

    const upstream = await request(MODEL_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
      redirect: 'error',
      signal: AbortSignal.timeout(45_000),
      body: JSON.stringify({
        contents: [{ role: 'user', parts: [{ text: prompt }] }],
        tools: [{ google_search: {} }],
        generationConfig: { temperature: 0.2, maxOutputTokens: 4096 },
      }),
    });

    if (!upstream.ok) {
      return res.status(upstream.status === 429 ? 429 : 502)
        .json({ error: 'Avaliação por IA indisponível.' });
    }

    const { candidates } = await upstream.json();
    const candidate = candidates?.[0];
    const text = candidate?.content?.parts
      ?.filter(part => !part.thought && typeof part.text === 'string')
      .map(part => part.text).join('') ?? '';
    if (!text.trim()) {
      return res.status(502).json({ error: 'Resposta da avaliação indisponível.' });
    }

    const grounding = candidate.groundingMetadata;
    const grounded = Boolean(
      grounding?.groundingChunks?.length || grounding?.webSearchQueries?.length,
    );
    return res.json({ text, grounded });
  } catch {
    return res.status(502).json({ error: 'Avaliação por IA indisponível.' });
  }
}

module.exports = { evaluateEdgeWithGemini };
