// 为已有 SCNet 账号办理短信登录。

import crypto from 'node:crypto';

import { PLATFORM_BASE_URL } from './scnet-platform.js';

/** 网页登录后平台会把浏览器带到这个地址（与客户端同一套）。 */
const SSO_CALLBACK_PATH = '/ac/api/auth/loginSsoRedirect.action';

/** 登录页地址（用户可在浏览器里自行打开）。 */
export function webLoginUrl() {
  return `${PLATFORM_BASE_URL}/ui/acm/index.html#/login`;
}

/** 登录成功后与会话绑定的 service（必须与提交表单里的一致）。 */
function serviceUrl() {
  return `${PLATFORM_BASE_URL}${SSO_CALLBACK_PATH}`;
}

/** 与平台登录页一致的 UA（平台按 UA 走 PC 流程）。 */
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

/** 发码接口把「手机号已注册」也当成功（平台前端 `validateCode: ['0','1004']`）。 */
const SMS_OK_CODES = new Set(['0', '1004']);

function encodeBody(fields) {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined || value === null) continue;
    params.set(key, String(value));
  }
  return params.toString();
}

/** 简易 Cookie 罐：登录流程必须复用同一个 jsessionid。 */
function createJar() {
  const store = new Map();
  return {
    absorb(response) {
      for (const raw of response.headers.getSetCookie?.() ?? []) {
        const [pair] = String(raw).split(';');
        const eq = pair.indexOf('=');
        if (eq <= 0) continue;
        const name = pair.slice(0, eq).trim();
        const value = pair.slice(eq + 1).trim();
        if (!value) store.delete(name);
        else store.set(name, value);
      }
    },
    header() {
      return [...store.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
    },
    get(name) {
      return store.get(name);
    },
  };
}

async function webPost(jar, path, body, { signal, timeoutMs = 20_000 } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('timeout')), timeoutMs);
  if (signal) {
    if (signal.aborted) controller.abort(signal.reason);
    else signal.addEventListener('abort', () => controller.abort(signal.reason), { once: true });
  }
  try {
    const res = await fetch(`${PLATFORM_BASE_URL}${path}`, {
      method: 'POST',
      headers: {
        'user-agent': UA,
        referer: webLoginUrl(),
        origin: PLATFORM_BASE_URL,
        accept: 'application/json, text/plain, */*',
        'content-type': 'application/x-www-form-urlencoded; charset=UTF-8',
        ...(jar.header() ? { cookie: jar.header() } : {}),
      },
      body,
      signal: controller.signal,
      redirect: 'manual',
    });
    jar.absorb(res);
    const text = await res.text();
    let json;
    try {
      json = text ? JSON.parse(text) : undefined;
    } catch {
      json = undefined;
    }
    return { status: res.status, json, text, jar };
  } finally {
    clearTimeout(timer);
  }
}

/** 图形验证码签名的固定盐（来自平台前端 `AY()`）。 */
const CAPTCHA_SALT = '20250207';
/** 随机串字符集（与平台前端一致）。 */
const CAPTCHA_ALPHABET = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ';

/**
 * 平台登录页给图形验证码算的 `t` / `sn` / `md5Str`（前端 `AY(phone)`）：
 *
 *   const r = Date.now();
 *   const a = 10 位随机串（字符集 0-9a-zA-Z）;
 *   md5Str = MD5(phone + r + a + '20250207')
 *
 * 用户没填图形验证码时，平台前端就把这个 `md5Str` 当 `captcha` 传上去。
 * 之前按「md5(phone+时间戳+随机串)」算，少了固定盐，于是稳定 3002 signature failed。
 */
export function captchaSignature(phone) {
  const normalized = normalizePhone(phone);
  const timestamp = Date.now();
  let randomString = '';
  for (let i = 0; i < 10; i += 1) {
    randomString += CAPTCHA_ALPHABET.charAt(Math.floor(Math.random() * CAPTCHA_ALPHABET.length));
  }
  const md5Str = crypto
    .createHash('md5')
    .update(`${normalized}${timestamp}${randomString}${CAPTCHA_SALT}`)
    .digest('hex');
  return { timestamp, randomString, md5Str };
}

/** `+86` + 11 位；已经是国际格式就原样保留。 */
export function normalizePhone(phone) {
  const raw = String(phone || '').replace(/[\s-]/g, '');
  const digits = raw.replace(/[^\d+]/g, '');
  if (digits.startsWith('+')) return digits;
  if (digits.length === 11) return `+86${digits}`;
  return digits;
}

/** 手机号基本形状校验（只挡明显错误，具体以平台为准）。 */
function isPlausiblePhone(phone) {
  const normalized = normalizePhone(phone);
  return /^\+?\d{6,15}$/.test(normalized);
}

export function createWebLogin({ signal } = {}) {
  const jar = createJar();
  let pendingPhone;

  async function sendSmsCode(phone) {
    if (!isPlausiblePhone(phone)) return { ok: false, reason: 'invalid-phone', message: '手机号格式不对' };
    const mobilephoneNum = normalizePhone(phone);
    const { timestamp, randomString, md5Str } = captchaSignature(mobilephoneNum);

    const res = await webPost(
      jar,
      '/sso/sendRegisterMessageCode.action',
      encodeBody({
        mobilephoneNum,
        captcha: md5Str,
        t: timestamp,
        sn: randomString,
        createBy: 'scnet',
        siteCode: 'sacp',
        service: serviceUrl(),
        originalUrl: webLoginUrl(),
        sensorsAnonId: '',
      }),
      { signal },
    );

    const code = res.json ? String(res.json.code) : '';
    if (res.json && SMS_OK_CODES.has(code)) {
      if (code === '1004') pendingPhone = mobilephoneNum;
      return { ok: true, registered: code === '1004', code };
    }
    return {
      ok: false,
      reason: mapSmsError(code, res.json?.msg),
      code,
      message: res.json?.msg || `HTTP ${res.status}`,
    };
  }

  async function submit({ smsCode } = {}) {
    if (!pendingPhone || !smsCode) {
      return { ok: false, reason: 'invalid-params', message: '请先获取并填写短信验证码' };
    }
    const fields = {
      service: serviceUrl(),
      originalUrl: webLoginUrl(),
      sensorsAnonId: '',
      captcha: '',
      mobilephoneNum: pendingPhone,
      messageCode: smsCode,
      mode: '2',
    };
    const res = await webPost(jar, '/sso/auth/login.action', encodeBody(fields), { signal, timeoutMs: 25_000 });

    if (!res.json) {
      return { ok: false, reason: 'invalid-response', message: `HTTP ${res.status}` };
    }
    if (String(res.json.code) !== '0') {
      return {
        ok: false,
        reason: mapLoginError(String(res.json.code), res.json.msg),
        code: res.json.code,
        message: res.json.msg || '登录失败',
      };
    }

    // data 是带 ticket 的跳转地址：GET 它，让平台把 Token/jsessionid 下发到本 jar。
    const target = typeof res.json.data === 'string' && res.json.data ? res.json.data : '';
    if (target) {
      const follow = await followTicket(target);
      if (!follow.ok) return follow;
    }
    const cookies = readCookies();
    if (!cookies?.Token) {
      return {
        ok: false,
        reason: 'no-session-cookie',
        message: '平台返回成功，但没有下发会话 Cookie（可能是风控拦截）。',
      };
    }
    return { ok: true, cookies };
  }

  /** 跟随 ticket 跳转，收集平台下发的会话 Cookie。 */
  async function followTicket(target) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('timeout')), 20_000);
    try {
      const url = new URL(target, PLATFORM_BASE_URL);
      if (url.origin !== PLATFORM_BASE_URL) {
        return { ok: false, reason: 'invalid-response', message: 'SCNet 返回了无效的登录跳转地址。' };
      }
      const res = await fetch(url, {
        headers: { 'user-agent': UA, ...(jar.header() ? { cookie: jar.header() } : {}) },
        redirect: 'manual',
        signal: controller.signal,
      });
      jar.absorb(res);
      const location = res.headers.get('location');
      if (location && res.status >= 300 && res.status < 400) {
        const next = new URL(location, url);
        if (next.origin === PLATFORM_BASE_URL) {
          const res2 = await fetch(next, {
            headers: { 'user-agent': UA, ...(jar.header() ? { cookie: jar.header() } : {}) },
            redirect: 'manual',
            signal: controller.signal,
          });
          jar.absorb(res2);
        }
      }
      return { ok: true };
    } catch (error) {
      return { ok: false, reason: 'network', message: error instanceof Error ? error.message : String(error) };
    } finally {
      clearTimeout(timer);
    }
  }

  function readCookies() {
    const jsessionid = jar.get('jsessionid');
    const Token = jar.get('Token');
    if (!jsessionid && !Token) return undefined;
    return { ...(jsessionid ? { jsessionid } : {}), ...(Token ? { Token } : {}) };
  }

  return {
    sendSmsCode,
    submit,
  };
}

/** 发码错误码 → 插件判定（文案取自平台登录页字典）。 */
export function mapSmsError(code, message) {
  const text = String(message || '');
  switch (code) {
    case '1005':
      return 'too-frequent';
    case '1009':
      return 'captcha-invalid';
    case '3002':
      return 'captcha-invalid';
    case '1010':
      return 'virtual-number';
    case '429':
      return 'too-many-attempts';
    default:
      if (/频繁|too frequent|too often/i.test(text)) return 'too-frequent';
      if (/虚拟|virtual/i.test(text)) return 'virtual-number';
      if (/验证码|captcha/i.test(text)) return 'captcha-invalid';
      return 'rejected';
  }
}

/**
 * 登录错误码 → 插件判定（平台码表见网页 `Login-*.js` 的 `Ce` 表）。
 *
 * 平台对「短信验证码提交」的 `mode=2` 分支实测只会回 1009 / 1005 / 1004 / 3002；
 * 但**密码**分支（`mode=0`）会回 `401 Username or password is incorrect`。
 * v1.1.1 及更早版本的表里没有 `401`，于是它落到 `default` 被归成 `rejected`，
 * 提示文案直接回退成平台那串英文原文 —— 用户在设置页看到
 * 「Username or password is incorrect」却明明是在用短信登录，正是这个缺口。
 *
 * 因此这里补上 `401`/`1008` 分支，并给 `default` 加英文兜底识别：
 * 不管平台以后新增什么码，都不该把英文原文直接甩给用户。
 */
export function mapLoginError(code, message) {
  const text = String(message || '');
  switch (code) {
    case '401':
      // 平台密码分支的「账号或密码错」。短信登录收到它说明提交没被当成 mode=2，
      // 归到 auth-failed，由上层给出可操作的中文提示。
      return 'auth-failed';
    case '1004':
      // 对登录来说 1004 不是错误；真出现时按「账号问题」提示，不要误导成失败。
      return 'auth-failed';
    case '1005':
      return 'auth-failed';
    case '1008':
      return 'user-not-exist';
    case '1009':
    case '3002':
      return 'captcha-invalid';
    case '1006':
      return 'invalid-params';
    case '1001':
      return 'server-busy';
    case '429':
      return 'too-many-attempts';
    default:
      if (/too many|频繁|次数/i.test(text)) return 'too-many-attempts';
      if (/username or password/i.test(text)) return 'auth-failed';
      if (/user (not exist|does not exist)|not registered/i.test(text)) return 'user-not-exist';
      if (/expired|过期/i.test(text)) return 'captcha-invalid';
      if (/验证码|captcha/i.test(text)) return 'captcha-invalid';
      return 'rejected';
  }
}

/**
 * 把平台英文原文翻成中文，保证设置页永远不出现英文报错。
 *
 * 平台很多接口的 `msg` 是英文（`Username or password is incorrect`、
 * `Invalid parameters`…），而插件此前只对**已知码**给中文、
 * 未知码直接把原文抛给用户。这里做最后一道兜底。
 *
 * @param {string} message 平台原始 msg
 * @returns {string} 中文提示；无匹配时给出通用文案
 */
export function translatePlatformMessage(message) {
  const text = String(message || '').trim();
  if (!text) return '';
  // 已经是中文就不用再翻。
  if (/[\u4e00-\u9fa5]/.test(text)) return text;
  if (/username or password/i.test(text)) return '平台把这次提交当成了「账号密码登录」，请重新获取短信验证码再试';
  if (/invalid verification code|code has expired/i.test(text)) return '短信验证码不正确或已失效，请重新获取';
  if (/invalid parameters/i.test(text)) return '提交参数不完整，请检查手机号与验证码';
  if (/too often|too frequent|in 60 seconds/i.test(text)) return '发送太频繁，请稍后再试';
  if (/virtual/i.test(text)) return '不支持虚拟号段';
  if (/not exist|not registered/i.test(text)) return '该手机号尚未注册 SCNet 账号';
  if (/too many/i.test(text)) return '尝试次数过多，请稍后再试';
  if (/signature failed/i.test(text)) return '图形验证码签名校验失败，请刷新验证码';
  return '平台拒绝了这次登录请求，请稍后重试';
}
