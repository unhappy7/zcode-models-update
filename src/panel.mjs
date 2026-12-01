import { App, applyDocumentTheme, applyHostStyleVariables } from '@modelcontextprotocol/ext-apps';
import { readToolResult } from './tool-result.mjs';

const app = new App({ name: 'gateway-model-refresh', version: '0.1.0' }, {});
const $ = id => document.getElementById(id);
let state;
let pending = false;
let polling = false;
let selectedId;

function message(text, error = false) {
  $('feedback').textContent = text;
  $('feedback').dataset.error = String(error);
}

function theme() {
  const host = app.getHostContext();
  if (host?.theme) applyDocumentTheme(host.theme);
  if (host?.styles?.variables) applyHostStyleVariables(host.styles.variables);
}

async function call(name, args = {}) {
  const result = await app.callServerTool({ name, arguments: args });
  return readToolResult(result);
}

function render() {
  if (!state) return;
  const previous = selectedId ?? state.settings?.gatewayId;
  $('gateway').replaceChildren();
  for (const gateway of state.gateways) {
    const option = document.createElement('option');
    option.value = gateway.id;
    option.textContent = gateway.name;
    $('gateway').append(option);
  }
  if (!state.gateways.length) {
    const option = document.createElement('option');
    option.textContent = 'Нет доступных шлюзов';
    $('gateway').append(option);
  }
  selectedId = state.gateways.find(x => x.id === previous)?.id ??
    state.gateways.find(x => x.name.toUpperCase() === 'MAIN')?.id ?? state.gateways[0]?.id;
  if (selectedId) $('gateway').value = selectedId;
  const gateway = state.gateways.find(x => x.id === selectedId);
  $('gateway-note').textContent = gateway
    ? `${gateway.modelCount} моделей настроено · ${gateway.protocolLabel}${gateway.ready ? '' : ' · ' + gateway.reason}`
    : 'Добавьте шлюз с Base URL и API-ключом в настройках моделей ZCode, затем перечитайте шлюзы.';
  const busy = pending || state.running;
  $('gateway').disabled = busy || !gateway;
  $('refresh').disabled = busy || !gateway?.ready;
  $('reload').disabled = pending;
  $('verify').disabled = busy || !gateway?.ready;
  $('disable-thinking').disabled = busy || !gateway?.ready;
  $('automatic').disabled = busy || !gateway?.ready;
  $('automatic').checked = Boolean(state.settings?.automatic && state.settings.gatewayId === selectedId);
  $('cancel').hidden = !state.running;
  $('cancel').disabled = pending;
  if (state.running) message(state.progress ?? 'Обновляем модели…');
  else if (state.error) message(state.error, true);
  else if (state.lastResult) {
    const result = state.lastResult;
    message(result.cancelled ? 'Обновление отменено. Новые модели не записаны.' :
      result.added || result.updated ? `Готово: добавлено ${result.added} моделей${result.updated ? `, профиль обновлён для ${result.updated}` : ''}${result.thinkingDisabled ? ', параметр thinking удаляется для новых моделей' : ''}.` :
      result.failedCount ? `Новые модели не прошли проверку: ${result.failedCount}. Существующие настройки сохранены.` :
      `Список ${result.gatewayName} уже актуален. Новых доступных моделей нет.`);
  } else message('Выберите шлюз и нажмите «Обновить модели».');
  const result = state.lastResult;
  $('result').hidden = !result;
  if (result) {
    $('found').textContent = result.found;
    $('added').textContent = result.added;
    $('failed').textContent = result.failedCount;
    if (result.updated) $('added').textContent = `${result.added} +${result.updated}`;
    renderList('new-models', 'new-list', [...(result.addedModels ?? []), ...(result.updatedModels ?? []).map(id => `${id} · профиль thinking`) ], result.added + (result.updated ?? 0));
    renderList('failed-models', 'failed-list', result.failures?.map(x => `${x.id}: ${x.reason}`), result.failedCount);
    $('when').textContent = `${new Date(result.finishedAt).toLocaleString('ru-RU')} · ${result.verified ? 'Новые модели проверены запросом' : 'Доступность по каталогу /models; генерация не проверялась'}`;
  }
}

function renderList(detailsId, listId, items = [], total = items.length) {
  $(detailsId).hidden = !items.length;
  $(listId).replaceChildren();
  for (const text of items) {
    const li = document.createElement('li');
    li.textContent = text;
    $(listId).append(li);
  }
  if (total > items.length) {
    const li = document.createElement('li');
    li.textContent = `И ещё ${total - items.length}. Показаны первые ${items.length}.`;
    $(listId).append(li);
  }
}

async function updateStatus() {
  state = await call('gateway_status');
  render();
}

async function action(fn) {
  pending = true;
  render();
  try { await fn(); }
  catch (error) { message(error.message, true); }
  finally { pending = false; renderControls(); }
}

function renderControls() {
  const gateway = state?.gateways.find(x => x.id === selectedId);
  const busy = pending || state?.running;
  $('gateway').disabled = busy || !gateway;
  $('refresh').disabled = busy || !gateway?.ready;
  $('reload').disabled = pending;
  $('verify').disabled = busy || !gateway?.ready;
  $('disable-thinking').disabled = busy || !gateway?.ready;
  $('automatic').disabled = busy || !gateway?.ready;
  $('cancel').disabled = pending;
}

$('refresh').addEventListener('click', () => action(async () => {
  state = await call('start_refresh', { gatewayId: selectedId, verify: $('verify').checked, disableThinking: $('disable-thinking').checked });
  render();
}));
$('cancel').addEventListener('click', () => action(async () => {
  state = await call('cancel_refresh');
  render();
}));
$('reload').addEventListener('click', () => action(updateStatus));
$('gateway').addEventListener('change', () => { selectedId = $('gateway').value; render(); });
$('automatic').addEventListener('change', () => action(async () => {
  state = await call('set_automatic_refresh', { gatewayId: selectedId, enabled: $('automatic').checked });
  render();
}));
app.ontoolresult = result => {
  const structured = result.structuredContent?.result ?? result.structuredContent;
  if (structured?.gateways) { state = structured; render(); }
};
app.onhostcontextchanged = theme;

try {
  await app.connect();
  theme();
  await updateStatus();
  setInterval(async () => {
    if (pending || polling) return;
    polling = true;
    try { await updateStatus(); }
    catch (error) { message(error.message, true); }
    finally { polling = false; }
  }, 2500);
} catch {
  message('Панель не подключилась к ZCode. Откройте её через установленный плагин «Модели шлюза» и проверьте его MCP-сервер в настройках.', true);
}
