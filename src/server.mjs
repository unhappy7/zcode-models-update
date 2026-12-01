import { McpServer } from '@modelcontextprotocol/server';
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { registerAppTool, registerAppResource, RESOURCE_MIME_TYPE } from '@modelcontextprotocol/ext-apps/server';
import { z } from 'zod';
import { readFile } from 'node:fs/promises';
import { SyncService } from './sync-service.mjs';
import { GatewayError } from './gateway-api.mjs';

const VERSION = '0.1.0';
const URI = 'ui://gateway-model-refresh/panel.html';
const service = new SyncService();
const server = new McpServer({ name: 'gateway-model-refresh', version: VERSION });
const annotations = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
const result = value => ({ content: [{ type: 'text', text: JSON.stringify(value) }], structuredContent: value });
const guarded = handler => async (...args) => {
  try { return result(await handler(...args)); }
  catch (error) {
    return {
      isError: true,
      content: [{ type: 'text', text: error instanceof GatewayError ? error.message : 'Ошибка плагина. Проверьте доступ к настройкам и повторите попытку.' }],
    };
  }
};

registerAppResource(server, 'Gateway model refresh', URI, {
  mimeType: RESOURCE_MIME_TYPE,
  _meta: { ui: { csp: { connectDomains: [], resourceDomains: [] }, prefersBorder: true } },
}, async () => ({
  contents: [{ uri: URI, mimeType: RESOURCE_MIME_TYPE, text: await readFile(new URL('./panel.html', import.meta.url), 'utf8') }],
}));

registerAppTool(server, 'open_gateway_models', {
  title: 'Модели шлюза',
  description: 'Открыть панель с кнопкой обновления моделей существующего шлюза ZCode (по умолчанию MAIN). Читает статус без API-ключей; сам не запускает обновление.',
  inputSchema: z.object({}), annotations,
  _meta: { ui: { resourceUri: URI, surface: 'models', visibility: ['model', 'app'] } },
}, guarded(() => service.status()));

registerAppTool(server, 'gateway_status', {
  description: 'Текущий список шлюзов без URL, ключей и заголовков; состояние обновления.',
  inputSchema: z.object({}), annotations,
  _meta: { ui: { resourceUri: URI, visibility: ['app'] } },
}, guarded(() => service.status()));

registerAppTool(server, 'start_refresh', {
  description: 'Добавить новые модели выбранного шлюза. disableThinking=true создаёт ручной профиль, удаляющий параметр thinking из тела OpenAI-запросов.',
  inputSchema: z.object({
    gatewayId: z.string().min(1).max(512),
    verify: z.boolean().default(false),
    disableThinking: z.boolean().default(false),
  }),
  annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  _meta: { ui: { resourceUri: URI, visibility: ['app'] } },
}, guarded(({ gatewayId, verify, disableThinking }) => service.start(gatewayId, { verify, disableThinking })));

registerAppTool(server, 'set_automatic_refresh', {
  description: 'Включить или выключить обновление каталога каждые 15 минут. Генерацию не вызывает.',
  inputSchema: z.object({ gatewayId: z.string().min(1).max(512), enabled: z.boolean() }),
  annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  _meta: { ui: { resourceUri: URI, visibility: ['app'] } },
}, guarded(({ gatewayId, enabled }) => service.setAutomatic(gatewayId, enabled)));

registerAppTool(server, 'cancel_refresh', {
  description: 'Отменить выполняющееся обновление до начала записи моделей.',
  inputSchema: z.object({}),
  annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  _meta: { ui: { resourceUri: URI, visibility: ['app'] } },
}, guarded(() => service.cancel()));

await server.connect(new StdioServerTransport());
service.startAutomaticTimer();
process.on('SIGTERM', () => { service.close(); process.exit(0); });
process.on('SIGINT', () => { service.close(); process.exit(0); });
process.stdin.on('end', () => { service.close(); });
