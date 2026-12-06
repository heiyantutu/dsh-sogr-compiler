export const name: 'sogr-context-compiler';

export const inject: string[];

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
  registerTools: boolean;
  dependencyProvider?: DependencyProvider | null;
}

export const DefaultConfig: SogrCompilerConfig;

export const Config: ((raw?: Partial<SogrCompilerConfig>) => SogrCompilerConfig) & {
  '~standard': {
    version: 1;
    vendor: string;
    validate: (raw?: unknown) => { value: SogrCompilerConfig } | { issues: Array<{ message: string; path?: string[] }> };
  };
  validate: (raw?: Partial<SogrCompilerConfig>) => SogrCompilerConfig;
};

export function apply(ctx: any, userConfig?: Partial<SogrCompilerConfig>): void;

export class SemanticObjectGraph {
  constructor(opts?: { maxCommandSummaryLines?: number; outlineThresholdLines?: number });
  upsertFile(filePath: string, content: string, turn: number, kind?: 'read' | 'edit' | 'write', meta?: Record<string, any>): any;
  recordCommand(command: string, output: string, exitCode: number, turn: number, meta?: Record<string, any>): any;
  recordSearch(query: string, output: string, turn: number, meta?: Record<string, any>): any;
  getDirtySubgraph(seedIds: string[], maxHops?: number): Set<string>;
  expand(nodeId: string, opts?: { symbol?: string; startLine?: number; endLine?: number }): {
    id: string;
    type: string;
    key: string;
    version: number;
    status: string;
    symbol?: string;
    startLine?: number;
    endLine?: number;
    content: string;
  } | null;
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
  ingestToolExecution(exec: {
    toolName: string;
    args?: Record<string, any>;
    output: string;
    exitCode?: number;
    turn?: number;
    messageIndex?: number;
  }): any;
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
