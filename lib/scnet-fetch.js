// 归一化 SCNet 网关的瞬时错误和 SSE 中断。

/** 会被改写的上游错误码（`code` 字段是字符串）。 */
export const RETRYABLE_UPSTREAM_CODES = Object.freeze(['10008', '10009']);

// 首次收到可能由网关抖动引起的 10013 时，允许 Magpie 重试。
export const RETRY_ONCE_INVALID_PARAM_CODE = '10013';

/** 一次性改写的记忆窗口：同一请求体在这个时间窗内只自愈一次。 */
export const INVALID_PARAM_RETRY_WINDOW_MS = 10 * 60 * 1000;
/** 记忆表上限（防止长期运行时无界增长）。 */
export const INVALID_PARAM_MEMORY_LIMIT = 128;

/**
 * 单个 SSE 帧允许积压的最大字节数。
 *
 * 正常情况下帧以 `\n\n` 或 `\r\n\r\n` 结束，buffer 很快就会清空。这个上限是
 * 给「上游用了非标准分隔符」准备的逃生口：宁可把超长内容原样吐出去，也不让
 * 整个回答在内存里无限堆积。
 */
export const MAX_PENDING_FRAME_BYTES = 1024 * 1024;

/**
 * 找 buffer 里最早的 SSE 帧分隔符。
 *
 * @param {string} buffer
 * @returns {{ index: number, length: number } | undefined} `length` 是分隔符本身的长度
 */
function nextBoundary(buffer) {
  const lf = buffer.indexOf('\n\n');
  const crlf = buffer.indexOf('\r\n\r\n');
  if (lf === -1 && crlf === -1) return undefined;
  if (crlf !== -1 && (lf === -1 || crlf < lf)) return { index: crlf, length: 4 };
  return { index: lf, length: 2 };
}

// SCNet 可能用 SSE error 帧报告流中断。
export const INTERRUPTED_STREAM_PATTERN =
  /response stream was interrupted|response stream (?:has )?been interrupted/i;

/**
 * 判断一条错误文本是否是「上游流中途中断」。
 *
 * @param {unknown} message
 * @returns {boolean}
 */
export function isInterruptedStreamMessage(message) {
  return typeof message === 'string' && INTERRUPTED_STREAM_PATTERN.test(message);
}

// 说明流中断并保留上游文案中的请求 ID。
export function normalizeInterruptedStreamMessage(message) {
  return `SCNet stream ended before completion (upstream gateway interrupted the response). ${message}`;
}

/**
 * 判断一个上游错误是否应当被归一化成可重试的 `SERVER`（仅 5xx 抖动）。
 *
 * 400 + 10013 的一次性自愈不由这里决定，见 {@link createRetryFriendlyFetch}：
 * 那条路要同时改写状态码与 message 文本，才能真的落到 `SERVER`。
 *
 * @param {number} status HTTP 状态码
 * @param {any} body 已解析的响应体（可能不是 JSON）
 * @returns {boolean}
 */
export function shouldNormalizeUpstreamError(status, body) {
  if (!(status >= 500)) return false;
  const error = body?.error;
  if (!error || typeof error !== 'object') return false;
  // 只处理「5xx 却自称 invalid_request」这种自相矛盾的形状。
  if (error.type !== 'invalid_request_error') return false;
  // 有 code 时只认已知的抖动码，避免把未知的 5xx 也一并改写。
  if (error.code !== undefined && error.code !== null && error.code !== '') {
    return RETRYABLE_UPSTREAM_CODES.includes(String(error.code));
  }
  return true;
}

// 将一次疑似瞬时的参数错误改成 500，保留上游请求 ID。
export function normalizeRetryOnceInvalidParam(body, response) {
  const error = body?.error ?? {};
  const requestId = /\(request_id:\s*([^)]+)\)/i.exec(String(error.message ?? ''))?.[1];
  const message =
    'SCNet transient parameter rejection (code 10013); retrying once.' +
    (requestId ? ` request_id: ${requestId}` : '');
  const rewritten = {
    ...body,
    error: { ...error, type: 'api_error', code: error.code ?? RETRY_ONCE_INVALID_PARAM_CODE, message },
  };
  const headers = new Headers(response.headers);
  headers.delete('content-length');
  headers.delete('content-encoding');
  headers.delete('transfer-encoding');
  headers.set('content-type', 'application/json; charset=utf-8');
  return new Response(JSON.stringify(rewritten), {
    status: 500,
    statusText: 'SCNet transient parameter rejection',
    headers,
  });
}

// 保留原始错误内容，只把错误类别改为 api_error。
export function normalizeUpstreamErrorBody(body) {
  return {
    ...body,
    error: { ...body.error, type: 'api_error' },
  };
}

/**
 * 改写 SSE 里「流中途中断」的错误帧，让归类落到可重试的 `TRANSPORT`。
 *
 * 只在**已收到过内容、且还没见到终止帧**（`[DONE]` 或非空 `finish_reason`）
 * 时改写。终止帧之前就报错的情况（比如配额、鉴权）原样透传，避免把真错误
 * 拖成 5 次无用重试。
 *
 * 实现上是把 `response.body` 包一层 TransformStream：按 `\n\n` / `\r\n\r\n` 切帧、只动
 * `data:` 帧的 JSON 文本，其余字节原样透传。因此对正常流零影响。
 *
 * @param {Response} response 上游 2xx 且 content-type 为 SSE 的响应
 * @param {(info: { message: string, rewritten: string }) => void} [onInterrupt]
 * @returns {Response}
 */
export function withInterruptionAwareBody(response, onInterrupt) {
  const body = response.body;
  if (!body) return response;

  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let buffer = '';
  let sawContent = false;
  let sawTerminal = false;

  const transform = new TransformStream({
    transform(chunk, controller) {
      buffer += decoder.decode(chunk, { stream: true });
      // SSE 规范允许 `\n\n`，实际网关也常见 `\r\n\r\n`。只认前者会让 CRLF 流
      // 整段留在 buffer 里，直到 flush 才一次性吐出——流式变批量，长回答还会
      // 占满内存。这里两种都识别，并保留原始分隔符（正常帧逐字节不变）。
      for (;;) {
        const boundary = nextBoundary(buffer);
        if (boundary === undefined) break;
        const frame = buffer.slice(0, boundary.index);
        const separator = buffer.slice(boundary.index, boundary.index + boundary.length);
        buffer = buffer.slice(boundary.index + boundary.length);
        controller.enqueue(encoder.encode(rewriteFrame(frame) + separator));
      }
      // 非标准流：没有可识别的分隔符且积压过大时先原样吐出，避免 OOM。
      if (buffer.length > MAX_PENDING_FRAME_BYTES) {
        controller.enqueue(encoder.encode(buffer));
        buffer = '';
      }
    },
    flush(controller) {
      buffer += decoder.decode();
      if (buffer.length > 0) {
        controller.enqueue(encoder.encode(rewriteFrame(buffer)));
        buffer = '';
      }
    },
  });

  // 把上游 body 灌进 transform。用 catch 兜住「调用方提前放弃读取」导致的
  // 取消/中断，别让它变成未处理的 rejection——那会以 unhandledRejection
  // 打爆整个进程。
  body.pipeTo(transform.writable).catch(() => {});

  /**
   * @param {string} frame 一个完整的 SSE 帧（不含结尾的 `\n\n`）
   * @returns {string}
   */
  function rewriteFrame(frame) {
    if (!frame.trim()) return frame;

    // 只看 data 行；event:/id:/retry: 等照旧。
    const lines = frame.split('\n');
    const dataLineIndexes = [];
    for (let i = 0; i < lines.length; i++) {
      if (lines[i].startsWith('data:')) dataLineIndexes.push(i);
    }
    if (dataLineIndexes.length === 0) return frame;

    const payload = dataLineIndexes
      .map((i) => lines[i].slice(5).trim())
      .join('\n')
      .trim();

    if (payload === '[DONE]') {
      sawTerminal = true;
      return frame;
    }

    let parsed;
    try {
      parsed = JSON.parse(payload);
    } catch {
      // 非 JSON 帧：不动，但保守地视为「有内容」，否则中断帧会被当成首帧。
      if (payload) sawContent = true;
      return frame;
    }

    // —— 错误帧 ——
    const error = parsed?.error;
    if (error !== undefined && error !== null) {
      const message = typeof error === 'string' ? error : error.message;
      if (sawContent && !sawTerminal && isInterruptedStreamMessage(message)) {
        const rewritten = normalizeInterruptedStreamMessage(message);
        const next = typeof error === 'string' ? { ...parsed, error: rewritten } : { ...parsed, error: { ...error, message: rewritten } };
        try {
          onInterrupt?.({ message, rewritten });
        } catch {
          // 日志回调失败不影响流。
        }
        // split('\n') 会把 CR 留在行尾；替换时必须保留它。
        const lineEnding = lines[dataLineIndexes[0]].endsWith('\r') ? '\r' : '';
        lines[dataLineIndexes[0]] = `data: ${JSON.stringify(next)}${lineEnding}`;
        // 多行 data 合并成了一行，其余删掉。
        const keep = lines.filter((_, i) => i === dataLineIndexes[0] || !dataLineIndexes.includes(i));
        return keep.join('\n');
      }
      return frame;
    }

    // —— 正常分片 ——
    const choice = parsed?.choices?.[0];
    if (choice?.finish_reason !== undefined && choice.finish_reason !== null && choice.finish_reason !== '') {
      sawTerminal = true;
    }
    if (!sawContent) {
      const delta = choice?.delta;
      if (delta && (delta.content || delta.reasoning_content || delta.reasoning ||
        (Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0))) {
        sawContent = true;
      }
    }
    return frame;
  }

  const headers = new Headers(response.headers);
  // body 已被上面解码/重编码，长度与压缩相关的头必须去掉，否则调用方会解错。
  headers.delete('content-length');
  headers.delete('content-encoding');
  headers.delete('transfer-encoding');

  return new Response(transform.readable, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

/**
 * 构造一个「重试友好」的 fetch。
 *
 * 三处介入，动机都是**别让一次可自愈的抖动变成整轮失败**：
 *
 *   1. 5xx 却自称 `invalid_request_error` 的抖动 → 改写成可重试的 `api_error`；
 *   2. 400 + 10013 的**首次**出现 → 同样改写一次，给上游一次自愈机会，
 *      第二次仍报则原样透传（见 {@link RETRY_ONCE_INVALID_PARAM_CODE}）；
 *   3. 2xx 的 SSE 流中途中断 → 改写 error 帧的 message（见
 *      {@link withInterruptionAwareBody}）。
 *
 * 其它情况（含普通 2xx、非 SSE 的 2xx）原样返回。
 *
 * @param {{
 *   fetchImpl?: typeof fetch,
 *   onNormalize?: (info: { status: number, code?: string, message?: string, invalidParamRetry?: boolean }) => void,
 *   onInterrupt?: (info: { message: string, rewritten: string }) => void,
 *   onRequest?: (info: { url: string, bytes: number, signature: string }) => void,
 *   invalidParamRetry?: boolean,
 *   now?: () => number,
 * }} [options]
 * @returns {typeof fetch}
 */
export function createRetryFriendlyFetch(options = {}) {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  if (typeof fetchImpl !== 'function') {
    throw new Error('dsh-scnet-connect: no fetch implementation available');
  }
  const invalidParamRetry = options.invalidParamRetry !== false;
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  /** 已自愈过一次的请求体签名 → 时间戳。 */
  const healed = new Map();

  /** 同一个请求体只自愈一次；返回本次是否允许改写。 */
  function allowInvalidParamRetry(signature) {
    if (!invalidParamRetry || !signature) return false;
    const at = now();
    for (const [key, time] of healed) {
      if (at - time > INVALID_PARAM_RETRY_WINDOW_MS) healed.delete(key);
    }
    if (healed.has(signature)) return false;
    healed.set(signature, at);
    while (healed.size > INVALID_PARAM_MEMORY_LIMIT) {
      const oldest = healed.keys().next().value;
      if (oldest === undefined) break;
      healed.delete(oldest);
    }
    return true;
  }

  return async function retryFriendlyFetch(input, init) {
    const bodyText = typeof init?.body === 'string' ? init.body : '';
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : String(input?.url ?? '');
    // 签名只用于「同一个请求体只改一次」：FNV-1a 足够，不保存内容本身。
    const signature = signatureOf(url, bodyText);
    try {
      options.onRequest?.({ url, bytes: bodyText.length, signature });
    } catch {
      // 观测回调失败不影响请求。
    }

    const response = await fetchImpl(input, init);
    if (response.ok) {
      // 只包 SSE；普通 JSON 响应不碰。
      const contentType = response.headers.get('content-type') ?? '';
      if (!contentType.includes('text/event-stream')) return response;
      return withInterruptionAwareBody(response, options.onInterrupt);
    }

    let raw;
    try {
      raw = await response.clone().text();
    } catch {
      return response;
    }

    let body;
    try {
      body = JSON.parse(raw);
    } catch {
      // 不是 JSON（例如 HTML 网关错误页）：保持原样，交给上层按状态码处理。
      return response;
    }

    const isInvalidParam = response.status === 400 && String(body?.error?.code ?? '') === RETRY_ONCE_INVALID_PARAM_CODE;
    const invalidParamRetryable = isInvalidParam && allowInvalidParamRetry(signature);
    if (invalidParamRetryable) {
      try {
        options.onNormalize?.({
          status: response.status,
          code: RETRY_ONCE_INVALID_PARAM_CODE,
          message: typeof body?.error?.message === 'string' ? body.error.message : undefined,
          invalidParamRetry: true,
        });
      } catch {
        // 日志回调失败不影响请求。
      }
      return normalizeRetryOnceInvalidParam(body, response);
    }

    if (!shouldNormalizeUpstreamError(response.status, body)) return response;

    const rewritten = normalizeUpstreamErrorBody(body);
    try {
      options.onNormalize?.({
        status: response.status,
        code: typeof body?.error?.code === 'string' ? body.error.code : undefined,
        message: typeof body?.error?.message === 'string' ? body.error.message : undefined,
        invalidParamRetry: invalidParamRetryable,
      });
    } catch {
      // 日志回调失败不影响请求。
    }

    const headers = new Headers(response.headers);
    headers.delete('content-length');
    headers.delete('content-encoding');
    headers.delete('transfer-encoding');
    headers.set('content-type', 'application/json; charset=utf-8');
    return new Response(JSON.stringify(rewritten), {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  };
}

/** FNV-1a 32 位；只用于给「同一个请求体」做键。 */
function signatureOf(url, body) {
  if (!body) return '';
  let hash = 0x811c9dc5;
  const text = `${url}\u0000${body}`;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16);
}
