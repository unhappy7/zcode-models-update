export function readToolResult(result) {
  const text = result.content?.find(item => item.type === 'text')?.text;
  if (result.isError) throw new Error(text || 'Ошибка плагина.');
  if (result.structuredContent !== undefined) return result.structuredContent.result ?? result.structuredContent;
  if (!text) throw new Error('Сервер плагина вернул пустой ответ.');
  try { return JSON.parse(text); }
  catch { throw new Error('Не удалось прочитать ответ сервера плагина.'); }
}
