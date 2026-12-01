import test from 'node:test';
import assert from 'node:assert/strict';
import { callApiStream } from '../src/api.ts';
import { createMockCtx as mockCtx } from './helpers.mjs';
import { makeResponse } from './fixtures.mjs';

test('Google stream falls back to env API key when resolved auth has no credential', async (t) => {
  const previousGeminiApiKey = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = 'env-gemini-key';
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    assert.equal(init.headers['x-goog-api-key'], 'env-gemini-key');
    return makeResponse([
      { data: { candidates: [{ content: { parts: [{ text: 'Fallback auth accepted' }] } }] } },
    ]);
  });

  try {
    const result = await callApiStream(mockCtx(undefined), {
      id: 'gemini-test',
      provider: 'google',
      api: 'google-generative-ai',
      baseUrl: 'https://example.test/gemini/v1beta',
      headers: {},
    }, {
      contents: [{ role: 'user', parts: [{ text: 'Search with fallback auth' }] }],
      tools: [{ google_search: {} }],
    });

    assert.equal(result.text, 'Fallback auth accepted');
  } finally {
    if (previousGeminiApiKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = previousGeminiApiKey;
  }
});

test('Google stream exposes grounding queries, chunks, support citations, and resolves redirect URLs', async (t) => {
  t.mock.method(globalThis, 'fetch', async (url, init = {}) => {
    if (init.method === 'HEAD') {
      assert.equal(url, 'https://vertexaisearch.cloud.google.com/grounding-api-redirect/abc');
      return new Response('', {
        status: 302,
        headers: { location: 'https://platform.openai.com/docs/guides/tools-web-search' },
      });
    }
    assert.equal(JSON.parse(init.body).tools[0].google_search instanceof Object, true);
    return makeResponse([
      { data: { candidates: [{ content: { parts: [{ text: 'Gemini grounded answer' }] } }] } },
      { data: { candidates: [{ groundingMetadata: {
        webSearchQueries: ['OpenAI docs'],
        groundingChunks: [{ web: { title: 'OpenAI docs', uri: 'https://vertexaisearch.cloud.google.com/grounding-api-redirect/abc' } }],
        groundingSupports: [{ segment: { text: 'Gemini grounded answer', endIndex: 22 }, groundingChunkIndices: [0] }],
      } }] } },
    ]);
  });

  const result = await callApiStream(mockCtx(), {
    id: 'gemini-test',
    provider: 'proxy-provider',
    api: 'google-generative-ai',
    baseUrl: 'https://example.test/gemini/v1beta',
    headers: {},
  }, {
    contents: [{ role: 'user', parts: [{ text: 'Search OpenAI docs' }] }],
    tools: [{ google_search: {} }],
  });

  assert.equal(result.providerKind, 'google');
  assert.equal(result.nativeSearchUsed, true);
  assert.deepEqual(result.searchQueries, ['OpenAI docs']);
  assert.equal(result.searchResults[0].url, 'https://platform.openai.com/docs/guides/tools-web-search');
  assert.equal(result.citations[0].url, 'https://platform.openai.com/docs/guides/tools-web-search');
  assert.equal(result.citations[0].citedText, 'Gemini grounded answer');
  assert.equal(result.sources[0].url, 'https://platform.openai.com/docs/guides/tools-web-search');
});

test('Google Vertex search calls the publisher model route of the base URL with the API key', async (t) => {
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    requests.push({ url, key: init.headers['x-goog-api-key'], tools: JSON.parse(init.body).tools });
    return makeResponse([
      { data: { candidates: [{ content: { parts: [{ text: 'Vertex grounded answer' }] } }] } },
    ]);
  });
  const body = { contents: [{ role: 'user', parts: [{ text: 'Search on Vertex' }] }], tools: [{ google_search: {} }] };
  const model = { id: 'gemini-test', provider: 'google-vertex', api: 'google-vertex', headers: {} };

  // A custom base URL with a project and location, one without an API version, and the template of Pi's built-in models.
  const result = await callApiStream(mockCtx('vertex-key'), { ...model, baseUrl: 'https://aiplatform.googleapis.com/v1/projects/7/locations/global/' }, body);
  await callApiStream(mockCtx('vertex-key'), { ...model, baseUrl: 'https://proxy.example.test/vertex' }, body);
  await callApiStream(mockCtx('vertex-key'), { ...model, baseUrl: 'https://{location}-aiplatform.googleapis.com' }, body);

  assert.equal(result.text, 'Vertex grounded answer');
  assert.equal(result.providerKind, 'google');
  assert.deepEqual(requests.map((request) => request.url), [
    'https://aiplatform.googleapis.com/v1/projects/7/locations/global/publishers/google/models/gemini-test:streamGenerateContent?alt=sse',
    'https://proxy.example.test/vertex/v1/publishers/google/models/gemini-test:streamGenerateContent?alt=sse',
    'https://aiplatform.googleapis.com/v1/publishers/google/models/gemini-test:streamGenerateContent?alt=sse',
  ]);
  assert.deepEqual(requests.map((request) => request.key), ['vertex-key', 'vertex-key', 'vertex-key']);
  assert.deepEqual(requests[0].tools, [{ google_search: {} }]);
});

test('Google Vertex search without an API key fails before any request', async (t) => {
  t.mock.method(globalThis, 'fetch', () => assert.fail('no request may be sent without an API key'));
  const model = { id: 'gemini-test', provider: 'google-vertex', api: 'google-vertex', baseUrl: 'https://{location}-aiplatform.googleapis.com', headers: {} };
  const body = { contents: [{ role: 'user', parts: [{ text: 'Search on Vertex' }] }], tools: [{ google_search: {} }] };
  // Pi resolves application default credentials to this marker in place of a key.
  await assert.rejects(callApiStream(mockCtx('gcp-vertex-credentials'), model, body), /needs a Vertex API key/);
});
