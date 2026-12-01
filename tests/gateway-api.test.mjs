import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { apiRoot, discoverModels, probeModel } from '../src/gateway-api.mjs';

async function gateway(t, handler) {
  const server = http.createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  return { baseUrl: `http://127.0.0.1:${server.address().port}/v1`, apiKey: 'fixture-test-key', protocol: 'openai' };
}
const json = (response, value) => { response.setHeader('Content-Type', 'application/json'); response.end(JSON.stringify(value)); };

test('normalizes API URLs without accepting credential-bearing URLs', () => {
  assert.equal(apiRoot('https://example.invalid/v1/').href, 'https://example.invalid/v1/');
  assert.equal(apiRoot('https://example.invalid/custom/openai').href, 'https://example.invalid/custom/openai/');
  assert.equal(apiRoot('https://example.invalid').href, 'https://example.invalid/');
  assert.equal(apiRoot('https://example.invalid/v1/chat/completions').href, 'https://example.invalid/v1/');
  assert.throws(() => apiRoot('file:///tmp/config'));
  assert.throws(() => apiRoot('https://user:pass@example.invalid'));
  assert.throws(() => apiRoot('https://example.invalid/?key=secret'));
});

test('fetches all pages, sends auth, deduplicates model IDs', async t => {
  const requests = [];
  const source = await gateway(t, (req, res) => {
    requests.push(req.url);
    assert.equal(req.headers.authorization, 'Bearer fixture-test-key');
    if (req.url === '/v1/models') json(res, { data: [{ id: 'old' }, { id: 'new', display_name: 'New' }], has_more: true, last_id: 'new' });
    else json(res, { data: [{ id: 'new', display_name: 'New' }, { id: 'last' }], has_more: false });
  });
  assert.deepEqual((await discoverModels(source)).map(x => x.id), ['old', 'new', 'last']);
  assert.deepEqual(requests, ['/v1/models', '/v1/models?after=new']);
});

test('uses configured additional API headers without losing the configured key', async t => {
  const source = await gateway(t, (req, res) => {
    assert.equal(req.headers['x-gateway-group'], 'fixture-group');
    assert.equal(req.headers.authorization, 'Bearer fixture-test-key');
    json(res, { data: [{ id: 'model' }] });
  });
  source.headers = { 'X-Gateway-Group': 'fixture-group' };
  assert.equal((await discoverModels(source)).length, 1);
});

test('a rejected key produces a safe error without echoing upstream secrets', async t => {
  const source = await gateway(t, (req, res) => { res.statusCode = 401; json(res, { error: 'fixture-test-key' }); });
  await assert.rejects(discoverModels(source), error => /HTTP 401/.test(error.message) && !error.message.includes(source.apiKey));
});

test('does not follow redirects with the configured key', async t => {
  let redirected = false;
  const source = await gateway(t, (req, res) => {
    if (req.url.endsWith('models')) { res.writeHead(302, { Location: '/stolen' }); res.end(); }
    else { redirected = true; json(res, { data: [] }); }
  });
  await assert.rejects(discoverModels(source), /Перенаправления/);
  assert.equal(redirected, false);
});

test('rejects malformed data and repeated pagination cursors', async t => {
  let payload = { data: [{ id: 'bad\nmodel' }] };
  const source = await gateway(t, (req, res) => json(res, payload));
  await assert.rejects(discoverModels(source), /идентификатор/);
  payload = { data: [{ id: 'same' }], has_more: true, last_id: 'same' };
  await assert.rejects(discoverModels(source), /пагинацию/);
});

test('empty catalog is a valid discovery result', async t => {
  const source = await gateway(t, (req, res) => json(res, { data: [] }));
  assert.deepEqual(await discoverModels(source), []);
});

test('uses Anthropic auth and pagination when selected', async t => {
  const source = await gateway(t, (req, res) => {
    assert.equal(req.headers['x-api-key'], 'fixture-test-key');
    assert.equal(req.headers['anthropic-version'], '2023-06-01');
    assert.equal(req.headers.authorization, undefined);
    json(res, { data: [{ id: 'claude-test' }] });
  });
  source.protocol = 'anthropic';
  assert.equal((await discoverModels(source))[0].id, 'claude-test');
});

test('probe uses the selected inference protocol only when requested', async t => {
  let count = 0;
  const source = await gateway(t, async (req, res) => {
    count++;
    assert.equal(req.method, 'POST');
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks));
    assert.equal(body.model, 'test-model');
    if (req.url.endsWith('/responses')) json(res, { output: [], status: 'completed' });
    else if (req.url.endsWith('/messages')) json(res, { content: [] });
    else json(res, { choices: [{ message: { content: 'Hi' } }] });
  });
  for (const protocol of ['openai', 'openai-responses', 'anthropic']) {
    await probeModel({ ...source, protocol }, 'test-model');
  }
  assert.equal(count, 3);
});
