// Run with `npm test`. Uses Node's test runner and renders the real components through Vite.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';

let vite;
let ui;
let api;

before(async () => {
  vite = await createServer({
    server: { middlewareMode: true, hmr: false },
    appType: 'custom',
    logLevel: 'error',
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  ui = await vite.ssrLoadModule('/src/dispatcher.tsx');
  ({ api } = await vite.ssrLoadModule('/src/api.ts'));
});

after(() => vite.close());

const response = status => ({
  status,
  detail: `explanation for ${status}`,
  last_heartbeat_at: '2026-01-01T12:00:00Z',
  stale_after_seconds: 15,
});

/** Render what each page shows for the same monitoring data. */
function render(data) {
  const view = ui.dispatcherView(data);
  return {
    view,
    card: renderToStaticMarkup(createElement(ui.DispatcherCard, { view })),
    stage: renderToStaticMarkup(createElement(ui.DispatcherStatus, { view })),
  };
}

const showsHealthy = ({ view, card, stage }) =>
  view.healthy === true || card.includes('health-card healthy') || stage.includes('dispatcher-badge healthy') || /<(strong|em)[^>]*>Healthy</.test(card + stage);

for (const [name, data, label, detail] of [
  ['healthy', response('healthy'), 'Healthy', 'explanation for healthy'],
  ['unhealthy', response('unhealthy'), 'Unhealthy', 'explanation for unhealthy'],
  ['not monitored', response('not_monitored'), 'Not monitored', 'explanation for not_monitored'],
  ['loading', undefined, 'Checking…', 'Waiting for monitoring data'],
  ['API failure', null, 'Unknown', 'Monitoring data unavailable'],
]) {
  test(`${name}: both pages show the same status and explanation`, () => {
    const result = render(data);
    for (const html of [result.card, result.stage]) {
      assert.ok(html.includes(label), `missing "${label}" in ${html}`);
      assert.ok(html.includes(detail), `missing "${detail}" in ${html}`);
    }
    assert.equal(showsHealthy(result), name === 'healthy');
  });
}

test('only the healthy state is styled green, only unhealthy as a warning', () => {
  assert.match(render(response('healthy')).card, /health-card healthy/);
  assert.match(render(response('unhealthy')).card, /health-card unhealthy/);
  assert.match(render(response('unhealthy')).stage, /dispatcher-badge unhealthy/);
  assert.match(render(response('not_monitored')).card, /unmonitored/);
});

for (const [name, fakeFetch] of [
  ['a server error', async () => new Response('{"detail":"boom"}', { status: 500 })],
  ['a network failure', async () => { throw new TypeError('fetch failed'); }],
  ['an unexpected body', async () => new Response('{"status":"ok"}', { status: 200 })],
  ['a non-JSON body', async () => new Response('<html></html>', { status: 200 })],
]) {
  test(`${name} is rejected, so it can never show as healthy`, async t => {
    t.mock.method(globalThis, 'fetch', fakeFetch);
    await assert.rejects(api.dispatcher());
  });
}

test('a valid API response is passed through', async t => {
  t.mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify(response('healthy')), { status: 200 }));
  assert.deepEqual(await api.dispatcher(), response('healthy'));
});
