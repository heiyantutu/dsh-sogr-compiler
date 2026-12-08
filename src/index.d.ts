export const name: 'sogr-context-compiler';

/**
 * Services the plugin requires. Declared on `apply` because Cordis reads
 * `plugin.inject` from the applied entry point.
 */
export const inject: readonly ['tools'];

export interface DependencyProvider {
  getDependencies?: (filePath: string) => string[];
  getDependents?: (filePath: string) => string[];
}

export interface SogrCompilerConfig {
  mode: 'raw' | 'sogr-epoch';
  triggerTokens: number;
  outlineThresholdLines: number;
  repairIntervalK: number;
  staleThreshold: number;
  keepRecentTurns: number;
  maxCommandSummaryLines: number;
  cacheHitCostRatio: number;
  /** Compact any single tool result at or above this many tokens. */
  ingressTokenBudget: number;
  registerTools: boolean;
  dependencyProvider?: DependencyProvider | null;
}

export const DEFAULT_CONFIG: SogrCompilerConfig;

export function resolveConfig(raw: unknown): SogrCompilerConfig;

/** Concatenate the text blocks of a DSH message's `content`. */
export function messageText(message: { content?: unknown } | undefined): string;

export interface SogrToolCall {
  toolName: string;
  args?: Record<string, any>;
  output: string;
  exitCode?: number;
  turn?: number;
  messageIndex?: number;
}

export interface SogrNode {
  id: string;
  type: 'file' | 'command' | 'search';
  key: string;
  version: number;
  status: string;
  content: string;
  summary: string;
  tokens: number;
  summaryTokens: number;
  outline?: string;
  outlineTokens?: number;
  useOutlineOnIngress?: boolean;
  isDuplicateOf?: string;
  filePath?: string;
  exitCode?: number;
  turnCreated: number;
  turnLastUsed: number;
  symbols: string[];
  meta: Record<string, any>;
}

export interface SogrExpansion {
  id: string;
  type: string;
  key: string;
  version: number;
  status: string;
  symbol?: string;
  startLine?: number;
  endLine?: number;
  content: string;
}

export class SemanticObjectGraph {
  constructor(opts?: { maxCommandSummaryLines?: number; outlineThresholdLines?: number });
  nodes: Map<string, SogrNode>;
  edges: Array<{ from: string; to: string; type: string; version: number }>;
  upsertFile(filePath: string, content: string, turn: number, kind?: 'read' | 'edit' | 'write', meta?: Record<string, any>): SogrNode;
  recordCommand(command: string, output: string, exitCode: number, turn: number, meta?: Record<string, any>): SogrNode;
  recordSearch(query: string, output: string, turn: number, meta?: Record<string, any>): SogrNode;
  getDirtySubgraph(seedIds: string[], maxHops?: number): Set<string>;
  expand(nodeId: string, opts?: { symbol?: string; startLine?: number; endLine?: number }): SogrExpansion | null;
  getStats(): {
    totalNodes: number;
    totalEdges: number;
    activeNodes: number;
    supersededNodes: number;
    compactedNodes: number;
    rawNodeTokens: number;
    compactNodeTokens: number;
  };
}

export class ContextCompiler {
  constructor(config?: Partial<SogrCompilerConfig>);
  graph: SemanticObjectGraph;
  dependencyProvider: DependencyProvider | null;
  epoch: number;
  ingestToolExecution(exec: SogrToolCall): SogrNode | null;
  /**
   * Decide the model-facing form of one freshly executed tool result.
   * @returns replacement content blocks, or null to keep the original bytes
   */
  planIngress(node: SogrNode | null, content: Array<Record<string, any>>): Array<Record<string, any>> | null;
  compile(
    messages: Array<Record<string, any>>,
    opts?: { turn?: number; query?: string; mode?: string; forceRecompile?: boolean }
  ): {
    messages: Array<Record<string, any>>;
    stats: Record<string, any>;
  };
}

export function estimateTokens(text: string): number;
export function estimateMessagesTokens(messages: Array<Record<string, any>>): number;
export function computePrefixCacheHit(prevMessages: Array<Record<string, any>>, currMessages: Array<Record<string, any>>): number;

/** Provider-reported token accounting for one anchored request. */
export interface ProviderUsage {
  inputTokens: number;
  outputTokens: number;
  /** `null` when the provider does not report this bucket at all. */
  cacheReadTokens: number | null;
  /** `null` when the provider does not report this bucket at all. */
  cacheWriteTokens: number | null;
  totalTokens: number;
  /** Whether the provider reported any cache bucket for this request. */
  cacheReported: boolean;
  /** `cacheReadTokens / (inputTokens + cacheReadTokens + cacheWriteTokens)`, or null when unreported. */
  cacheHitRate: number | null;
}

export interface SogrStats {
  totalNodes: number;
  totalEdges: number;
  activeNodes: number;
  supersededNodes: number;
  compactedNodes: number;
  rawNodeTokens: number;
  compactNodeTokens: number;
  epoch: number;
  /** Tool results the plugin shortened before they entered history. */
  compactedResults: number;
  /** Estimated tokens those replacements removed. Always known. */
  savedTokens: number;
  /** Provider-reported usage, or null before any completed call is anchored. */
  providerUsage: ProviderUsage | null;
  /**
   * Provider-reported prefix-cache hit rate.
   *
   * `null` means unknown, which happens for two distinct reasons: no completed
   * call is anchored yet, or the provider omits the cache buckets (the `magpie`
   * gateway returns only input/output/total). Read `cacheNote` for the cause.
   * Never a fabricated `0` — a missing field is not a cache miss.
   */
  cacheHitRate: number | null;
  /** Human-readable explanation of the `cacheHitRate` value. */
  cacheNote: string;
}

/**
 * Cordis plugin entry point.
 * @param ctx Cordis context; requires the `tools` service
 * @param userConfig partial plugin configuration
 */
export declare function apply(ctx: any, userConfig?: Partial<SogrCompilerConfig>): void;
