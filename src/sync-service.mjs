import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { discoverModels, probeModel, GatewayError } from './gateway-api.mjs';
import { providerFilePath, pluginDataPath, readConfig, modelIds, gatewaysFrom, publicGateways, commitModels, atomicWrite, withFileLock } from './config-store.mjs';

const INTERVAL_MS = 15 * 60 * 1000;
const defaults = { automatic: false, gatewayId: null, lastAutomaticAttempt: 0 };
const safeError = error => error instanceof GatewayError ? error.message : 'Не удалось выполнить обновление. Проверьте доступ к файлам настроек и повторите попытку.';

export class SyncService {
  constructor({ configPath = providerFilePath(), dataPath = pluginDataPath(), discover = discoverModels, probe = probeModel } = {}) {
    this.configPath = configPath;
    this.dataPath = dataPath;
    this.settingsFile = join(dataPath, 'settings.json');
    this.jobLock = join(dataPath, 'refresh.lock');
    this.discover = discover;
    this.probe = probe;
    this.running = false;
    this.progress = '';
    this.lastResult = null;
    this.error = null;
  }

  async settings() {
    try {
      const value = JSON.parse(await readFile(this.settingsFile, 'utf8'));
      if (typeof value.automatic !== 'boolean' || (value.gatewayId !== null && typeof value.gatewayId !== 'string') || !Number.isFinite(value.lastAutomaticAttempt)) {
        throw new Error('invalid settings');
      }
      return value;
    } catch (error) {
      if (error.code === 'ENOENT') return { ...defaults };
      throw new GatewayError('Не удалось прочитать настройки автообновления плагина.');
    }
  }

  async status() {
    let gateways = [];
    let configError;
    try { gateways = publicGateways((await readConfig(this.configPath)).config); }
    catch (error) { configError = safeError(error); }
    return {
      gateways, settings: await this.settings(), running: this.running,
      progress: this.progress, error: this.error ?? configError,
      lastResult: this.lastResult,
    };
  }

  async setAutomatic(gatewayId, enabled) {
    const { config } = await readConfig(this.configPath);
    const gateway = gatewaysFrom(config).find(x => x.id === gatewayId);
    if (enabled && !gateway?.ready) throw new GatewayError(gateway?.reason ?? 'Шлюз не найден.');
    await withFileLock(`${this.settingsFile}.lock`, async () => {
      const current = await this.settings();
      await atomicWrite(this.settingsFile, JSON.stringify({ ...current, automatic: enabled, gatewayId, lastAutomaticAttempt: 0 }, null, 2) + '\n');
    });
    return this.status();
  }

  async start(gatewayId, options = {}) {
    const { verify = false, disableThinking = false } = typeof options === 'boolean' ? { verify: options } : options;
    if (this.running) throw new GatewayError('Обновление уже выполняется.');
    const { config } = await readConfig(this.configPath);
    const gateway = gatewaysFrom(config).find(x => x.id === gatewayId);
    if (!gateway?.ready) throw new GatewayError(gateway?.reason ?? 'Шлюз не найден. Перечитайте список шлюзов.');
    this.running = true;
    this.error = null;
    this.progress = 'Получаем каталог моделей…';
    this.abortController = new AbortController();
    this.operation = this.run(gateway, verify, disableThinking, this.abortController.signal)
      .catch(error => { this.error = safeError(error); })
      .finally(() => { this.running = false; this.progress = ''; });
    return this.status();
  }

  async run(gateway, verify, disableThinking, signal) {
    return withFileLock(this.jobLock, async () => {
      const models = await this.discover(gateway, signal);
      const current = await readConfig(this.configPath);
      const configured = modelIds(current.config, gateway.id);
      const thinkingProfile = rule => rule.providerId === gateway.id &&
        rule.config.optionSpecs?.reasoningLevel?.map === '{"thinking": null}';
      const existingThinkingCandidates = disableThinking
        ? models.filter(model => configured.has(model.id) && !current.config.modelConfigRules.manualProviderModelRules.some(rule =>
            rule.modelId === model.id && thinkingProfile(rule))).map(model => model.id)
        : [];
      const candidates = models.filter(model => !configured.has(model.id) || existingThinkingCandidates.includes(model.id));
      const accepted = [...existingThinkingCandidates];
      const failures = [];
      for (const [index, model] of candidates.entries()) {
        if (signal.aborted) throw new GatewayError('Обновление отменено. Новые модели не записаны.');
        if (verify) {
          this.progress = `Проверяем новые модели: ${index + 1} из ${candidates.length}…`;
          try { await this.probe(gateway, model.id, signal); }
          catch (error) {
            if (signal.aborted) throw new GatewayError('Обновление отменено. Новые модели не записаны.');
            failures.push({ id: model.id, reason: safeError(error) });
            continue;
          }
        }
        accepted.push(model.id);
      }
      if (signal.aborted) throw new GatewayError('Обновление отменено. Новые модели не записаны.');
      this.progress = 'Сохраняем новые модели в ZCode…';
      const commit = await commitModels(this.configPath, gateway.id, accepted, gateway, { disableThinking });
      this.lastResult = {
        gatewayName: gateway.name, found: models.length, added: commit.added.length,
        updated: commit.updated.length, thinkingDisabled: disableThinking,
        addedModels: commit.added.slice(0, 100), updatedModels: commit.updated.slice(0, 100),
        failures: failures.slice(0, 100), failedCount: failures.length, verified: verify,
        finishedAt: new Date().toISOString(),
      };
    });
  }

  async cancel() {
    this.abortController?.abort();
    this.progress = this.running ? 'Отменяем обновление…' : '';
    return this.status();
  }

  startAutomaticTimer() {
    const check = () => this.automaticTick().catch(error => { this.error = safeError(error); });
    this.timer = setInterval(check, 30000);
    this.timer.unref();
    void check();
  }

  async automaticTick(now = Date.now()) {
    if (this.running) return;
    let gatewayId;
    await withFileLock(`${this.settingsFile}.lock`, async () => {
      const settings = await this.settings();
      if (!settings.automatic || now - settings.lastAutomaticAttempt < INTERVAL_MS) return;
      gatewayId = settings.gatewayId;
      await atomicWrite(this.settingsFile, JSON.stringify({ ...settings, lastAutomaticAttempt: now }, null, 2) + '\n');
    });
    if (gatewayId) await this.start(gatewayId, false);
  }

  close() {
    clearInterval(this.timer);
    this.abortController?.abort();
  }
}
