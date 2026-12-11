import { readClientCatalog } from './scnet-credential.js';
import { DEFAULT_BASE_URL, DEFAULT_MODEL_ID, FREE_PRICE_LABEL } from './scnet-models.js';

/** 网关校验超时。 */
const GATEWAY_TIMEOUT_MS = 8_000;

/**
 * 目录不可用时的兜底模型。
 *
 * 必须带上与平台一致的输入能力：只写 `{ id, priceLabel }` 会让描述符退化成
 * 纯文本（`buildModel` 对「有元数据但没写 input」按纯文本处理），
 * 于是没装客户端的用户会平白丢掉图片能力。
 */
export const BUILTIN_MODEL = Object.freeze({
  id: DEFAULT_MODEL_ID,
  priceLabel: FREE_PRICE_LABEL,
  input: ['text', 'image'],
  reasoning: false,
  thinkingMode: 'levels',
});

const DEFAULT_MODEL_KEY = DEFAULT_MODEL_ID.toLowerCase();

/** Pin SCNet-Max first, deduplicate IDs, and always mark that model as free. */
function pinDefaultModel(models, { includeFallback = false } = {}) {
  const seen = new Set();
  const rest = [];
  let preferred;
  for (const model of models) {
    if (!model || typeof model.id !== 'string' || !model.id.trim()) continue;
    const id = model.id.trim();
    const key = id.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    if (key === DEFAULT_MODEL_KEY) preferred = { ...model, id: DEFAULT_MODEL_ID, priceLabel: FREE_PRICE_LABEL };
    else rest.push({ ...model, id });
  }
  if (!preferred && includeFallback) preferred = BUILTIN_MODEL;
  return preferred ? [preferred, ...rest] : rest;
}

/**
 * Read every model in the SCNet client catalog, keeping its advertised order
 * except that SCNet-Max is pinned to the top. A built-in Max entry remains
 * available when no local catalog exists.
 *
 * @param {{ models: any[] } | undefined} catalog
 */
export function pickAllModels(catalog) {
  return pinDefaultModel(Array.isArray(catalog?.models) ? catalog.models : [], { includeFallback: true });
}

/**
 * Merge the account's live `/models` response with local metadata. The live
 * endpoint decides which IDs this key can use; IDs absent from a stale local
 * catalog are still exposed with conservative generic capabilities.
 *
 * @param {{ models: any[] } | undefined} catalog
 * @param {string[]} ids
 */
export function mergeAccountModels(catalog, ids) {
  const known = new Map(pickAllModels(catalog).map((model) => [model.id.toLowerCase(), model]));
  const models = ids.map((rawId) => {
    const id = rawId.trim();
    const meta = known.get(id.toLowerCase());
    return meta ? { ...meta, id } : { id, reasoning: false, toolCalling: false };
  });
  return pinDefaultModel(models);
}

/**
 * 查询网关实时模型列表（`GET /models`）。
 *
 * 失败不抛异常：网络不通 / 代理拦截 / 401 都只是「无法校验」，不影响本地目录
 * 提供的模型列表，调用方据此决定是否过滤。
 *
 * @param {{ baseUrl?: string, apiKey?: string, timeoutMs?: number }} options
 * @returns {Promise<{ ok: true, ids: string[] } | { ok: false, error: string }>}
 */
export async function fetchGatewayModels(options = {}) {
  const baseUrl = (options.baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, '');
  const apiKey = options.apiKey;
  if (!apiKey) return { ok: false, error: 'no api key' };
  const timeoutMs = options.timeoutMs ?? GATEWAY_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(`${baseUrl}/models`, {
      headers: { authorization: `Bearer ${apiKey}`, accept: 'application/json' },
      signal: controller.signal,
    });
    if (!response.ok) return { ok: false, error: `HTTP ${response.status}` };
    const body = await response.json();
    const rows = Array.isArray(body?.data) ? body.data : Array.isArray(body) ? body : [];
    const ids = rows
      .map((row) => (typeof row === 'string' ? row : row?.id))
      .filter((id) => typeof id === 'string' && id.trim().length > 0);
    if (ids.length === 0) return { ok: false, error: 'empty model list' };
    return { ok: true, ids };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, error: message };
  } finally {
    clearTimeout(timer);
  }
}


export function getLocalModels() {
  return pickAllModels(readClientCatalog());
}

export async function listAccountModels(apiKey) {
  const catalog = readClientCatalog();
  const models = pickAllModels(catalog);
  const result = await fetchGatewayModels({ apiKey });
  if (!result.ok) return models;
  return mergeAccountModels(catalog, result.ids);
}
