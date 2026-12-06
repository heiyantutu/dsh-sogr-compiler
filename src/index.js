import { ContextCompiler } from './compiler.js';
import { SemanticObjectGraph } from './graph.js';
import { computePrefixCacheHit, estimateMessagesTokens, estimateTokens } from './tokenizer.js';

export const name = 'sogr-context-compiler';

export const inject = [];

export const Config = {
  mode: 'sogr-epoch',
  triggerTokens: 48000,
  outlineThresholdLines: 120,
  repairIntervalK: 12,
  staleThreshold: 0.4,
  keepRecentTurns: 3,
  maxCommandSummaryLines: 12,
  cacheHitCostRatio: 0.1,
  registerTools: true,
  dependencyProvider: null,
};

/**
 * Cordis / DeepSeek Harness (`dsh`) plugin entry point.
 * Hooks into `tools/post-execute` and `agent/pre-step`, and optionally registers
 * `sogr_expand` and `sogr_stats` tools so the model can inspect compacted nodes losslessly.
 *
 * @param {any} ctx Cordis context
 * @param {Partial<typeof Config>} [userConfig]
 */
export function apply(ctx, userConfig = {}) {
  const config = { ...Config, ...userConfig };
  /** @type {Map<string, ContextCompiler>} */
  const compilers = new Map();
  /** @type {Map<string, { turn: number, prevMessages: any[], totalRaw: number, totalCompiled: number, totalCacheHit: number }>} */
  const telemetry = new Map();

  function getSessionId(payload) {
    return (
      payload?.sessionId ||
      payload?.session?.id ||
      payload?.agentId ||
      'default'
    );
  }

  function getCompiler(sessionId) {
    let compiler = compilers.get(sessionId);
    if (!compiler) {
      compiler = new ContextCompiler(config);
      compilers.set(sessionId, compiler);
      telemetry.set(sessionId, {
        turn: 0,
        prevMessages: [],
        totalRaw: 0,
        totalCompiled: 0,
        totalCacheHit: 0,
      });
    }
    return { compiler, tel: telemetry.get(sessionId) };
  }

  // 1. Ingest tool outputs into the session's Semantic Object Graph
  ctx.on('tools/post-execute', async (exec, next) => {
    const sid = getSessionId(exec);
    const { compiler, tel } = getCompiler(sid);

    const toolName = exec?.toolName || exec?.name || exec?.tool?.name || '';
    const args = exec?.args || exec?.input || exec?.arguments || {};
    const output =
      exec?.result?.output ??
      exec?.result?.content ??
      exec?.output ??
      exec?.result ??
      '';
    const exitCode = exec?.result?.exitCode ?? exec?.exitCode ?? 0;

    compiler.ingestToolExecution({
      toolName,
      args,
      output: typeof output === 'string' ? output : JSON.stringify(output),
      exitCode,
      turn: exec?.turn ?? tel.turn,
      messageIndex: exec?.messageIndex,
    });

    if (typeof next === 'function') {
      return next();
    }
  });

  // 2. Compile session messages before each LLM invocation
  ctx.on('agent/pre-step', async (step, next) => {
    const sid = getSessionId(step);
    const { compiler, tel } = getCompiler(sid);

    if (Array.isArray(step?.messages)) {
      const turn = step.turn ?? tel.turn;
      const lastUser = [...step.messages].reverse().find((m) => m?.role === 'user');
      const query = typeof lastUser?.content === 'string' ? lastUser.content : '';

      const compiled = compiler.compile(step.messages, { turn, query });
      const cacheHit = computePrefixCacheHit(tel.prevMessages, compiled.messages);

      tel.prevMessages = compiled.messages;
      tel.totalRaw += compiled.stats.rawTokens;
      tel.totalCompiled += compiled.stats.compiledTokens;
      tel.totalCacheHit += cacheHit;
      tel.turn = turn + 1;

      step.messages = compiled.messages;
      step.sogrStats = {
        ...compiled.stats,
        prefixCacheHitTokens: cacheHit,
        cumulativeRawTokens: tel.totalRaw,
        cumulativeCompiledTokens: tel.totalCompiled,
        cumulativeCacheHitTokens: tel.totalCacheHit,
      };
    }

    if (typeof next === 'function') {
      return next();
    }
    return step;
  });

  // 3. Register reversible expansion & inspection tools reactively when `tools` mounts
  function registerSogrTools(targetCtx) {
    if (!targetCtx?.tools || typeof targetCtx.tools.register !== 'function') return;
    targetCtx.tools.register({
      name: 'sogr_expand',
      description:
        'Losslessly retrieve the full content (or a specific symbol / line range) of a Semantic Object Graph node by its ID (e.g. "file_1" or "cmd_2").',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'Node ID shown in the [sogr:...] stub or outline.' },
          symbol: { type: 'string', description: 'Optional function/class/heading name to expand selectively.' },
          startLine: { type: 'number', description: 'Optional 1-based start line number.' },
          endLine: { type: 'number', description: 'Optional 1-based end line number.' },
          sessionId: { type: 'string', description: 'Optional session ID (defaults to current).' },
        },
        required: ['id'],
      },
      execute: async (args) => {
        const sid = args?.sessionId || 'default';
        const { compiler } = getCompiler(sid);
        const node = compiler.graph.expand(args?.id, {
          symbol: args?.symbol,
          startLine: args?.startLine,
          endLine: args?.endLine,
        });
        if (!node) {
          return { ok: false, error: `SOGR node "${args?.id}" not found.` };
        }
        return { ok: true, ...node };
      },
    });

    targetCtx.tools.register({
      name: 'sogr_stats',
      description:
        'Inspect current Semantic Object Graph statistics and cumulative token / prefix-cache savings.',
      parameters: {
        type: 'object',
        properties: {
          sessionId: { type: 'string', description: 'Optional session ID (defaults to current).' },
        },
      },
      execute: async (args) => {
        const sid = args?.sessionId || 'default';
        const { compiler, tel } = getCompiler(sid);
        return {
          ...compiler.graph.getStats(),
          epoch: compiler.epoch,
          cumulativeRawTokens: tel.totalRaw,
          cumulativeCompiledTokens: tel.totalCompiled,
          cumulativeCacheHitTokens: tel.totalCacheHit,
        };
      },
    });
  }

  if (config.registerTools) {
    if (typeof ctx.inject === 'function') {
      ctx.inject(['tools'], (subCtx) => registerSogrTools(subCtx));
    } else {
      registerSogrTools(ctx);
    }
  }

  // 4. Register reversible cleanup effect for Cordis hot-reload/unload
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => {
      compilers.clear();
      telemetry.clear();
    });
  }
}

export {
  ContextCompiler,
  SemanticObjectGraph,
  estimateTokens,
  estimateMessagesTokens,
  computePrefixCacheHit,
};
