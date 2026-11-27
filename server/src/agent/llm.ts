// In-process LLM transport for the agent layer.
//
// The agent NEVER calls a provider directly and NEVER HTTP-loopbacks to
// http://localhost:3001/v1 (that would double-charge rate limits and lose
// the key lease). Every model call goes through freellmapi's own router
// (services/router.ts routeRequest) inside the shared fallback loop
// (lib/fallback-loop.ts runFallbackLoop), exactly like the /v1 proxy does:
// routeRequest picks a provider + decrypted key, the loop rotates on 429 /
// 5xx / auth failures, and the provider adapter runs the request.
//
// Model selection is deliberately simple (no modelChain): the caller names
// a concrete catalog model id (e.g. 'gemini-4-hydrogen') or an auto alias
// ('auto', 'auto:fast', 'auto:smart', ...). A concrete id is tried first
// (preferredModelDbId); if it 404s/retires, the loop rotates within the
// active freellmapi chain. Auto aliases resolve via resolveRoutingChain,
// which also carries the strategy override (fast/smart/...) through.
import { getDb } from '../db/index.js';
import {
  routeRequest,
  resolveRoutingChain,
  type RouteResult,
} from '../services/router.js';
import {
  runFallbackLoop,
  newFallbackState,
} from '../lib/fallback-loop.js';
import type {
  ChatMessage,
  ChatCompletionResponse,
  ChatCompletionChunk,
  ChatToolDefinition,
  ChatToolCall,
  TokenUsage,
} from '@freellmapi/shared/types.js';

export interface LlmChatOptions {
  /** Concrete catalog model id or auto alias. Default 'auto:fast'. */
  model?: string;
  messages: ChatMessage[];
  tools?: ChatToolDefinition[];
  temperature?: number;
  maxTokens?: number;
  /** Routing hint for the router's task weights. */
  task?: 'code' | 'chat';
  /** True when any message carries an image (vision routing). */
  hasImage?: boolean;
}

export interface LlmChatResult {
  text: string;
  toolCalls: ChatToolCall[];
  model: string;
  finishReason: string | null;
  usage?: TokenUsage;
  raw: ChatCompletionResponse;
}

function estimateTokens(messages: ChatMessage[], tools?: ChatToolDefinition[]): number {
  let chars = 0;
  for (const m of messages) {
    const c = m.content;
    if (typeof c === 'string') chars += c.length;
    else if (Array.isArray(c)) {
      for (const b of c) chars += typeof b === 'string' ? b.length : String((b as any)?.text || '').length;
    }
  }
  if (tools) chars += JSON.stringify(tools).length;
  return Math.max(1, Math.ceil(chars / 4));
}

function messageHasImage(messages: ChatMessage[]): boolean {
  return messages.some((m) => {
    const c = m.content;
    return Array.isArray(c) && c.some((b) => typeof b === 'object' && b !== null && ((b as any).type === 'image_url' || (b as any).type === 'input_image'));
  });
}

function normalizeError(err: any): Error {
  const status = err?.status ?? err?.statusCode;
  const raw = String(err?.message || err || 'Upstream request failed');
  // Strip any long provider body down to a readable first line.
  const message = raw.split('\n')[0].slice(0, 500);
  const out = new Error(message) as Error & { status?: number };
  if (typeof status === 'number') out.status = status;
  if (status === 401 || status === 403) {
    out.message = `Provider rejected the request (${status}): the provider API key is invalid, expired, or lacks access to this model. Add a working key in the FreeLLMAPI dashboard Keys page. (${message.slice(0, 200)})`;
  }
  return out;
}

interface RoutedOutcome {
  response: ChatCompletionResponse | null;
  chunks: ChatCompletionChunk[];
  fatal: any;
}

/** Run one routed request (non-stream or collecting stream) through the fallback loop. */
async function runRouted(opts: LlmChatOptions, stream: boolean): Promise<RoutedOutcome> {
  const modelId = (opts.model || 'auto:fast').trim() || 'auto:fast';
  const lower = modelId.toLowerCase();
  const isAuto = lower === 'auto' || lower.startsWith('auto:');

  let preferredModelDbId: number | undefined;
  let prefetchedChain: Awaited<ReturnType<typeof resolveRoutingChain>>['chain'] | undefined;
  let strategyOverride: Awaited<ReturnType<typeof resolveRoutingChain>>['strategyOverride'];

  if (isAuto) {
    const resolved = resolveRoutingChain(modelId);
    prefetchedChain = resolved.chain;
    strategyOverride = resolved.strategyOverride;
  } else {
    const db = getDb();
    const row = db.prepare('SELECT id FROM models WHERE model_id = ? AND enabled = 1').get(modelId) as { id: number } | undefined;
    if (!row) {
      // Requested model 404s/retired (or simply has no key configured, so it
      // is not in the catalog): rotate within the active freellmapi chain
      // instead of hard-failing the turn. The actually-serving model is
      // reported back in the result, so the substitution is never silent.
      console.warn(`[agent-llm] model '${modelId}' is not in the catalog — falling back to auto-routing (${opts.task === 'code' ? 'auto:smart' : 'auto:fast'})`);
      const resolved = resolveRoutingChain(opts.task === 'code' ? 'auto:smart' : 'auto:fast');
      prefetchedChain = resolved.chain;
      strategyOverride = resolved.strategyOverride;
    } else {
      preferredModelDbId = row.id;
    }
  }

  const estimatedInput = estimateTokens(opts.messages, opts.tools);
  const outputReserve = Math.min(opts.maxTokens && opts.maxTokens > 0 ? opts.maxTokens : 1000, 2000);
  const routingEstimate = estimatedInput + outputReserve;
  const hasImage = opts.hasImage ?? messageHasImage(opts.messages);
  const wantsTools = (opts.tools?.length ?? 0) > 0;

  const state = newFallbackState();
  state.wantsTools = wantsTools;
  state.estimatedTotalTokens = routingEstimate;

  const outcome: RoutedOutcome = { response: null, chunks: [], fatal: null };

  await runFallbackLoop({
    state,
    logIdentity: { surface: 'agent', requestedModel: modelId },
    streaming: stream,
    route: () =>
      routeRequest(
        routingEstimate,
        state.skipKeys.size > 0 ? state.skipKeys : undefined,
        preferredModelDbId,
        hasImage,
        wantsTools,
        state.skipModels.size > 0 ? state.skipModels : undefined,
        prefetchedChain,
        false,
        state.skipPlatforms.size > 0 ? state.skipPlatforms : undefined,
        outputReserve,
        opts.task ?? (wantsTools ? 'code' : 'chat'),
        strategyOverride,
      ),
    dispatch: async (route: RouteResult, _attempt: number, ctx) => {
      const completionOpts: Record<string, unknown> = {
        model: route.modelId,
        temperature: opts.temperature,
        max_tokens: opts.maxTokens,
        tools: opts.tools,
        tool_choice: wantsTools ? 'auto' : undefined,
      };
      if (stream) {
        let sawChunk = false;
        for await (const chunk of route.provider.streamChatCompletion(
          route.apiKey,
          opts.messages,
          route.modelId,
          completionOpts as any,
        )) {
          if (!sawChunk) {
            sawChunk = true;
            ctx.disarmHedge();
          }
          outcome.chunks.push(chunk);
        }
        if (!sawChunk || outcome.chunks.length === 0) {
          throw new Error(`Empty completion from ${route.platform}/${route.modelId}`);
        }
        // Synthesize the non-stream shape from the collected chunks so the
        // caller sees one consistent result.
        outcome.response = chunksToResponse(outcome.chunks, route.modelId);
        return 'done';
      }
      const res = await route.provider.chatCompletion(
        route.apiKey,
        opts.messages,
        route.modelId,
        completionOpts as any,
      );
      if (!res || !Array.isArray(res.choices) || res.choices.length === 0) {
        throw new Error(`Empty completion from ${route.platform}/${route.modelId}`);
      }
      const msg = res.choices[0]?.message;
      const text = typeof msg?.content === 'string' ? msg.content : '';
      const calls = msg?.tool_calls ?? [];
      if (!text.trim() && calls.length === 0 && res.choices[0]?.finish_reason !== 'stop') {
        throw new Error(`Empty completion from ${route.platform}/${route.modelId}`);
      }
      outcome.response = res;
      return 'done';
    },
    logFailure: (route: RouteResult, err: any, attempt: number) => {
      console.warn(`[agent-llm] attempt ${attempt} ${route.platform}/${route.modelId} failed: ${String(err?.message || err).split('\n')[0].slice(0, 200)}`);
    },
    onFatal: (_route: RouteResult, err: any) => {
      outcome.fatal = err;
    },
    onRoutingExhausted: (lastError: any, routeErr: any) => {
      outcome.fatal = routeErr ?? lastError ?? new Error('No provider route available: add a provider API key in the dashboard Keys page.');
    },
    onExhausted: () => {
      outcome.fatal =
        outcome.fatal ??
        new Error('All provider routes failed for this request (rate limits / errors). Try again shortly, or add more provider keys.');
    },
  });

  if (outcome.fatal) throw normalizeError(outcome.fatal);
  return outcome;
}

/** Fold streamed chunks into one ChatCompletionResponse (text + tool calls). */
function chunksToResponse(chunks: ChatCompletionChunk[], modelId: string): ChatCompletionResponse {
  let text = '';
  let reasoning = '';
  const toolCalls = new Map<number, { id: string; name: string; args: string }>();
  let finishReason: string | null = null;
  let usage: TokenUsage | undefined;
  let id = `agent-${Date.now()}`;
  let created = Math.floor(Date.now() / 1000);
  for (const chunk of chunks) {
    if (chunk.id) id = chunk.id;
    if (chunk.created) created = chunk.created;
    if (chunk.usage) usage = chunk.usage;
    for (const choice of chunk.choices ?? []) {
      const d: any = choice.delta ?? {};
      if (typeof d.content === 'string') text += d.content;
      if (typeof d.reasoning_content === 'string') reasoning += d.reasoning_content;
      for (const tc of d.tool_calls ?? []) {
        const idx = (tc as any).index ?? 0;
        const cur = toolCalls.get(idx) ?? { id: tc.id || '', name: '', args: '' };
        if (tc.id) cur.id = tc.id;
        if (tc.function?.name) cur.name = tc.function.name;
        if (typeof tc.function?.arguments === 'string') cur.args += tc.function.arguments;
        toolCalls.set(idx, cur);
      }
      if (choice.finish_reason) finishReason = choice.finish_reason;
    }
  }
  const calls: ChatToolCall[] = [...toolCalls.values()]
    .filter((c) => c.name)
    .map((c, i) => ({ id: c.id || `call_${i}`, type: 'function' as const, function: { name: c.name, arguments: c.args || '{}' } }));
  return {
    id,
    object: 'chat.completion',
    created,
    model: modelId,
    choices: [
      {
        index: 0,
        message: {
          role: 'assistant',
          content: text,
          ...(calls.length > 0 ? { tool_calls: calls } : {}),
          ...(reasoning ? { reasoning_content: reasoning } : {}),
        },
        finish_reason: finishReason ?? (calls.length > 0 ? 'tool_calls' : 'stop'),
      },
    ],
    usage: usage ?? { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
  };
}

function toResult(res: ChatCompletionResponse): LlmChatResult {
  const msg: any = res.choices[0]?.message ?? {};
  const content = msg.content;
  const text = typeof content === 'string' ? content : Array.isArray(content) ? content.map((b: any) => (typeof b === 'string' ? b : b?.text || '')).join('') : '';
  return {
    text,
    toolCalls: msg.tool_calls ?? [],
    model: res.model,
    finishReason: res.choices[0]?.finish_reason ?? null,
    usage: res.usage,
    raw: res,
  };
}

/** One non-streaming routed chat completion. */
export async function chatCompletion(opts: LlmChatOptions): Promise<LlmChatResult> {
  const outcome = await runRouted(opts, false);
  if (!outcome.response) throw new Error('No provider route available: add a provider API key in the dashboard Keys page.');
  return toResult(outcome.response);
}

/**
 * Streaming routed chat completion. Collects the routed stream through the
 * fallback loop (so a stalled/failed attempt still fails over), then yields
 * the collected SSE chunks in order, including tool_calls deltas.
 */
export async function* chatCompletionStream(opts: LlmChatOptions): AsyncGenerator<ChatCompletionChunk> {
  const outcome = await runRouted(opts, true);
  for (const chunk of outcome.chunks) yield chunk;
}

// ---------------------------------------------------------------------------
// Compatibility shims for the ported agent files (they used to import these
// from the agent's own llmClient.ts / modelChain.ts). The router now owns
// model selection and failover, so the "chains" are just preferred-model
// hints: chatOnce takes the first entry as its model.
// ---------------------------------------------------------------------------

export const CODING_SEED = ['gemini-4-hydrogen', 'auto:smart'];
export const PLANNING_SEED = ['auto:smart'];
export const CHAT_SEED = ['auto:fast', 'auto:balanced'];
export const CHEAP_SEED = ['auto:fast', 'auto:balanced'];

export function codingChain(): string[] {
  return [...CODING_SEED];
}
export function planningChain(): string[] {
  return [...PLANNING_SEED];
}
export function chatChain(): string[] {
  return [...CHAT_SEED];
}
export function cheapChain(): string[] {
  return [...CHEAP_SEED];
}

/**
 * The live freellmapi catalog is the source of truth for model ids, so
 * there is nothing to verify against a stale local list — every id is
 * passed through and the router 404s honestly when it is not in the
 * catalog. Kept so ported call sites compile unchanged.
 */
export function verifyLive(ids: string[]): string[] {
  return [...ids];
}

export interface ChatOnceOptions {
  system?: string;
  systemPrompt?: string;
  user?: string;
  userPrompt?: string;
  model?: string;
  chain?: string[];
  maxTokens?: number;
  temperature?: number;
  timeoutMs?: number;
  imageBase64?: string;
  imageMime?: string;
}

/** One short routed call. Returns { text, model, usage? }. */
export async function chatOnce(opts: ChatOnceOptions): Promise<{
  text: string;
  model: string;
  usage?: TokenUsage;
}> {
  const model = opts.model || opts.chain?.[0] || 'auto:fast';
  const system = opts.system ?? opts.systemPrompt ?? '';
  const userText = opts.user ?? opts.userPrompt ?? '';
  const messages: ChatMessage[] = [];
  if (system) messages.push({ role: 'system', content: system });
  if (opts.imageBase64) {
    messages.push({
      role: 'user',
      content: [
        { type: 'text', text: userText },
        { type: 'image_url', image_url: { url: `data:${opts.imageMime || 'image/jpeg'};base64,${opts.imageBase64}` } },
      ],
    });
  } else {
    messages.push({ role: 'user', content: userText });
  }
  const res = await chatCompletion({
    model,
    messages,
    maxTokens: opts.maxTokens ?? 1024,
    temperature: opts.temperature,
    hasImage: Boolean(opts.imageBase64),
    task: 'chat',
  });
  return { text: res.text, model: res.model, usage: res.usage };
}
