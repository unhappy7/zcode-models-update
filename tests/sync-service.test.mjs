import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile, rm } from 'node:fs/promises';
import { SyncService } from '../src/sync-service.mjs';
import { GatewayError } from '../src/gateway-api.mjs';
import { fixtureFiles, readJson } from './helpers.mjs';

async function setup(t, options = {}) {
  const files = await fixtureFiles();
  const service = new SyncService({ ...files, ...options });
  t.after(async () => { service.close(); await service.operation; await rm(files.directory, { recursive: true, force: true }); });
  return { ...files, service };
}

test('adds new models without inference calls by default; second refresh is idempotent', async t => {
  const { service, configPath } = await setup(t, {
    discover: async () => [{ id: 'old-model' }, { id: 'new-model' }],
    probe: async () => assert.fail('inference was not authorized'),
  });
  await service.start('provider-main');
  await service.operation;
  assert.equal(service.lastResult.added, 1);
  assert.equal(service.lastResult.verified, false);
  const before = await readFile(configPath, 'utf8');
  await service.start('provider-main');
  await service.operation;
  assert.equal(service.lastResult.added, 0);
  assert.equal(await readFile(configPath, 'utf8'), before);
});

test('explicit verification adds only successful NEW models and reports rejected models', async t => {
  const calls = [];
  const { service, configPath } = await setup(t, {
    discover: async () => [{ id: 'old-model' }, { id: 'working' }, { id: 'broken' }],
    probe: async (_gateway, id) => { calls.push(id); if (id === 'broken') throw new GatewayError('HTTP 403: нет доступа.'); },
  });
  await service.start('provider-main', true);
  await service.operation;
  assert.deepEqual(calls, ['working', 'broken']);
  assert.deepEqual(service.lastResult.addedModels, ['working']);
  assert.equal(service.lastResult.failedCount, 1);
  assert.deepEqual((await readJson(configPath)).config.providerConfigRules.providerRules[0].config.personalModelIds, ['old-model', 'working']);
});

test('opt-in Thinking compatibility applies to new and previously discovered models', async t => {
  const { service, configPath } = await setup(t, {
    discover: async () => [{ id: 'old-model' }, { id: 'new-model' }],
    probe: async () => true,
  });
  await service.start('provider-main', { verify: true, disableThinking: true });
  await service.operation;
  assert.equal(service.lastResult.thinkingDisabled, true);
  assert.equal(service.lastResult.added, 1);
  assert.equal(service.lastResult.updated, 1);
  const saved = await readJson(configPath);
  const profiles = saved.config.modelConfigRules.manualProviderModelRules;
  assert.deepEqual(profiles.filter(rule => rule.providerId === 'provider-main').map(rule => rule.modelId).sort(), ['new-model', 'old-model']);
  assert.ok(profiles.filter(rule => rule.providerId === 'provider-main').every(rule => rule.config.optionSpecs.reasoningLevel.map === '{"thinking": null}'));
  await service.start('provider-main', { verify: true, disableThinking: true });
  await service.operation;
  assert.equal(service.lastResult.added, 0);
  assert.equal(service.lastResult.updated, 0);
});

test('discovery failure or an empty catalog never removes existing models', async t => {
  let fail = true;
  const { service, configPath } = await setup(t, { discover: async () => { if (fail) throw new GatewayError('HTTP 401: API-ключ не принят.'); return []; } });
  const before = await readFile(configPath, 'utf8');
  await service.start('provider-main'); await service.operation;
  assert.match((await service.status()).error, /HTTP 401/);
  assert.equal(await readFile(configPath, 'utf8'), before);
  fail = false;
  await service.start('provider-main'); await service.operation;
  assert.equal(service.lastResult.added, 0);
  assert.equal(await readFile(configPath, 'utf8'), before);
});

test('cancels during verification before any model is committed', async t => {
  let started;
  const ready = new Promise(resolve => { started = resolve; });
  const { service, configPath } = await setup(t, {
    discover: async () => [{ id: 'new' }],
    probe: async (_gateway, _id, signal) => {
      started();
      await new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(new GatewayError('Отменено.')), { once: true }));
    },
  });
  const before = await readFile(configPath, 'utf8');
  await service.start('provider-main', true);
  await ready;
  await service.cancel(); await service.operation;
  assert.match(service.error, /отменено/);
  assert.equal(await readFile(configPath, 'utf8'), before);
});

test('does not overwrite edits made while fetching the catalog', async t => {
  let files;
  files = await setup(t, { discover: async () => {
    const saved = await readJson(files.configPath);
    saved.config.providerConfigRules.providerRules[1].providerName = 'Edited during fetch';
    await writeFile(files.configPath, JSON.stringify(saved));
    return [{ id: 'new' }];
  } });
  await files.service.start('provider-main'); await files.service.operation;
  assert.equal((await readJson(files.configPath)).config.providerConfigRules.providerRules[1].providerName, 'Edited during fetch');
});

test('automatic refresh is opt-in, never probes, and shares its interval across sessions', async t => {
  let count = 0;
  const options = { discover: async () => { count++; return [{ id: 'auto' }]; }, probe: async () => assert.fail('automatic inference') };
  const files = await setup(t, options);
  const second = new SyncService({ ...files, ...options });
  t.after(() => second.close());
  await files.service.automaticTick();
  assert.equal(count, 0);
  await files.service.setAutomatic('provider-main', true);
  const now = Date.now();
  await files.service.automaticTick(now); await files.service.operation;
  assert.equal(count, 1);
  await second.automaticTick(now + 60000);
  assert.equal(count, 1);
  await second.automaticTick(now + 16 * 60000); await second.operation;
  assert.equal(count, 2);
  await files.service.setAutomatic('provider-main', false);
  await second.automaticTick(now + 32 * 60000);
  assert.equal(count, 2);
});
