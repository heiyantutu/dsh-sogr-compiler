/**
 * SOGR Agent Context Compiler.
 *
 * Two entry points, matching how DSH actually surfaces data:
 *
 * - {@link ContextCompiler#planIngress} — the runtime path. DSH hands a tool
 *   result to `tools/post-execute` BEFORE it is appended to the session, which
 *   is the only place a large payload can be replaced without rewriting
 *   already-sent history. Returning a shorter `content` therefore preserves the
 *   KV prefix cache exactly (HBR block routing in the paper's terms).
 * - {@link ContextCompiler#compile} — an offline simulator over a full message
 *   list, used by `benchmark/run.js` to reproduce the paper's measurements. It
 *   models prefix-freeze plus periodic repair and is not used at runtime.
 *
 * @module dsh-sogr-compiler/compiler
 */

import { SemanticObjectGraph, normalizePathKey } from './graph.js';
import { estimateMessagesTokens, estimateTokens } from './tokenizer.js';

/** Tool names whose result is a file body. */
const READ_TOOLS = new Set(['read', 'read_file', 'view_file', 'cat', 'open_file']);
/** Tool names that replace a file body. */
const EDIT_TOOLS = new Set(['edit', 'write', 'write_file', 'patch_file', 'replace_file_content', 'apply_patch']);
/** Tool names whose result is process output. */
const CMD_TOOLS = new Set(['bash', 'pwsh', 'exec', 'run_command', 'shell', 'terminal']);
/** Tool names whose result is a match list. */
const SEARCH_TOOLS = new Set(['grep', 'glob', 'search', 'find_by_name', 'grep_search', 'ripgrep']);

/**
 * Replace a message's content while preserving its original shape.
 *
 * DSH messages carry `content: ContentBlock[]`, while the benchmark's synthetic
 * messages use a plain string. Writing a string into a block array (or the
 * reverse) would make the simulated transcript unrepresentable to an adapter.
 *
 * @param {Record<string, any>} message
 * @param {string} text replacement text
 * @returns {Record<string, any>}
 */
function replaceContent(message, text) {
  if (!message || typeof message !== 'object') return message;
  if (typeof message.content === 'string') return { ...message, content: text };
  if (Array.isArray(message.content)) {
    const kept = message.content.filter((block) => block?.type !== 'text');
    return { ...message, content: [{ type: 'text', text }, ...kept] };
  }
  return { ...message, content: text };
}

/** Read a message's text regardless of whether `content` is a string or blocks. */
function messageTextOf(message) {
  const content = message?.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((block) => block?.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n');
}

/**
 * Compile agent context through a Semantic Object Graph.
 */
export class ContextCompiler {
  /**
   * @param {Record<string, any>} [config]
   */
  constructor(config = {}) {
    this.mode = config.mode === 'raw' ? 'raw' : 'sogr-epoch';
    this.repairIntervalK = config.repairIntervalK ?? 12;
    this.staleThreshold = config.staleThreshold ?? 0.4;
    this.triggerTokens = config.triggerTokens ?? 48000;
    this.outlineThresholdLines = config.outlineThresholdLines ?? 120;
    this.keepRecentTurns = config.keepRecentTurns ?? 3;
    this.maxCommandSummaryLines = config.maxCommandSummaryLines ?? 12;
    /** A single tool result above this many tokens is a candidate for ingress compaction. */
    this.ingressTokenBudget = config.ingressTokenBudget ?? 2000;
    this.dependencyProvider = config.dependencyProvider || null;

    this.graph = new SemanticObjectGraph({
      maxCommandSummaryLines: this.maxCommandSummaryLines,
      outlineThresholdLines: this.outlineThresholdLines,
    });

    // ---- offline simulator state (compile()) ----
    this.epoch = 0;
    this.compiledSourceLength = 0;
    /** @type {Array<Record<string, any>>} */
    this.frozenPrefixMessages = [];
    this.lastCompileTurn = -1;
    /** @type {Map<number, { nodeId: string, turn: number }>} */
    this.messageBindings = new Map();
    /** @type {Array<{ nodeId: string, turn: number }>} */
    this.pendingBindings = [];
    /** @type {Set<string>} */
    this.recentEditedNodeIds = new Set();
  }

  /**
   * Ingest one tool execution into the graph.
   *
   * @param {{ toolName: string, args?: Record<string, any>, output: string, exitCode?: number, turn?: number, messageIndex?: number }} exec
   * @returns {any} the affected node, or null when the tool is not tracked
   */
  ingestToolExecution(exec) {
    const toolName = String(exec.toolName || '').toLowerCase();
    const args = exec.args || {};
    const output = typeof exec.output === 'string' ? exec.output : JSON.stringify(exec.output ?? '');
    const turn = exec.turn ?? 0;

    const filePath = args.file_path || args.path || args.Path || args.file || 'unknown';
    let node = null;

    if (READ_TOOLS.has(toolName)) {
      node = this.graph.upsertFile(filePath, output, turn, 'read', { toolName });
      this._attachExternalDeps(filePath, node);
    } else if (EDIT_TOOLS.has(toolName)) {
      // An edit's canonical result is a diff/confirmation, not the new body, so
      // prefer an explicit content argument and otherwise record what we saw.
      const content = args.content ?? args.new_string ?? args.newContent ?? args.Replacement ?? output;
      node = this.graph.upsertFile(filePath, String(content), turn, 'edit', { toolName });
      this._attachExternalDeps(filePath, node);
      this.recentEditedNodeIds.add(node.id);
    } else if (CMD_TOOLS.has(toolName)) {
      const command = args.command || args.CommandLine || args.cmd || toolName;
      node = this.graph.recordCommand(command, output, exec.exitCode ?? 0, turn, { toolName });
    } else if (SEARCH_TOOLS.has(toolName)) {
      const query = args.pattern || args.query || args.Query || toolName;
      node = this.graph.recordSearch(query, output, turn, { toolName });
    }

    if (node && typeof exec.messageIndex === 'number') {
      this.messageBindings.set(exec.messageIndex, { nodeId: node.id, turn });
    }
    return node;
  }

  /** Attach optional external dependency edges (CodeGraph/LSP) to a file node. */
  _attachExternalDeps(filePath, node) {
    if (!this.dependencyProvider || !node) return;
    try {
      if (typeof this.dependencyProvider.getDependencies === 'function') {
        const deps = this.dependencyProvider.getDependencies(filePath) || [];
        node.meta.externalDependencies = deps.map((p) => normalizePathKey(p));
      }
      if (typeof this.dependencyProvider.getDependents === 'function') {
        const users = this.dependencyProvider.getDependents(filePath) || [];
        node.meta.externalDependents = users.map((p) => normalizePathKey(p));
      }
    } catch {
      // An external index must never break a tool result.
    }
  }

  /**
   * Decide the model-facing form of one freshly executed tool result.
   *
   * Called from `tools/post-execute`, i.e. BEFORE the message enters history.
   * Returning null keeps the original content byte-for-byte, so the KV prefix
   * cache is untouched.
   *
   * @param {any} node node returned by {@link ingestToolExecution}
   * @param {Array<Record<string, any>>} content the result's content blocks
   * @returns {Array<Record<string, any>> | null} replacement blocks, or null to keep
   */
  planIngress(node, content) {
    if (this.mode === 'raw' || !node) return null;
    if (!Array.isArray(content) || content.length === 0) return null;

    const textBlocks = content.filter((block) => block?.type === 'text' && typeof block.text === 'string');
    if (textBlocks.length === 0) return null;
    const text = textBlocks.map((block) => block.text).join('\n');
    const rawTokens = estimateTokens(text);
    // Never trade a lot of input for a summary that is barely smaller.
    const worthwhile = (summaryTokens) => summaryTokens > 0 && summaryTokens <= rawTokens * 0.5;

    // 1. Re-reading an unchanged active file: replace the body with a reference.
    if (node.isDuplicateOf) {
      return worthwhile(node.summaryTokens) ? [{ type: 'text', text: node.summary }] : null;
    }

    // 2. A large first read: ship the symbol outline instead of the whole body.
    if (node.useOutlineOnIngress) {
      return worthwhile(node.outlineTokens) ? [{ type: 'text', text: node.outline }] : null;
    }

    // 3. An oversized command/search result: ship its summary and keep the rest
    //    reachable through sogr_expand. Errors are never compacted, because the
    //    diagnostic tail is exactly what the model needs to act on.
    if ((node.type === 'command' || node.type === 'search') && node.exitCode !== undefined && node.exitCode !== 0) {
      return null;
    }
    if (rawTokens >= this.ingressTokenBudget && worthwhile(node.summaryTokens)) {
      return [{ type: 'text', text: node.summary }];
    }
    return null;
  }

  /**
   * Aggregate graph + simulator statistics.
   * @returns {Record<string, any>}
   */
  stats() {
    return { ...this.graph.getStats(), epoch: this.epoch };
  }

  // ---------------------------------------------------------------------------
  // Offline simulation (benchmark only)
  // ---------------------------------------------------------------------------

  /** Bind tagged or pending tool messages to graph nodes. */
  _syncMessageBindings(messages) {
    for (let i = 0; i < messages.length; i++) {
      const msg = messages[i];
      if (msg && msg._sogrNodeId && !this.messageBindings.has(i)) {
        this.messageBindings.set(i, { nodeId: msg._sogrNodeId, turn: msg._sogrTurn ?? 0 });
      }
    }
    if (this.pendingBindings.length > 0) {
      for (let i = 0; i < messages.length && this.pendingBindings.length > 0; i++) {
        const msg = messages[i];
        if (!this.messageBindings.has(i) && msg && (msg.role === 'tool' || msg._isToolResult)) {
          this.messageBindings.set(i, this.pendingBindings.shift());
        }
      }
    }
  }

  /** Determine which graph nodes belong in the active working set. */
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

    // I = Desc_G(Delta) U Delta
    const workingSet = this.graph.getDirtySubgraph(Array.from(seeds), 1);

    if (this.dependencyProvider) {
      const neighborPaths = new Set();
      for (const seedId of this.recentEditedNodeIds) {
        const seedNode = this.graph.nodes.get(seedId);
        if (!seedNode?.filePath) continue;
        for (const dep of seedNode.meta?.externalDependents || []) neighborPaths.add(dep);
        for (const dep of seedNode.meta?.externalDependencies || []) neighborPaths.add(dep);
      }
      for (const node of this.graph.nodes.values()) {
        if (node.type === 'file' && node.status !== 'superseded' && neighborPaths.has(node.filePath)) {
          workingSet.add(node.id);
        }
      }
    }

    let latestCmd = null;
    for (const node of this.graph.nodes.values()) {
      if (node.type === 'command' && node.status !== 'superseded') {
        if (!latestCmd || node.turnCreated >= latestCmd.turnCreated) latestCmd = node;
      }
    }
    if (latestCmd) workingSet.add(latestCmd.id);

    return workingSet;
  }

  /** Compact one message slice for the simulator. */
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

      const shouldCompact =
        isDuplicate ||
        isSuperseded ||
        (!inWorkingSet && isTooOld) ||
        (node.type === 'command' && isTooOld && !inWorkingSet) ||
        (node.type === 'search' && isTooOld);

      if (shouldCompact && node.summaryTokens < node.tokens) {
        if (node.status === 'active') node.status = 'compacted';
        out.push(replaceContent(this._stripInternalMeta(msg), node.summary));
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
      return replaceContent(clean, node.summary);
    }
    if (node.useOutlineOnIngress) {
      return replaceContent(clean, node.outline);
    }
    return clean;
  }

  _stripInternalMeta(msg) {
    if (!msg || typeof msg !== 'object') return msg;
    const { _sogrNodeId, _sogrTurn, _isToolResult, ...clean } = msg;
    return clean;
  }

  /** Tokens in the frozen prefix that belong to newly superseded nodes. */
  _estimateStaleFrozenTokens() {
    let stale = 0;
    for (let i = 0; i < this.compiledSourceLength; i++) {
      const binding = this.messageBindings.get(i);
      if (!binding) continue;
      const node = this.graph.nodes.get(binding.nodeId);
      if (!node) continue;
      const frozenMsg = this.frozenPrefixMessages[i];
      if (!frozenMsg) continue;
      if (node.status === 'superseded' && messageTextOf(frozenMsg) !== node.summary) {
        const currentTokens = estimateTokens(messageTextOf(frozenMsg));
        stale += Math.max(0, currentTokens - node.summaryTokens);
      }
    }
    return stale;
  }

  /**
   * Offline simulation of prefix-freeze plus periodic graph repair.
   *
   * This is the model behind `benchmark/run.js`; the plugin does not call it.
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

    const turnsSinceCompile =
      this.lastCompileTurn < 0 ? this.repairIntervalK : turn - this.lastCompileTurn;
    const frozenTokens = estimateMessagesTokens(this.frozenPrefixMessages);
    const staleTokens = this._estimateStaleFrozenTokens();
    const staleRatio = frozenTokens > 0 ? staleTokens / frozenTokens : 0;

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
