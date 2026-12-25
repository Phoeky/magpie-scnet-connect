import assert from 'node:assert/strict';
import test from 'node:test';
import plugin from '../lib/magpie.js';
import { mergeAccountModels, pickAllModels } from '../lib/scnet-catalog.js';
import { DEFAULT_BASE_URL, DEFAULT_MODEL_ID } from '../lib/scnet-models.js';

const ACCOUNT = {
  type: 'oauth', access: 'sk-fake', cookies: { Token: 'fake-cookie' },
};
const chatURL = `${DEFAULT_BASE_URL}/chat/completions`;
const chatRequest = { method: 'POST', body: JSON.stringify({ model: DEFAULT_MODEL_ID }) };
const json = (data) => Response.json({ code: '0', data });

function stubFetch(t, fn) {
  t.mock.method(globalThis, 'fetch', (input, init) => fn(new URL(String(input)), init));
}

function volume(balance) {
  return json({
    totalBalance: balance,
    totalPurchaseCount: 100,
    totalUsed: 100 - balance,
    records: [{
      status: 'enable', resourceId: DEFAULT_MODEL_ID, balance, purchaseCount: 100,
      expireTime: '2099-05-01 00:00:00',
    }],
  });
}

test('shows all catalog models and pins SCNet-Max with a free label', () => {
  const models = pickAllModels({ models: [
    { id: 'paid-model', priceLabel: 'none' },
    { id: DEFAULT_MODEL_ID, priceLabel: 'none' },
    { id: 'free-model', priceLabel: 'free' },
  ] });
  assert.deepEqual(models.map(({ id }) => id), [DEFAULT_MODEL_ID, 'paid-model', 'free-model']);
  assert.equal(models[0].priceLabel, 'free');
});

test('uses the account live model list and merges known metadata', () => {
  const models = mergeAccountModels({ models: [
    { id: 'paid-model', name: 'Paid Model', priceLabel: 'none', input: ['text', 'image'] },
    { id: DEFAULT_MODEL_ID, name: 'SCNet-Max', priceLabel: 'none', input: ['text'] },
    { id: 'local-only' },
  ] }, ['paid-model', 'account-only', 'scnet-max', 'PAID-MODEL']);
  assert.deepEqual(models.map(({ id }) => id), [DEFAULT_MODEL_ID, 'paid-model', 'account-only']);
  assert.equal(models[0].priceLabel, 'free');
  assert.deepEqual(models[1].input, ['text', 'image']);
  assert.equal(models[2].id, 'account-only');
  assert.equal(models[2].priceLabel, undefined);
});

test('registers the model and sends compatible chat requests without credentials from the caller', async (t) => {
  let chatCalls = 0;
  stubFetch(t, (url, init) => {
    if (url.pathname.endsWith('/models')) return Response.json({ data: [{ id: DEFAULT_MODEL_ID }, { id: 'paid-only' }] });
    assert.equal(url.href, chatURL);
    assert.equal(init.headers.get('authorization'), 'Bearer sk-test');
    assert.equal(init.headers.get('cookie'), null);
    assert.equal(init.headers.get('x-api-key'), null);
    assert.equal(init.redirect, 'error');
    assert.deepEqual(JSON.parse(init.body), { model: DEFAULT_MODEL_ID, max_tokens: 12, reasoning_effort: 'none', stream: true });
    chatCalls += 1;
    return new Response('data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } });
  });
  const hooks = await plugin.server();
  const config = {};
  await hooks.config(config);
  const provider = config.provider.scnet;
  assert.equal(provider.models[DEFAULT_MODEL_ID].limit.context, 1_048_576);
  assert.deepEqual(provider.models[DEFAULT_MODEL_ID].modalities.input, ['text', 'image']);
  const auth = { type: 'api', key: 'sk-test' };
  const models = await hooks.provider.models(provider, { auth });
  assert.ok(Object.hasOwn(models, 'paid-only'));
  assert.equal(Object.keys(models)[0], DEFAULT_MODEL_ID);
  assert.equal(models[DEFAULT_MODEL_ID].free, true);
  assert.equal(models[DEFAULT_MODEL_ID].name, 'SCNet-Max · 免费');
  assert.equal(models['paid-only'].free, false);
  assert.equal(models[DEFAULT_MODEL_ID].capabilities.input.image, true);
  assert.equal(models[DEFAULT_MODEL_ID].capabilities.reasoning, true);
  assert.equal(models[DEFAULT_MODEL_ID].api.npm, '@ai-sdk/openai-compatible');
  const loader = await hooks.auth.loader(async () => auth);
  assert.equal((await loader.fetch('https://example.invalid/chat/completions', chatRequest)).status, 400);
  const response = await loader.fetch(chatURL, {
    method: 'POST',
    headers: { cookie: 'caller=secret', 'x-api-key': 'caller-key', 'x-magpie-effort': 'off' },
    body: JSON.stringify({ model: DEFAULT_MODEL_ID, max_completion_tokens: 12, stream: true }),
  });
  assert.equal(await response.text(), 'data: [DONE]\n\n');
  assert.equal(chatCalls, 1);
});

test('SMS callback stores an account and can exchange its session again at renewal', async (t) => {
  let ticketTarget = '/ac/api/auth/loginSsoRedirect.action?ticket=fake';
  let smsStatus = '1004';
  stubFetch(t, (url) => {
    assert.equal(url.origin, 'https://www.scnet.cn');
    switch (url.pathname) {
      case '/sso/sendRegisterMessageCode.action': return Response.json({ code: smsStatus });
      case '/sso/auth/login.action': return json(ticketTarget);
      case '/ac/api/auth/loginSsoRedirect.action': return new Response(null, { headers: { 'set-cookie': 'Token=fake-token; Path=/' } });
      case '/acx/user/users/current-user-info': return json({ id: 7, mobilephoneNum: '13800001234' });
      case '/acx/llm/api-key/createActivityApiKey': return json({ apiKey: 'sk-fake-key' });
      default: assert.fail(`Unexpected request ${url.pathname}`);
    }
  });
  const { auth } = await plugin.server();
  const [sms] = auth.methods;
  const session = await sms.authorize({ phone: '13800001234' });
  assert.equal(session.method, 'code');
  const result = await session.callback('123456');
  assert.equal(result.type, 'success');
  assert.equal(result.uid, '7');
  assert.equal(result.accountId, '138****1234');
  assert.equal(result.cookies.Token, 'fake-token');
  assert.equal((await auth.refresh(result)).access, 'sk-fake-key');
  ticketTarget = 'https://example.invalid/ticket';
  assert.equal((await session.callback('123456')).type, 'failed');
  smsStatus = '3002';
  assert.match((await sms.authorize({ phone: '13800001234' })).error, /图形验证/);
});

test('SMS accounts forward chat directly and map upstream quota errors to 429', async (t) => {
  let status = 402;
  const calls = [];
  stubFetch(t, (url) => {
    calls.push(url.href);
    return status === 200 ? Response.json({ choices: [] }) : Response.json({ error: { message: 'Insufficient balance' } }, { status });
  });
  const { auth } = await plugin.server();
  const loader = await auth.loader(async () => ACCOUNT);
  const response = await loader.fetch(chatURL, chatRequest);
  assert.equal(response.status, 429);
  assert.equal((await response.json()).error.code, 'SCNET_FREE_CREDIT_EMPTY');
  status = 200;
  assert.equal((await loader.fetch(chatURL, chatRequest)).status, 200);
  assert.deepEqual(calls, [chatURL, chatURL]);
});

test('usage reports the balance and check-in claims the daily reward once', async (t) => {
  let claimed = false;
  stubFetch(t, (url) => {
    switch (url.pathname) {
      case '/acx/user/customer/group/curuser-group-list': return json([{ accountId: 'account' }]);
      case '/acx/charge/account/llmapi/resource/list/statistics': return volume(claimed ? 100 : 0);
      case '/acx/operation/market/activity/published/list': return json({
        records: [{
          marketActivityId: 'daily', activityName: '客户端每日领取Token活动', status: 'enable',
          activityGoals: '每日免费领 Tokens', contentLinkExtra: '每日领取', hasResource: true, eligible: true,
        }],
        pages: 1,
      });
      case '/acx/market/coupon/redeem-status': return json({ status: claimed ? 20 : 0 });
      case '/acx/market/coupon/claim-and-redeem': claimed = true; return json({});
      default: assert.fail(`Unexpected request ${url.pathname}`);
    }
  });
  const { auth } = await plugin.server();
  const getAuth = async () => ACCOUNT;
  assert.equal((await auth.usage(getAuth)).windows[0].balance, 0);
  assert.equal((await auth.checkin(getAuth)).outcome, 'claimed');
  assert.equal((await auth.checkin(getAuth)).outcome, 'done');
  assert.equal((await auth.usage(getAuth)).windows[0].balance, 100);
});


test('usage still accepts legacy list-shaped statistics', async (t) => {
  stubFetch(t, (url) => {
    switch (url.pathname) {
      case '/acx/user/customer/group/curuser-group-list': return json([{ accountId: 'account' }]);
      case '/acx/charge/account/llmapi/resource/list/statistics': return json({
        totalBalance: 50,
        totalPurchaseCount: 100,
        totalUsed: 50,
        list: [{
          status: 'enable', resourceId: DEFAULT_MODEL_ID, balance: 50, purchaseCount: 100,
          expireTime: '2099-05-01 00:00:00',
        }],
      });
      default: assert.fail(`Unexpected request ${url.pathname}`);
    }
  });
  const { auth } = await plugin.server();
  assert.equal((await auth.usage(async () => ACCOUNT)).windows[0].balance, 50);
});
