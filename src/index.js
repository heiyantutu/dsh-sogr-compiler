import { ContextCompiler } from './compiler.js';
import { SemanticObjectGraph } from './graph.js';
import { computePrefixCacheHit, estimateMessagesTokens, estimateTokens } from './tokenizer.js';

let defineTool = (def) => def;
try {
  const dshTools = await import('@deepseek-ai/dsh-tools');
  if (typeof dshTools?.defineTool === 'function') {
    defineTool = dshTools.defineTool;
  }
} catch {
  // Fallback when running outside DeepSeek Harness (e.g. unit tests)
}

export const name = 'sogr-context-compiler';

export const inject = [];

export const DefaultConfig = {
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

function validateConfig(raw) {
  if (raw != null && (typeof raw !== 'object' || Array.isArray(raw))) {
    return { issues: [{ message: 'Config must be an object' }] };
  }
  const input = raw || {};
  const mode = input.mode ?? DefaultConfig.mode;
  if (mode !== 'raw' && mode !== 'sogr-epoch') {
    return { issues: [{ message: `Invalid mode "${mode}", expected "raw" or "sogr-epoch"`, path: ['mode'] }] };
  }

  const num = (val, fallback, min = 0) => {
    if (val === undefined) return fallback;
    const n = Number(val);
    return Number.isFinite(n) && n >= min ? n : fallback;
  };

  return {
    value: {
      mode,
      triggerTokens: num(input.triggerTokens, DefaultConfig.triggerTokens, 0),
      outlineThresholdLines: num(input.outlineThresholdLines, DefaultConfig.outlineThresholdLines, 1),
      repairIntervalK: num(input.repairIntervalK, DefaultConfig.repairIntervalK, 1),
      staleThreshold: num(input.staleThreshold, DefaultConfig.staleThreshold, 0),
      keepRecentTurns: num(input.keepRecentTurns, DefaultConfig.keepRecentTurns, 0),
      maxCommandSummaryLines: num(input.maxCommandSummaryLines, DefaultConfig.maxCommandSummaryLines, 1),
      cacheHitCostRatio: num(input.cacheHitCostRatio, DefaultConfig.cacheHitCostRatio, 0),
      registerTools: input.registerTools === undefined ? DefaultConfig.registerTools : Boolean(input.registerTools),
      dependencyProvider: input.dependencyProvider ?? DefaultConfig.dependencyProvider,
    },
  };
}

/**
 * Standard Schema v1 + callable Config validator required by Cordis.
 * @param {any} [raw]
 */
export function Config(raw) {
  const res = validateConfig(raw);
  if (res.issues) {
    throw new TypeError(res.issues[0].message);
  }
  return res.value;
}

Config['~standard'] = {
  version: 1,
  vendor: 'dsh-sogr-compiler',
  validate: validateConfig,
};

Config.validate = (raw) => Config(raw);

/**
 * Cordis / DeepSeek Harness (`dsh`) plugin entry point.
 * Hooks into `tools/post-execute` and `agent/pre-step`, and reactively registers
 * `sogr_expand` and `sogr_stats` tools when `tools` mounts.
 *
 * @param {any} ctx Cordis context
 * @param {Partial<typeof DefaultConfig>} [userConfig]
 */
export function apply(ctx, userConfig = {}) {
  const parsed = validateConfig(userConfig);
  const config = parsed.value || { ...DefaultConfig };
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
    try {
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
    } catch (err) {
      ctx.logger?.warn?.('[sogr-context-compiler] tools/post-execute error:', err);
    }

    if (typeof next === 'function') {
      return next();
    }
  });

  // 2. Compile session messages before each LLM invocation
  ctx.on('agent/pre-step', async (step, next) => {
    try {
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
    } catch (err) {
      ctx.logger?.warn?.('[sogr-context-compiler] agent/pre-step error:', err);
    }

    if (typeof next === 'function') {
      return next();
    }
    return step;
  });

  // 3. Register reversible expansion & inspection tools reactively when `tools` mounts
  function registerSogrTools(targetCtx) {
    if (!targetCtx?.tools || typeof targetCtx.tools.register !== 'function') return;
    try {
      targetCtx.tools.register(
        defineTool({
          name: 'sogr_expand',
          description:
            'Losslessly retrieve the full content (or a specific symbol / line range) of a Semantic Object Graph node by its ID (e.g. "file_1" or "cmd_2").',
          parameters: {
            id: {
              type: 'string',
              required: true,
              description: 'Node ID shown in the [sogr:...] stub or outline.',
            },
            symbol: {
              type: 'string',
              description: 'Optional function/class/heading name to expand selectively.',
            },
            startLine: {
              type: 'number',
              description: 'Optional 1-based start line number.',
            },
            endLine: {
              type: 'number',
              description: 'Optional 1-based end line number.',
            },
            sessionId: {
              type: 'string',
              description: 'Optional session ID (defaults to current).',
            },
          },
          output: {
            schema: { type: 'string' },
            render: (_args, value) => [{ type: 'text', text: String(value ?? '') }],
          },
          async execute(args) {
            const sid = args?.sessionId || 'default';
            const { compiler } = getCompiler(sid);
            const node = compiler.graph.expand(args?.id, {
              symbol: args?.symbol,
              startLine: args?.startLine,
              endLine: args?.endLine,
            });
            if (!node) {
              return JSON.stringify({ ok: false, error: `SOGR node "${args?.id}" not found.` });
            }
            return JSON.stringify({ ok: true, ...node });
          },
        })
      );

      targetCtx.tools.register(
        defineTool({
          name: 'sogr_stats',
          description:
            'Inspect current Semantic Object Graph statistics and cumulative token / prefix-cache savings.',
          parameters: {
            sessionId: {
              type: 'string',
              description: 'Optional session ID (defaults to current).',
            },
          },
          output: {
            schema: { type: 'string' },
            render: (_args, value) => [{ type: 'text', text: String(value ?? '') }],
          },
          async execute(args) {
            const sid = args?.sessionId || 'default';
            const { compiler, tel } = getCompiler(sid);
            return JSON.stringify({
              ...compiler.graph.getStats(),
              epoch: compiler.epoch,
              cumulativeRawTokens: tel.totalRaw,
              cumulativeCompiledTokens: tel.totalCompiled,
              cumulativeCacheHitTokens: tel.totalCacheHit,
            });
          },
        })
      );
    } catch (err) {
      ctx.logger?.warn?.('[sogr-context-compiler] tool registration failed:', err);
    }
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
