'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { evaluateEdgeWithGemini } = require('./gemini_evaluation');

async function invoke({ token = 'test-token', verified = true, email = 'owner@example.test',
  prompt = 'Avalie as oportunidades.', key = 'fixture-server-credential', request } = {}) {
  const req = {
    method: 'POST',
    get: () => token && 'Bearer ' + token,
    body: { prompt, apiKey: 'fixture-client-credential', model: 'ignored-model' },
  };
  const res = {
    code: 200,
    set() { return this; },
    status(code) { this.code = code; return this; },
    json(body) { this.body = body; return this; },
  };
  await evaluateEdgeWithGemini(req, res, {
    verifyIdToken: async () => ({ email, email_verified: verified }),
    ownerEmail: 'owner@example.test',
    readKey: () => key,
    request: request ?? (() => assert.fail('Não deve chamar Gemini')),
  });
  return res;
}

test('exige conta proprietária verificada e prompt limitado', async () => {
  assert.equal((await invoke({ token: '' })).code, 401);
  assert.equal((await invoke({ verified: false })).code, 403);
  assert.equal((await invoke({ email: 'other@example.test' })).code, 403);
  assert.equal((await invoke({ prompt: 'á'.repeat(33_000) })).code, 400);
  assert.equal((await invoke({ key: '' })).code, 503);
});

test('envia apenas a credencial do servidor e filtra o retorno do Gemini', async () => {
  const reply = await invoke({
    request: async (url, options) => {
      assert.equal(new URL(url).search, '');
      assert.match(url, /\/gemini-2\.5-flash-lite:generateContent$/);
      assert.equal(options.headers['x-goog-api-key'], 'fixture-server-credential');
      assert.doesNotMatch(options.body, /fixture-client-credential|ignored-model/);
      return new Response(JSON.stringify({
        candidates: [{
          content: { parts: [{ thought: true, text: 'raciocínio' }, { text: '[]' }] },
          groundingMetadata: { webSearchQueries: ['notícias'] },
        }],
        other: 'ignorar',
      }));
    },
  });
  assert.equal(reply.code, 200);
  assert.deepEqual(reply.body, { text: '[]', grounded: true });
});

test('não encaminha a mensagem de erro do fornecedor', async () => {
  const reply = await invoke({
    request: async () => new Response('erro com fixture-server-credential', { status: 429 }),
  });
  assert.equal(reply.code, 429);
  assert.doesNotMatch(JSON.stringify(reply.body), /fixture-server-credential/);
});
