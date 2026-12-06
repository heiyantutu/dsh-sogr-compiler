import { SemanticObjectGraph, normalizePathKey } from './graph.js';
import { estimateMessagesTokens, estimateTokens } from './tokenizer.js';

const READ_TOOLS = new Set(['read_file', 'read', 'view_file', 'cat', 'open_file']);
const EDIT_TOOLS = new Set(['edit_file', 'write_file', 'patch_file', 'replace_file_content', 'edit', 'write']);
const CMD_TOOLS = new Set(['bash', 'exec', 'run_command', 'shell', 'terminal']);
const SEARCH_TOOLS = new Set(['grep', 'search', 'find_by_name', 'grep_search', 'ripgrep']);

/**
 * SOGR Agent Context Compiler.
 * Compiles raw agent message history through a Semantic Object Graph (SOG)
 * with two modes:
 * - `sogr-epoch` (default): Freezes the compiled prefix across turns to preserve
 *   DeepSeek KV prefix cache hits, triggering Periodic Graph Repair (PGR) every
 *   K turns or when stale tokens exceed `staleThreshold`.
 * - `raw`: Passthrough baseline without compaction.
 */
export class ContextCompiler {
  /**
   * @param {Record<string, any>} [config]
   */
  constructor(config = {}) {
    this.mode = config.mode || 'sogr-epoch';
    this.repairIntervalK = config.repairIntervalK ?? 12;
    this.staleThreshold = config.staleThreshold ?? 0.4;
    this.triggerTokens = config.triggerTokens ?? 48000;
    this.outlineThresholdLines = config.outlineThresholdLines ?? 120;
    this.keepRecentTurns = config.keepRecentTurns ?? 3;
    this.maxCommandSummaryLines = config.maxCommandSummaryLines ?? 12;
    this.dependencyProvider = config.dependencyProvider || null;

    this.graph = new SemanticObjectGraph({
      maxCommandSummaryLines: this.maxCommandSummaryLines,
      outlineThresholdLines: this.outlineThresholdLines,
    });

    /** @type {Map<number, { nodeId: string, turn: number }>} */
    this.messageBindings = new Map();
    /** @type {Array<{ nodeId: string, turn: number, messageIndex?: number }>} */
    this.pendingBindings = [];

    // Epoch state for prefix-cache-preserving compilation (HBR + PGR)
    this.epoch = 0;
    this.compiledSourceLength = 0;
    /** @type {Array<Record<string, any>>} */
    this.frozenPrefixMessages = [];
    this.lastCompileTurn = -1;
    /** @type {Set<string>} */
    this.recentEditedNodeIds = new Set();
  }

  /**
   * Ingest a tool execution result into the Semantic Object Graph.
   * @param {{ toolName: string, args?: Record<string, any>, output: string, exitCode?: number, turn?: number, messageIndex?: number }} exec
   */
  ingestToolExecution(exec) {
    const toolName = String(exec.toolName || '').toLowerCase();
    const args = exec.args || {};
    const output = typeof exec.output === 'string' ? exec.output : JSON.stringify(exec.output ?? '');
    const turn = exec.turn ?? 0;

    let node = null;

    if (READ_TOOLS.has(toolName)) {
      const filePath = args.path || args.file_path || args.Path || args.file || 'unknown';
      node = this.graph.upsertFile(filePath, output, turn, 'read', { toolName });
      this._attachExternalDeps(filePath, node);
    } else if (EDIT_TOOLS.has(toolName)) {
      const filePath = args.path || args.file_path || args.Path || args.file || 'unknown';
      const content = args.newContent || args.content || args.Content || args.Replacement || output;
      node = this.graph.upsertFile(filePath, content, turn, 'edit', { toolName });
      this._attachExternalDeps(filePath, node);
      this.recentEditedNodeIds.add(node.id);
    } else if (CMD_TOOLS.has(toolName)) {
      const command = args.command || args.CommandLine || args.cmd || toolName;
      const exitCode = exec.exitCode ?? args.exitCode ?? 0;
      node = this.graph.recordCommand(command, output, exitCode, turn, { toolName });
    } else if (SEARCH_TOOLS.has(toolName)) {
      const query = args.query || args.Query || args.pattern || args.Pattern || toolName;
      node = this.graph.recordSearch(query, output, turn, { toolName });
    }

    if (node) {
      if (typeof exec.messageIndex === 'number') {
        this.messageBindings.set(exec.messageIndex, { nodeId: node.id, turn });
      } else {
        this.pendingBindings.push({ nodeId: node.id, turn });
      }
    }

    return node;
  }

  /**
   * Query optional external dependency provider (e.g. CodeGraph or LSP) for 1-hop file neighbors.
   * @param {string} filePath
   * @param {any} node
   */
  _attachExternalDeps(filePath, node) {
    if (!this.dependencyProvider || !node) return;
    if (typeof this.dependencyProvider.getDependencies === 'function') {
      const deps = this.dependencyProvider.getDependencies(filePath) || [];
      node.meta.externalDependencies = deps.map((p) => normalizePathKey(p));
    }
    if (typeof this.dependencyProvider.getDependents === 'function') {
      const users = this.dependencyProvider.getDependents(filePath) || [];
      node.meta.externalDependents = users.map((p) => normalizePathKey(p));
    }
  }

  /**
   * Bind any explicitly tagged or pending tool messages to graph nodes.
   * @param {Array<Record<string, any>>} messages
   */
  _syncMessageBindings(messages) {
    for (let i = 0; i < messages.length; i++) {
      const msg = messages[i];
      if (msg && msg._sogrNodeId && !this.messageBindings.has(i)) {
        this.messageBindings.set(i, {
          nodeId: msg._sogrNodeId,
          turn: msg._sogrTurn ?? 0,
        });
      }
    }

    // Bind remaining tool-role messages in order if pendingBindings exist
    if (this.pendingBindings.length > 0) {
      for (let i = 0; i < messages.length && this.pendingBindings.length > 0; i++) {
        const msg = messages[i];
        if (!this.messageBindings.has(i) && msg && (msg.role === 'tool' || msg._isToolResult)) {
          const binding = this.pendingBindings.shift();
          this.messageBindings.set(i, binding);
        }
      }
    }
  }

  /**
   * Determine which graph nodes belong in the active working set for a query/turn.
   * @param {number} turn
   * @param {string} [query]
   * @returns {Set<string>}
   */
  _computeActiveWorkingSet(turn, query = '') {
    const seeds = new Set(this.recentEditedNodeIds);
    const qLower = String(query || '').toLowerCase();

    for (const node of this.graph.nodes.values()) {
      if (node.status === 'superseded') continue;
      if (turn - node.turnLastUsed < this.keepRecentTurns) {
        seeds.add(node.id);
        continue;
      }
      if (qLower) {
        if (node.filePath && qLower.includes(normalizePathKey(node.filePath).toLowerCase())) {
          seeds.add(node.id);
          continue;
        }
        if (node.symbols && node.symbols.some((s) => s.length >= 3 && qLower.includes(s.toLowerCase()))) {
          seeds.add(node.id);
        }
      }
    }

    // Propagate dirty subgraph I = Desc_G(Delta) U Delta
    const workingSet = this.graph.getDirtySubgraph(Array.from(seeds), 1);

    // Also keep 1-hop external dependents/dependencies (e.g. from CodeGraph/LSP) in working set
    if (this.dependencyProvider) {
      const neighborPaths = new Set();
      for (const seedId of this.recentEditedNodeIds) {
        const seedNode = this.graph.nodes.get(seedId);
        if (!seedNode?.filePath) continue;
        for (const dep of seedNode.meta?.externalDependents || []) neighborPaths.add(dep);
        for (const dep of seedNode.meta?.externalDependencies || []) neighborPaths.add(dep);
      }
      if (neighborPaths.size > 0) {
        for (const node of this.graph.nodes.values()) {
          if (node.type === 'file' && node.status !== 'superseded' && neighborPaths.has(node.filePath)) {
            workingSet.add(node.id);
          }
        }
      }
    }

    // Keep the most recent active command output verbatim
    let latestCmd = null;
    for (const node of this.graph.nodes.values()) {
      if (node.type === 'command' && node.status !== 'superseded') {
        if (!latestCmd || node.turnCreated >= latestCmd.turnCreated) {
          latestCmd = node;
        }
      }
    }
    if (latestCmd) workingSet.add(latestCmd.id);

    return workingSet;
  }

  /**
   * Compact a slice of messages according to graph state and active working set.
   * @param {Array<Record<string, any>>} messages
   * @param {number} turn
   * @param {Set<string>} workingSet
   * @returns {Array<Record<string, any>>}
   */
  _compactMessages(messages, turn, workingSet) {
    const out = [];
    for (let i = 0; i < messages.length; i++) {
      const msg = messages[i];
      const binding = this.messageBindings.get(i);
      if (!binding) {
        out.push(this._stripInternalMeta(msg));
        continue;
      }

      const node = this.graph.nodes.get(binding.nodeId);
      if (!node) {
        out.push(this._stripInternalMeta(msg));
        continue;
      }

      const isSuperseded = node.status === 'superseded';
      const isDuplicate = Boolean(node.isDuplicateOf);
      const isTooOld = turn - node.turnLastUsed >= this.keepRecentTurns;
      const inWorkingSet = workingSet.has(node.id);

      // Compact if duplicate read, superseded, OR stale outside working set
      const shouldCompact =
        isDuplicate ||
        isSuperseded ||
        (!inWorkingSet && isTooOld) ||
        (node.type === 'command' && isTooOld && !inWorkingSet) ||
        (node.type === 'search' && isTooOld);

      if (shouldCompact && node.summaryTokens < node.tokens) {
        if (node.status === 'active') {
          node.status = 'compacted';
        }
        out.push({
          ...this._stripInternalMeta(msg),
          content: node.summary,
        });
      } else {
        out.push(this._formatIngressMessage(msg, node));
      }
    }
    return out;
  }

  _formatIngressMessage(msg, node) {
    const clean = this._stripInternalMeta(msg);
    if (!node) return clean;
    if (node.isDuplicateOf && node.summaryTokens < node.tokens) {
      return { ...clean, content: node.summary };
    }
    if (node.useOutlineOnIngress) {
      return { ...clean, content: node.outline };
    }
    return clean;
  }

  _stripInternalMeta(msg) {
    if (!msg || typeof msg !== 'object') return msg;
    const { _sogrNodeId, _sogrTurn, _isToolResult, ...clean } = msg;
    return clean;
  }

  /**
   * Estimate how many tokens in the frozen prefix belong to newly superseded/stale nodes.
   * @returns {number}
   */
  _estimateStaleFrozenTokens() {
    let stale = 0;
    for (let i = 0; i < this.compiledSourceLength; i++) {
      const binding = this.messageBindings.get(i);
      if (!binding) continue;
      const node = this.graph.nodes.get(binding.nodeId);
      if (!node) continue;
      const frozenMsg = this.frozenPrefixMessages[i];
      if (!frozenMsg) continue;
      // If frozen message still holds full/outline content, but node is now superseded
      if (node.status === 'superseded' && frozenMsg.content !== node.summary) {
        const currentTokens = estimateTokens(frozenMsg.content || '');
        stale += Math.max(0, currentTokens - node.summaryTokens);
      }
    }
    return stale;
  }

  /**
   * Compile session messages according to the active strategy (`raw`, `sogr-epoch`).
   * @param {Array<Record<string, any>>} messages
   * @param {{ turn?: number, query?: string, mode?: string, forceRecompile?: boolean }} [opts]
   */
  compile(messages, opts = {}) {
    const mode = opts.mode || this.mode;
    const turn = opts.turn ?? 0;
    const query = opts.query || '';
    const rawTokens = estimateMessagesTokens(messages);

    this._syncMessageBindings(messages);

    if (mode === 'raw') {
      const clean = messages.map((m) => this._stripInternalMeta(m));
      const gStats = this.graph.getStats();
      return {
        messages: clean,
        stats: {
          mode,
          rawTokens,
          compiledTokens: rawTokens,
          savedTokens: 0,
          savedRatio: 0,
          recompiled: false,
          epoch: 0,
          ...gStats,
        },
      };
    }

    const workingSet = this._computeActiveWorkingSet(turn, query);

    // Default: `sogr-epoch` (HBR prefix-freeze + High-Water-Mark PGR + skeleton ingress)
    const turnsSinceCompile =
      this.lastCompileTurn < 0 ? this.repairIntervalK : turn - this.lastCompileTurn;
    const frozenTokens = estimateMessagesTokens(this.frozenPrefixMessages);
    const staleTokens = this._estimateStaleFrozenTokens();
    const staleRatio = frozenTokens > 0 ? staleTokens / frozenTokens : 0;

    // Format newly appended tail with zero-cache-break ingress optimizations:
    // (1) unchanged duplicate file reads -> compact ref
    // (2) large file reads -> hierarchical symbol outline
    const tail = [];
    for (let i = this.compiledSourceLength; i < messages.length; i++) {
      const msg = messages[i];
      const binding = this.messageBindings.get(i);
      const node = binding ? this.graph.nodes.get(binding.nodeId) : null;
      tail.push(this._formatIngressMessage(msg, node));
    }

    const candidateMessages = [...this.frozenPrefixMessages, ...tail];
    const candidateTokens = estimateMessagesTokens(candidateMessages);

    const overWaterMark = candidateTokens >= this.triggerTokens;
    const needsRecompile =
      Boolean(opts.forceRecompile) ||
      this.frozenPrefixMessages.length === 0 ||
      this.compiledSourceLength > messages.length ||
      (overWaterMark && (staleRatio >= this.staleThreshold || turnsSinceCompile >= this.repairIntervalK));

    let finalMessages;
    let recompiled = false;

    if (needsRecompile) {
      const compiledAll = this._compactMessages(messages, turn, workingSet);
      this.frozenPrefixMessages = compiledAll;
      this.compiledSourceLength = messages.length;
      this.lastCompileTurn = turn;
      this.epoch += 1;
      recompiled = true;
      finalMessages = compiledAll;
    } else {
      finalMessages = candidateMessages;
    }

    const compiledTokens = estimateMessagesTokens(finalMessages);
    const savedTokens = Math.max(0, rawTokens - compiledTokens);
    const gStats = this.graph.getStats();

    return {
      messages: finalMessages,
      stats: {
        mode,
        rawTokens,
        compiledTokens,
        savedTokens,
        savedRatio: rawTokens > 0 ? savedTokens / rawTokens : 0,
        recompiled,
        epoch: this.epoch,
        staleRatio,
        ...gStats,
      },
    };
  }
}
