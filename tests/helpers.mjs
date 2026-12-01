import { mkdtemp, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export function fixtureConfig() {
  return {
    providerOrder: ['provider-main', 'provider-other'],
    providerConfigRules: {
      providerRules: [
        { providerId: 'provider-main', providerName: 'MAIN', enabled: true,
          config: { api: { type: 'openai-chat-completions', baseUrl: 'http://127.0.0.1:1/v1' }, access: { type: 'api-key', apiKey: 'fixture-not-a-live-key' }, personalModelIds: ['old-model'], modelOrder: ['old-model'] } },
        { providerId: 'provider-other', providerName: 'Other', config: { personalModelIds: ['other-model'], modelOrder: ['other-model'] } },
      ],
    },
    modelConfigRules: {
      providerModelRules: [{ providerId: 'provider-main', modelId: 'old-model', config: { enabled: false } }],
      manualProviderModelRules: [{ providerId: 'provider-other', modelId: 'other-model', config: { enabled: true } }],
    },
    defaultModelSelection: { providerId: 'provider-main', modelId: 'old-model' },
  };
}

export async function fixtureFiles(config = fixtureConfig()) {
  const directory = await mkdtemp(join(tmpdir(), 'gateway-refresh-test-'));
  const configPath = join(directory, 'provider_config.json');
  const dataPath = join(directory, 'plugin-data');
  const envelope = { schemaVersion: 1, config };
  await writeFile(configPath, JSON.stringify(envelope, null, 2) + '\n', { mode: 0o600 });
  return { directory, configPath, dataPath, config, envelope };
}

export async function writeConfig(path, config) {
  await writeFile(path, JSON.stringify({ schemaVersion: 1, config }));
}

export async function readJson(file) { return JSON.parse(await readFile(file, 'utf8')); }
