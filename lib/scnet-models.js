export const FREE_PRICE_LABEL = 'free';
export const DEFAULT_MODEL_ID = 'SCNet-Max';
export const DEFAULT_BASE_URL = 'https://api.scnet.cn/api/llm/v1';
const DEFAULT_CONTEXT_WINDOW = 1_048_576;
const DEFAULT_MAX_TOKENS = 131_072;

/** Magpie 的 off 对应 SCNet 的 none，其余档位使用同名值。 */
export const THINKING_LEVEL_MAP = Object.freeze({
  off: 'none',
  minimal: 'minimal',
  low: 'low',
  medium: 'medium',
  high: 'high',
  xhigh: 'xhigh',
  max: 'max',
});

export function buildModel(meta) {
  const contextWindow = meta.contextWindow ?? DEFAULT_CONTEXT_WINDOW;
  return {
    id: meta.id,
    name: meta.name || meta.id,
    contextWindow,
    maxTokens: Math.min(meta.maxTokens ?? DEFAULT_MAX_TOKENS, contextWindow),
    input: meta.input?.length ? [...meta.input] : ['text'],
    // SCNet-Max 标记为 levels，即使目录中的 reasoning 是 false 也支持思考档位。
    reasoning: meta.thinkingMode === 'levels' || meta.reasoning !== false,
  };
}
