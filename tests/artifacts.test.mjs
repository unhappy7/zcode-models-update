import test from 'node:test';
import assert from 'node:assert/strict';
import { cp, writeFile, rm, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import http from 'node:http';
import { fixtureFiles, readJson } from './helpers.mjs';

const sourcePlugin = fileURLToPath(new URL('../plugins/gateway-model-refresh', import.meta.url));

test('built package runs outside the checkout and refreshes a fixture MAIN through MCP', { timeout: 15000 }, async t => {
  let catalogRequests = 0;
  const gateway = http.createServer((req, res) => {
    assert.equal(req.method, 'GET', 'normal refresh must not spend inference tokens');
    assert.equal(req.url, '/v1/models');
    assert.equal(req.headers.authorization, 'Bearer fixture-not-a-live-key');
    catalogRequests++;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ data: [{ id: 'old-model' }, { id: 'new-model' }, { id: 'new-model' }] }));
  });
  gateway.listen(0, '127.0.0.1'); await once(gateway, 'listening');
  t.after(() => new Promise(resolve => gateway.close(resolve)));
  const files = await fixtureFiles();
  const copy = join(files.directory, 'installed-copy');
  await cp(sourcePlugin, copy, { recursive: true });
  files.config.providerConfigRules.providerRules[0].config.api.baseUrl = `http://127.0.0.1:${gateway.address().port}/v1`;
  await writeFile(files.configPath, JSON.stringify({ schemaVersion: 1, config: files.config }));
  const child = spawn(process.execPath, [join(copy, 'dist/server.mjs')], {
    cwd: files.directory,
    env: { ...process.env, ZCODE_PERSONAL_PROVIDER_CONFIG_FILE: files.configPath, GATEWAY_REFRESH_DATA: files.dataPath },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk.toString(); });
  t.after(async () => { child.kill(); await rm(files.directory, { recursive: true, force: true }); });
  const pending = new Map();
  let sequence = 0;
  const lines = createInterface({ input: child.stdout });
  lines.on('line', text => {
    const value = JSON.parse(text);
    const request = pending.get(value.id);
    if (request) { pending.delete(value.id); value.error ? request.reject(new Error(JSON.stringify(value.error))) : request.resolve(value.result); }
  });
  child.on('exit', code => { for (const request of pending.values()) request.reject(new Error(`Server exited ${code}: ${stderr}`)); });
  function rpc(method, params = {}) {
    const id = ++sequence;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }
  async function tool(name, args = {}) {
    const response = await rpc('tools/call', { name, arguments: args });
    assert.ok(!response.isError, JSON.stringify(response));
    if (response.structuredContent !== undefined) return response.structuredContent;
    return JSON.parse(response.content?.find(item => item.type === 'text')?.text ?? 'null');
  }
  const initialized = await rpc('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'artifact-test', version: '1.0.0' } });
  assert.equal(initialized.serverInfo.name, 'gateway-model-refresh');
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  const tools = (await rpc('tools/list')).tools;
  assert.ok(tools.some(tool => tool.name === 'open_gateway_models'));
  assert.deepEqual(tools.find(tool => tool.name === 'start_refresh')._meta.ui.visibility, ['app']);
  const resource = await rpc('resources/read', { uri: 'ui://gateway-model-refresh/panel.html' });
  assert.match(resource.contents[0].text, /Обновить модели/);
  assert.ok(resource.contents[0].text.length < 4 * 1024 * 1024);
  assert.ok(!resource.contents[0].text.includes('/* APP_SCRIPT */'));
  const initial = await tool('open_gateway_models');
  assert.ok(Array.isArray(initial.gateways), JSON.stringify(initial));
  assert.equal(initial.gateways[0].name, 'MAIN');
  assert.ok(!JSON.stringify(initial).includes('fixture-not-a-live-key'));
  assert.equal(catalogRequests, 0, 'opening a panel must not call the gateway');
  await tool('start_refresh', { gatewayId: 'provider-main', verify: false });
  let state;
  for (let attempt = 0; attempt < 100; attempt++) {
    state = await tool('gateway_status');
    if (!state.running) break;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(state.running, false);
  assert.equal(state.error, undefined);
  assert.equal(state.lastResult.added, 1);
  assert.equal(state.lastResult.found, 2);
  const saved = await readJson(files.configPath);
  assert.equal(saved.schemaVersion, 1);
  assert.deepEqual(saved.config.providerConfigRules.providerRules[0].config.personalModelIds, ['old-model', 'new-model']);
  assert.equal(saved.config.modelConfigRules.providerModelRules[0].config.enabled, false);
  assert.deepEqual(saved.config.providerConfigRules.providerRules[1], files.config.providerConfigRules.providerRules[1]);
  assert.ok((await readFile(`${files.configPath}.gateway-refresh.backup`, 'utf8')).includes('old-model'));
  assert.equal(catalogRequests, 1);
  assert.equal(stderr, '');
});
