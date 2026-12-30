import type { CustomModelDraft } from '../types';

export const customModelId = (id: string) => `custom:${id}`;

export function validateCustomModel(value: CustomModelDraft, { requireApiKey = true }: { requireApiKey?: boolean } = {}): CustomModelDraft {
  if (typeof value.id !== 'string' || !value.id || value.id.length > 100
    || typeof value.name !== 'string' || !value.name.trim() || value.name.trim().length > 80
    || typeof value.model !== 'string' || !value.model.trim() || value.model.trim().length > 200
    || (requireApiKey && (typeof value.apiKey !== 'string' || !value.apiKey.trim()))
    || (typeof value.apiKey === 'string' && (value.apiKey.length > 4096 || /[\r\n]/.test(value.apiKey)))
    || !['bearer', 'x-api-key'].includes(value.authType)) {
    throw new Error(requireApiKey ? '请填写有效的名称、模型 ID、API Key 和认证方式。' : '请填写有效的名称、模型 ID 和认证方式。');
  }
  let url: URL;
  try { url = new URL(value.baseUrl); } catch { throw new Error('请输入有效的 HTTP 或 HTTPS Base URL。'); }
  if (typeof value.baseUrl !== 'string' || value.baseUrl.length > 2048
    || !['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error('Base URL 必须使用 HTTP 或 HTTPS，且不能包含账号、密码、查询参数或片段。');
  }
  return {
    id: value.id, name: value.name.trim(), model: value.model.trim(),
    baseUrl: url.toString().replace(/\/+$/, ''), apiKey: value.apiKey?.trim() ?? '', authType: value.authType,
  };
}
