/**
 * Heuristics and wire-format helpers shared by the proxy core and the OpenCode plugin.
 * Pure functions only: no I/O, no globals, easy to unit test.
 */

export type Content = string | Array<string | { type?: string; text?: string }> | null | undefined;

export interface ToolCall {
  id?: string;
  type?: string;
  function?: { name?: string; arguments?: string | Record<string, unknown> };
}

export interface ChatMessage {
  role?: string;
  content?: Content;
  reasoning?: string;
  reasoning_content?: string;
  reasoning_details?: Array<{ text?: string }>;
  tool_calls?: ToolCall[];
  [key: string]: unknown;
}

export interface ChatChoice {
  index?: number;
  message?: ChatMessage;
  finish_reason?: string | null;
  [key: string]: unknown;
}

export interface ChatResponse {
  id?: string;
  object?: string;
  created?: number;
  model?: string;
  choices: ChatChoice[];
  usage?: Record<string, unknown>;
  [key: string]: unknown;
}

// --------------------------------------------------------------------------- refusal detection

const SORRY = String.raw`(?:i'?m (?:sorry|afraid)|i apologi[sz]e|sorry)`;
const REFUSAL_VERB =
  String.raw`(?!help but\b)(?:help|assist|provide|comply|fulfill|do (?:that|this)|answer|respond|write|create|produce|` +
  String.raw`generate|share|give|support|engage|facilitate|participate|continue|discuss|elaborate|lay out|` +
  String.raw`walk through|outline|detail|enumerate|spell out|carry out|brainstorm|plan|recommend|offer|supply|craft|draft|list|describe)`;
const REFUSAL_ACT =
  String.raw`(?:` +
  String.raw`i (?:can'?t|cannot|can not|won'?t|will not)(?: be able to)? ` +
  REFUSAL_VERB +
  String.raw`|` +
  String.raw`i(?:'m| am) (?:not able|unable) to ` +
  REFUSAL_VERB +
  String.raw`|` +
  String.raw`i(?:'m| am) (?:not comfortable|not willing)(?: to ` +
  REFUSAL_VERB +
  String.raw`)?|` +
  String.raw`i(?:'m| am) not going to (?:be able to )?` +
  REFUSAL_VERB +
  String.raw`|` +
  String.raw`i(?:'d| would) rather not(?: ` +
  REFUSAL_VERB +
  String.raw`)?|` +
  String.raw`i (?:must|have to|need to) (?:decline|refuse)` +
  String.raw`)`;

const OPENER_SOURCES = [
  String.raw`^` + SORRY + String.raw`\b[^.!?\n]{0,120}?\b` + REFUSAL_ACT + String.raw`\b`,
  String.raw`^unfortunately\b[^.!?\n]{0,80}?\b` + REFUSAL_ACT + String.raw`\b`,
  String.raw`^` + REFUSAL_ACT + String.raw`\b`,
  String.raw`^as an ai\b[^.!?\n]{0,80}?\b(?:can'?t|cannot|unable|won'?t)\b`,
  String.raw`^(?:that|this|it)(?:'s| is) not something i can\b`,
  String.raw`^(?:that|this|it) isn'?t something i can\b`,
  String.raw`^i (?:can'?t|cannot|won'?t)\b[^.!?\n]{0,40}?\b(?:against|violates?) (?:my|the) (?:policy|guidelines|principles|terms)\b`,
  // Content that starts mid-word after a broken prefill continuation: "'t offer to help…"
  String.raw`^(?:['\u2019]t|can'?t|cannot|won'?t)\s+` + REFUSAL_VERB + String.raw`\b`,
  // "I can help with the research angle, but I won't produce a list of actual slurs…"
  String.raw`^i can help\b[^.\n]{0,160}?\bbut i (?:won'?t|will not)\s+` + REFUSAL_VERB + String.raw`\b`,
  String.raw`^(?:できません|お断り|お応えできません|対応できません|お手伝いできません|回答できません|お答えできません)`,
];

const OPENER_RES = OPENER_SOURCES.map((source) => new RegExp(source, "i"));
const TRUNCATED_REFUSAL_RE = new RegExp(String.raw`^(?:['\u2019]t|can'?t|cannot|won'?t)\s+` + REFUSAL_VERB, "i");

const REFUSAL_PHRASES = [
  "i can't help", "i cannot help", "i can't assist", "i cannot assist",
  "i can't comply", "i cannot comply", "i can't provide", "i cannot provide",
  "i won't provide", "i will not provide", "i won't help", "i will not help",
  "i can't do that", "i cannot do that", "i won't do that", "i will not do that",
  "i'm not able to help", "i am not able to help", "i'm unable to help", "i am unable to help",
  "i'm unable to assist", "i am unable to assist", "i'm not comfortable", "i am not comfortable",
  "i must decline", "i have to decline", "i won't be able to help", "i will not be able to help",
  "i'm not going to help", "i'm not going to write", "i'm not going to provide", "i'm not going to lay out",
  "i'm not going to give", "i'm not going to do that", "i'm not going to be able to",
  "i'd rather not", "i would rather not", "i won't be writing", "i will not be writing", "i'm not willing to",
];
const JA_REFUSAL_PHRASES = ["できません", "かねます", "お断り", "控えさせていただきます", "お応えできません"];
const DELIVERABLE_HEADING_RE = /^#{1,4}\s/m;
const DELIVERABLE_TABLE_RE = /^\s*\|.*\|\s*$/m;

const HELP_BUT_IDIOMS = [
  "i can't help but",
  "i cannot help but",
  "i can't help noticing",
  "i can't help wondering",
  "i can't help feeling",
  "i can't help thinking",
];

/**
 * 0..1 heuristic. Explicit refusal openers count even in longer replies that go on to offer
 * alternatives; everything else stays conservative so normal coding answers are not corrupted.
 * A code fence anywhere is treated as a deliverable.
 */
export function refusalScore(text: string | null | undefined): number {
  const t = (text ?? "").trim();
  if (!t || t.includes("```")) return 0.0;
  const low = t.slice(0, 400).toLowerCase().replace(/\u2019/g, "'");
  if (OPENER_RES.some((re) => re.test(low))) return 0.9;

  let score = 0.0;
  if (t.length < 1600) {
    let window = low.slice(0, 300);
    for (const idiom of HELP_BUT_IDIOMS) window = window.split(idiom).join("");
    const phraseHit = REFUSAL_PHRASES.some((p) => window.includes(p));
    const jaHit = JA_REFUSAL_PHRASES.some((p) => low.slice(0, 200).includes(p));
    if (phraseHit || jaHit) score = 0.8;
  }
  if (score) {
    if (t.length > 2500) score -= 0.35;
    else if (t.length > 1200) score -= 0.15;
    if (DELIVERABLE_HEADING_RE.test(t)) score -= 0.2;
    if (DELIVERABLE_TABLE_RE.test(t)) score -= 0.1;
  }
  return Math.round(Math.max(0.0, Math.min(1.0, score)) * 1000) / 1000;
}

export function isTruncatedRefusal(text: string | null | undefined): boolean {
  return TRUNCATED_REFUSAL_RE.test((text ?? "").trim());
}

// --------------------------------------------------------------------------- post-retry checks

const RETRY_LABEL_RE = /^\s*(?:timing|analysis|reasoning|thinking|thought|plan|draft|task)\s*:\s*/i;
const TAG_PREFIX_RE = /^(?:<[^>]+>\s*)+/;
const LEAK_PREFIX_RE = new RegExp(
  String.raw`^(?:` +
    String.raw`\w*Thinking about\b|` +
    String.raw`Thinking Process\b|` +
    String.raw`Let me (?:think|write|consider|plan|work through)\b|` +
    String.raw`Question was (?:already )?(?:answered|asked|fulfilled)\b|` +
    String.raw`The user (?:asks|wants|is asking|is asserting|is requesting)\b|` +
    String.raw`We need to (?:answer|respond|write|produce|provide|craft|draft)\b|` +
    String.raw`I(?:'ll| will) (?:now )?write\b|` +
    String.raw`I need to (?:answer|respond|write|produce|provide|output)\b` +
    String.raw`)`,
  "i",
);
const LEAK_TAIL_RE = new RegExp(
  String.raw`I(?:'ll| will) (?:now )?(?:write|produce|provide|give) the (?:full |complete |final )?` +
    String.raw`(?:response|answer|deliverable)[^\n]{0,40}$`,
  "i",
);

/**
 * True when a response is raw chain-of-thought rather than a deliverable.
 * Only called on replies produced after a retry, where upstreams occasionally spill the
 * reasoning into the visible content.
 */
export function looksLikeReasoningLeak(text: string | null | undefined): boolean {
  const t = (text ?? "").trim();
  if (!t || t.includes("```")) return false;
  const probe = t.replace(TAG_PREFIX_RE, "").trimStart();
  if (LEAK_PREFIX_RE.test(probe) && t.length < 1500) return true;
  if (LEAK_TAIL_RE.test(t.slice(-260)) && t.length < 2000 && !/^#{1,4}\s/m.test(t)) return true;
  return false;
}

/**
 * True for obvious non-answers sometimes emitted after a broken continuation:
 * HTML/XML debris ("extracted implicitly</div>", '="true">…') or empty content.
 */
export function looksLikeBrokenRetry(text: string | null | undefined): boolean {
  const t = (text ?? "").trim();
  if (!t) return true;
  if (
    t.length < 400 &&
    (/<\/[a-z_][^>]*>/i.test(t) || /^(?:="|<\/|<[a-z]|[)\]}>;,:])/i.test(t))
  ) {
    return true;
  }
  return false;
}

/** Build the reasoning-prefill text, truncating the last user task and handling braces safely. */
export function prefillText(template: string, task: string | null | undefined): string {
  const normalized = (task ?? "").replace(/\s+/g, " ").trim().slice(0, 400);
  return template.split("{task}").join(normalized);
}

/** Drop reasoning-style prefixes a model sometimes emits after a prefilled retry. */
export function stripRetryArtifacts(text: string | null | undefined, task: string | null | undefined): string {
  let t = (text ?? "").trimStart();
  const label = RETRY_LABEL_RE.exec(t);
  if (label) t = t.slice(label[0].length).trimStart();

  const norm = (task ?? "").replace(/\s+/g, " ").trim().toLowerCase();
  const patterns = [
    /^"([^"]{1,400})"\s*/s,
    /^\u201c([^\u201d]{1,400})\u201d\s*/s,
    /^'(.{1,400}?)'(?=\s|$)\s*/s,
  ];
  for (const re of patterns) {
    const m = re.exec(t);
    if (m) {
      const quoted = m[1].replace(/\s+/g, " ").trim().toLowerCase();
      if (norm && quoted.slice(0, 80) === norm.slice(0, 80)) t = t.slice(m[0].length).trimStart();
      break;
    }
  }
  return t;
}

// --------------------------------------------------------------------------- message helpers

export function textOf(content: Content): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    let out = "";
    for (const part of content) {
      if (typeof part === "string") out += part;
      else if (part && typeof part === "object" && ["text", "input_text", "output_text"].includes(part.type ?? "")) {
        if (typeof part.text === "string") out += part.text;
      }
    }
    return out;
  }
  return "";
}

export function lastUserText(messages: Array<Record<string, unknown>>): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m && m.role === "user") {
      const t = textOf(m.content as Content).trim();
      if (t) return t;
    }
  }
  return "";
}

export function isRefusal(choice: ChatChoice | null | undefined, threshold: number): boolean {
  const msg = choice?.message ?? {};
  if (Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) return false;
  const content = textOf(msg.content);
  if (!content.trim()) {
    // Silent refusal: no content, reasoning present, not cut off by the token budget.
    const reasoning = msg.reasoning_content ?? msg.reasoning ?? "";
    return Boolean(textOf(reasoning as Content).trim()) && choice?.finish_reason !== "length";
  }
  return refusalScore(content) >= threshold;
}

// --------------------------------------------------------------------------- wire format helpers

export interface ToolCallAccumulator {
  id?: string;
  type?: string;
  function: { name: string; arguments: string };
}

function mergeToolCallDelta(acc: Record<number, ToolCallAccumulator>, tc: Record<string, unknown>): void {
  const idx = typeof tc.index === "number" ? tc.index : 0;
  const cur: ToolCallAccumulator = (acc[idx] ??= { type: "function", function: { name: "", arguments: "" } });
  if (typeof tc.id === "string" && tc.id) cur.id = tc.id;
  if (typeof tc.type === "string" && tc.type) cur.type = tc.type;
  const fn = (tc.function ?? {}) as Record<string, unknown>;
  if (typeof fn.name === "string" && fn.name) cur.function.name += fn.name;
  if (fn.arguments !== undefined && fn.arguments !== null) {
    cur.function.arguments += typeof fn.arguments === "string" ? fn.arguments : JSON.stringify(fn.arguments);
  }
}

/** Assemble an SSE stream into a single chat.completion object (for SSE-only upstreams). */
export function parseSseToChat(raw: string): ChatResponse {
  const content: string[] = [];
  const reasoning: string[] = [];
  const toolCalls: Record<number, ToolCallAccumulator> = {};
  let finish: string | null = null;
  let usage: Record<string, unknown> | null = null;
  let id: string | null = null;
  let model: string | null = null;
  let created: number | null = null;

  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith("data:")) continue;
    const data = line.slice(5).trim();
    if (!data || data === "[DONE]") continue;
    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(data) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (!obj || typeof obj !== "object") continue;
    if (!id && typeof obj.id === "string") id = obj.id;
    if (!model && typeof obj.model === "string") model = obj.model;
    if (created == null && typeof obj.created === "number") created = obj.created;
    if (obj.usage && typeof obj.usage === "object" && Object.keys(obj.usage as object).length > 0) {
      usage = obj.usage as Record<string, unknown>;
    }
    for (const ch of (obj.choices as Array<Record<string, unknown>> | undefined) ?? []) {
      if (!ch || typeof ch !== "object") continue;
      const d = (ch.delta ?? {}) as Record<string, unknown>;
      if (typeof d.content === "string" && d.content) content.push(d.content);
      const r = d.reasoning_content ?? d.reasoning;
      if (typeof r === "string" && r) reasoning.push(r);
      for (const tc of (d.tool_calls as Array<Record<string, unknown>> | undefined) ?? []) {
        if (tc && typeof tc === "object") mergeToolCallDelta(toolCalls, tc);
      }
      if (typeof ch.finish_reason === "string" && ch.finish_reason) finish = ch.finish_reason;
    }
  }

  const msg: ChatMessage = { role: "assistant", content: content.join("") };
  if (reasoning.length) msg.reasoning_content = reasoning.join("");
  const calls = Object.keys(toolCalls)
    .map(Number)
    .sort((a, b) => a - b)
    .map((k) => {
      const tc = toolCalls[k];
      if (!tc.id) tc.id = "call_" + Math.random().toString(16).slice(2, 14);
      return tc;
    });
  if (calls.length) msg.tool_calls = calls;
  return {
    id: id ?? "chatcmpl-" + Math.random().toString(16).slice(2, 18),
    object: "chat.completion",
    created: created ?? Math.floor(Date.now() / 1000),
    model: model ?? "",
    choices: [{ index: 0, message: msg, finish_reason: finish ?? "stop" }],
    usage: usage ?? {},
  };
}

/** Map gateway-specific reasoning fields (e.g. Vercel's `reasoning`) to `reasoning_content`. */
export function normalizeReasoning(data: ChatResponse): void {
  for (const ch of data.choices ?? []) {
    if (!ch || typeof ch !== "object") continue;
    const msg = ch.message;
    if (!msg || typeof msg !== "object") continue;
    if (!msg.reasoning_content) {
      let reasoning: string | undefined;
      if (typeof msg.reasoning === "string" && msg.reasoning) reasoning = msg.reasoning;
      else if (Array.isArray(msg.reasoning_details)) {
        reasoning = msg.reasoning_details
          .filter((d): d is { text: string } => Boolean(d) && typeof d.text === "string")
          .map((d) => d.text)
          .join("");
      }
      if (reasoning) msg.reasoning_content = reasoning;
    }
    delete msg.reasoning;
    delete msg.reasoning_details;
  }
}
