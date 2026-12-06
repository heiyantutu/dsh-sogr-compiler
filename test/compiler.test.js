import test from 'node:test';
import assert from 'node:assert/strict';
import {
  apply,
  inject,
  Config,
  DefaultConfig,
  ContextCompiler,
  SemanticObjectGraph,
  computePrefixCacheHit,
  estimateTokens,
} from '../src/index.js';

test('1. Superseding: reading and editing a file marks v1 superseded and keeps v2 verbatim', () => {
  const compiler = new ContextCompiler({ mode: 'sogr-epoch', triggerTokens: 0, repairIntervalK: 1, keepRecentTurns: 3 });
  const v1Content = Array.from({ length: 80 }, (_, i) => `def line_${i}(): return ${i}`).join('\n');
  const v2Content = Array.from({ length: 80 }, (_, i) => `def line_${i}(): return ${i * 2}`).join('\n');

  const n1 = compiler.ingestToolExecution({
    toolName: 'read_file',
    args: { path: 'src/a.py' },
    output: v1Content,
    turn: 0,
    messageIndex: 1,
  });
  const n2 = compiler.ingestToolExecution({
    toolName: 'edit_file',
    args: { path: 'src/a.py', content: v2Content },
    output: v2Content,
    turn: 1,
    messageIndex: 3,
  });

  const messages = [
    { role: 'user', content: 'read a.py' },
    { role: 'tool', content: v1Content },
    { role: 'user', content: 'update a.py' },
    { role: 'tool', content: v2Content },
  ];

  const res = compiler.compile(messages, { turn: 1, query: 'verify a.py' });
  assert.equal(compiler.graph.nodes.get(n1.id).status, 'superseded');
  assert.equal(compiler.graph.nodes.get(n2.id).status, 'active');
  assert.match(res.messages[1].content, new RegExp(`SUPERSEDED by ${n2.id}`));
  assert.equal(res.messages[3].content, v2Content);
  assert.ok(res.stats.savedTokens > 0);
});

test('2. Dirty subgraph propagation: editing a.py pulls dependent b.py into dirty set', () => {
  const graph = new SemanticObjectGraph();
  const aNode = graph.upsertFile(
    'pkg/a.py',
    'def compute():\n    return 42\n',
    0,
    'read'
  );
  const bNode = graph.upsertFile(
    'pkg/b.py',
    'from pkg.a import compute\n\ndef run():\n    return compute() + 1\n',
    0,
    'read'
  );
  const cNode = graph.upsertFile(
    'pkg/unrelated.py',
    'def helper():\n    return "ok"\n',
    0,
    'read'
  );

  const aNodeV2 = graph.upsertFile(
    'pkg/a.py',
    'def compute():\n    return 99\n',
    1,
    'edit'
  );

  const dirty = graph.getDirtySubgraph([aNodeV2.id], 2);
  assert.ok(dirty.has(aNodeV2.id));
  assert.ok(dirty.has(bNode.id), 'b.py imports a.py and must be in dirty subgraph');
  assert.ok(!dirty.has(cNode.id), 'unrelated.py should not be dirtied');
  assert.equal(graph.nodes.get(aNode.id).status, 'superseded');
});

test('3. Reversible expansion: graph.expand returns exact original content of compacted node', () => {
  const graph = new SemanticObjectGraph();
  const original = 'Traceback (most recent call last):\n  File "run.py", line 12\nValueError: bad shape\n' + 'detail\n'.repeat(60);
  const cmdNode = graph.recordCommand('python run.py', original, 1, 0);
  const cmdNode2 = graph.recordCommand('python run.py', 'PASSED 10/10 tests', 0, 2);

  assert.equal(graph.nodes.get(cmdNode.id).status, 'superseded');
  assert.equal(graph.nodes.get(cmdNode2.id).status, 'active');

  const expanded = graph.expand(cmdNode.id);
  assert.ok(expanded);
  assert.equal(expanded.content, original);
  assert.equal(expanded.version, 1);
});

test('4. Prefix cache stability: sogr-epoch keeps prefix bit-identical between PGR epochs and compacts on PGR', () => {
  const epoch = new ContextCompiler({ mode: 'sogr-epoch', triggerTokens: 0, outlineThresholdLines: 200, repairIntervalK: 5, staleThreshold: 0.9, keepRecentTurns: 2 });

  const bigA = 'x = 1\n'.repeat(120);
  const bigB = 'y = 2\n'.repeat(120);
  const bigA2 = 'x = 99\n'.repeat(120);

  // Turn 0: read bigA
  epoch.ingestToolExecution({ toolName: 'read_file', args: { path: 'a.py' }, output: bigA, turn: 0, messageIndex: 1 });

  const msgsT0 = [
    { role: 'user', content: 'read a.py' },
    { role: 'tool', content: bigA },
  ];
  const epochT0 = epoch.compile(msgsT0, { turn: 0 });
  assert.equal(epochT0.stats.recompiled, true);

  // Turn 1: read bigB
  epoch.ingestToolExecution({ toolName: 'read_file', args: { path: 'b.py' }, output: bigB, turn: 1, messageIndex: 3 });

  const msgsT1 = [
    ...msgsT0,
    { role: 'user', content: 'read b.py' },
    { role: 'tool', content: bigB },
  ];
  const epochT1 = epoch.compile(msgsT1, { turn: 1 });
  assert.equal(epochT1.stats.recompiled, false);

  // Turn 2: edit bigA -> supersedes index 1, but frozen prefix remains bit-identical before PGR
  epoch.ingestToolExecution({ toolName: 'edit_file', args: { path: 'a.py', content: bigA2 }, output: bigA2, turn: 2, messageIndex: 5 });

  const msgsT2 = [
    ...msgsT1,
    { role: 'user', content: 'edit a.py' },
    { role: 'tool', content: bigA2 },
  ];
  const epochT2 = epoch.compile(msgsT2, { turn: 2 });
  assert.equal(epochT2.stats.recompiled, false);

  const epochHit = computePrefixCacheHit(epochT1.messages, epochT2.messages);
  assert.equal(epochHit, epochT1.stats.compiledTokens - 3);
  assert.equal(epochT2.messages[1].content, bigA);

  // Force PGR recompile -> old v1 at index 1 is now compacted
  const epochPgr = epoch.compile(msgsT2, { turn: 2, forceRecompile: true });
  assert.equal(epochPgr.stats.recompiled, true);
  assert.match(epochPgr.messages[1].content, /SUPERSEDED/);
  assert.equal(epochPgr.messages[5].content, bigA2);
});

test('5. Cordis plugin integration: Standard Schema Config, defineTool shape, hooks, and cleanup effect', async () => {
  assert.ok(Array.isArray(inject));
  assert.ok(!inject.includes('optional'));

  // Standard Schema v1 validation check (used by Cordis before apply)
  assert.equal(Config['~standard'].version, 1);
  assert.equal(typeof Config['~standard'].validate, 'function');
  const validCfg = Config['~standard'].validate({ triggerTokens: 32000 });
  assert.equal(validCfg.value.triggerTokens, 32000);
  assert.equal(validCfg.value.mode, DefaultConfig.mode);
  const invalidCfg = Config['~standard'].validate({ mode: 'bad-mode' });
  assert.ok(Array.isArray(invalidCfg.issues) && invalidCfg.issues.length > 0);
  assert.equal(Config({ repairIntervalK: 8 }).repairIntervalK, 8);

  const listeners = new Map();
  const registeredTools = new Map();
  const cleanups = [];
  let injectCalledWith = null;

  const mockCtx = {
    on(event, handler) {
      if (!listeners.has(event)) listeners.set(event, []);
      listeners.get(event).push(handler);
    },
    inject(deps, cb) {
      injectCalledWith = deps;
      cb(mockCtx);
    },
    tools: {
      register(def) {
        registeredTools.set(def.name, def);
      },
    },
    effect(fn) {
      cleanups.push(fn());
    },
  };

  apply(mockCtx, { mode: 'sogr-epoch', triggerTokens: 0, repairIntervalK: 1, keepRecentTurns: 2 });

  assert.deepEqual(injectCalledWith, ['tools']);

  assert.ok(listeners.has('tools/post-execute'));
  assert.ok(listeners.has('agent/pre-step'));
  assert.ok(registeredTools.has('sogr_expand'));
  assert.ok(registeredTools.has('sogr_stats'));

  const fileV1 = 'print("v1")\n'.repeat(50);
  const fileV2 = 'print("v2")\n'.repeat(50);

  for (const h of listeners.get('tools/post-execute')) {
    await h({
      sessionId: 's1',
      toolName: 'read_file',
      args: { path: 'app.py' },
      output: fileV1,
      turn: 0,
      messageIndex: 1,
    });
    await h({
      sessionId: 's1',
      toolName: 'edit_file',
      args: { path: 'app.py', content: fileV2 },
      output: fileV2,
      turn: 1,
      messageIndex: 3,
    });
  }

  const step = {
    sessionId: 's1',
    turn: 1,
    messages: [
      { role: 'user', content: 'read app.py' },
      { role: 'tool', content: fileV1 },
      { role: 'user', content: 'edit app.py' },
      { role: 'tool', content: fileV2 },
    ],
  };

  for (const h of listeners.get('agent/pre-step')) {
    await h(step);
  }

  assert.ok(step.sogrStats.savedTokens > 0);
  assert.match(step.messages[1].content, /SUPERSEDED/);
  assert.equal(step.messages[3].content, fileV2);

  const expandTool = registeredTools.get('sogr_expand');
  const statsTool = registeredTools.get('sogr_stats');
  assert.equal(expandTool.output.schema.type, 'string');
  assert.equal(typeof expandTool.output.render, 'function');

  const expandRaw = await expandTool.execute({
    id: 'file_1',
    sessionId: 's1',
  });
  assert.equal(typeof expandRaw, 'string');
  const expandRes = JSON.parse(expandRaw);
  assert.equal(expandRes.ok, true);
  assert.equal(expandRes.content, fileV1);
  assert.deepEqual(expandTool.output.render({}, expandRaw), [{ type: 'text', text: expandRaw }]);

  const statsRes = JSON.parse(await statsTool.execute({ sessionId: 's1' }));
  assert.equal(statsRes.totalNodes, 2);
  assert.equal(statsRes.supersededNodes, 1);

  // Verify cleanup effect clears state
  for (const cleanup of cleanups) cleanup();
  const afterCleanup = JSON.parse(
    await expandTool.execute({
      id: 'file_1',
      sessionId: 's1',
    })
  );
  assert.equal(afterCleanup.ok, false);
});

test('6. Zero-cache-break ingress deduplication: unchanged re-reads compact without breaking frozen prefix', () => {
  const compiler = new ContextCompiler({
    mode: 'sogr-epoch',
    repairIntervalK: 10,
    staleThreshold: 0.5,
    keepRecentTurns: 3,
  });

  const bigFile = 'def stable_fn():\n    return 123\n'.repeat(40);
  compiler.ingestToolExecution({
    toolName: 'read_file',
    args: { path: 'stable.py' },
    output: bigFile,
    turn: 0,
    messageIndex: 1,
  });

  const msgs0 = [
    { role: 'user', content: 'read stable.py' },
    { role: 'tool', content: bigFile },
  ];
  const res0 = compiler.compile(msgs0, { turn: 0 });
  assert.equal(res0.messages[1].content, bigFile);

  // Turn 1: re-read exact same unchanged file
  const dupNode = compiler.ingestToolExecution({
    toolName: 'read_file',
    args: { path: 'stable.py' },
    output: bigFile,
    turn: 1,
    messageIndex: 3,
  });
  assert.ok(dupNode.isDuplicateOf);

  const msgs1 = [
    ...msgs0,
    { role: 'user', content: 'read stable.py again' },
    { role: 'tool', content: bigFile },
  ];
  const res1 = compiler.compile(msgs1, { turn: 1 });
  assert.equal(res1.stats.recompiled, false);
  assert.match(res1.messages[3].content, /UNCHANGED from/);

  // Prefix from turn 0 must be 100% preserved
  const hit = computePrefixCacheHit(res0.messages, res1.messages);
  assert.equal(hit, res0.stats.compiledTokens - 3);
});

test('7. Large-file skeleton ingress + targeted sogr_expand(symbol / line range)', () => {
  const compiler = new ContextCompiler({
    mode: 'sogr-epoch',
    outlineThresholdLines: 120,
    triggerTokens: 48000,
  });

  const blocks = [];
  for (let i = 0; i < 6; i++) {
    const fnName = i === 3 ? 'target_fn' : `helper_${i}`;
    blocks.push(`def ${fnName}(x):`);
    for (let j = 0; j < 26; j++) {
      blocks.push(`    val_${j} = x + ${i * 100 + j}`);
    }
    blocks.push(`    return val_25`);
  }
  const bigPy = blocks.join('\n'); // 168 lines > 120

  const node = compiler.ingestToolExecution({
    toolName: 'read_file',
    args: { path: 'big_module.py' },
    output: bigPy,
    turn: 0,
    messageIndex: 1,
  });

  assert.equal(node.useOutlineOnIngress, true);

  const msgs = [
    { role: 'user', content: 'read big_module.py' },
    { role: 'tool', content: bigPy },
  ];
  const compiled = compiler.compile(msgs, { turn: 0 });
  assert.match(compiled.messages[1].content, /OUTLINE file="big_module\.py"/);
  assert.match(compiled.messages[1].content, /def target_fn\(x\)/);
  assert.ok(compiled.stats.compiledTokens < compiled.stats.rawTokens * 0.4);

  // Targeted symbol expansion
  const symSlice = compiler.graph.expand(node.id, { symbol: 'target_fn' });
  assert.ok(symSlice);
  assert.equal(symSlice.symbol, 'target_fn');
  assert.match(symSlice.content, /def target_fn\(x\):/);
  assert.ok(!symSlice.content.includes('def helper_0'));

  // Targeted line-range expansion
  const lineSlice = compiler.graph.expand(node.id, { startLine: 1, endLine: 5 });
  assert.ok(lineSlice);
  assert.equal(lineSlice.startLine, 1);
  assert.equal(lineSlice.endLine, 5);
  assert.match(lineSlice.content, /^1: def helper_0\(x\):/m);
});

test('8. High-water-mark PGR gating: skips prefix recompile below triggerTokens and fires above it', () => {
  const compiler = new ContextCompiler({
    mode: 'sogr-epoch',
    triggerTokens: 600,
    repairIntervalK: 1,
    staleThreshold: 0.1,
    keepRecentTurns: 1,
  });

  const smallV1 = 'a = 1\n'.repeat(30); // ~120 tokens
  const smallV2 = 'a = 2\n'.repeat(30);
  const bigFiller = 'z = 99; '.repeat(250); // single line > 600 tokens, not outlined

  compiler.ingestToolExecution({ toolName: 'read_file', args: { path: 'x.py' }, output: smallV1, turn: 0, messageIndex: 1 });
  const m0 = [
    { role: 'user', content: 'read x.py' },
    { role: 'tool', content: smallV1 },
  ];
  const r0 = compiler.compile(m0, { turn: 0 });
  assert.equal(r0.stats.recompiled, true);

  // Turn 1: edit x.py (still < 600 tokens total -> PGR must NOT fire even with repairIntervalK=1)
  compiler.ingestToolExecution({ toolName: 'edit_file', args: { path: 'x.py', content: smallV2 }, output: smallV2, turn: 1, messageIndex: 3 });
  const m1 = [
    ...m0,
    { role: 'user', content: 'edit x.py' },
    { role: 'tool', content: smallV2 },
  ];
  const r1 = compiler.compile(m1, { turn: 1 });
  assert.equal(r1.stats.recompiled, false);
  assert.equal(r1.messages[1].content, smallV1);

  // Turn 2: cross triggerTokens (600) -> PGR now fires and compacts superseded v1
  compiler.ingestToolExecution({ toolName: 'read_file', args: { path: 'y.py' }, output: bigFiller, turn: 2, messageIndex: 5 });
  const m2 = [
    ...m1,
    { role: 'user', content: 'read y.py' },
    { role: 'tool', content: bigFiller },
  ];
  const r2 = compiler.compile(m2, { turn: 2 });
  assert.equal(r2.stats.recompiled, true);
  assert.match(r2.messages[1].content, /SUPERSEDED/);
});

test('9. External dependencyProvider hook keeps 1-hop dependents alive during PGR compaction', () => {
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
  const consumerCode = '# uses core via dynamic import\nprint("consumer")\n'.repeat(20);
  const noiseCode = '# unrelated\nprint("noise")\n'.repeat(20);
  const coreV2 = 'def api():\n    return 2\n'.repeat(20);

  // Turn 0: read core.py, consumer.py, noise.py
  compiler.ingestToolExecution({ toolName: 'read_file', args: { path: 'core.py' }, output: coreV1, turn: 0, messageIndex: 1 });
  compiler.ingestToolExecution({ toolName: 'read_file', args: { path: 'consumer.py' }, output: consumerCode, turn: 0, messageIndex: 3 });
  compiler.ingestToolExecution({ toolName: 'read_file', args: { path: 'noise.py' }, output: noiseCode, turn: 0, messageIndex: 5 });

  // Turn 2: edit core.py -> turns since turn 0 >= keepRecentTurns(1), so noise.py compacts,
  // while consumer.py stays verbatim because dependencyProvider marked it dependent on core.py
  compiler.ingestToolExecution({ toolName: 'edit_file', args: { path: 'core.py', content: coreV2 }, output: coreV2, turn: 2, messageIndex: 7 });

  const messages = [
    { role: 'user', content: 'read core' },
    { role: 'tool', content: coreV1 },
    { role: 'user', content: 'read consumer' },
    { role: 'tool', content: consumerCode },
    { role: 'user', content: 'read noise' },
    { role: 'tool', content: noiseCode },
    { role: 'user', content: 'edit core' },
    { role: 'tool', content: coreV2 },
  ];

  const res = compiler.compile(messages, { turn: 2, forceRecompile: true });
  assert.match(res.messages[1].content, /SUPERSEDED/);
  assert.equal(res.messages[3].content, consumerCode, 'consumer.py must stay active via external dependencyProvider');
  assert.match(res.messages[5].content, /call sogr_expand/, 'unrelated noise.py should compact');
  assert.equal(res.messages[7].content, coreV2);
});
