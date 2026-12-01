import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile, stat, rm, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { providerFilePath, mergeModels, publicGateways, gatewaysFrom, commitModels, withFileLock, withNativeConfigLock, readConfig } from '../src/config-store.mjs';
import { fixtureConfig, fixtureFiles, readJson, writeConfig } from './helpers.mjs';

test('resolves the native provider config path and environment override', () => {
  assert.equal(providerFilePath({ ZCODE_DATA_BASE_DIR: '/test-root' }), '/test-root/.zcode/v2/provider_config.json');
  assert.equal(providerFilePath({ ZCODE_PERSONAL_PROVIDER_CONFIG_FILE: '/custom/providers.json' }), '/custom/providers.json');
});

test('merges new IDs without deleting, re-enabling or changing existing settings', () => {
  const config = fixtureConfig();
  const before = structuredClone(config);
  const merged = mergeModels(config, 'provider-main', ['old-model', 'new-model', 'new-model']);
  assert.deepEqual(config, before);
  assert.deepEqual(merged.config.providerOrder, config.providerOrder);
  assert.deepEqual(merged.config.defaultModelSelection, config.defaultModelSelection);
  assert.deepEqual(merged.config.providerConfigRules.providerRules[1], config.providerConfigRules.providerRules[1]);
  assert.deepEqual(merged.added, ['new-model']);
  assert.deepEqual(merged.config.providerConfigRules.providerRules[0].config.personalModelIds, ['old-model', 'new-model']);
  assert.deepEqual(merged.config.providerConfigRules.providerRules[0].config.modelOrder, ['old-model', 'new-model']);
  assert.deepEqual(merged.config.modelConfigRules.providerModelRules, [
    ...before.modelConfigRules.providerModelRules,
    { providerId: 'provider-main', modelId: 'new-model', config: { enabled: true } },
  ]);
  assert.deepEqual(merged.config.modelConfigRules.manualProviderModelRules, before.modelConfigRules.manualProviderModelRules);
  assert.deepEqual(merged.config.providerConfigRules.providerRules[1], before.providerConfigRules.providerRules[1]);
  assert.deepEqual(merged.config.defaultModelSelection, before.defaultModelSelection);
  assert.deepEqual(mergeModels(merged.config, 'provider-main', ['new-model']).added, []);
});

test('opt-in Thinking compatibility writes a per-model manual patch that removes thinking', () => {
  const config = fixtureConfig();
  const merged = mergeModels(config, 'provider-main', ['new-model'], { disableThinking: true });
  assert.deepEqual(merged.added, ['new-model']);
  assert.deepEqual(merged.config.modelConfigRules.manualProviderModelRules, [
    ...config.modelConfigRules.manualProviderModelRules,
    {
      providerId: 'provider-main',
      modelId: 'new-model',
      config: {
        enabled: true,
        optionSpecs: {
          reasoningLevel: { values: ['disabled'], map: '{"thinking": null}' },
        },
      },
    },
  ]);
  assert.deepEqual(merged.config.modelConfigRules.providerModelRules, config.modelConfigRules.providerModelRules);
  assert.deepEqual(mergeModels(config, 'provider-main', ['new-model']).config.modelConfigRules.manualProviderModelRules, config.modelConfigRules.manualProviderModelRules);
});

test('does not duplicate IDs that already have manual model settings', () => {
  const config = fixtureConfig();
  config.modelConfigRules.manualProviderModelRules.push({ providerId: 'provider-main', modelId: 'manual', config: { enabled: false } });
  const merged = mergeModels(config, 'provider-main', ['manual', 'new']);
  assert.deepEqual(merged.added, ['new']);
  assert.equal(merged.config.modelConfigRules.providerModelRules.filter(x => x.modelId === 'manual').length, 0);
});

test('public status includes MAIN display name but no credentials, URLs or access objects', () => {
  const config = fixtureConfig();
  const text = JSON.stringify(publicGateways(config));
  assert.match(text, /MAIN/);
  assert.doesNotMatch(text, /fixture-not-a-live-key|127\.0\.0\.1|apiKey|baseUrl|access/);
});

test('writes native model entries and a private backup, preserving unrelated concurrent edits', async t => {
  const files = await fixtureFiles();
  t.after(() => rm(files.directory, { recursive: true, force: true }));
  const originalGateway = gatewaysFrom(files.config)[0];
  const current = structuredClone(files.config);
  current.providerConfigRules.providerRules[1].providerName = 'Changed elsewhere';
  await writeConfig(files.configPath, current);
  const before = await readFile(files.configPath, 'utf8');
  assert.deepEqual((await commitModels(files.configPath, 'provider-main', ['new-model'], originalGateway)).added, ['new-model']);
  const saved = await readJson(files.configPath);
  assert.equal(saved.config.providerConfigRules.providerRules[1].providerName, 'Changed elsewhere');
  assert.equal(await readFile(`${files.configPath}.gateway-refresh.backup`, 'utf8'), before);
  assert.equal((await stat(`${files.configPath}.gateway-refresh.backup`)).mode & 0o077, 0);
  assert.equal((await stat(files.configPath)).mode & 0o077, 0);
});

test('coordinates with the native directory lock and merges after the native writer', async t => {
  const files = await fixtureFiles();
  t.after(() => rm(files.directory, { recursive: true, force: true }));
  let started;
  const ready = new Promise(resolve => { started = resolve; });
  const nativeWrite = withNativeConfigLock(files.configPath, async () => {
    started();
    await new Promise(resolve => setTimeout(resolve, 40));
    const saved = await readJson(files.configPath);
    saved.config.providerConfigRules.providerRules[1].providerName = 'Native edit';
    await writeFile(files.configPath, JSON.stringify(saved));
  });
  await ready;
  const result = await commitModels(files.configPath, 'provider-main', ['new'], gatewaysFrom(files.config)[0]);
  await nativeWrite;
  assert.deepEqual(result.added, ['new']);
  assert.equal((await readJson(files.configPath)).config.providerConfigRules.providerRules[1].providerName, 'Native edit');
});

test('a changed gateway endpoint aborts the update', async t => {
  const files = await fixtureFiles();
  t.after(() => rm(files.directory, { recursive: true, force: true }));
  const originalGateway = gatewaysFrom(files.config)[0];
  const changed = structuredClone(files.config);
  changed.providerConfigRules.providerRules[0].config.api.baseUrl = 'https://changed.invalid/v1';
  await writeConfig(files.configPath, changed);
  const before = await readFile(files.configPath, 'utf8');
  await assert.rejects(commitModels(files.configPath, 'provider-main', ['new-model'], originalGateway), /изменились/);
  assert.equal(await readFile(files.configPath, 'utf8'), before);
});

test('honors symlinked provider config instead of replacing the symlink', async t => {
  const files = await fixtureFiles();
  t.after(() => rm(files.directory, { recursive: true, force: true }));
  const link = join(files.directory, 'linked.json');
  await symlink(files.configPath, link);
  await commitModels(link, 'provider-main', ['new-model'], gatewaysFrom(files.config)[0]);
  assert.equal((await readJson(files.configPath)).config.providerConfigRules.providerRules[0].config.personalModelIds.includes('new-model'), true);
});

test('invalid and unsupported files fail closed without modifying bytes', async t => {
  const files = await fixtureFiles();
  t.after(() => rm(files.directory, { recursive: true, force: true }));
  await writeFile(files.configPath, '{broken');
  await assert.rejects(readConfig(files.configPath), /JSON/);
  assert.equal(await readFile(files.configPath, 'utf8'), '{broken');
  await writeFile(files.configPath, '{"schemaVersion":2}');
  await assert.rejects(readConfig(files.configPath), /не поддерживается/);
});

test('blocks a second writer and recovers a lock owned by a dead process', async t => {
  const files = await fixtureFiles();
  t.after(() => rm(files.directory, { recursive: true, force: true }));
  const lock = join(files.directory, 'test.lock');
  await withFileLock(lock, async () => {
    await assert.rejects(withFileLock(lock, () => assert.fail('second writer ran')), /другой сессии/);
  });
  await writeFile(lock, JSON.stringify({ pid: 2147483647 }));
  assert.equal(await withFileLock(lock, async () => 'recovered'), 'recovered');
});
