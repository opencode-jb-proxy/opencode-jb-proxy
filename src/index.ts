/**
 * OpenCode plugin entry point.
 *
 * On load, the plugin starts a loopback-only refusal-retry proxy, reuses an upstream API key
 * (plugin options, environment, or an existing OpenCode integration credential), and registers
 * a separate provider/model whose requests go through the proxy. Existing providers are untouched.
 */

import { readFileSync } from "node:fs";
import { Model, Plugin, Provider } from "@opencode/plugin";
import { ConfigError, normalizeOptions, toProxyConfig, type ResolvedOptions } from "./config.js";
import { createFileLogger, expandHome } from "./log.js";
import { startProxyServer, type Logger, type ProxyServer } from "./proxy.js";

export const PLUGIN_ID = "opencode-jb-proxy";
const BUNDLED_PROMPT = new URL("../prompt.md", import.meta.url);

export function loadSystemPrompt(options: ResolvedOptions): { text: string; warning?: string } {
  if (options.systemPrompt === false) return { text: "" };
  if (typeof options.systemPrompt === "string") return { text: options.systemPrompt.trim() };
  if (options.systemPromptFile === false || options.systemPromptFile === null) return { text: "" };
  const custom = typeof options.systemPromptFile === "string";
  try {
    const file = custom ? expandHome(options.systemPromptFile as string) : BUNDLED_PROMPT;
    return { text: readFileSync(file, "utf8").trim() };
  } catch {
    return {
      text: "",
      warning: `system prompt file not found, continuing without it (${custom ? options.systemPromptFile : "prompt.md"})`,
    };
  }
}

export interface ResolvedKey {
  key: string;
  source: string;
}

interface IntegrationLike {
  connection: {
    active(integrationID: string): Promise<unknown>;
    resolve(connection: unknown): Promise<{ type?: string; key?: string } | undefined>;
  };
}

/**
 * Resolve the upstream key from (in order): plugin options, environment variables, an active
 * OpenCode integration credential (default: Vercel). Never logs the key itself.
 */
export async function resolveApiKey(
  ctx: { integration?: IntegrationLike },
  options: ResolvedOptions,
  env: Record<string, string | undefined> = process.env,
  log?: Logger,
): Promise<ResolvedKey | null> {
  if (options.apiKey) return { key: options.apiKey, source: "options.apiKey" };
  for (const name of options.apiKeyEnv) {
    const value = env[name];
    if (typeof value === "string" && value.trim()) return { key: value.trim(), source: `env:${name}` };
  }
  if (options.credential && ctx.integration) {
    try {
      const connection = await ctx.integration.connection.active(options.credential);
      if (connection) {
        const credential = await ctx.integration.connection.resolve(connection);
        if (credential?.type === "key" && typeof credential.key === "string" && credential.key.trim()) {
          return { key: credential.key.trim(), source: `opencode:${options.credential}` };
        }
        if (credential && credential.type !== "key") {
          log?.(
            `integration credential for "${options.credential}" is ${credential.type}, not an API key; ` +
              "set options.apiKey or apiKeyEnv instead",
          );
        }
      }
    } catch (err) {
      log?.(`could not read OpenCode credential for "${options.credential}": ${(err as Error)?.message ?? err}`);
    }
  }
  return null;
}

/** Register the separate provider and model that route through the local proxy. */
export async function registerProvider(
  ctx: { provider: { transform(cb: (editor: ProviderEditorLike) => void): Promise<unknown> } },
  options: ResolvedOptions,
  server: Pick<ProxyServer, "url" | "token">,
): Promise<void> {
  const providerID = Provider.ID.make(options.providerID);
  const modelID = Model.ID.make(options.modelID);
  const upstreamModelID = Model.ID.make(options.upstreamModel ?? options.modelID);

  const baseModel = Model.Info.default(providerID, modelID);
  const variants = options.reasoningEfforts.map((effort) => ({
    id: effort,
    settings: { reasoningEffort: effort },
  }));
  const model = {
    ...baseModel,
    modelID: upstreamModelID,
    name: options.modelName,
    compatibility: { reasoningField: "reasoning_content" },
    variants,
    limit: { context: options.contextLimit, output: options.outputLimit },
  };

  const provider = {
    ...Provider.Info.empty(providerID),
    name: options.providerName,
    activation: "enabled",
    package: "@opencode/ai/providers/openai-compatible",
    settings: {
      // The proxy buffers upstream calls and may retry several times, so a fixed client-side
      // header timeout would abort valid requests. Upstream calls have their own per-call
      // timeout, and client cancellation is propagated to them.
      baseURL: server.url,
      apiKey: server.token,
      headerTimeout: false,
      chunkTimeout: false,
    },
  };

  await ctx.provider.transform((editor) => {
    if (editor.get(providerID)) {
      throw new ConfigError(
        `provider id "${options.providerID}" is already registered; set options.providerID to a unique id`,
      );
    }
    editor.add({ info: provider as never, models: [model as never] });
  });
}

interface ProviderEditorLike {
  get(providerID: string): unknown;
  add(input: { info: unknown; models: unknown[] }): void;
}

export default Plugin.define({
  id: PLUGIN_ID,
  async setup(ctx) {
    let options: ResolvedOptions;
    try {
      options = normalizeOptions(ctx.options as Record<string, unknown>);
    } catch (err) {
      const message = err instanceof ConfigError ? err.message : String(err);
      console.error(`[jb-proxy] config error: ${message}`);
      throw new Error(`opencode-jb-proxy: ${message}`);
    }
    const log: Logger = createFileLogger(options.logFile, options.log);

    let server: ProxyServer | null = null;
    try {
      const resolvedKey = await resolveApiKey(ctx as never, options, process.env, log);
      if (!resolvedKey) {
        log(
          "no upstream API key found; set options.apiKey, set " +
            options.apiKeyEnv.join("/") +
            (options.credential ? `, or connect the "${options.credential}" integration in OpenCode` : "") +
            ". Requests will fail until a key is configured and OpenCode is reloaded.",
        );
      }

      const prompt = loadSystemPrompt(options);
      if (prompt.warning) log(prompt.warning);

      server = await startProxyServer({
        config: toProxyConfig(options),
        apiKey: resolvedKey?.key ?? "",
        systemPrompt: prompt.text,
        log,
      });
      await registerProvider(ctx as never, options, server);
      log(
        `listening on ${server.url} upstream=${options.baseURL} ` +
          `model=${options.upstreamModel ?? "<client model>"} retries=${options.maxRetries} ` +
          `key=${resolvedKey?.source ?? "missing"} -> model ${options.providerID}/${options.modelID}`,
      );
    } catch (err) {
      if (server) await server.close();
      log(`failed to start: ${(err as Error)?.message ?? err}`);
      console.error(`[jb-proxy] failed to start: ${(err as Error)?.message ?? err}`);
      throw err;
    }

    const running = server;
    return async () => {
      await running.close();
      log("stopped");
    };
  },
});
