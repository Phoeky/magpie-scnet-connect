/**
 * 模型发现与实时目录同步
 * ------------------------------------------------------------------
 * 数据来源：
 *   1. `~/.sclaw/agent/models.json` → `providers.scnet.models`：客户端从平台模型
 *      目录生成、随客户端刷新落盘，**唯一带 `priceLabel` 的本地来源**。
 *      免费 = `priceLabel === "free"`（客户端 UI 文案「限时免费」）。
 *   2. `GET {baseUrl}/models`：网关实时模型列表。
 *      - 仅免费模式（`freeOnly=true`）或显式指定 `modelIds` 时，用于校验在线可用性；
 *      - 全部模型模式（`freeOnly=false` 且未指定 `modelIds`）时，直接作为实时模型全集
 *        （本地目录存在时叠加价格/上下文/模态等元数据，缺失客户端时也能完整注册全部实时模型）。
 *   3. 内置兜底：目录与网关均不可用时退回 `SCNet-Max`，保证插件仍能注册出模型。
 *
 * 目录读取结果做 60s 内存缓存：DSH 会频繁调用 `getModels()`，而每次解析
 * 28KB JSON 没必要；「刷新模型」按钮会强制绕过缓存。
 */

import fs from 'node:fs';
import path from 'node:path';

import { defaultModelsPath, readClientCatalog } from './scnet-credential.js';
import { DEFAULT_BASE_URL, DEFAULT_MODEL_ID, FREE_PRICE_LABEL } from './scnet-models.js';

/** 目录缓存有效期。 */
export const CATALOG_CACHE_TTL_MS = 60_000;
/** 目录 mtime 复查间隔（DSH 会高频调用 `getModels()`，不做节流就是每请求一次 stat）。 */
const STAT_THROTTLE_MS = 5_000;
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

/**
 * 按网关实时模型 ID 列表合成模型元数据。
 *
 * 规则：
 *   1. 按小写 ID 去重，保留网关返回的原始大小写拼写；
 *   2. 若本地客户端目录有同 ID 条目，叠加其价格/上下文/模态/工具等元数据；
 *   3. 若本地目录缺失且为默认免费模型（SCNet-Max），补齐内置能力元数据；
 *   4. 其余网关实时模型以最小描述符进入列表（不填 priceLabel，UI 显示「计费」）；
 *   5. 默认模型（SCNet-Max）优先置顶，其余保持网关实时返回顺序。
 *
 * @param {string[]} gatewayIds
 * @param {{ models?: any[] } | undefined} catalog
 */
export function mergeGatewayModels(gatewayIds, catalog) {
  const byId = new Map(
    (Array.isArray(catalog?.models) ? catalog.models : []).map((model) => [model.id.toLowerCase(), model]),
  );
  const seen = new Set();
  const merged = [];
  for (const rawId of Array.isArray(gatewayIds) ? gatewayIds : []) {
    if (typeof rawId !== 'string') continue;
    const id = rawId.trim();
    if (!id) continue;
    const lower = id.toLowerCase();
    if (seen.has(lower)) continue;
    seen.add(lower);
    const local = byId.get(lower);
    if (local) {
      merged.push({ ...local, id });
    } else if (lower === DEFAULT_MODEL_ID.toLowerCase()) {
      merged.push({ ...BUILTIN_MODEL, id });
    } else {
      merged.push({ id, name: id });
    }
  }
  const preferred = merged.filter((m) => m.id.toLowerCase() === DEFAULT_MODEL_ID.toLowerCase());
  const rest = merged.filter((m) => m.id.toLowerCase() !== DEFAULT_MODEL_ID.toLowerCase());
  return [...preferred, ...rest];
}

function readGatewayCache(filePath) {
  if (!filePath) return undefined;
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    const ids = Array.isArray(parsed?.ids)
      ? parsed.ids.filter((id) => typeof id === 'string' && id.trim().length > 0)
      : [];
    return ids.length > 0 ? ids : undefined;
  } catch {
    return undefined;
  }
}

function writeGatewayCache(filePath, ids) {
  if (!filePath || !Array.isArray(ids) || ids.length === 0) return;
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(
      filePath,
      `${JSON.stringify({ ids, updatedAt: new Date().toISOString() }, null, 2)}\n`,
      'utf8',
    );
  } catch {
    // 网关缓存落盘失败不影响本次内存注册。
  }
}

/**
 * @param {{
 *   modelsPath?: string,
 *   gatewayCachePath?: string,
 *   baseUrl?: string,
 *   modelIds?: string[],
 *   resolveApiKey?: () => string | Promise<string>,
 *   verifyWithGateway?: boolean,
 *   freeOnly?: boolean,
 * }} options
 */
export function createModelCatalog(options = {}) {
  const modelsPath = options.modelsPath;
  const gatewayCachePath = options.gatewayCachePath;
  const baseUrl = options.baseUrl || DEFAULT_BASE_URL;
  const explicitIds = Array.isArray(options.modelIds) ? options.modelIds.filter(Boolean) : [];
  const resolveKey = typeof options.resolveApiKey === 'function' ? options.resolveApiKey : () => '';
  const verifyWithGateway = options.verifyWithGateway !== false;
  /**
   * 只注册免费模型。默认开；关掉后把全部可用模型（优先网关实时列表，其次本地目录）都注册进 DSH
   * （计费按平台规则走，插件不做限制也不做提醒）。
   */
  let freeOnly = options.freeOnly !== false;
  /** 最近一次从网关 GET /models 拉取到的实时模型 ID 列表（可持久化到 gatewayCachePath）。 */
  let cachedGatewayIds = readGatewayCache(gatewayCachePath);

  /** @type {{ models: any[], source: string, path?: string, modifiedAt?: number, updatedAt: string, gateway?: any, error?: string } | undefined} */
  let snapshot;
  let readAt = 0;
  /** 最近一次 stat 得到的目录 mtime（用于发现客户端刷新了目录）。 */
  let lastMtime;
  let lastStatAt = 0;
  // 刷新和设置变更共用版本号，过期的异步任务不得提交旧快照。
  let revision = 0;

  function readFromDisk(preloadedCatalog) {
    const catalog = preloadedCatalog !== undefined ? preloadedCatalog : readClientCatalog({ modelsPath });
    const updatedAt = new Date().toISOString();
    // 目录不存在时也要有 mtime 基线，否则「后来才出现的目录」不会被察觉
    // （`modifiedAt === undefined` 会让 fileChanged 永远为 false）。
    const modifiedAt = catalog?.modifiedAt ?? fileMtime();
    if (explicitIds.length > 0) {
      const byId = new Map((catalog?.models ?? []).map((model) => [model.id.toLowerCase(), model]));
      const models = explicitIds.map((id) => byId.get(id.toLowerCase()) ?? { id, priceLabel: 'unknown' });
      return {
        models,
        source: 'config',
        path: catalog?.path,
        modifiedAt,
        updatedAt,
      };
    }
    // 关闭「只显示免费」：优先使用网关实时模型列表，其次本地客户端目录，均缺失时退回内置 SCNet-Max。
    if (!freeOnly) {
      if (Array.isArray(cachedGatewayIds) && cachedGatewayIds.length > 0) {
        const merged = mergeGatewayModels(cachedGatewayIds, catalog);
        if (merged.length > 0) {
          return {
            models: merged,
            source: 'gateway',
            path: catalog?.path,
            modifiedAt,
            updatedAt,
          };
        }
      }
      const all = Array.isArray(catalog?.models) ? catalog.models : [];
      if (all.length > 0) {
        const preferred = all.filter((m) => m.id.toLowerCase() === DEFAULT_MODEL_ID.toLowerCase());
        const rest = all.filter((m) => m.id.toLowerCase() !== DEFAULT_MODEL_ID.toLowerCase());
        return {
          models: [...preferred, ...rest],
          source: 'client-catalog-all',
          path: catalog.path,
          modifiedAt,
          updatedAt,
        };
      }
      return {
        models: [{ ...BUILTIN_MODEL }],
        source: 'builtin',
        path: catalog?.path,
        modifiedAt,
        updatedAt,
        error: '未找到客户端模型目录（~/.sclaw/agent/models.json），请点击「刷新模型」获取网关实时模型列表',
      };
    }
    const free = pickFreeModels(catalog);
    if (free.length > 0) {
      return {
        models: free,
        source: 'client-catalog',
        path: catalog.path,
        modifiedAt,
        updatedAt,
      };
    }
    return {
      models: [{ ...BUILTIN_MODEL }],
      source: catalog ? 'client-catalog-empty' : 'builtin',
      path: catalog?.path,
      modifiedAt,
      updatedAt,
      error: catalog
        ? '客户端模型目录里没有标记为 free 的模型，已退回内置 SCNet-Max'
        : '未找到客户端模型目录（~/.sclaw/agent/models.json），已退回内置 SCNet-Max',
    };
  }

  /**
   * 同步读取（带 TTL 缓存 + stat 节流）。
   *
   * DSH 会频繁调用 `getModels()`；`stat` 本身不贵，但每次请求都打一次系统调用
   * 没有意义，因此目录 mtime 最多每 {@link STAT_THROTTLE_MS} 复查一次。
   */
  function current() {
    const now = Date.now();
    const expired = now - readAt > CATALOG_CACHE_TTL_MS;
    let fileChanged = false;
    if (snapshot !== undefined && now - lastStatAt > STAT_THROTTLE_MS) {
      lastStatAt = now;
      const mtime = fileMtime();
      fileChanged = mtime !== lastMtime;
      lastMtime = mtime;
    }
    if (!snapshot || expired || fileChanged) {
      snapshot = readFromDisk();
      readAt = now;
      lastStatAt = now;
      lastMtime = fileMtime();
    }
    return snapshot;
  }

  function fileMtime() {
    try {
      return fs.statSync(modelsPath || defaultModelsPath()).mtimeMs;
    } catch {
      return undefined;
    }
  }

  /**
   * 强制重新读取，并（可选）拉取网关实时模型列表（`GET /models`）。
   *
   * - 全部模型模式（`freeOnly=false` 且未显式指定 `modelIds`）：以网关实时列表为准，
   *   本地客户端目录作为元数据增强层，使免客户端用户也能完整注册所有实时模型；
   * - 仅免费模式或显式指定模型：沿用网关在线校验过滤。
   *
   * `resolveKey` 允许返回 Promise：免客户端模式下缓存的 key 可能已过期，
   * 刷新时现换一个再请求，否则会拿过期 key 去请求网关、误报失败。
   */
  async function refresh() {
    const refreshRevision = ++revision;
    const diskCatalog = readClientCatalog({ modelsPath });
    const fresh = readFromDisk(diskCatalog);
    let nextGatewayIds;
    if (verifyWithGateway) {
      let key = '';
      try {
        key = (await resolveKey()) || '';
      } catch {
        key = '';
      }
      if (!key) {
        fresh.gateway = { ok: false, error: 'no api key' };
      } else {
        const result = await fetchGatewayModels({ baseUrl, apiKey: key });
        if (result.ok) {
          nextGatewayIds = [...result.ids];
          const live = new Set(result.ids.map((id) => id.toLowerCase()));
          if (explicitIds.length === 0 && !freeOnly) {
            const merged = mergeGatewayModels(result.ids, diskCatalog);
            const localAll = Array.isArray(diskCatalog?.models) ? diskCatalog.models : [];
            const missing = localAll
              .filter((model) => !live.has(model.id.toLowerCase()))
              .map((model) => model.id);
            fresh.gateway = { ok: true, count: result.ids.length, missing };
            if (merged.length > 0) {
              fresh.models = merged;
              fresh.source = 'gateway';
              delete fresh.error;
            }
          } else {
            const kept = fresh.models.filter((model) => live.has(model.id.toLowerCase()));
            const missing = fresh.models
              .filter((model) => !live.has(model.id.toLowerCase()))
              .map((model) => model.id);
            fresh.gateway = { ok: true, count: result.ids.length, missing };
            // 全部对不上时保留本地结果：多半是网关口径变了，不该把选择器清空。
            if (kept.length > 0) fresh.models = kept;
          }
        } else {
          fresh.gateway = { ok: false, error: result.error };
        }
      }
    }
    if (refreshRevision !== revision) return current();
    if (nextGatewayIds) {
      cachedGatewayIds = nextGatewayIds;
      writeGatewayCache(gatewayCachePath, cachedGatewayIds);
    }
    // 校验期间目录可能已经更新；让同步读取重建，不把新 mtime 配给旧内容。
    if (fileMtime() !== fresh.modifiedAt) {
      snapshot = undefined;
      return current();
    }
    snapshot = fresh;
    readAt = Date.now();
    lastStatAt = readAt;
    lastMtime = fresh.modifiedAt;
    return snapshot;
  }

  return {
    /** 当前生效的模型元数据（同步）。 */
    models() {
      return current().models;
    },
    /** 当前快照（同步）。 */
    snapshot() {
      return current();
    },
    /** 强制刷新（异步，含网关校验）。 */
    refresh,
    /** 运行时切换「只显示免费模型」（设置页开关用）。 */
    setFreeOnly(next) {
      const value = next !== false;
      if (value === freeOnly) return false;
      freeOnly = value;
      revision += 1;
      snapshot = undefined; // 丢掉缓存，下次读立刻按新规则重建
      readAt = 0;
      return true;
    },
    /** 当前是否只显示免费模型。 */
    get freeOnly() {
      return freeOnly;
    },
    /** 显式配置的模型 id（为空表示自动发现）。 */
    explicitIds,
  };
}
