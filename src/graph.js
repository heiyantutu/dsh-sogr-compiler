import crypto from 'node:crypto';
import path from 'node:path';
import { estimateTokens } from './tokenizer.js';

function shortHash(text) {
  return crypto.createHash('sha1').update(String(text || '')).digest('hex').slice(0, 8);
}

/**
 * Normalize file path keys for reliable matching across tool formats.
 * @param {string} filePath
 * @returns {string}
 */
export function normalizePathKey(filePath) {
  if (!filePath || typeof filePath !== 'string') return '';
  return filePath.replace(/\\/g, '/').replace(/^\.\//, '').trim();
}

/**
 * Extract lightweight imports and top-level symbols from Python/JS/TS/MD files.
 * @param {string} filePath
 * @param {string} content
 * @returns {{ imports: string[], symbols: string[] }}
 */
export function extractCodeDependencies(filePath, content) {
  const imports = new Set();
  const symbols = new Set();
  if (!content || typeof content !== 'string') {
    return { imports: [], symbols: [] };
  }

  const ext = path.extname(filePath || '').toLowerCase();

  if (ext === '.py') {
    for (const m of content.matchAll(/^\s*from\s+([A-Za-z0-9_.]+)\s+import\s+/gm)) {
      imports.add(m[1]);
    }
    for (const m of content.matchAll(/^\s*import\s+([A-Za-z0-9_.,\s]+)/gm)) {
      for (const part of m[1].split(',')) {
        const mod = part.trim().split(/\s+as\s+/)[0].trim();
        if (mod) imports.add(mod);
      }
    }
    for (const m of content.matchAll(/^(?:async\s+)?def\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/gm)) {
      symbols.add(m[1]);
    }
    for (const m of content.matchAll(/^class\s+([A-Za-z_][A-Za-z0-9_]*)/gm)) {
      symbols.add(m[1]);
    }
  } else if (['.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx'].includes(ext)) {
    for (const m of content.matchAll(/import\s+(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]/gm)) {
      imports.add(m[1]);
    }
    for (const m of content.matchAll(/require\(\s*['"]([^'"]+)['"]\s*\)/gm)) {
      imports.add(m[1]);
    }
    for (const m of content.matchAll(/^(?:export\s+)?(?:async\s+)?function\s+([A-Za-z_$][A-Za-z0-9_$]*)/gm)) {
      symbols.add(m[1]);
    }
    for (const m of content.matchAll(/^(?:export\s+)?class\s+([A-Za-z_$][A-Za-z0-9_$]*)/gm)) {
      symbols.add(m[1]);
    }
    for (const m of content.matchAll(/^export\s+(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)/gm)) {
      symbols.add(m[1]);
    }
  } else if (ext === '.md') {
    for (const m of content.matchAll(/^#{1,3}\s+(.+)$/gm)) {
      symbols.add(m[1].trim().slice(0, 48));
    }
  }

  return {
    imports: Array.from(imports),
    symbols: Array.from(symbols),
  };
}

/**
 * Extract hierarchical child symbol spans and build a compact outline view for large files.
 * @param {string} filePath
 * @param {string} content
 * @returns {{ children: Array<{ name: string, signature: string, startLine: number, endLine: number }>, lineCount: number }}
 */
export function extractFileChildren(filePath, content) {
  const lines = content ? content.split(/\r?\n/) : [];
  const lineCount = lines.length;
  const ext = path.extname(filePath || '').toLowerCase();
  /** @type {Array<{ name: string, signature: string, startLine: number, endLine: number }>} */
  const rawEntries = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    let match = null;
    if (ext === '.py') {
      match =
        line.match(/^(?:async\s+)?def\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(([^)]*)/) ||
        line.match(/^class\s+([A-Za-z_][A-Za-z0-9_]*)(?:\(([^)]*)\))?/);
    } else if (['.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx'].includes(ext)) {
      match =
        line.match(/^(?:export\s+)?(?:async\s+)?function\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*\(([^)]*)/) ||
        line.match(/^(?:export\s+)?class\s+([A-Za-z_$][A-Za-z0-9_$]*)/) ||
        line.match(/^export\s+(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)/);
    } else if (ext === '.md') {
      match = line.match(/^(#{1,3})\s+(.+)$/);
      if (match) {
        rawEntries.push({
          name: match[2].trim().slice(0, 48),
          signature: line.trim().slice(0, 80),
          startLine: i + 1,
          endLine: lineCount,
        });
        continue;
      }
    }

    if (match) {
      rawEntries.push({
        name: match[1],
        signature: line.trim().replace(/:\s*$/, '').slice(0, 88),
        startLine: i + 1,
        endLine: lineCount,
      });
    }
  }

  for (let i = 0; i < rawEntries.length - 1; i++) {
    rawEntries[i].endLine = Math.max(rawEntries[i].startLine, rawEntries[i + 1].startLine - 1);
  }

  return { children: rawEntries, lineCount };
}

/**
 * Format a compact structural outline for a file node.
 * @param {string} id
 * @param {string} filePath
 * @param {number} version
 * @param {number} lineCount
 * @param {string} hash
 * @param {string[]} imports
 * @param {Array<{ name: string, signature: string, startLine: number, endLine: number }>} children
 * @returns {string}
 */
export function formatFileOutline(id, filePath, version, lineCount, hash, imports, children) {
  const header = `[sogr:${id} OUTLINE file="${filePath}" v${version} (${lineCount} lines, sha1:${hash})]`;
  const parts = [header];
  if (imports.length > 0) {
    parts.push(`imports: ${imports.slice(0, 12).join(', ')}${imports.length > 12 ? ` (+${imports.length - 12} more)` : ''}`);
  }
  if (children.length > 0) {
    parts.push('symbols:');
    for (const ch of children.slice(0, 40)) {
      parts.push(`  L${ch.startLine}-L${ch.endLine}: ${ch.signature}`);
    }
    if (children.length > 40) {
      parts.push(`  ... (${children.length - 40} more symbols)`);
    }
  } else {
    parts.push('(no top-level symbols parsed; use startLine/endLine to inspect)');
  }
  parts.push(`— call sogr_expand(id="${id}", symbol="<name>") or sogr_expand(id="${id}", startLine=1, endLine=60) for code`);
  return parts.join('\n');
}

/**
 * Semantic Object Graph (SOG) for Agent Context Compilation.
 */
export class SemanticObjectGraph {
  /**
   * @param {{ maxCommandSummaryLines?: number, outlineThresholdLines?: number }} [opts]
   */
  constructor(opts = {}) {
    this.maxCommandSummaryLines = opts.maxCommandSummaryLines ?? 12;
    this.outlineThresholdLines = opts.outlineThresholdLines ?? 120;
    /** @type {Map<string, any>} */
    this.nodes = new Map();
    /** @type {Array<{ from: string, to: string, type: string, version: number }>} */
    this.edges = [];
    /** @type {Map<string, string>} key -> latest node id */
    this.latestByKey = new Map();
    /** @type {Map<string, number>} key -> latest version number */
    this.versionByKey = new Map();
    this._seq = 0;
  }

  _nextId(prefix) {
    this._seq += 1;
    return `${prefix}_${this._seq}`;
  }

  _addEdge(from, to, type, version = 1) {
    if (!from || !to || from === to) return;
    const exists = this.edges.some(
      (e) => e.from === from && e.to === to && e.type === type
    );
    if (!exists) {
      this.edges.push({ from, to, type, version });
    }
  }

  /**
   * Upsert a file read/edit/write object into the graph.
   * Marks any prior version of the same file as superseded.
   * @param {string} filePath
   * @param {string} content
   * @param {number} turn
   * @param {'read'|'edit'|'write'} [kind='read']
   * @param {Record<string, any>} [meta]
   */
  upsertFile(filePath, content, turn, kind = 'read', meta = {}) {
    const key = `file:${normalizePathKey(filePath)}`;
    const prevId = this.latestByKey.get(key);
    const prevNode = prevId ? this.nodes.get(prevId) : null;
    const text = String(content ?? '');
    const hash = shortHash(text);

    // Zero-cache-break deduplication: re-reading an unchanged active file
    if (kind === 'read' && prevNode && prevNode.hash === hash && prevNode.status === 'active') {
      const id = this._nextId('file');
      const dupSummary = `[sogr:${id} UNCHANGED from ${prevNode.id} (v${prevNode.version}, file="${prevNode.filePath}", sha1:${hash}) — already active in context; call sogr_expand(id="${prevNode.id}") if needed]`;
      const dupNode = {
        id,
        type: 'file',
        key,
        filePath: prevNode.filePath,
        version: prevNode.version,
        hash,
        kind,
        content: text,
        summary: dupSummary,
        tokens: estimateTokens(text),
        summaryTokens: estimateTokens(dupSummary),
        status: 'compacted',
        isDuplicateOf: prevNode.id,
        turnCreated: turn,
        turnLastUsed: turn,
        imports: prevNode.imports,
        symbols: prevNode.symbols,
        meta,
      };
      this.nodes.set(id, dupNode);
      prevNode.turnLastUsed = turn;
      this._addEdge(id, prevNode.id, 'references', prevNode.version);
      return dupNode;
    }

    const version = (this.versionByKey.get(key) || 0) + 1;
    this.versionByKey.set(key, version);

    const lineCount = text ? text.split(/\r?\n/).length : 0;
    const { imports, symbols } = extractCodeDependencies(filePath, text);
    const { children } = extractFileChildren(filePath, text);
    const symbolPreview = symbols.slice(0, 8).join(', ');
    const normPath = normalizePathKey(filePath);

    const id = this._nextId('file');
    const tokens = estimateTokens(text);
    const summary = `[sogr:${id} file="${normPath}" v${version} (${kind}, ${lineCount} lines, sha1:${hash})${symbolPreview ? ` symbols=[${symbolPreview}]` : ''} — call sogr_expand(id="${id}") for full text]`;
    const outline = formatFileOutline(id, normPath, version, lineCount, hash, imports, children);
    const outlineTokens = estimateTokens(outline);
    // Any large body may ship as an outline; the caller decides whether that
    // ingress is worthwhile, so the flag is not restricted to reads.
    const useOutlineOnIngress =
      lineCount > this.outlineThresholdLines &&
      outlineTokens < tokens * 0.65;

    const node = {
      id,
      type: 'file',
      key,
      filePath: normPath,
      version,
      hash,
      kind,
      content: text,
      summary,
      outline,
      outlineTokens,
      useOutlineOnIngress,
      tokens,
      summaryTokens: estimateTokens(summary),
      status: 'active',
      turnCreated: turn,
      turnLastUsed: turn,
      imports,
      symbols,
      children,
      meta,
    };

    this.nodes.set(id, node);
    this.latestByKey.set(key, id);

    if (prevNode) {
      prevNode.status = 'superseded';
      prevNode.supersededBy = id;
      prevNode.summary = `[sogr:${prevNode.id} SUPERSEDED by ${id} (v${version}) file="${prevNode.filePath}" v${prevNode.version} (${prevNode.kind}, sha1:${prevNode.hash}) — call sogr_expand(id="${prevNode.id}") if diff needed]`;
      prevNode.summaryTokens = estimateTokens(prevNode.summary);
      this._addEdge(id, prevNode.id, 'supersedes', version);
    }

    // Link import edges to any already-known file nodes in the graph
    this._linkFileDependencies(node);

    return node;
  }

  _linkFileDependencies(node) {
    const baseDir = path.posix.dirname(node.filePath);
    for (const imp of node.imports) {
      const candidates = new Set([
        imp,
        imp.replace(/\./g, '/') + '.py',
        imp.replace(/\./g, '/') + '/__init__.py',
        normalizePathKey(path.posix.join(baseDir, imp)),
        normalizePathKey(path.posix.join(baseDir, imp + '.js')),
        normalizePathKey(path.posix.join(baseDir, imp + '.ts')),
      ]);

      for (const other of this.nodes.values()) {
        if (other.type !== 'file' || other.id === node.id || other.status === 'superseded') {
          continue;
        }
        const otherNoExt = other.filePath.replace(/\.[^.]+$/, '');
        const otherBase = path.posix.basename(otherNoExt);
        if (
          candidates.has(other.filePath) ||
          candidates.has(otherNoExt) ||
          imp === otherBase ||
          imp.endsWith('.' + otherBase)
        ) {
          this._addEdge(node.id, other.id, 'imports', node.version);
        }
      }
    }

    // Reverse check: does an existing active file import this newly added file?
    const thisNoExt = node.filePath.replace(/\.[^.]+$/, '');
    const thisBase = path.posix.basename(thisNoExt);
    for (const other of this.nodes.values()) {
      if (other.type !== 'file' || other.id === node.id || other.status === 'superseded') {
        continue;
      }
      const otherDir = path.posix.dirname(other.filePath);
      for (const imp of other.imports || []) {
        const resolved = normalizePathKey(path.posix.join(otherDir, imp));
        if (
          imp === node.filePath ||
          imp === thisNoExt ||
          imp === thisBase ||
          imp.endsWith('.' + thisBase) ||
          resolved === node.filePath ||
          resolved + '.js' === node.filePath ||
          resolved + '.py' === node.filePath
        ) {
          this._addEdge(other.id, node.id, 'imports', other.version);
        }
      }
    }
  }

  /**
   * Record a command execution output (test/build/script).
   * @param {string} command
   * @param {string} output
   * @param {number} exitCode
   * @param {number} turn
   * @param {Record<string, any>} [meta]
   */
  recordCommand(command, output, exitCode, turn, meta = {}) {
    const cmdText = String(command || '').trim();
    const key = `cmd:${cmdText}`;
    const prevId = this.latestByKey.get(key);
    const prevNode = prevId ? this.nodes.get(prevId) : null;
    const version = (this.versionByKey.get(key) || 0) + 1;
    this.versionByKey.set(key, version);

    const text = String(output ?? '');
    const lines = text.split(/\r?\n/);
    const errLines = lines.filter((l) =>
      /(error|exception|traceback|failed|assert|errno|fatal)/i.test(l)
    );
    const tailLines = lines.slice(-Math.min(4, this.maxCommandSummaryLines));
    const snippetLines = (errLines.length > 0 ? errLines.slice(0, 6) : tailLines)
      .map((l) => l.trim())
      .filter(Boolean);

    const id = this._nextId('cmd');
    const preview = snippetLines.join(' | ').slice(0, 260);
    const summary = `[sogr:${id} cmd="${cmdText.slice(0, 64)}" v${version} exit=${exitCode ?? 0} (${lines.length} lines)${preview ? ` snippet="${preview}"` : ''} — call sogr_expand(id="${id}") for full output]`;

    const node = {
      id,
      type: 'command',
      key,
      command: cmdText,
      exitCode: exitCode ?? 0,
      version,
      hash: shortHash(text),
      content: text,
      summary,
      tokens: estimateTokens(text),
      summaryTokens: estimateTokens(summary),
      status: 'active',
      turnCreated: turn,
      turnLastUsed: turn,
      symbols: [],
      meta,
    };

    this.nodes.set(id, node);
    this.latestByKey.set(key, id);

    if (prevNode) {
      prevNode.status = 'superseded';
      prevNode.supersededBy = id;
      prevNode.summary = `[sogr:${prevNode.id} SUPERSEDED by ${id} (v${version}) cmd="${cmdText.slice(0, 64)}" exit=${prevNode.exitCode} — call sogr_expand(id="${prevNode.id}") if needed]`;
      prevNode.summaryTokens = estimateTokens(prevNode.summary);
      this._addEdge(id, prevNode.id, 'supersedes', version);
    }

    // Link command to any files mentioned in its command string or traceback
    for (const other of this.nodes.values()) {
      if (other.type === 'file' && other.status !== 'superseded') {
        const base = path.posix.basename(other.filePath);
        if (cmdText.includes(base) || text.includes(other.filePath) || text.includes(base)) {
          this._addEdge(id, other.id, 'tests', version);
        }
      }
    }

    return node;
  }

  /**
   * Record a grep/search/glob output.
   * @param {string} query
   * @param {string} output
   * @param {number} turn
   * @param {Record<string, any>} [meta]
   */
  recordSearch(query, output, turn, meta = {}) {
    const q = String(query || '').trim();
    const key = `search:${q}`;
    const prevId = this.latestByKey.get(key);
    const prevNode = prevId ? this.nodes.get(prevId) : null;
    const version = (this.versionByKey.get(key) || 0) + 1;
    this.versionByKey.set(key, version);

    const text = String(output ?? '');
    const lines = text.split(/\r?\n/).filter(Boolean);
    const id = this._nextId('search');
    const summary = `[sogr:${id} search="${q.slice(0, 64)}" v${version} (${lines.length} hits) — call sogr_expand(id="${id}") for matches]`;

    const node = {
      id,
      type: 'search',
      key,
      query: q,
      version,
      hash: shortHash(text),
      content: text,
      summary,
      tokens: estimateTokens(text),
      summaryTokens: estimateTokens(summary),
      status: 'active',
      turnCreated: turn,
      turnLastUsed: turn,
      symbols: [],
      meta,
    };

    this.nodes.set(id, node);
    this.latestByKey.set(key, id);

    if (prevNode) {
      prevNode.status = 'superseded';
      prevNode.supersededBy = id;
      this._addEdge(id, prevNode.id, 'supersedes', version);
    }

    return node;
  }

  /**
   * Compute dirty/affected subgraph I = Desc_G(seedIds) U seedIds over dependency edges.
   * Propagates through both outgoing references and incoming dependents (who imports/tests seed).
   * @param {string[]} seedIds
   * @param {number} [maxHops=2]
   * @returns {Set<string>}
   */
  getDirtySubgraph(seedIds, maxHops = 2) {
    const dirty = new Set();
    const queue = [];

    for (const id of seedIds || []) {
      if (this.nodes.has(id)) {
        dirty.add(id);
        queue.push({ id, depth: 0 });
      }
    }

    while (queue.length > 0) {
      const { id, depth } = queue.shift();
      if (depth >= maxHops) continue;

      for (const edge of this.edges) {
        if (edge.type === 'supersedes') continue;
        // If `other` imports or tests `id`, then `other` is dependent on `id`
        if (edge.to === id && !dirty.has(edge.from)) {
          const n = this.nodes.get(edge.from);
          if (n && n.status !== 'superseded') {
            dirty.add(edge.from);
            queue.push({ id: edge.from, depth: depth + 1 });
          }
        }
        // Also keep direct dependencies of `id` in working set (1-hop context)
        if (edge.from === id && depth === 0 && !dirty.has(edge.to)) {
          const n = this.nodes.get(edge.to);
          if (n && n.status !== 'superseded') {
            dirty.add(edge.to);
            queue.push({ id: edge.to, depth: depth + 1 });
          }
        }
      }
    }

    return dirty;
  }

  /**
   * Losslessly retrieve the full content (or a targeted symbol/line slice) of any node by ID.
   * @param {string} nodeId
   * @param {{ symbol?: string, startLine?: number, endLine?: number }} [opts]
   */
  expand(nodeId, opts = {}) {
    let node = this.nodes.get(nodeId);
    if (!node) return null;
    if (node.isDuplicateOf && this.nodes.has(node.isDuplicateOf)) {
      node = this.nodes.get(node.isDuplicateOf);
    }

    const lines = String(node.content ?? '').split(/\r?\n/);

    if (opts.symbol && Array.isArray(node.children)) {
      const target = String(opts.symbol).toLowerCase();
      const child =
        node.children.find((c) => c.name.toLowerCase() === target) ||
        node.children.find((c) => c.name.toLowerCase().includes(target));
      if (child) {
        const slice = lines
          .slice(child.startLine - 1, child.endLine)
          .map((l, idx) => `${child.startLine + idx}: ${l}`)
          .join('\n');
        return {
          id: node.id,
          type: node.type,
          key: node.key,
          version: node.version,
          status: node.status,
          symbol: child.name,
          startLine: child.startLine,
          endLine: child.endLine,
          content: slice,
        };
      }
    }

    if (typeof opts.startLine === 'number' || typeof opts.endLine === 'number') {
      const start = Math.max(1, opts.startLine ?? 1);
      const end = Math.min(lines.length, opts.endLine ?? start + 79);
      const slice = lines
        .slice(start - 1, end)
        .map((l, idx) => `${start + idx}: ${l}`)
        .join('\n');
      return {
        id: node.id,
        type: node.type,
        key: node.key,
        version: node.version,
        status: node.status,
        startLine: start,
        endLine: end,
        content: slice,
      };
    }

    return {
      id: node.id,
      type: node.type,
      key: node.key,
      version: node.version,
      status: node.status,
      content: node.content,
    };
  }

  /**
   * Summary statistics of the graph.
   */
  getStats() {
    let activeNodes = 0;
    let supersededNodes = 0;
    let compactedNodes = 0;
    let rawNodeTokens = 0;
    let compactNodeTokens = 0;

    for (const n of this.nodes.values()) {
      rawNodeTokens += n.tokens;
      if (n.status === 'superseded') {
        supersededNodes += 1;
        compactNodeTokens += n.summaryTokens;
      } else if (n.status === 'compacted') {
        compactedNodes += 1;
        compactNodeTokens += n.summaryTokens;
      } else {
        activeNodes += 1;
        compactNodeTokens += n.tokens;
      }
    }

    return {
      totalNodes: this.nodes.size,
      totalEdges: this.edges.length,
      activeNodes,
      supersededNodes,
      compactedNodes,
      rawNodeTokens,
      compactNodeTokens,
    };
  }
}
