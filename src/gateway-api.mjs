const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
const MAX_MODELS = 10000;
const TIMEOUT_MS = 20000;

export class GatewayError extends Error {
  constructor(message, status) {
    super(message);
    this.name = 'GatewayError';
    this.status = status;
  }
}

export function apiRoot(baseUrl) {
  let url;
  try { url = new URL(baseUrl); }
  catch { throw new GatewayError('В шлюзе указан некорректный Base URL.'); }
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) {
    throw new GatewayError('Нужен HTTP(S) Base URL без логина и пароля в адресе.');
  }
  if (url.search || url.hash) throw new GatewayError('Base URL не должен содержать параметры или #фрагмент.');
  url.pathname = url.pathname.replace(/\/+$/, '').replace(/\/(chat\/completions|responses|messages|models)$/, '');
  url.pathname = `${url.pathname.replace(/\/+$/, '')}/`;
  if (url.pathname === '//') url.pathname = '/';
  return url;
}

function headersFor(gateway) {
  const headers = new Headers({ Accept: 'application/json', 'Content-Type': 'application/json' });
  if (gateway.apiKey) {
    if (gateway.protocol === 'anthropic') headers.set('x-api-key', gateway.apiKey);
    else headers.set('Authorization', `Bearer ${gateway.apiKey}`);
  }
  if (gateway.protocol === 'anthropic') headers.set('anthropic-version', '2023-06-01');
  for (const [name, value] of Object.entries(gateway.headers ?? {})) headers.set(name, value);
  return headers;
}

async function request(gateway, path, { method = 'GET', body, signal } = {}) {
  const url = new URL(path, apiRoot(gateway.baseUrl));
  const timeout = AbortSignal.timeout(TIMEOUT_MS);
  const combined = signal ? AbortSignal.any([timeout, signal]) : timeout;
  let response;
  try {
    response = await fetch(url, {
      method, headers: headersFor(gateway), redirect: 'error', signal: combined,
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  } catch {
    if (signal?.aborted) throw new GatewayError('Обновление отменено.');
    throw new GatewayError('Шлюз недоступен: проверьте соединение, Base URL и TLS. Перенаправления с API-ключом запрещены.');
  }
  if (!response.ok) {
    await response.body?.cancel();
    const explanation = {
      401: 'API-ключ не принят', 403: 'нет доступа', 404: 'метод API не найден',
      429: 'превышен лимит запросов',
    }[response.status] ?? 'ошибка шлюза';
    throw new GatewayError(`HTTP ${response.status}: ${explanation}.`, response.status);
  }
  if (Number(response.headers.get('content-length') ?? 0) > MAX_RESPONSE_BYTES) {
    await response.body?.cancel();
    throw new GatewayError('Ответ шлюза превышает 8 МиБ.');
  }
  const reader = response.body?.getReader();
  if (!reader) throw new GatewayError('Шлюз вернул пустой ответ.');
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_RESPONSE_BYTES) {
        await reader.cancel();
        throw new GatewayError('Ответ шлюза превышает 8 МиБ.');
      }
      chunks.push(value);
    }
  } catch (error) {
    if (error instanceof GatewayError) throw error;
    throw new GatewayError(signal?.aborted ? 'Обновление отменено.' : 'Не удалось полностью прочитать ответ шлюза.');
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw new GatewayError('Шлюз вернул не JSON. Проверьте, что Base URL указывает на API.'); }
}

export async function discoverModels(gateway, signal) {
  const models = new Map();
  const cursors = new Set();
  let cursor;
  for (let page = 0; page < 100; page++) {
    const query = new URLSearchParams();
    if (cursor) query.set(gateway.protocol === 'anthropic' ? 'after_id' : 'after', cursor);
    const payload = await request(gateway, `models${query.size ? `?${query}` : ''}`, { signal });
    const rows = Array.isArray(payload.data) ? payload.data : payload.models;
    if (!Array.isArray(rows)) throw new GatewayError('В ответе /models нет массива data или models.');
    for (const item of rows) {
      const id = typeof item === 'string' ? item : item?.id;
      if (typeof id !== 'string' || !id.trim() || id !== id.trim() || id.length > 512 || /[\x00-\x1f\x7f]/.test(id)) {
        throw new GatewayError('Шлюз вернул некорректный идентификатор модели. Настройки не изменены.');
      }
      const name = typeof item === 'object' ? item.display_name ?? item.name : undefined;
      models.set(id, { id, name: typeof name === 'string' && name.trim() ? name.trim() : id });
    }
    if (models.size > MAX_MODELS) throw new GatewayError('В каталоге больше 10 000 моделей. Настройки не изменены.');
    if (!payload.has_more) return [...models.values()];
    const next = payload.last_id ?? rows.at(-1)?.id;
    if (typeof next !== 'string' || !next || cursors.has(next)) {
      throw new GatewayError('Шлюз вернул некорректную пагинацию. Настройки не изменены.');
    }
    cursors.add(next);
    cursor = next;
  }
  throw new GatewayError('Шлюз вернул слишком много страниц моделей. Настройки не изменены.');
}

export async function probeModel(gateway, modelId, signal) {
  let path, body;
  if (gateway.protocol === 'anthropic') {
    path = 'messages';
    body = { model: modelId, max_tokens: 1, messages: [{ role: 'user', content: 'Hi' }] };
  } else if (gateway.protocol === 'openai-responses') {
    path = 'responses';
    body = { model: modelId, input: 'Hi', max_output_tokens: 16 };
  } else {
    path = 'chat/completions';
    body = { model: modelId, messages: [{ role: 'user', content: 'Hi' }], max_completion_tokens: 1, stream: false };
  }
  let result;
  try { result = await request(gateway, path, { method: 'POST', body, signal }); }
  catch (error) {
    if (path !== 'chat/completions' || error.status !== 400) throw error;
    // Older compatible gateways only implement max_tokens.
    delete body.max_completion_tokens;
    body.max_tokens = 1;
    result = await request(gateway, path, { method: 'POST', body, signal });
  }
  if (result.error || (path === 'chat/completions' && (!Array.isArray(result.choices) || !result.choices.length)) ||
      (path === 'responses' && (!Array.isArray(result.output) || result.status === 'failed')) ||
      (path === 'messages' && !Array.isArray(result.content))) {
    throw new GatewayError('API не подтвердил успешный ответ модели.');
  }
  return true;
}
