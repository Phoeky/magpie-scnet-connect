// 只读导入 SCNet 客户端的模型服务 Key、模型目录和账号标签。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** SCNet 客户端默认用户目录（Windows: %APPDATA%\scnet-client）。 */
export function defaultClientDataDir() {
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
    return path.join(appData, 'scnet-client');
  }
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'scnet-client');
  }
  return path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'scnet-client');
}

/** 客户端 agent 数据目录（`~/.sclaw/agent`）。 */
export function defaultAgentDataDir() {
  return path.join(os.homedir(), '.sclaw', 'agent');
}

/** model-service API Key 默认目录。 */
export function defaultCredentialDir() {
  return path.join(defaultAgentDataDir(), 'scnet-credentials');
}

/** 客户端模型目录（`~/.sclaw/agent/models.json`）默认路径。 */
export function defaultModelsPath() {
  return path.join(defaultAgentDataDir(), 'models.json');
}

/**
 * 从一份 scnet-credentials JSON 中取出 API Key。
 * 兼容 `{ scnet: { key } }`（客户端实际格式）与 `{ key }`（手工放置）两种形状。
 */
function keyFromCredentialFile(parsed) {
  if (!parsed || typeof parsed !== 'object') return undefined;
  const direct = parsed.scnet;
  if (direct && typeof direct === 'object' && direct.type === 'api_key' && typeof direct.key === 'string') {
    const key = direct.key.trim();
    return key.length > 0 ? key : undefined;
  }
  if (typeof parsed.key === 'string' && parsed.key.trim().length > 0) return parsed.key.trim();
  for (const value of Object.values(parsed)) {
    if (value && typeof value === 'object' && typeof value.key === 'string' && value.key.trim().startsWith('sk-')) {
      return value.key.trim();
    }
  }
  return undefined;
}

/** 读取最近更新的客户端模型服务 Key。 */
export function resolveApiKey() {
  const credentialDir = defaultCredentialDir();
  let entries;
  try {
    entries = fs.readdirSync(credentialDir, { withFileTypes: true });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(
      `找不到 SCNet 模型服务凭据目录（${credentialDir}）：${reason}。` +
        '请先打开 SCNet 客户端并登录，正常发起一次模型对话（客户端会自动创建 model-service API Key），' +
        '也可以在 Magpie 手动填写 API Key。',
    );
  }

  const candidates = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    const file = path.join(credentialDir, entry.name);
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      const key = keyFromCredentialFile(parsed);
      if (!key) continue;
      const stat = fs.statSync(file);
      candidates.push({ key, file, modifiedAt: stat.mtimeMs });
    } catch {
      // 单份文件损坏不影响其它候选。
    }
  }

  if (candidates.length === 0) {
    throw new Error(
      `SCNet 模型服务凭据不可用（${credentialDir} 里没有可用的 API Key）。` +
        '请打开 SCNet 客户端并登录后正常发起一次模型对话，让客户端自动创建 model-service key；' +
        '也可以在 Magpie 手动填写 API Key。',
    );
  }

  candidates.sort((a, b) => b.modifiedAt - a.modifiedAt);
  return { key: candidates[0].key };
}

/**
 * 把一个客户端目录条目规整成插件内部使用的模型元数据。
 * 只保留白名单字段：客户端目录里的字段远多于插件需要的，且未来可能新增。
 *
 * @param {any} found
 */
function normalizeModelEntry(found) {
  if (!found || typeof found !== 'object' || typeof found.id !== 'string') return undefined;
  const id = found.id.trim();
  if (!id) return undefined;
  const input = Array.isArray(found.input)
    ? [...new Set(found.input.filter((v) => v === 'text' || v === 'image'))]
    : undefined;
  return {
    id,
    name: typeof found.name === 'string' && found.name.trim() ? found.name.trim() : undefined,
    input: input && input.length > 0 ? input : undefined,
    contextWindow: typeof found.contextWindow === 'number' ? found.contextWindow : undefined,
    maxTokens: typeof found.maxTokens === 'number' ? found.maxTokens : undefined,
    // `toolCalling` / `thinkingMode` 以前读了不用（描述符里没有对应字段），
    // 现在它们参与两件事：设置页标注「不支持工具」，以及判断是否真的能展示思考等级。
    toolCalling: typeof found.toolCalling === 'boolean' ? found.toolCalling : undefined,
    thinkingMode: typeof found.thinkingMode === 'string' ? found.thinkingMode : undefined,
    reasoning: typeof found.reasoning === 'boolean' ? found.reasoning : undefined,
    priceLabel: typeof found.priceLabel === 'string' ? found.priceLabel : undefined,
  };
}

/**
 * 读取客户端的完整模型目录（`~/.sclaw/agent/models.json` → `providers.scnet`）。
 *
 * 这份目录是客户端从平台模型列表生成并落盘的，**包含 `priceLabel`**
 * （`free` / `none` / `special`），而网关的 `GET /models` 只返回 id，不含价格。
 * 除内置的 SCNet-Max 免费标记外，其他模型的价格标签以客户端目录为准。
 *
 */
export function readClientCatalog() {
  const modelsPath = defaultModelsPath();
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(modelsPath, 'utf8'));
  } catch {
    return undefined;
  }
  const provider = parsed?.providers?.scnet;
  const rawModels = provider?.models;
  if (!Array.isArray(rawModels)) return undefined;
  const models = [];
  const seen = new Set();
  for (const raw of rawModels) {
    const model = normalizeModelEntry(raw);
    if (!model || seen.has(model.id.toLowerCase())) continue;
    seen.add(model.id.toLowerCase());
    models.push(model);
  }
  if (models.length === 0) return undefined;
  return { models };
}

/** 把手机号抹成 138****1234（客户端本身也可能已脱敏）。 */
function maskPhone(value) {
  if (typeof value !== 'string') return undefined;
  const digits = value.replace(/\s+/g, '');
  if (/^\d{11}$/.test(digits)) return `${digits.slice(0, 3)}****${digits.slice(-4)}`;
  return digits || undefined;
}

/**
 * 读取 SCNet 客户端里的账号信息（只读，不含任何密钥）。
 *
 * 数据来自 `%APPDATA%\scnet-client\config.json` 的 `userInfo`：客户端登录后由平台
 * 下发，含用户名、用户 ID、脱敏手机号、机构等。插件只用它做「设置页显示当前账号」，
 * 不参与任何请求鉴权（模型请求用的是 model-service key）。
 *
 * @param {string} [clientDataDir]
 */
export function readClientAccount(clientDataDir = defaultClientDataDir()) {
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(path.join(clientDataDir, 'config.json'), 'utf8'));
  } catch {
    return undefined;
  }
  const user = raw?.userInfo;
  const listed = Array.isArray(raw?.userList) ? raw.userList[0] : undefined;
  const userName =
    (typeof user?.userName === 'string' && user.userName.trim()) ||
    (typeof listed?.userName === 'string' && listed.userName.trim()) ||
    undefined;
  const userId =
    (user?.id !== undefined && user?.id !== null && String(user.id)) ||
    (listed?.userId !== undefined && listed?.userId !== null && String(listed.userId)) ||
    undefined;
  if (!userName && !userId) return undefined;
  return { mobile: maskPhone(user?.mobilephoneNum) };
}
