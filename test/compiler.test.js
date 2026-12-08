import test from 'node:test';
import assert from 'node:assert/strict';
import * as plugin from '../src/index.js';
import {
  apply,
  inject,
  DEFAULT_CONFIG,
  resolveConfig,
  messageText,
  ContextCompiler,
  SemanticObjectGraph,
  computePrefixCacheHit,
  estimateTokens,
} from '../src/index.js';

/** Minimal Cordis-shaped context that records registrations. */
function mockContext() {
  const listeners = new Map();
  const tools = new Map();
  const effects = [];
  return {
    listeners,
    tools,
    effects,
    ctx: {
      logger: () => ({ warn() {}, info() {}, error() {}, debug() {} }),
      on(event, handler) {
        if (!listeners.has(event)) listeners.set(event, []);
        listeners.get(event).push(handler);
      },
      tools: {
        register(definition) {
          // Mirror DSH's own register() contract checks.
          if (!definition.output || typeof definition.output.render !== 'function') {
            throw new TypeError(`tool "${definition.name}" must declare output { schema, render }`);
          }
          if (definition.parameters?.type !== 'object') {
            throw new TypeError(`tool "${definition.name}" parameters must be an object-rooted JSON Schema`);
          }
          tools.set(definition.name, definition);
        },
      },
      effect(fn) {
        effects.push(fn());
      },
    },
  };
}

/** Run a waterfall the way Cordis does, so signature bugs surface. */
async function waterfall(handlers, args, inner) {
  const run = async (index) => {
    const handler = handlers[index];
    if (!handler) return inner();
    return handler(...args, () => run(index + 1));
  };
  return run(0);
}

const textBlock = (text) => [{ type: 'text', text }];
const userMessage = (text) => ({ id: `m_${text}`, role: 'user', content: textBlock(text), source: { kind: 'user' } });
const toolMessage = (text) => ({ id: `t_${text.length}`, role: 'tool', content: textBlock(text), source: { kind: 'tool' } });
/** Read a simulated message's text whether it uses blocks or a plain string. */
const contentText = (message) => messageText(message);

test('1. post-execute uses (exec, result, next) and never swallows the decision', async () => {
  const { ctx, listeners } = mockContext();
  apply(ctx, { mode: 'sogr-epoch' });

  const exec = { name: 'read', arguments: { file_path: 'a.py' } };
  const result = { isError: false, value: 'def foo():\n    return 1\n', content: textBlock('def foo():') };

  const decision = await waterfall(listeners.get('tools/post-execute'), [exec, result], async () => ({ kind: 'accept' }));

  // The regression: a two-parameter listener returned undefined and crashed
  // the real pipeline on `decision.additionalContexts`.
  assert.deepEqual(decision, { kind: 'accept' });
});

test('2. post-execute compacts a large read into its outline (accept decision)', async () => {
  const { ctx, listeners } = mockContext();
  apply(ctx, { mode: 'sogr-epoch', outlineThresholdLines: 5 });

  // A body whose per-symbol payload dominates, so the outline is genuinely
  // smaller than the source (a 40-line one-liner file would not be).
  const body = Array.from({ length: 12 }, (_, i) =>
    [`def fn_${i}(x):`, ...Array.from({ length: 20 }, (_, j) => `    v_${j} = x + ${i * 100 + j}`), '    return v_19'].join('\n'),
  ).join('\n');

  const decision = await waterfall(
    listeners.get('tools/post-execute'),
    [{ name: 'read', arguments: { file_path: 'big.py' } }, { isError: false, value: body, content: textBlock(body) }],
    async () => ({ kind: 'accept' }),
  );

  assert.equal(decision.kind, 'accept');
  assert.match(decision.content[0].text, /OUTLINE file="big\.py"/);
  assert.ok(estimateTokens(decision.content[0].text) < estimateTokens(body));
});

test('3. pre-step keeps a rejection decision intact', async () => {
  const { ctx, listeners } = mockContext();
  apply(ctx, { mode: 'sogr-epoch' });
  const decision = await waterfall(
    listeners.get('agent/pre-step'),
    [{ agent: { id: 'a' }, turn: 1, messages: [] }],
    async () => ({ kind: 'reject' }),
  );
  assert.deepEqual(decision, { kind: 'reject' });
});

test('4. pre-step never rewrites the messages it receives', async () => {
  const { ctx, listeners } = mockContext();
  apply(ctx, { mode: 'sogr-epoch', outlineThresholdLines: 5 });

  const body = Array.from({ length: 40 }, (_, i) => `def related_fn_${i}(): return ${i}`).join('\n');
  await waterfall(
    listeners.get('tools/post-execute'),
    [{ name: 'read', arguments: { file_path: 'big.py' } }, { isError: false, value: body, content: textBlock(body) }],
    async () => ({ kind: 'accept' }),
  );

  // pre-step only sees this step's claimed messages; it must pass them through
  // byte-for-byte, because they may already be part of the cached prefix.
  const decision = await waterfall(
    listeners.get('agent/pre-step'),
    [{ agent: { id: 'agent-1' }, turn: 1, messages: [] }],
    async () => ({ kind: 'enter', messages: [toolMessage(body)] }),
  );
  assert.equal(decision.kind, 'enter');
  assert.equal(contentText(decision.messages[0]), body);
});

test('5. Plugin exports a Cordis-compatible shape', () => {
  assert.equal(typeof plugin.apply, 'function');
  assert.equal(plugin.name, 'sogr-context-compiler');
  assert.deepEqual([...inject], ['tools']);
  // `Config` must stay absent: Cordis would otherwise apply Standard Schema
  // validation to loader config we already normalize ourselves.
  assert.ok(!('Config' in plugin), 'must not export Config');
});

test('6. Tool definitions use the native DSH contract', async () => {
  const { ctx, tools } = mockContext();
  apply(ctx, { mode: 'sogr-epoch' });

  assert.ok(tools.has('sogr_expand'));
  assert.ok(tools.has('sogr_stats'));

  const expand = tools.get('sogr_expand');
  assert.equal(expand.parameters.type, 'object');
  assert.deepEqual(expand.parameters.required, ['id']);
  assert.equal(expand.parameters.properties.id.type, 'string');
  assert.equal(expand.output.schema.type, 'string');

  const value = await expand.execute({ id: 'file_999' }, {});
  assert.equal(JSON.parse(value).ok, false);
  assert.deepEqual(expand.output.render({}, value), [{ type: 'text', text: value }]);

  const stats = JSON.parse(await tools.get('sogr_stats').execute({}, {}));
  assert.equal(typeof stats.totalNodes, 'number');
});

test('7. Superseding: a v2 body supersedes v1 and v1 compacts to a stub', () => {
  const compiler = new ContextCompiler({ mode: 'sogr-epoch', triggerTokens: 0, repairIntervalK: 1, keepRecentTurns: 3 });
  const v1 = Array.from({ length: 80 }, (_, i) => `def line_${i}(): return ${i}`).join('\n');
  const v2 = Array.from({ length: 80 }, (_, i) => `def line_${i}(): return ${i * 2}`).join('\n');

  const n1 = compiler.ingestToolExecution({ toolName: 'read', args: { file_path: 'src/a.py' }, output: v1, turn: 0, messageIndex: 1 });
  const n2 = compiler.ingestToolExecution({ toolName: 'edit', args: { file_path: 'src/a.py', new_string: v2 }, output: 'ok', turn: 1, messageIndex: 3 });

  const res = compiler.compile([
    userMessage('read a.py'), toolMessage(v1), userMessage('update a.py'), toolMessage(v2),
  ], { turn: 1, query: 'verify a.py' });

  assert.equal(compiler.graph.nodes.get(n1.id).status, 'superseded');
  assert.equal(compiler.graph.nodes.get(n2.id).status, 'active');
  assert.match(contentText(res.messages[1]), new RegExp(`SUPERSEDED by ${n2.id}`));
  assert.equal(contentText(res.messages[3]), v2);
});

test('8. Dirty subgraph propagation keeps importers in the working set', () => {
  const graph = new SemanticObjectGraph();
  graph.upsertFile('pkg/a.py', 'def compute():\n    return 42\n', 0, 'read');
  const bNode = graph.upsertFile('pkg/b.py', 'from pkg.a import compute\n\ndef run():\n    return compute() + 1\n', 0, 'read');
  const cNode = graph.upsertFile('pkg/unrelated.py', 'def helper():\n    return "ok"\n', 0, 'read');
  const aV2 = graph.upsertFile('pkg/a.py', 'def compute():\n    return 99\n', 1, 'edit');

  const dirty = graph.getDirtySubgraph([aV2.id], 2);
  assert.ok(dirty.has(aV2.id));
  assert.ok(dirty.has(bNode.id), 'b.py imports a.py');
  assert.ok(!dirty.has(cNode.id), 'unrelated.py stays clean');
});

test('9. Reversible expansion returns the exact original bytes', () => {
  const graph = new SemanticObjectGraph();
  const original = 'Traceback (most recent call last):\n  File "run.py", line 12\nValueError: bad shape\n' + 'detail\n'.repeat(60);
  const cmdNode = graph.recordCommand('python run.py', original, 1, 0);
  graph.recordCommand('python run.py', 'PASSED 10/10 tests', 0, 2);

  assert.equal(graph.nodes.get(cmdNode.id).status, 'superseded');
  const expanded = graph.expand(cmdNode.id);
  assert.equal(expanded.content, original);
});

test('10. Unchanged re-reads compact to a reference and keep the prefix intact', () => {
  const compiler = new ContextCompiler({ mode: 'sogr-epoch', repairIntervalK: 10, staleThreshold: 0.5, keepRecentTurns: 3 });
  const body = 'def stable_fn():\n    return 123\n'.repeat(40);

  compiler.ingestToolExecution({ toolName: 'read', args: { file_path: 'stable.py' }, output: body, turn: 0, messageIndex: 1 });
  const res0 = compiler.compile([userMessage('read stable.py'), toolMessage(body)], { turn: 0 });
  assert.equal(contentText(res0.messages[1]), body);

  const dup = compiler.ingestToolExecution({ toolName: 'read', args: { file_path: 'stable.py' }, output: body, turn: 1, messageIndex: 3 });
  assert.ok(dup.isDuplicateOf);

  const res1 = compiler.compile([
    userMessage('read stable.py'), toolMessage(body), userMessage('read again'), toolMessage(body),
  ], { turn: 1 });
  assert.equal(res1.stats.recompiled, false);
  assert.match(contentText(res1.messages[3]), /UNCHANGED from/);
  assert.equal(computePrefixCacheHit(res0.messages, res1.messages), res0.stats.compiledTokens - 3);
});

test('11. Large-file outline ingress plus targeted symbol and line expansion', () => {
  const compiler = new ContextCompiler({ mode: 'sogr-epoch', outlineThresholdLines: 120, triggerTokens: 48000 });
  const blocks = [];
  for (let i = 0; i < 6; i++) {
    blocks.push(`def ${i === 3 ? 'target_fn' : `helper_${i}`}(x):`);
    for (let j = 0; j < 26; j++) blocks.push(`    val_${j} = x + ${i * 100 + j}`);
    blocks.push('    return val_25');
  }
  const bigPy = blocks.join('\n');

  const node = compiler.ingestToolExecution({ toolName: 'read', args: { file_path: 'big_module.py' }, output: bigPy, turn: 0, messageIndex: 1 });
  assert.equal(node.useOutlineOnIngress, true);

  const compiled = compiler.compile([userMessage('read big_module.py'), toolMessage(bigPy)], { turn: 0 });
  assert.match(contentText(compiled.messages[1]), /OUTLINE file="big_module\.py"/);
  assert.match(contentText(compiled.messages[1]), /def target_fn\(x\)/);

  const sym = compiler.graph.expand(node.id, { symbol: 'target_fn' });
  assert.equal(sym.symbol, 'target_fn');
  assert.ok(!sym.content.includes('def helper_0'));

  const lines = compiler.graph.expand(node.id, { startLine: 1, endLine: 5 });
  assert.equal(lines.startLine, 1);
  assert.equal(lines.endLine, 5);
});

test('12. planIngress compacts a large read but never an error result', () => {
  const compiler = new ContextCompiler({ mode: 'sogr-epoch', outlineThresholdLines: 5, ingressTokenBudget: 50 });
  const body = Array.from({ length: 60 }, (_, i) => `def fn_${i}(): return ${i}`).join('\n');

  const readNode = compiler.ingestToolExecution({ toolName: 'read', args: { file_path: 'big.py' }, output: body, turn: 0 });
  const readPlan = compiler.planIngress(readNode, textBlock(body));
  assert.ok(readPlan, 'a large read must be replaced by its outline');
  assert.ok(estimateTokens(readPlan[0].text) < estimateTokens(body));

  const errNode = compiler.ingestToolExecution({ toolName: 'bash', args: { command: 'pytest' }, output: 'Traceback\n'.repeat(80), exitCode: 1, turn: 1 });
  assert.equal(compiler.planIngress(errNode, textBlock('Traceback\n'.repeat(80))), null, 'failures stay verbatim');

  // Small results are never touched.
  const smallNode = compiler.ingestToolExecution({ toolName: 'bash', args: { command: 'ls' }, output: 'a.py\nb.py', exitCode: 0, turn: 2 });
  assert.equal(compiler.planIngress(smallNode, textBlock('a.py\nb.py')), null);
});

test('13. High-water-mark gating skips repair below triggerTokens', () => {
  const compiler = new ContextCompiler({ mode: 'sogr-epoch', triggerTokens: 600, repairIntervalK: 1, staleThreshold: 0.1, keepRecentTurns: 1 });
  const smallV1 = 'a = 1\n'.repeat(30);
  const smallV2 = 'a = 2\n'.repeat(30);
  const filler = 'z = 99; '.repeat(250);

  compiler.ingestToolExecution({ toolName: 'read', args: { file_path: 'x.py' }, output: smallV1, turn: 0, messageIndex: 1 });
  const m0 = [userMessage('read x.py'), toolMessage(smallV1)];
  assert.equal(compiler.compile(m0, { turn: 0 }).stats.recompiled, true);

  compiler.ingestToolExecution({ toolName: 'edit', args: { file_path: 'x.py', content: smallV2 }, output: smallV2, turn: 1, messageIndex: 3 });
  const m1 = [...m0, userMessage('edit x.py'), toolMessage(smallV2)];
  const r1 = compiler.compile(m1, { turn: 1 });
  assert.equal(r1.stats.recompiled, false);
  assert.equal(contentText(r1.messages[1]), smallV1);

  compiler.ingestToolExecution({ toolName: 'read', args: { file_path: 'y.py' }, output: filler, turn: 2, messageIndex: 5 });
  const r2 = compiler.compile([...m1, userMessage('read y.py'), toolMessage(filler)], { turn: 2 });
  assert.equal(r2.stats.recompiled, true);
  assert.match(contentText(r2.messages[1]), /SUPERSEDED/);
});

test('14. dependencyProvider keeps 1-hop dependents alive during repair', () => {
  const compiler = new ContextCompiler({
    mode: 'sogr-epoch',
    triggerTokens: 0,
    repairIntervalK: 1,
    keepRecentTurns: 1,
    dependencyProvider: {
      getDependents: (filePath) => (filePath === 'core.py' ? ['consumer.py'] : []),
      getDependencies: (filePath) => (filePath === 'consumer.py' ? ['core.py'] : []),
    },
  });

  const coreV1 = 'def api():\n    return 1\n'.repeat(20);
  const consumerCode = '# uses core\nprint("consumer")\n'.repeat(20);
  const noiseCode = '# unrelated\nprint("noise")\n'.repeat(20);
  const coreV2 = 'def api():\n    return 2\n'.repeat(20);

  compiler.ingestToolExecution({ toolName: 'read', args: { file_path: 'core.py' }, output: coreV1, turn: 0, messageIndex: 1 });
  compiler.ingestToolExecution({ toolName: 'read', args: { file_path: 'consumer.py' }, output: consumerCode, turn: 0, messageIndex: 3 });
  compiler.ingestToolExecution({ toolName: 'read', args: { file_path: 'noise.py' }, output: noiseCode, turn: 0, messageIndex: 5 });
  compiler.ingestToolExecution({ toolName: 'edit', args: { file_path: 'core.py', content: coreV2 }, output: coreV2, turn: 2, messageIndex: 7 });

  const res = compiler.compile([
    userMessage('read core'), toolMessage(coreV1),
    userMessage('read consumer'), toolMessage(consumerCode),
    userMessage('read noise'), toolMessage(noiseCode),
    userMessage('edit core'), toolMessage(coreV2),
  ], { turn: 2, forceRecompile: true });

  assert.match(contentText(res.messages[1]), /SUPERSEDED/);
  assert.equal(contentText(res.messages[3]), consumerCode);
  assert.match(contentText(res.messages[5]), /call sogr_expand/);
  assert.equal(contentText(res.messages[7]), coreV2);
});

test('15. resolveConfig normalizes untrusted loader input', () => {
  assert.equal(resolveConfig(undefined).mode, DEFAULT_CONFIG.mode);
  assert.equal(resolveConfig({ mode: 'bogus' }).mode, 'sogr-epoch');
  assert.equal(resolveConfig({ triggerTokens: -5 }).triggerTokens, DEFAULT_CONFIG.triggerTokens);
  assert.equal(resolveConfig({ triggerTokens: '1024' }).triggerTokens, 1024);
  assert.equal(resolveConfig({ registerTools: 0 }).registerTools, false);
  assert.equal(resolveConfig([]).mode, DEFAULT_CONFIG.mode);
});

test('16. Unload releases per-session state', async () => {
  const { ctx, listeners, effects } = mockContext();
  apply(ctx, { mode: 'sogr-epoch' });
  const body = 'def a():\n    return 1\n'.repeat(20);

  await waterfall(
    listeners.get('tools/post-execute'),
    [{ name: 'read', arguments: { file_path: 'a.py' } }, { isError: false, value: body, content: textBlock(body) }],
    async () => ({ kind: 'accept' }),
  );

  for (const dispose of effects) dispose();

  const decision = await waterfall(
    listeners.get('agent/pre-step'),
    [{ agent: { id: 'agent-1' }, turn: 1, messages: [] }],
    async () => ({ kind: 'enter', messages: [toolMessage(body)] }),
  );
  assert.equal(contentText(decision.messages[0]), body, 'state cleared, so nothing is rewritten');
});

test('17. Cache hit rate comes from provider usage, never from a fabricated estimate', async () => {
  const { ctx, tools } = mockContext();
  apply(ctx, { mode: 'sogr-epoch' });

  // No tokenMeter service at all: the metric must be null, not 0.
  const noMeter = JSON.parse(await tools.get('sogr_stats').execute({}, { agent: { id: 'a1', session: {} } }));
  assert.equal(noMeter.cacheHitRate, null);
  assert.equal(noMeter.providerUsage, null);

  // A mounted tokenMeter reporting real provider cache accounting.
  ctx.get = (name) => (name === 'tokenMeter' ? {
    measure: () => ({
      baseline: {
        kind: 'usage',
        usage: { inputTokens: 100, outputTokens: 50, cacheReadTokens: 900, cacheWriteTokens: 0 },
      },
    }),
  } : undefined);

  const stats = JSON.parse(await tools.get('sogr_stats').execute({}, { agent: { id: 'a1', session: {} } }));
  assert.equal(stats.providerUsage.cacheReadTokens, 900);
  assert.equal(stats.providerUsage.inputTokens, 100);
  // billed prompt = 100 uncached + 900 cached; hit rate = 900 / 1000
  assert.equal(stats.cacheHitRate, 0.9);
});

test('18. An anchored estimate (not provider usage) is reported as null, not 0%', async () => {
  const { ctx, tools } = mockContext();
  apply(ctx, { mode: 'sogr-epoch' });
  // `baseline.kind === 'estimated'` means DSH has no provider usage yet.
  ctx.get = (name) => (name === 'tokenMeter' ? {
    measure: () => ({ baseline: { kind: 'estimated', tokens: 1234 } }),
  } : undefined);

  const stats = JSON.parse(await tools.get('sogr_stats').execute({}, { agent: { id: 'a1', session: {} } }));
  assert.equal(stats.cacheHitRate, null, 'unknown is reported as null, never as a misleading 0');
  assert.equal(stats.providerUsage, null);
});

test('18b. A provider that omits cache buckets yields null, not a fake 0%', async () => {
  // This is the real `magpie` gateway shape: only input/output/total.
  const { ctx, tools } = mockContext();
  apply(ctx, { mode: 'sogr-epoch' });
  ctx.get = (name) => (name === 'tokenMeter' ? {
    measure: () => ({
      baseline: {
        kind: 'usage',
        usage: { inputTokens: 233770, outputTokens: 88, totalTokens: 233858 },
      },
    }),
  } : undefined);

  const stats = JSON.parse(await tools.get('sogr_stats').execute({}, { agent: { id: 'a1', session: {} } }));
  assert.equal(stats.cacheHitRate, null, 'a missing cache bucket is unknown, not 0%');
  assert.equal(stats.providerUsage.cacheReported, false);
  assert.equal(stats.providerUsage.cacheReadTokens, null);
  assert.equal(stats.providerUsage.inputTokens, 233770);
  assert.match(stats.cacheNote, /cannot be measured here/);
});

test('18c. A provider that reports zero cached tokens is a genuine 0%', async () => {
  const { ctx, tools } = mockContext();
  apply(ctx, { mode: 'sogr-epoch' });
  ctx.get = (name) => (name === 'tokenMeter' ? {
    measure: () => ({
      baseline: {
        kind: 'usage',
        usage: { inputTokens: 500, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 },
      },
    }),
  } : undefined);

  const stats = JSON.parse(await tools.get('sogr_stats').execute({}, { agent: { id: 'a1', session: {} } }));
  assert.equal(stats.cacheHitRate, 0, 'a reported zero is a real 0%');
  assert.equal(stats.providerUsage.cacheReported, true);
  assert.match(stats.cacheNote, /real 0%/);
});

test('19. sogr_stats reports the plugin\'s own ingress savings', async () => {
  const { ctx, listeners, tools } = mockContext();
  apply(ctx, { mode: 'sogr-epoch', outlineThresholdLines: 5 });

  const body = Array.from({ length: 12 }, (_, i) =>
    [`def fn_${i}(x):`, ...Array.from({ length: 20 }, (_, j) => `    v_${j} = x + ${i * 100 + j}`), '    return v_19'].join('\n'),
  ).join('\n');

  await waterfall(
    listeners.get('tools/post-execute'),
    [
      { name: 'read', arguments: { file_path: 'big.py' }, agent: { id: 'a1' } },
      { isError: false, value: body, content: textBlock(body) },
    ],
    async () => ({ kind: 'accept' }),
  );

  const stats = JSON.parse(await tools.get('sogr_stats').execute({}, { agent: { id: 'a1' } }));
  assert.equal(stats.compactedResults, 1);
  assert.ok(stats.savedTokens > 0, 'ingress compaction must report the tokens it removed');
});

test('20. post-execute chains next(), preserves additionalContexts and downstream rejections, and sets apply.inject', async () => {
  assert.deepEqual(apply.inject, ['tools']);

  const { ctx, listeners } = mockContext();
  apply(ctx, { mode: 'sogr-epoch', outlineThresholdLines: 5 });

  const body = Array.from({ length: 12 }, (_, i) =>
    [`def fn_${i}(x):`, ...Array.from({ length: 20 }, (_, j) => `    v_${j} = x + ${i * 100 + j}`), '    return v_19'].join('\n'),
  ).join('\n');

  let downstreamCalled = false;
  const accepted = await waterfall(
    listeners.get('tools/post-execute'),
    [{ name: 'read', arguments: { file_path: 'chain.py' } }, { isError: false, value: body, content: textBlock(body) }],
    async () => {
      downstreamCalled = true;
      return { kind: 'accept', additionalContexts: ['policy-note'] };
    },
  );
  assert.equal(downstreamCalled, true, 'must always invoke downstream next() even when compacting');
  assert.equal(accepted.kind, 'accept');
  assert.deepEqual(accepted.additionalContexts, ['policy-note']);
  assert.match(accepted.content[0].text, /OUTLINE file="chain\.py"/);

  const rejected = await waterfall(
    listeners.get('tools/post-execute'),
    [{ name: 'read', arguments: { file_path: 'blocked.py' } }, { isError: false, value: body, content: textBlock(body) }],
    async () => ({ kind: 'reject', reason: 'blocked by downstream policy' }),
  );
  assert.deepEqual(rejected, { kind: 'reject', reason: 'blocked by downstream policy' });
});
