/**
 * SOGR context compiler plugin for DeepSeek Harness (Cordis).
 *
 * The plugin hooks the two places DSH actually exposes:
 *
 * - `tools/post-execute` `(exec, result, next)`: the ONLY point where a large
 *   tool payload can be replaced before it is appended to the session. Doing it
 *   here is what preserves the KV prefix cache — history already sent is never
 *   rewritten. The listener ingests the result into the session's Semantic
 *   Object Graph and may return `{ kind: 'accept', content }` with a smaller
 *   rendering (outline, dedup reference, or summary).
 * - `agent/pre-step` `(payload, next)`: receives only the messages newly claimed
 *   for this step. It is used for accounting, and must always return a
 *   `PreStepDecision`.
 *
 * @module dsh-sogr-compiler
 */

import { ContextCompiler } from './compiler.js';
import { SemanticObjectGraph } from './graph.js';
import { computePrefixCacheHit, estimateMessagesTokens, estimateTokens } from './tokenizer.js';

/** Cordis plugin name used by loader diagnostics. */
export const name = 'sogr-context-compiler';

/**
 * Services this plugin needs. Cordis reads `plugin.inject` from the applied
 * entry point, so it must be declared on `apply` as well as exported.
 */
export const inject = ['tools'];

export const DEFAULT_CONFIG = {
  mode: 'sogr-epoch',
  triggerTokens: 48000,
  outlineThresholdLines: 120,
  repairIntervalK: 12,
  staleThreshold: 0.4,
  keepRecentTurns: 3,
  maxCommandSummaryLines: 12,
  cacheHitCostRatio: 0.1,
  /** Compact any single tool result at or above this many estimated tokens. */
  ingressTokenBudget: 2000,
  registerTools: true,
  dependencyProvider: null,
};

function num(val, fallback, min = 0) {
  if (val === undefined || val === null) return fallback;
  const n = Number(val);
  return Number.isFinite(n) && n >= min ? n : fallback;
}

/**
 * Normalize untrusted loader config into a complete, validated shape.
 * @param {unknown} raw
 * @returns {typeof DEFAULT_CONFIG}
 */
export function resolveConfig(raw) {
  const input = raw != null && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  return {
    mode: input.mode === 'raw' ? 'raw' : 'sogr-epoch',
    triggerTokens: num(input.triggerTokens, DEFAULT_CONFIG.triggerTokens, 0),
    outlineThresholdLines: num(input.outlineThresholdLines, DEFAULT_CONFIG.outlineThresholdLines, 1),
    repairIntervalK: num(input.repairIntervalK, DEFAULT_CONFIG.repairIntervalK, 1),
    staleThreshold: num(input.staleThreshold, DEFAULT_CONFIG.staleThreshold, 0),
    keepRecentTurns: num(input.keepRecentTurns, DEFAULT_CONFIG.keepRecentTurns, 0),
    maxCommandSummaryLines: num(input.maxCommandSummaryLines, DEFAULT_CONFIG.maxCommandSummaryLines, 1),
    cacheHitCostRatio: num(input.cacheHitCostRatio, DEFAULT_CONFIG.cacheHitCostRatio, 0),
    ingressTokenBudget: num(input.ingressTokenBudget, DEFAULT_CONFIG.ingressTokenBudget, 1),
    registerTools: input.registerTools === undefined ? DEFAULT_CONFIG.registerTools : Boolean(input.registerTools),
    dependencyProvider: input.dependencyProvider ?? DEFAULT_CONFIG.dependencyProvider,
  };
}

/**
 * Concatenate the text blocks of a DSH message's `content`.
 *
 * DSH message content is always `ContentBlock[]`, never a bare string; code
 * that checks `typeof content === 'string'` silently sees nothing.
 *
 * @param {{ content?: unknown } | undefined} message
 * @returns {string}
 */
export function messageText(message) {
  const content = message?.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const block of content) {
    if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
  }
  return parts.join('\n');
}

/** Serialize a canonical tool value into the graph's text form. */
function textOfValue(value) {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

/** Extract the text a tool result actually shows the model. */
function resultText(result) {
  const fromContent = messageText({ content: result?.content });
  if (fromContent) return fromContent;
  if (result?.isError) return result?.error?.message ?? '';
  return textOfValue(result?.value);
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Read the provider-reported cache usage for one session.
 *
 * DSH's `ctx.tokenMeter.measure(session)` returns a `baseline` whose `usage` is
 * the exact `TokenUsage` the provider reported for the anchored request. That is
 * the only trustworthy source for cache hits: `cacheReadTokens` is counted by the
 * provider, not estimated.
 *
 * CRITICAL: not every provider reports the cache buckets. The `magpie` gateway,
 * for instance, returns only `{ inputTokens, outputTokens, totalTokens }`. When
 * `cacheReadTokens` is absent we must report "unknown" (null), never `0` — a
 * missing field is not a cache miss, and conflating them makes a perfectly
 * healthy plugin look broken.
 *
 * @param {any} ctx Cordis context, possibly without a tokenMeter service
 * @param {any} session the current session
 * @returns {{
 *   inputTokens: number,
 *   outputTokens: number,
 *   cacheReadTokens: number | null,
 *   cacheWriteTokens: number | null,
 *   totalTokens: number,
 *   cacheReported: boolean,
 *   cacheHitRate: number | null,
 * } | null}
 */
function readProviderUsage(ctx, session) {
  if (!session) return null;
  const meter = ctx.get?.('tokenMeter') ?? ctx.tokenMeter;
  if (!meter || typeof meter.measure !== 'function') return null;
  try {
    const measurement = meter.measure(session);
    const usage = measurement?.baseline?.kind === 'usage' ? measurement.baseline.usage : undefined;
    if (!usage) return null;

    // Distinguish "provider reported no cache activity" from "provider does not
    // report cache at all": only the former is a real 0.
    const cacheReported =
      typeof usage.cacheReadTokens === 'number' || typeof usage.cacheWriteTokens === 'number';
    const cacheRead = typeof usage.cacheReadTokens === 'number' ? usage.cacheReadTokens : null;
    const cacheWrite = typeof usage.cacheWriteTokens === 'number' ? usage.cacheWriteTokens : null;
    const input = typeof usage.inputTokens === 'number' ? usage.inputTokens : 0;
    // Billed prompt = uncached input + cache read + cache write.
    const promptTokens = input + (cacheRead ?? 0) + (cacheWrite ?? 0);

    return {
      inputTokens: input,
      outputTokens: usage.outputTokens ?? 0,
      cacheReadTokens: cacheRead,
      cacheWriteTokens: cacheWrite,
      totalTokens: usage.totalTokens ?? promptTokens + (usage.outputTokens ?? 0),
      cacheReported,
      cacheHitRate: cacheReported && promptTokens > 0 ? (cacheRead ?? 0) / promptTokens : null,
    };
  } catch {
    return null;
  }
}

/**
 * Explain why `cacheHitRate` is or is not available.
 *
 * A bare `null` invites the wrong conclusion ("the plugin broke my cache"), so
 * name the actual cause.
 *
 * @param {ReturnType<typeof readProviderUsage>} usage
 * @returns {string}
 */
function cacheNote(usage) {
  if (!usage) return 'No provider usage anchored for this session yet; the rate is unknown.';
  if (!usage.cacheReported) {
    return 'This provider/model reports only inputTokens/outputTokens/totalTokens, with no '
      + 'cacheReadTokens or cacheWriteTokens. The cache hit rate cannot be measured here — '
      + 'it is unknown, not 0%.';
  }
  if (usage.cacheReadTokens === 0 && usage.cacheWriteTokens === 0) {
    return 'The provider reported zero cached tokens for the anchored request: this is a real 0% '
      + '(the prompt was not served from cache).';
  }
  return 'Provider-reported cache accounting.';
}

/**
 * Cordis plugin entry point.
 * @param {any} ctx Cordis context; requires the `tools` service
 * @param {Partial<typeof DEFAULT_CONFIG>} [userConfig]
 */
export function apply(ctx, userConfig = {}) {
  const config = resolveConfig(userConfig);
  /** @type {Map<string, { compiler: ContextCompiler, tel: { turn: number, usage: any, savedTokens: number, compactedResults: number } }>} */
  const sessions = new Map();

  function sessionKey(payload) {
    return payload?.agent?.id ?? payload?.session?.id ?? payload?.sessionId ?? 'default';
  }

  function getState(key) {
    let state = sessions.get(key);
    if (!state) {
      state = {
        compiler: new ContextCompiler(config),
        tel: {
          turn: 0,
          /** Provider-reported usage for this session, or null before the first call. */
          usage: null,
          /** Estimated tokens saved by ingress compaction (the plugin's own effect). */
          savedTokens: 0,
          compactedResults: 0,
        },
      };
      sessions.set(key, state);
    }
    return state;
  }

  const log = () => ctx.logger('sogr-context-compiler');

  // ---- 1. Ingest each tool outcome and compact it before it enters history --
  // Waterfall signature is (exec, result, next). Always delegate to `next()`
  // first so downstream listeners (policies, hooks, telemetry) run and any
  // non-accept decision or `additionalContexts` is preserved.
  ctx.on('tools/post-execute', async (exec, result, next) => {
    const toolName = exec?.name ?? exec?.toolName ?? '';
    if (toolName === 'sogr_expand' || toolName === 'sogr_stats') {
      return next();
    }

    const decision = await next();
    if (!decision || decision.kind !== 'accept') {
      return decision;
    }

    try {
      const { compiler, tel } = getState(sessionKey(exec));
      const args = exec?.arguments ?? exec?.args ?? {};
      const effectiveContent = decision.content ?? result?.content;
      const output = resultText({ ...result, content: effectiveContent });
      const exitCode = typeof result?.value?.exitCode === 'number'
        ? result.value.exitCode
        : result?.isError ? 1 : 0;

      const node = compiler.ingestToolExecution({ toolName, args, output, exitCode, turn: tel.turn });

      tel.turn += 1;
      const replacement = compiler.planIngress(node, effectiveContent);
      if (replacement) {
        tel.compactedResults += 1;
        const raw = estimateMessagesTokens([{ role: 'tool', content: effectiveContent }]);
        const after = estimateMessagesTokens([{ role: 'tool', content: replacement }]);
        tel.savedTokens += Math.max(0, raw - after);
        return { ...decision, kind: 'accept', content: replacement };
      }
    } catch (error) {
      // Never let a compiler bug break a tool call.
      log().warn(`tools/post-execute ingest failed: ${errorMessage(error)}`);
    }
    return decision;
  });

  // ---- 2. Observe the step boundary ----------------------------------------
  // `payload.messages` holds only what this step claimed from the inbox, NOT the
  // full prompt. Prefix-cache hit rate therefore cannot be derived here: it must
  // come from the provider's own `cacheReadTokens`. This listener stays a pure
  // observer and reports the real numbers from `ctx.tokenMeter` instead.
  ctx.on('agent/pre-step', async (payload, next) => {
    const decision = await next();
    if (decision.kind === 'reject') return decision;
    try {
      const state = getState(sessionKey(payload));
      state.tel.turn = payload?.turn ?? state.tel.turn;
      // Snapshot provider-reported cache usage for this session, when the
      // tokenMeter service is mounted. Never estimated, never invented.
      state.tel.usage = readProviderUsage(ctx, payload?.agent?.session);
    } catch (error) {
      log().warn(`agent/pre-step accounting failed: ${errorMessage(error)}`);
    }
    return decision;
  });

  // ---- 3. Reversible expansion and inspection tools ------------------------
  if (config.registerTools) {
    registerTools(ctx, getState, sessionKey, log);
  }

  // ---- 4. Release per-session state on unload ------------------------------
  ctx.effect(() => () => {
    sessions.clear();
  }, 'sogr-context-compiler: session state');
}

apply.inject = inject;

/**
 * Register `sogr_expand` and `sogr_stats` as native DSH tools.
 *
 * `parameters` must be an object-rooted JSON Schema (DSH enforces the subset
 * type/oneOf/properties/required/additionalProperties/items/enum/const plus
 * annotations), and `output` must declare `{ schema, render }`.
 */
function registerTools(ctx, getState, sessionKey, log) {
  if (!ctx.tools || typeof ctx.tools.register !== 'function') return;

  try {
    ctx.tools.register({
      name: 'sogr_expand',
      description:
        'Losslessly retrieve the full content of a Semantic Object Graph node by its id '
        + '(shown in a [sogr:...] stub or OUTLINE), optionally narrowed to one symbol or a line range.',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'Node id from the [sogr:...] stub, e.g. "file_1" or "cmd_2".' },
          symbol: { type: 'string', description: 'Function/class/heading name to expand selectively.' },
          start_line: { type: 'number', description: 'Optional 1-based first line of a line range.' },
          end_line: { type: 'number', description: 'Optional 1-based last line of a line range.' },
        },
        required: ['id'],
      },
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: String(value ?? '') }],
      },
      async execute(args, exec) {
        const { compiler } = getState(sessionKey({ agent: exec?.agent }));
        const node = compiler.graph.expand(args?.id, {
          symbol: args?.symbol,
          startLine: args?.start_line,
          endLine: args?.end_line,
        });
        if (!node) {
          return JSON.stringify({ ok: false, error: `SOGR node "${args?.id}" not found.` });
        }
        return JSON.stringify({ ok: true, ...node });
      },
    });

    ctx.tools.register({
      name: 'sogr_stats',
      description:
        'Inspect Semantic Object Graph statistics, ingress-compaction savings, and the provider-reported '
        + 'prefix-cache hit rate for this session.',
      parameters: { type: 'object', properties: {} },
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: String(value ?? '') }],
      },
      async execute(_args, exec) {
        const { compiler, tel } = getState(sessionKey({ agent: exec?.agent }));
        const usage = tel.usage ?? readProviderUsage(ctx, exec?.agent?.session);
        return JSON.stringify({
          ...compiler.graph.getStats(),
          epoch: compiler.epoch,
          // The plugin's own measurable effect: tokens removed before the tool
          // result entered history. This is always known.
          compactedResults: tel.compactedResults,
          savedTokens: tel.savedTokens,
          // Provider-reported cache accounting. `cacheHitRate: null` means the
          // number is genuinely unknown; read `cacheNote` for why.
          providerUsage: usage,
          cacheHitRate: usage ? usage.cacheHitRate : null,
          cacheNote: cacheNote(usage),
        });
      },
    });
  } catch (error) {
    log().warn(`tool registration failed: ${errorMessage(error)}`);
  }
}

export {
  ContextCompiler,
  SemanticObjectGraph,
  estimateTokens,
  estimateMessagesTokens,
  computePrefixCacheHit,
};
