import { readFile, rename, mkdir, open, unlink, lstat, realpath, rmdir, readdir } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { randomUUID, createHash } from 'node:crypto';
import { GatewayError } from './gateway-api.mjs';

export function providerFilePath(env = process.env) {
  return env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE
    ? resolve(env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE)
    : join(env.ZCODE_DATA_BASE_DIR || homedir(), '.zcode', 'v2', 'provider_config.json');
}

export function pluginDataPath(env = process.env) {
  return env.GATEWAY_REFRESH_DATA
    ? resolve(env.GATEWAY_REFRESH_DATA)
    : join(env.ZCODE_DATA_BASE_DIR || homedir(), '.zcode', 'v2', 'plugin-data', 'gateway-model-refresh');
}

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const hash = text => createHash('sha256').update(text).digest('hex');

export function validateConfig(envelope) {
  const config = envelope?.config;
  if (!object(envelope) || envelope.schemaVersion !== 1 || !object(config) ||
      !object(config.providerConfigRules) || !Array.isArray(config.providerConfigRules.providerRules) ||
      !object(config.modelConfigRules) || !Array.isArray(config.modelConfigRules.providerModelRules) ||
      !Array.isArray(config.modelConfigRules.manualProviderModelRules)) {
    throw new GatewayError('Формат настроек шлюзов этой версии ZCode не поддерживается. Файл не изменён.');
  }
  const ids = new Set();
  for (const rule of config.providerConfigRules.providerRules) {
    if (typeof rule.providerId !== 'string' || !rule.providerId || !object(rule.config) || ids.has(rule.providerId)) {
      throw new GatewayError('В настройках шлюзов обнаружены некорректные или повторяющиеся записи. Файл не изменён.');
    }
    ids.add(rule.providerId);
    for (const key of ['personalModelIds', 'modelOrder']) {
      if (rule.config[key] !== undefined && (!Array.isArray(rule.config[key]) || rule.config[key].some(id => typeof id !== 'string'))) {
        throw new GatewayError('Некорректный список моделей в настройках шлюза. Файл не изменён.');
      }
    }
  }
  const pairs = new Set();
  for (const rule of [...config.modelConfigRules.providerModelRules, ...config.modelConfigRules.manualProviderModelRules]) {
    const pair = JSON.stringify([rule.providerId, rule.modelId]);
    if (typeof rule.providerId !== 'string' || typeof rule.modelId !== 'string' || !object(rule.config) || pairs.has(pair)) {
      throw new GatewayError('В настройках моделей есть конфликтующие записи. Файл не изменён.');
    }
    pairs.add(pair);
  }
  return envelope;
}

export async function readConfig(path) {
  let text;
  try { text = await readFile(path, 'utf8'); }
  catch (error) {
    if (error.code === 'ENOENT') throw new GatewayError('Файл шлюзов ZCode не найден. Добавьте личный шлюз в настройках моделей ZCode.');
    throw new GatewayError('Не удалось прочитать настройки шлюзов ZCode. Проверьте права доступа.');
  }
  let config;
  try { config = JSON.parse(text); }
  catch { throw new GatewayError('Файл шлюзов содержит некорректный JSON. Изменения не внесены.'); }
  validateConfig(config);
  return { config: config.config, envelope: config, text, revision: hash(text) };
}

export function modelIds(config, providerId) {
  const rule = config.providerConfigRules.providerRules.find(x => x.providerId === providerId);
  return new Set([
    ...(rule?.config.personalModelIds ?? []),
    ...config.modelConfigRules.providerModelRules.filter(x => x.providerId === providerId).map(x => x.modelId),
    ...config.modelConfigRules.manualProviderModelRules.filter(x => x.providerId === providerId).map(x => x.modelId),
  ]);
}

export function gatewaysFrom(config) {
  return config.providerConfigRules.providerRules.map(rule => {
    const api = rule.config.api;
    const protocol = {
      'openai-chat-completions': 'openai', 'openai-responses': 'openai-responses',
      'anthropic-messages': 'anthropic',
    }[api?.type];
    const apiKey = rule.config.access?.apiKey;
    const headers = api?.headers ?? {};
    const validHeaders = object(headers) && Object.entries(headers).every(([name, value]) =>
      typeof value === 'string' && !/[\r\n]/.test(name + value));
    let reason;
    if (rule.enabled === false) reason = 'шлюз выключен в ZCode';
    else if (!protocol) reason = 'протокол API не поддерживается';
    else if (!api?.baseUrl) reason = 'нет Base URL в личных настройках';
    else if (typeof apiKey !== 'string' || !apiKey.trim()) reason = 'нет API-ключа в личных настройках';
    else if (!validHeaders) reason = 'некорректные дополнительные заголовки API';
    return {
      id: rule.providerId, name: rule.providerName || rule.providerId,
      baseUrl: api?.baseUrl, apiKey, headers, protocol, ready: !reason, reason,
      protocolLabel: { openai: 'Chat Completions', 'openai-responses': 'Responses', anthropic: 'Anthropic Messages' }[protocol] ?? 'Другой протокол',
      modelCount: modelIds(config, rule.providerId).size,
    };
  });
}

export function publicGateways(config) {
  return gatewaysFrom(config).map(({ id, name, protocolLabel, modelCount, ready, reason }) => ({ id, name, protocolLabel, modelCount, ready, reason }));
}

const thinkingOptionSpec = { values: ['disabled'], map: '{"thinking": null}' };
const manualPropertyKeys = ['contextWindow', 'supportsJsonSchemaOutput', 'supportsNativeWebSearch', 'supportsMidConversationSystem'];
const manualInputFormatKeys = ['supportsImage', 'supportsVideo', 'supportsPdf'];

function manualModelConfig(config = {}) {
  const manual = { enabled: config.enabled ?? true };
  const properties = {};
  for (const key of manualPropertyKeys) {
    if (config.properties?.[key] !== undefined) properties[key] = config.properties[key];
  }
  const inputFormat = {};
  for (const key of manualInputFormatKeys) {
    if (config.properties?.inputFormat?.[key] !== undefined) inputFormat[key] = config.properties.inputFormat[key];
  }
  if (Object.keys(inputFormat).length) properties.inputFormat = inputFormat;
  if (Object.keys(properties).length) manual.properties = properties;
  const optionSpecs = { ...(config.optionSpecs ?? {}), reasoningLevel: thinkingOptionSpec };
  manual.optionSpecs = optionSpecs;
  return manual;
}

export function mergeModels(config, providerId, incoming, { disableThinking = false } = {}) {
  const result = structuredClone(config);
  const gateway = result.providerConfigRules.providerRules.find(x => x.providerId === providerId);
  if (!gateway) throw new GatewayError('Шлюз был удалён. Перечитайте шлюзы.');
  const existing = modelIds(result, providerId);
  const ids = [...new Set(incoming)];
  const added = ids.filter(id => !existing.has(id));
  const upgraded = disableThinking ? ids.filter(id => existing.has(id) &&
    !result.modelConfigRules.manualProviderModelRules.some(rule => rule.providerId === providerId && rule.modelId === id &&
      rule.config.optionSpecs?.reasoningLevel?.map === thinkingOptionSpec.map)) : [];
  const manualIds = [...new Set([...added, ...upgraded])];
  if (!manualIds.length) return { config: result, added, updated: [] };

  gateway.config.personalModelIds = [...new Set([...(gateway.config.personalModelIds ?? []), ...added])];
  gateway.config.modelOrder = [...new Set([...(gateway.config.modelOrder ?? []), ...(gateway.config.personalModelIds ?? [])])];

  if (disableThinking) {
    const providerRules = result.modelConfigRules.providerModelRules;
    const manualRules = result.modelConfigRules.manualProviderModelRules;
    const rulesByModel = new Map(providerRules.filter(rule => rule.providerId === providerId).map(rule => [rule.modelId, rule]));
    for (const id of manualIds) {
      const existingManual = manualRules.find(rule => rule.providerId === providerId && rule.modelId === id);
      const existingProvider = rulesByModel.get(id);
      const config = existingManual?.config ?? existingProvider?.config;
      if (existingManual) existingManual.config = manualModelConfig(config);
      else manualRules.push({ providerId, modelId: id, config: manualModelConfig(config) });
    }
    result.modelConfigRules.providerModelRules = providerRules.filter(rule =>
      rule.providerId !== providerId || !manualIds.includes(rule.modelId));
  } else {
    result.modelConfigRules.providerModelRules.push(...added.map(modelId => ({ providerId, modelId, config: { enabled: true } })));
  }
  return { config: result, added, updated: upgraded };
}

export async function withFileLock(path, fn) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  let handle;
  try { handle = await open(path, 'wx', 0o600); }
  catch (error) {
    if (error.code !== 'EEXIST') throw new GatewayError('Не удалось создать блокировку обновления. Проверьте права доступа.');
    const busy = () => new GatewayError('Уже выполняется обновление в другой сессии ZCode. Дождитесь завершения.');
    let lock;
    try { lock = JSON.parse(await readFile(path, 'utf8')); }
    catch { throw busy(); }
    if (!Number.isSafeInteger(lock.pid) || lock.pid <= 0) throw busy();
    let dead = false;
    try { process.kill(lock.pid, 0); }
    catch (error) { dead = error.code === 'ESRCH'; }
    if (!dead) throw busy();
    // Claim recovery before removing the dead owner's lock.
    let recovery;
    try { recovery = await open(`${path}.recover`, 'wx', 0o600); }
    catch { throw busy(); }
    try {
      if (await readFile(path, 'utf8') !== JSON.stringify(lock)) throw busy();
      await unlink(path);
      handle = await open(path, 'wx', 0o600);
    } finally {
      await recovery.close();
      await unlink(`${path}.recover`).catch(() => {});
    }
  }
  try {
    await handle.writeFile(JSON.stringify({ pid: process.pid, createdAt: Date.now() }));
    return await fn();
  } finally {
    await handle.close();
    await unlink(path).catch(() => {});
  }
}

export async function withNativeConfigLock(path, fn) {
  const lockDirectory = `${path}.lock`;
  const deadline = Date.now() + 8000;
  const delays = [25, 50, 100, 200, 400];
  let attempt = 0;
  let lastError;
  let acquired;

  while (!acquired && Date.now() < deadline) {
    const token = randomUUID();
    const createdAt = Date.now();
    const ownerName = `owner-${process.pid}-${createdAt}-${token}.json`;
    const ownerPath = join(lockDirectory, ownerName);
    let directoryCreated = false;

    try {
      await mkdir(lockDirectory, { mode: 0o700 });
      directoryCreated = true;
      const directoryBefore = await lstat(lockDirectory);
      const ownerContents = `${JSON.stringify({ pid: process.pid, createdAt, token })}\\n`;
      const file = await open(ownerPath, 'wx', 0o600);
      try { await file.writeFile(ownerContents); }
      finally { await file.close(); }
      const directoryAfter = await lstat(lockDirectory);
      const owners = (await readdir(lockDirectory)).filter(name => name.startsWith('owner-') && name.endsWith('.json'));
      if (directoryBefore.dev === directoryAfter.dev && directoryBefore.ino === directoryAfter.ino &&
          owners.length === 1 && owners[0] === ownerName) {
        acquired = { ownerPath, ownerName, ownerContents, directory: directoryBefore };
      } else {
        lastError = Object.assign(new Error('Lock ownership changed during acquisition.'), { code: 'EEXIST' });
      }
    } catch (error) {
      lastError = error;
      if (error.code !== 'EEXIST' && error.code !== 'ENOENT') {
        if (directoryCreated) await unlink(ownerPath).catch(() => {});
        if (directoryCreated) await rmdir(lockDirectory).catch(() => {});
        throw new GatewayError('Не удалось заблокировать настройки ZCode. Проверьте права доступа.');
      }
    }

    if (!acquired && directoryCreated) {
      await unlink(ownerPath).catch(() => {});
      await rmdir(lockDirectory).catch(() => {});
    }
    if (!acquired) await removeAbandonedNativeLock(lockDirectory);
    if (!acquired && Date.now() < deadline) {
      const delay = delays[Math.min(attempt++, delays.length - 1)];
      await new Promise(resolve => setTimeout(resolve, Math.min(delay, deadline - Date.now())));
    }
  }

  if (!acquired) {
    if (lastError?.code === 'EACCES' || lastError?.code === 'EPERM') throw new GatewayError('Нет прав на блокировку настроек ZCode.');
    throw new GatewayError('Настройки заняты ZCode. Повторите обновление через несколько секунд.');
  }

  try { return await fn(); }
  finally {
    try {
      const currentDirectory = await lstat(lockDirectory);
      const contents = await readFile(acquired.ownerPath, 'utf8');
      const owners = (await readdir(lockDirectory)).filter(name => name.startsWith('owner-') && name.endsWith('.json'));
      if (currentDirectory.dev === acquired.directory.dev && currentDirectory.ino === acquired.directory.ino &&
          contents === acquired.ownerContents && owners.length === 1 && owners[0] === acquired.ownerName) {
        await unlink(acquired.ownerPath);
        await rmdir(lockDirectory);
      }
    } catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTEMPTY') throw error;
    }
  }
}

async function removeAbandonedNativeLock(lockDirectory) {
  let directory;
  let names;
  try {
    directory = await lstat(lockDirectory);
    if (!directory.isDirectory()) return false;
    names = await readdir(lockDirectory);
  } catch (error) {
    return error.code === 'ENOENT';
  }

  const owners = names.filter(name => name.startsWith('owner-') && name.endsWith('.json'));
  const candidates = owners.length === 1 ? owners : names;
  if (directory.mtimeMs + 100 > Date.now()) return false;

  for (const name of candidates) {
    const ownerPath = join(lockDirectory, name);
    let contents;
    let info;
    try {
      contents = await readFile(ownerPath, 'utf8');
      info = await lstat(ownerPath);
    } catch (error) {
      if (error.code === 'ENOENT') return false;
      continue;
    }
    let owner;
    try { owner = JSON.parse(contents); }
    catch { owner = undefined; }
    if (owner && Number.isSafeInteger(owner.pid) && owner.pid > 0) {
      try { process.kill(owner.pid, 0); continue; }
      catch (error) { if (error.code !== 'ESRCH') continue; }
    } else if (Date.now() - info.mtimeMs < 5 * 60 * 1000) {
      continue;
    }
    try {
      if (await readFile(ownerPath, 'utf8') !== contents) return false;
      const currentDirectory = await lstat(lockDirectory);
      if (currentDirectory.dev !== directory.dev || currentDirectory.ino !== directory.ino) return false;
      await unlink(ownerPath);
    } catch (error) {
      if (error.code !== 'ENOENT') return false;
    }
  }

  try {
    const remaining = await readdir(lockDirectory);
    if (remaining.some(name => owners.includes(name))) return false;
    const currentDirectory = await lstat(lockDirectory);
    if (currentDirectory.dev !== directory.dev || currentDirectory.ino !== directory.ino) return false;
    await rmdir(lockDirectory);
    return true;
  } catch (error) {
    return error.code === 'ENOENT';
  }
}

export async function atomicWrite(path, text, mode = 0o600) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temp = join(dirname(path), `.${randomUUID()}.tmp`);
  try {
    const file = await open(temp, 'wx', mode & 0o600);
    try { await file.writeFile(text); await file.sync(); }
    finally { await file.close(); }
    await rename(temp, path);
  } finally { await unlink(temp).catch(() => {}); }
}

export async function commitModels(path, providerId, incoming, originalGateway, options = {}) {
  const resolved = await realpath(path);
  return withNativeConfigLock(path, async () => {
    const snapshot = await readConfig(resolved);
    const currentGateway = gatewaysFrom(snapshot.config).find(x => x.id === providerId);
    if (!currentGateway || !currentGateway.ready || currentGateway.baseUrl !== originalGateway.baseUrl ||
        currentGateway.apiKey !== originalGateway.apiKey || currentGateway.protocol !== originalGateway.protocol ||
        JSON.stringify(currentGateway.headers) !== JSON.stringify(originalGateway.headers)) {
      throw new GatewayError('Параметры шлюза изменились во время обновления. Повторите обновление.');
    }
    const merged = mergeModels(snapshot.config, providerId, incoming, {
      disableThinking: options.disableThinking && originalGateway.protocol !== 'anthropic',
    });
    if (!merged.added.length) return merged;
    const stat = await lstat(resolved);
    const updatedEnvelope = { ...snapshot.envelope, config: merged.config };
    await atomicWrite(`${resolved}.gateway-refresh.backup`, snapshot.text);
    const current = await readConfig(resolved);
    if (current.revision !== snapshot.revision) throw new GatewayError('Настройки изменены в ZCode. Повторите обновление; чужие изменения сохранены.');
    await atomicWrite(resolved, JSON.stringify(updatedEnvelope, null, 2) + '\n', stat.mode);
    const saved = await readConfig(resolved);
    const savedIds = modelIds(saved.config, providerId);
    if (!merged.added.every(id => savedIds.has(id))) {
      throw new GatewayError('ZCode изменил список во время записи. Перечитайте шлюзы и повторите обновление.');
    }
    return merged;
  });
}
