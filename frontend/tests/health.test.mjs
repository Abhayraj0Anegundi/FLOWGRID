// How the dashboard reads GET /health. The backend half of this contract is in
// backend/tests/test_health.py.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { createServer } from 'vite';

let vite;
let api;

before(async () => {
  vite = await createServer({
    server: { middlewareMode: true, hmr: false },
    appType: 'custom',
    logLevel: 'error',
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  ({ api } = await vite.ssrLoadModule('/src/api.ts'));
});

after(() => vite.close());

const json = (body, status = 200) => async () => new Response(JSON.stringify(body), { status });

test('the response the production API sends is accepted', async t => {
  const body = { status: 'ok', app: 'FLOWGRID', environment: 'production' };
  const fetched = t.mock.method(globalThis, 'fetch', json(body));

  assert.deepEqual(await api.health(), body);
  assert.match(fetched.mock.calls[0].arguments[0], /\/health$/);
});

for (const [name, fakeFetch] of [
  ['an error status', json({ detail: 'down' }, 503)],
  ['a body with missing fields', json({ status: 'ok' })],
  ['a web page instead of JSON', async () => new Response('<!doctype html>', { status: 200 })],
  ['a blocked or failed request', async () => { throw new TypeError('Failed to fetch'); }],
]) {
  test(`${name} is not accepted as a health response`, async t => {
    t.mock.method(globalThis, 'fetch', fakeFetch);
    await assert.rejects(api.health());
  });
}
