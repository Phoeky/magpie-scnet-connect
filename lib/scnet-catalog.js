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

/**
 * 从客户端目录里挑出免费模型。
 *
 * 排序：默认模型（SCNet-Max）优先，其余保持客户端目录顺序——客户端目录本身
 * 是按平台推荐顺序排的，打乱反而更难找。
 *
 * @param {{ models: any[] } | undefined} catalog
 * @returns {{ id: string, name?: string, input?: string[], contextWindow?: number, maxTokens?: number, toolCalling?: boolean, priceLabel?: string }[]}
 */
export function pickFreeModels(catalog) {
  const all = Array.isArray(catalog?.models) ? catalog.models : [];
  const free = all.filter((model) => model?.priceLabel === FREE_PRICE_LABEL);
  if (free.length === 0) return [];
  const preferred = free.filter((model) => model.id.toLowerCase() === DEFAULT_MODEL_ID.toLowerCase());
  const rest = free.filter((model) => model.id.toLowerCase() !== DEFAULT_MODEL_ID.toLowerCase());
  return [...preferred, ...rest];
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
  const free = pickFreeModels(readClientCatalog());
  return free.length ? free : [BUILTIN_MODEL];
}

export async function listAccountModels(apiKey) {
  const models = getLocalModels();
  const result = await fetchGatewayModels({ apiKey });
  if (!result.ok) return models;
  const live = new Set(result.ids.map((id) => id.toLowerCase()));
  const matched = models.filter(({ id }) => live.has(id.toLowerCase()));
  return matched.length ? matched : models;
}
