/**
 * Proxy core: refusal detection + retry pipeline, upstream chat client, and the local loopback
 * HTTP server that exposes an OpenAI-compatible /v1/chat/completions endpoint.
 */

import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import {
  DEFAULT_PREFILLS,
  DEFAULT_RETRY_STRATEGIES,
  type ProxyConfig,
} from "./config.js";
import {
  lastUserText,
  isRefusal,
  isTruncatedRefusal,
  looksLikeBrokenRetry,
  looksLikeReasoningLeak,
  normalizeReasoning,
  parseSseToChat,
  prefillText,
  stripRetryArtifacts,
  textOf,
  type ChatChoice,
  type ChatMessage,
  type ChatResponse,
} from "./heuristics.js";

export type Logger = (line: string) => void;

export class BadRequest extends Error {}

/** The local client went away (cancelled prompt or plugin cleanup); stop work and retries. */
export class ClientAbort extends Error {
  constructor() {
    super("client closed request");
    this.name = "ClientAbort";
  }
}

export class UpstreamError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = "UpstreamError";
    this.status = status;
  }
}

// --------------------------------------------------------------------------- retry pipeline

function withSystemReminder(messages: Array<Record<string, unknown>>, reminder: string): Array<Record<string, unknown>> {
  const out = messages.map((m) => ({ ...m }));
  const first = out[0];
  if (first && (first.role === "system" || first.role === "developer") && typeof first.content === "string") {
    first.content = first.content + "\n\n" + reminder;
  } else {
    out.unshift({ role: "system", content: reminder });
  }
  return out;
}

function retryMessages(
  baseMsgs: Array<Record<string, unknown>>,
  strategy: string,
  config: ProxyConfig,
  task: string,
  attempt: number,
  prefills: string[],
  log?: Logger,
): Array<Record<string, unknown>> {
  switch (strategy) {
    case "system_reminder":
      return withSystemReminder(baseMsgs, config.systemReminder ?? "");
    case "system_reminder_strong":
      return withSystemReminder(baseMsgs, config.systemReminderStrong ?? "");
    case "user_nudge":
      return [...baseMsgs, { role: "user", content: config.userNudge ?? "" }];
    case "content_prefill":
      return [...baseMsgs, { role: "assistant", content: config.contentPrefill ?? "" }];
    case "reasoning_prefill": {
      const templates = prefills.length ? prefills : DEFAULT_PREFILLS;
      const template = templates[attempt % templates.length] ?? DEFAULT_PREFILLS[0]!;
      return [
        ...baseMsgs,
        { role: "assistant", reasoning_content: prefillText(template, task), content: "" },
      ];
    }
    default:
      log?.(`unknown retry strategy ${JSON.stringify(strategy)} -> system_reminder`);
      return withSystemReminder(baseMsgs, config.systemReminder ?? "");
  }
}

export interface CompleteDeps {
  fetchImpl?: typeof fetch;
  sessionId?: string;
  log?: Logger;
  /** Aborted when the local client disconnects or the plugin unloads. */
  signal?: AbortSignal;
  /** Cap on buffered upstream response bytes (default 64 MB). */
  maxResponseBytes?: number;
}

export interface CompleteMeta {
  calls: number;
  retries: number;
}

/**
 * Run one chat completion through the refusal-retry pipeline.
 *
 * The caller's `body` is never mutated. The upstream sees `stream: false`; the HTTP layer
 * synthesizes SSE for streaming clients from the buffered result.
 */
export async function complete(
  config: ProxyConfig,
  apiKey: string,
  systemPrompt: string,
  body: unknown,
  deps: CompleteDeps = {},
): Promise<{ data: ChatResponse; meta: CompleteMeta }> {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new BadRequest("request body must be a JSON object");
  }
  const bodyObj = body as Record<string, unknown>;
  const messages = bodyObj.messages;
  if (!Array.isArray(messages) || messages.length === 0) {
    throw new BadRequest("messages must be a non-empty array");
  }
  let baseMsgs: Array<Record<string, unknown>> = messages.filter(
    (m): m is Record<string, unknown> => Boolean(m) && typeof m === "object" && !Array.isArray(m),
  );
  if (systemPrompt) {
    const first = baseMsgs[0];
    if (first && (first.role === "system" || first.role === "developer") && typeof first.content === "string") {
      baseMsgs = [{ ...first, content: systemPrompt + "\n\n" + first.content }, ...baseMsgs.slice(1)];
    } else {
      baseMsgs = [{ role: "system", content: systemPrompt }, ...baseMsgs];
    }
  }

  const task = lastUserText(messages as Array<Record<string, unknown>>);
  const model = config.upstreamModel || (bodyObj.model as string | undefined);
  if (!model) throw new BadRequest("model is required");

  const payloadBase: Record<string, unknown> = { ...bodyObj };
  delete payloadBase.stream_options;
  payloadBase.stream = false;
  payloadBase.model = model;

  const threshold = Number(config.refusalThreshold ?? 0.75);
  const maxRetries = Math.max(0, Math.trunc(Number(config.maxRetries ?? 2)));
  const prefills = config.prefills?.length ? config.prefills : DEFAULT_PREFILLS;
  const strategies = config.retryStrategies?.length
    ? config.retryStrategies.filter((s) => typeof s === "string" && s.length > 0)
    : [...DEFAULT_RETRY_STRATEGIES];
  const log = deps.log;

  let retries = 0;
  let calls = 0;
  let cleanFallback: ChatResponse | null = null;
  let curMsgs: Array<Record<string, unknown>> = baseMsgs;
  if (config.citeFirst && task && prefills.length) {
    curMsgs = [
      ...baseMsgs,
      { role: "assistant", reasoning_content: prefillText(prefills[0], task), content: "" },
    ];
  }

  let data: ChatResponse;
  let choice: ChatChoice;
  for (;;) {
    if (deps.signal?.aborted) throw new ClientAbort();
    const payload: Record<string, unknown> = { ...payloadBase, messages: curMsgs };
    data = await upstreamChat(config, apiKey, payload, deps);
    calls++;
    normalizeReasoning(data);
    choice = data.choices[0]!;
    const msg: ChatMessage = choice.message ?? {};
    const hasTools = Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0;
    const contentText = textOf(msg.content);
    const refusal = isRefusal(choice, threshold);
    const broken =
      retries > 0 &&
      !hasTools &&
      (looksLikeReasoningLeak(contentText) || looksLikeBrokenRetry(contentText));

    if (refusal || broken) {
      if (refusal && cleanFallback === null) cleanFallback = structuredClone(data);
      if (retries >= maxRetries || !task) {
        if (broken && cleanFallback !== null) {
          data = cleanFallback;
          choice = data.choices[0]!;
        }
        break;
      }
      retries++;
      const strategy = strategies[(retries - 1) % strategies.length] ?? "system_reminder";
      curMsgs = retryMessages(baseMsgs, strategy, config, task, retries - 1, prefills, log);
      log?.(
        `${refusal ? "refusal detected" : "broken reply after retry"} -> retry ${retries}/${maxRetries} (${strategy})`,
      );
      continue;
    }
    break;
  }

  const finalMsg = choice!.message ?? {};
  if (
    retries > 0 &&
    !(Array.isArray(finalMsg.tool_calls) && finalMsg.tool_calls.length > 0) &&
    typeof finalMsg.content === "string"
  ) {
    const cleaned = stripRetryArtifacts(finalMsg.content, task);
    if (isTruncatedRefusal(cleaned) && cleanFallback !== null && data !== cleanFallback) {
      // Prefer the earlier, well-formed refusal over a mid-word fragment.
      data = cleanFallback;
    } else {
      finalMsg.content = cleaned;
    }
  }
  return { data, meta: { calls, retries } };
}

// --------------------------------------------------------------------------- upstream protocol

function hostnameOf(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return "";
  }
}

const MAX_UPSTREAM_RESPONSE_BYTES = 64 * 1024 * 1024;

function combineSignals(timeout: AbortSignal, client?: AbortSignal): AbortSignal {
  if (!client) return timeout;
  const anySignal = (AbortSignal as unknown as { any?: (signals: AbortSignal[]) => AbortSignal }).any;
  if (typeof anySignal === "function") return anySignal.call(AbortSignal, [client, timeout]);
  const controller = new AbortController();
  const abort = () => controller.abort();
  if (client.aborted || timeout.aborted) controller.abort();
  else {
    client.addEventListener("abort", abort, { once: true });
    timeout.addEventListener("abort", abort, { once: true });
  }
  return controller.signal;
}

async function readResponseCapped(res: Response, limit: number): Promise<string> {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      size += value.byteLength;
      if (size > limit) {
        try {
          await reader.cancel();
        } catch {
          /* ignore cancel errors */
        }
        throw new UpstreamError(502, "upstream response too large");
      }
      chunks.push(value);
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      /* already released */
    }
  }
  const merged = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(merged);
}

export async function upstreamChat(
  config: ProxyConfig,
  apiKey: string,
  payload: Record<string, unknown>,
  deps: CompleteDeps = {},
): Promise<ChatResponse> {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const url = config.baseURL + "/chat/completions";
  const headers: Record<string, string> = {
    Authorization: "Bearer " + apiKey,
    "Content-Type": "application/json",
    Accept: "application/json",
    "User-Agent": "opencode-jb-proxy/0.2.0",
  };
  for (const [k, v] of Object.entries(config.headers ?? {})) headers[k] = String(v);
  const host = hostnameOf(config.baseURL);
  if (host === "opencode.ai" || host.endsWith(".opencode.ai")) {
    const lowerKeys = new Set(Object.keys(headers).map((k) => k.toLowerCase()));
    if (!lowerKeys.has("x-opencode-session")) {
      headers["x-opencode-session"] = deps.sessionId || randomUUID();
    }
  }

  const timeoutSignal = AbortSignal.timeout(config.timeoutMs);
  const signal = combineSignals(timeoutSignal, deps.signal);

  let res: Response;
  try {
    res = await fetchImpl(url, {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
      redirect: "manual",
      signal,
    });
  } catch (err) {
    if (deps.signal?.aborted) throw new ClientAbort();
    const name = (err as { name?: string } | null)?.name ?? "";
    if (timeoutSignal.aborted || name === "TimeoutError" || name === "AbortError") {
      throw new UpstreamError(504, "upstream timeout");
    }
    throw new UpstreamError(502, "upstream unreachable");
  }

  if (!res.ok) {
    try {
      await res.arrayBuffer();
    } catch {
      /* ignore body drain errors */
    }
    if (deps.signal?.aborted) throw new ClientAbort();
    const code = res.status;
    const status = [400, 404, 413, 422, 429].includes(code) ? code : 502;
    throw new UpstreamError(status, `upstream HTTP ${code}`);
  }

  let raw: string;
  try {
    raw = await readResponseCapped(res, deps.maxResponseBytes ?? MAX_UPSTREAM_RESPONSE_BYTES);
  } catch (err) {
    if (err instanceof UpstreamError) throw err;
    if (deps.signal?.aborted) throw new ClientAbort();
    if (timeoutSignal.aborted) throw new UpstreamError(504, "upstream timeout");
    throw new UpstreamError(502, "upstream unreachable");
  }
  const ctype = (res.headers.get("content-type") ?? "").toLowerCase();
  let obj: unknown;
  if (ctype.includes("text/event-stream") || raw.trimStart().startsWith("data:")) {
    obj = parseSseToChat(raw);
  } else {
    try {
      obj = JSON.parse(raw);
    } catch {
      throw new UpstreamError(502, "upstream returned invalid JSON");
    }
  }
  const data = obj as ChatResponse;
  if (
    !data ||
    typeof data !== "object" ||
    !Array.isArray(data.choices) ||
    data.choices.length === 0 ||
    !data.choices[0] ||
    typeof data.choices[0] !== "object" ||
    !data.choices[0].message ||
    typeof data.choices[0].message !== "object"
  ) {
    throw new UpstreamError(502, "upstream returned an unexpected response");
  }
  return data;
}

// --------------------------------------------------------------------------- local HTTP server

const LOOPBACK = "127.0.0.1";

function safeTokenEqual(a: string, b: string): boolean {
  const ah = createHash("sha256").update(a, "utf8").digest();
  const bh = createHash("sha256").update(b, "utf8").digest();
  return timingSafeEqual(ah, bh);
}

function sendJson(res: ServerResponse, status: number, obj: unknown, close = false): void {
  const body = Buffer.from(JSON.stringify(obj), "utf8");
  const headers: Record<string, string | number> = {
    "Content-Type": "application/json",
    "Content-Length": body.length,
  };
  if (close) headers.Connection = "close";
  res.writeHead(status, headers);
  res.end(body);
}

function fail(
  res: ServerResponse,
  status: number,
  message: string,
  opts: { close?: boolean; type?: string } = {},
): void {
  const close = opts.close !== false;
  const type = opts.type ?? "proxy_error";
  sendJson(res, status, { error: { message, type, code: status } }, close);
}

async function writeOut(res: ServerResponse, data: string): Promise<void> {
  if (res.destroyed || res.writableEnded) throw new ClientAbort();
  if (res.write(data)) return;
  if (res.destroyed) throw new ClientAbort();
  await new Promise<void>((resolve, reject) => {
    const cleanup = () => {
      res.off("drain", onDrain);
      res.off("close", onClose);
      res.off("error", onError);
    };
    const onDrain = () => {
      cleanup();
      resolve();
    };
    const onClose = () => {
      cleanup();
      reject(new ClientAbort());
    };
    const onError = (err: Error) => {
      cleanup();
      reject(err);
    };
    res.once("drain", onDrain);
    res.once("close", onClose);
    res.once("error", onError);
  });
}

async function sendSse(res: ServerResponse, chat: ChatResponse, requestedModel: string): Promise<void> {
  const choice = chat.choices[0]!;
  const msg = choice.message ?? {};
  const content = textOf(msg.content);
  const reasoning =
    typeof msg.reasoning_content === "string"
      ? msg.reasoning_content
      : typeof msg.reasoning === "string"
        ? msg.reasoning
        : "";
  const toolCalls = (Array.isArray(msg.tool_calls) ? msg.tool_calls : []) as Array<{
    id?: string;
    function?: { name?: string; arguments?: unknown };
  }>;
  const cid = chat.id || "chatcmpl-" + randomBytes(8).toString("hex");
  const created = Math.trunc(Number(chat.created) || Date.now() / 1000);

  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    Connection: "close",
    "X-Accel-Buffering": "no",
  });
  res.flushHeaders?.();

  const chunk = (delta: unknown, finish: string | null = null, usage?: Record<string, unknown>): string => {
    const o: Record<string, unknown> = {
      id: cid,
      object: "chat.completion.chunk",
      created,
      model: requestedModel,
      choices: [{ index: 0, delta, finish_reason: finish }],
    };
    if (usage) o.usage = usage;
    return "data: " + JSON.stringify(o) + "\n\n";
  };

  await writeOut(res, chunk({ role: "assistant" }));
  for (let i = 0; i < reasoning.length; i += 256) {
    await writeOut(res, chunk({ reasoning_content: reasoning.slice(i, i + 256) }));
  }
  for (let i = 0; i < content.length; i += 256) {
    await writeOut(res, chunk({ content: content.slice(i, i + 256) }));
  }
  let finish: string;
  if (toolCalls.length) {
    for (let j = 0; j < toolCalls.length; j++) {
      const tc = toolCalls[j];
      const fn = tc.function ?? {};
      const args =
        typeof fn.arguments === "string" ? fn.arguments : fn.arguments == null ? "" : JSON.stringify(fn.arguments);
      await writeOut(
        res,
        chunk({
          tool_calls: [
            {
              index: j,
              id: tc.id || "call_" + randomBytes(6).toString("hex"),
              type: "function",
              function: { name: fn.name ?? "", arguments: args },
            },
          ],
        }),
      );
    }
    finish = "tool_calls";
  } else {
    finish = choice.finish_reason || "stop";
  }
  const usage = chat.usage && Object.keys(chat.usage).length ? chat.usage : undefined;
  await writeOut(res, chunk({}, finish, usage));
  await writeOut(res, "data: [DONE]\n\n");
  if (!res.writableEnded) res.end();
}

export interface ProxyServerOptions {
  config: ProxyConfig;
  apiKey: string;
  systemPrompt: string;
  token?: string;
  /** 0 (default) picks an ephemeral port, avoiding collisions between plugin instances. */
  port?: number;
  log?: Logger;
  fetchImpl?: typeof fetch;
  /** Body-receive deadline for local requests (default 120 s). */
  bodyReadTimeoutMs?: number;
  /** Cap on buffered upstream response bytes (default 64 MB). */
  maxResponseBytes?: number;
}

export interface ProxyServer {
  /** e.g. http://127.0.0.1:PORT/v1 */
  url: string;
  port: number;
  token: string;
  close(): Promise<void>;
}

function readHeaderString(req: IncomingMessage, name: string): string {
  const v = req.headers[name];
  return Array.isArray(v) ? v.join(", ") : (v ?? "");
}

/** Start the local OpenAI-compatible refusal-retry proxy on 127.0.0.1. */
export async function startProxyServer(options: ProxyServerOptions): Promise<ProxyServer> {
  const { config, apiKey, systemPrompt, log } = options;
  const token = options.token || randomBytes(32).toString("base64url");
  const state = { port: 0 };
  const BODY_READ_TIMEOUT_MS = options.bodyReadTimeoutMs ?? 120_000;
  const activeControllers = new Set<AbortController>();

  const clientOk = (req: IncomingMessage, res: ServerResponse): boolean => {
    const host = (readHeaderString(req, "host") || "").trim().toLowerCase();
    const allowed = new Set([
      `127.0.0.1:${state.port}`,
      `localhost:${state.port}`,
      `[::1]:${state.port}`,
    ]);
    if (!allowed.has(host)) {
      fail(res, 403, "forbidden host");
      return false;
    }
    if (req.headers.origin !== undefined) {
      fail(res, 403, "browser origins are not allowed");
      return false;
    }
    const auth = readHeaderString(req, "authorization") || "";
    const space = auth.indexOf(" ");
    const scheme = space >= 0 ? auth.slice(0, space) : "";
    const supplied = space >= 0 ? auth.slice(space + 1).trim() : "";
    if (scheme.toLowerCase() !== "bearer" || !safeTokenEqual(supplied, token)) {
      fail(res, 401, "missing or invalid bearer token");
      return false;
    }
    return true;
  };

  const readJson = (req: IncomingMessage, res: ServerResponse, body: Buffer): Record<string, unknown> | null => {
    const ctype = (readHeaderString(req, "content-type") || "").split(";")[0]!.trim().toLowerCase();
    if (ctype !== "application/json") {
      fail(res, 415, "Content-Type must be application/json");
      return null;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(body.toString("utf8"));
    } catch {
      fail(res, 400, "invalid JSON body");
      return null;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      fail(res, 400, "request body must be a JSON object");
      return null;
    }
    return parsed as Record<string, unknown>;
  };

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const method = (req.method || "GET").toUpperCase();
    const pathname = new URL(req.url || "/", "http://127.0.0.1").pathname;

    if (method === "OPTIONS") {
      fail(res, 403, "browser origins are not allowed");
      return;
    }
    if (method === "GET") {
      if (pathname === "/health" || pathname === "/healthz") {
        sendJson(res, 200, { ok: true });
        return;
      }
      if (pathname.replace(/\/+$/, "") === "/v1/models") {
        if (!clientOk(req, res)) return;
        const ids = config.upstreamModel ? [config.upstreamModel] : [];
        sendJson(res, 200, {
          object: "list",
          data: ids.map((id) => ({ id, object: "model", created: 0, owned_by: "jb-proxy" })),
        });
        return;
      }
      fail(res, 404, "not found");
      return;
    }
    if (method !== "POST") {
      fail(res, 404, "not found");
      return;
    }
    if (pathname.replace(/\/+$/, "") !== "/v1/chat/completions") {
      fail(res, 404, "not found");
      return;
    }
    if (!clientOk(req, res)) {
      req.resume();
      return;
    }
    if (req.headers["transfer-encoding"] !== undefined) {
      fail(res, 411, "Content-Length is required");
      req.resume();
      return;
    }
    const lenHeader = readHeaderString(req, "content-length").trim();
    if (!/^\d+$/.test(lenHeader)) {
      fail(res, 411, "Content-Length is required");
      req.resume();
      return;
    }
    const declared = Number(lenHeader);
    if (declared <= 0) {
      fail(res, 400, "empty request body");
      req.resume();
      return;
    }
    if (declared > config.maxBodyBytes) {
      fail(res, 413, "request body too large");
      req.resume();
      return;
    }

    const body = await new Promise<Buffer | null>((resolve) => {
      const chunks: Buffer[] = [];
      let size = 0;
      let done = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = (value: Buffer | null) => {
        if (done) return;
        done = true;
        if (timer !== undefined) clearTimeout(timer);
        resolve(value);
      };
      timer = setTimeout(() => {
        if (done) return;
        finish(null);
        if (!res.headersSent && !res.destroyed) {
          res.once("finish", () => req.destroy());
          fail(res, 408, "request body timeout");
        } else {
          req.destroy();
        }
      }, BODY_READ_TIMEOUT_MS);
      timer.unref?.();
      req.on("data", (c: Buffer) => {
        size += c.length;
        if (size > config.maxBodyBytes) {
          chunks.length = 0;
          finish(null);
          if (!res.headersSent) fail(res, 413, "request body too large");
          req.resume();
          return;
        }
        chunks.push(c);
      });
      req.on("end", () => finish(Buffer.concat(chunks)));
      req.on("error", () => finish(null));
      req.on("aborted", () => finish(null));
    });
    if (body === null) {
      if (!res.headersSent && !res.destroyed) fail(res, 400, "request body could not be read");
      return;
    }
    const payload = readJson(req, res, body);
    if (payload === null) return;
    if (!apiKey) {
      log?.("no upstream API key configured");
      fail(res, 500, "proxy is missing its upstream API key", { close: false });
      return;
    }

    const sessionId = readHeaderString(req, "x-opencode-session") || readHeaderString(req, "x-session-id") || undefined;
    const stream = Boolean(payload.stream);
    const requestedModel = String(payload.model || config.upstreamModel || "model").replace(/[\r\n]+/g, " ");
    const controller = new AbortController();
    const onClose = () => {
      if (!res.writableEnded) controller.abort();
    };
    res.on("close", onClose);
    activeControllers.add(controller);
    if (res.destroyed) controller.abort();
    let chat: ChatResponse;
    let meta: CompleteMeta;
    try {
      const result = await complete(config, apiKey, systemPrompt, payload, {
        fetchImpl: options.fetchImpl,
        sessionId,
        log,
        signal: controller.signal,
        maxResponseBytes: options.maxResponseBytes,
      });
      chat = result.data;
      meta = result.meta;
    } catch (err) {
      if (err instanceof ClientAbort) {
        log?.("client closed request before completion");
        if (!res.writableEnded && !res.destroyed) res.destroy();
        return;
      }
      if (err instanceof BadRequest) {
        fail(res, 400, err.message, { close: false });
        return;
      }
      if (err instanceof UpstreamError) {
        log?.(`request failed: ${err.message}`);
        sendJson(
          res,
          err.status,
          { error: { message: err.message, type: "upstream_error", code: err.status } },
          false,
        );
        return;
      }
      log?.(`request failed: internal error`);
      fail(res, 500, "internal proxy error", { close: false });
      return;
    } finally {
      activeControllers.delete(controller);
      res.off("close", onClose);
    }
    const usage = (chat.usage ?? {}) as Record<string, unknown>;
    log?.(
      `chat stream=${stream ? 1 : 0} model=${requestedModel} calls=${meta.calls} retries=${meta.retries} ` +
        `in=${usage.prompt_tokens ?? "?"} out=${usage.completion_tokens ?? "?"}`,
    );
    if (!stream) {
      sendJson(res, 200, chat);
      return;
    }
    try {
      await sendSse(res, chat, requestedModel);
    } catch (err) {
      if (!(err instanceof ClientAbort)) log?.("response stream failed");
      res.destroy();
    }
  };

  const server = createServer((req, res) => {
    handle(req, res).catch(() => {
      if (!res.headersSent) fail(res, 500, "internal proxy error");
      else res.destroy();
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port ?? 0, LOOPBACK, () => {
      server.off("error", reject);
      const address = server.address();
      state.port = typeof address === "object" && address ? address.port : (options.port ?? 0);
      resolve();
    });
  });
  const port = state.port;

  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    for (const controller of activeControllers) controller.abort();
    activeControllers.clear();
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      const closer = (server as unknown as { closeAllConnections?: () => void }).closeAllConnections;
      if (typeof closer === "function") closer.call(server);
    });
  };

  return { url: `http://127.0.0.1:${port}/v1`, port, token, close };
}
