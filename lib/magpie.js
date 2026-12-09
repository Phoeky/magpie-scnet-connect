import {
  FREE_CREDIT_EMPTY_CODE,
  claimActivityOnce,
  fetchFreeCreditStatistics,
  fetchPublishedActivities,
  fetchRedeemStatusBatch,
  isQuotaFailure,
} from './scnet-benefits.js';
import { createModelCatalog } from './scnet-catalog.js';
import { readClientAccount, resolveApiKey } from './scnet-credential.js';
import { createRetryFriendlyFetch } from './scnet-fetch.js';
import {
  DEFAULT_BASE_URL, DEFAULT_MODEL_ID, FREE_PRICE_LABEL, THINKING_LEVEL_MAP, buildModel, modelLabel,
} from './scnet-models.js';
import { ensureApiKey, maskPhone, normalizeCookies, resolveSession } from './scnet-platform.js';
import { createWebLogin, normalizePhone, translatePlatformMessage } from './scnet-web-login.js';

const PROVIDER = 'scnet';
const PROVIDER_NAME = 'SCNet Connect';
const CHAT_URL = `${DEFAULT_BASE_URL}/chat/completions`;
const CHAT_API = '@ai-sdk/openai-compatible';
const KEY_TTL_MS = 6 * 24 * 60 * 60 * 1000;
const CREDITS_TTL_MS = 15_000;
const EMPTY_MESSAGE = 'SCNet-Max 免费额度已用尽，请在 Magpie 用量页签到领取，或到 SCNet 控制台查看额度。';

function keyOf(auth) {
  return auth?.type === 'oauth' ? auth.access : auth?.type === 'api' ? auth.key : undefined;
}

function modelsOf(entries) {
  return Object.fromEntries(entries.map((meta) => {
    const model = buildModel({ modelId: meta.id, meta, baseUrl: DEFAULT_BASE_URL });
    return [model.id, {
      id: model.id,
      name: modelLabel(meta, model.id),
      limit: { context: model.contextWindow, output: model.maxTokens },
      reasoning: model.reasoning,
      free: meta.priceLabel === FREE_PRICE_LABEL,
      tool_call: meta.toolCalling !== false,
      modalities: { input: model.input, output: ['text'] },
      ...(model.reasoning && { variants: Object.fromEntries(Object.keys(THINKING_LEVEL_MAP).map((level) => [level, {}])) }),
    }];
  }));
}

function providerModels(entries, configured) {
  const models = modelsOf(entries);
  return Object.fromEntries(Object.entries(models).map(([id, model]) => {
    const base = configured[id];
    return [id, {
      ...base,
      id,
      name: base?.name ?? model.name,
      api: base?.api ?? { id, url: DEFAULT_BASE_URL, npm: CHAT_API },
      limit: base?.limit ?? model.limit,
      free: model.free,
      variants: base?.variants ?? model.variants ?? {},
      capabilities: base?.capabilities ?? {
        reasoning: model.reasoning,
        toolcall: model.tool_call,
        input: { text: true, image: model.modalities.input.includes('image') },
        output: { text: true },
      },
    }];
  }));
}

function failure(result, fallback) {
  const message = translatePlatformMessage(result.message || result.error || fallback);
  return { type: 'failed', error: message || fallback };
}

async function exchangeSession(cookies, signal) {
  const session = await resolveSession({ cookies, signal });
  if (!session.ok) return session;
  const keyed = await ensureApiKey({ cookies: session.cookies, accountId: session.user.userId, signal });
  if (!keyed.ok) return keyed;
  return { ok: true, user: session.user, cookies: session.cookies, key: keyed.key };
}

const smsMethod = {
  type: 'oauth',
  label: 'SCNet 手机短信登录',
  prompts: [{
    type: 'text', key: 'phone', message: 'SCNet 手机号', placeholder: '+8613800000000',
    validate: (value) => (/^\+?\d{6,15}$/.test(normalizePhone(value)) ? undefined : '请输入有效的手机号'),
  }],
  async authorize(inputs, { signal } = {}) {
    const phone = normalizePhone(inputs?.phone);
    if (!/^\+?\d{6,15}$/.test(phone)) return failure({}, '请输入有效的手机号');
    const login = createWebLogin({ signal });
    const sent = await login.sendSmsCode(phone);
    if (!sent.ok) {
      if (sent.reason === 'captcha-required' || sent.reason === 'captcha-invalid') {
        return failure({}, 'SCNet 要求图形验证。请在 SCNet 客户端完成登录，再导入客户端 Key。');
      }
      return failure(sent, '发送短信验证码失败');
    }
    if (!sent.registered) return failure({}, '请先在 SCNet 官网注册，再使用短信登录。');
    const label = maskPhone(phone);
    return {
      opened: true,
      method: 'code',
      instructions: `请输入发送至 ${label} 的 SCNet 短信验证码。`,
      async callback(code, context = {}) {
        if (typeof code !== 'string' || !code.trim()) return failure({}, '请输入短信验证码');
        const result = await login.submit({ phone, smsCode: code.trim() });
        if (!result.ok) return failure(result, 'SCNet 短信登录失败');
        const account = await exchangeSession(result.cookies, context.signal ?? signal);
        if (!account.ok) return failure(account, '无法获取 SCNet 模型服务 Key');
        return {
          type: 'success',
          refresh: '', // SCNet 用会话 Cookie 续期。宿主需要该字段才能保存 OAuth 账号。
          access: account.key,
          expires: Date.now() + KEY_TTL_MS,
          cookies: account.cookies,
          uid: account.user.userId,
          accountId: account.user.mobile || label || account.user.userId,
        };
      },
    };
  },
};

const clientMethod = {
  type: 'oauth',
  label: '导入本机 SCNet 客户端 Key',
  async authorize() {
    let key;
    try {
      ({ key } = resolveApiKey());
    } catch (error) {
      return failure(error, '找不到 SCNet 客户端 Key');
    }
    const account = readClientAccount();
    return {
      opened: true,
      method: 'auto',
      instructions: '正在导入本机 SCNet 客户端的模型服务 Key。',
      async callback() {
        return {
          type: 'success', key,
          ...(account?.mobile && { metadata: { email: account.mobile } }),
        };
      },
    };
  },
};

function quotaError() {
  return Response.json({
    error: { type: 'insufficient_quota', code: FREE_CREDIT_EMPTY_CODE, message: EMPTY_MESSAGE },
  }, { status: 429 });
}

function makeLoader(auth, creditEpoch) {
  const key = keyOf(auth);
  if (!key) return {};
  const cookies = normalizeCookies(auth.cookies);
  const upstream = createRetryFriendlyFetch();
  let balance = {};

  function readBalance() {
    const now = Date.now();
    const epoch = creditEpoch();
    if (balance.epoch !== epoch || !(balance.until > now)) {
      const pending = fetchFreeCreditStatistics({ cookies });
      balance = { epoch, until: now + CREDITS_TTL_MS, pending };
    }
    return balance.pending;
  }

  return {
    baseURL: DEFAULT_BASE_URL,
    async fetch(input, init) {
      const request = input instanceof Request ? input : undefined;
      const url = new URL(request?.url ?? input);
      if (`${url.origin}${url.pathname}` !== CHAT_URL) {
        return Response.json({ error: { message: 'SCNet 仅支持 Chat Completions 请求' } }, { status: 400 });
      }
      const headers = new Headers(init?.headers ?? request?.headers);
      headers.set('authorization', `Bearer ${key}`);
      for (const header of ['content-length', 'cookie', 'x-api-key', 'x-goog-api-key']) headers.delete(header);
      const signal = init?.signal ?? request?.signal;
      const body = init?.body ?? (request?.body ? await request.text() : undefined);
      let payload;
      try { payload = JSON.parse(body); } catch { /* 保留上游请求校验。 */ }
      const isMax = typeof payload?.model === 'string' && payload.model.toLowerCase() === DEFAULT_MODEL_ID.toLowerCase();
      if (isMax && cookies) {
        const result = await readBalance();
        signal?.throwIfAborted();
        if (result.ok && result.credits.scnetMaxBalance <= 0) return quotaError();
      }
      if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
        if (payload.max_completion_tokens !== undefined) {
          payload.max_tokens ??= payload.max_completion_tokens;
          delete payload.max_completion_tokens;
        }
        const effort = headers.get('x-magpie-effort');
        if (effort && Object.hasOwn(THINKING_LEVEL_MAP, effort)) {
          payload.reasoning_effort = THINKING_LEVEL_MAP[effort];
        } else if (payload.reasoning_effort === 'off') {
          payload.reasoning_effort = 'none';
        }
      }
      const response = await upstream(url, {
        ...init, headers, signal, redirect: 'error',
        method: init?.method ?? request?.method ?? 'POST',
        body: payload && typeof payload === 'object' ? JSON.stringify(payload) : body,
      });
      if (isMax && !response.ok && response.status !== 401) {
        const error = await response.clone().json().catch(() => null);
        if (isQuotaFailure({ ...error?.error, status: response.status })) {
          await response.body?.cancel().catch(() => {});
          balance = {};
          return quotaError();
        }
      }
      return response;
    },
  };
}

async function claimDaily(cookies) {
  if (!cookies) return { outcome: 'ineligible', message: '请使用短信登录来领取 SCNet 福利。' };
  const published = await fetchPublishedActivities({ cookies });
  if (!published.ok) return { outcome: 'failed', message: published.error };
  if (!published.activities.length) return { outcome: 'inactive' };
  const activities = published.activities.filter((activity) => activity.hasResource && activity.eligible);
  if (!activities.length) return { outcome: 'ineligible' };
  const status = await fetchRedeemStatusBatch({ cookies, activityIds: activities.map((activity) => activity.id) });
  if (!status.ok) return { outcome: 'failed', message: status.error };
  let claimed = 0;
  let error = status.errors.values().next().value;
  for (const activity of activities) {
    if (status.statuses.get(activity.id) !== false) continue;
    const result = await claimActivityOnce({ cookies, activityId: activity.id });
    if (result.ok) claimed += 1;
    else error ||= result.error || 'SCNet 福利领取失败';
  }
  if (error) return { outcome: 'failed', message: error };
  return claimed ? { outcome: 'claimed', message: `已领取 ${claimed} 项 SCNet 免费额度。` } : { outcome: 'done' };
}

export default {
  id: 'scnet-connect',
  async server() {
    const localCatalog = createModelCatalog();
    let creditEpoch = 0;
    return {
      async config(config) {
        config.provider ??= {};
        config.provider[PROVIDER] ??= {
          name: PROVIDER_NAME, npm: CHAT_API, api: DEFAULT_BASE_URL,
          models: modelsOf(localCatalog.models()),
        };
      },
      provider: {
        id: PROVIDER,
        async models(provider, { auth } = {}) {
          const key = keyOf(auth);
          if (!key) {
            const models = { ...provider.models };
            for (const { id } of localCatalog.models()) {
              if (Object.hasOwn(models, id)) models[id] = { ...models[id], free: true };
            }
            return models;
          }
          const catalog = createModelCatalog({ resolveApiKey: () => key });
          return providerModels((await catalog.refresh()).models, provider.models);
        },
      },
      auth: {
        provider: PROVIDER,
        methods: [smsMethod, { type: 'api', label: 'SCNet 模型服务 API Key', placeholder: 'sk-…' }, clientMethod],
        async loader(getAuth) {
          return makeLoader(await getAuth(), () => creditEpoch);
        },
        async refresh(auth) {
          const cookies = normalizeCookies(auth.cookies);
          if (!cookies) return;
          const result = await exchangeSession(cookies);
          if (result.ok) {
            return { access: result.key, cookies: result.cookies, expires: Date.now() + KEY_TTL_MS };
          }
          const error = new Error(result.reason === 'expired' ? 'SCNet 登录已过期，请重新短信登录。' : 'SCNet 暂时无法续期。');
          if (result.reason === 'expired') error.signIn = 'expired';
          throw error;
        },
        async usage(getAuth) {
          const cookies = normalizeCookies((await getAuth())?.cookies);
          if (!cookies) return { windows: [] };
          const result = await fetchFreeCreditStatistics({ cookies });
          if (!result.ok) return {
            error: result.error, windows: [],
            ...(result.reason === 'expired' && { signIn: 'expired' }),
          };
          const { scnetMaxBalance, earliestScnetMaxExpiryMs } = result.credits;
          return {
            windows: [{
              name: 'SCNet-Max 免费额度', models: [DEFAULT_MODEL_ID], unit: 'tokens',
              balance: scnetMaxBalance,
              ...(earliestScnetMaxExpiryMs && { runsOutAt: earliestScnetMaxExpiryMs }),
            }],
          };
        },
        async checkin(getAuth) {
          try {
            return await claimDaily(normalizeCookies((await getAuth())?.cookies));
          } finally {
            creditEpoch += 1;
          }
        },
      },
    };
  },
};
