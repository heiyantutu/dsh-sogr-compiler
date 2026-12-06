# SOGR Agent Context Compiler (`dsh-sogr-compiler`) Benchmark Report

Evaluated on **real Python & Markdown files from this repository** (`experiments/**/*.py`, `README.zh.md`).

Three approaches compared on identical multi-turn DeepSeek Harness sessions:
- **`raw`**: Standard append-only message history (baseline).
- **`obs-masking`**: SWE-agent / JetBrains sliding-window Observation Masking (`keepRecentTurns=4`, time-based blind masking).
- **`sogr-epoch`**: SOGR runtime — large-file hierarchical outline ingress (`outlineThresholdLines=120`, with honest simulated `sogr_expand` tokens before editing) + zero-break ingress deduplication + HBR prefix-freeze + High-Water-Mark PGR (`triggerTokens=48000`, `repairIntervalK=12`, `staleThreshold=0.40`, `keepRecentTurns=3`).

DeepSeek Context Caching pricing model:
- `Effective Billed (0.1x hit)`: `cache_miss_tokens + 0.10 * cache_hit_tokens` (DeepSeek API standard 90% cache hit discount).
- `Effective Billed (0.25x hit)`: `cache_miss_tokens + 0.25 * cache_hit_tokens` (conservative sensitivity check).

## Scenario 1: Iterative Bugfix & Test Loop (20 turns)

| Mode | Cum. Input Tokens | Raw Saved | Peak Turn Tokens | Peak Saved | KV Cache Hit | Effective Cost (0.1x hit) | Cost Saved (0.1x) | Cost Saved (0.25x) | Recompiles / Masks | Latest Edits Retained |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| `raw` | 660,883 | 0.0% | 53,041 | 0.0% | 92.0% | 113,877 | 0.0% | 0.0% | 0 | 2/2 |
| `obs-masking` | 214,231 | 67.6% | 21,670 | 59.1% | 12.6% | 189,977 | -66.8% | 5.4% | 16 | 1/2 |
| `sogr-epoch` | 259,054 | 60.8% | 28,105 | 47.0% | 89.1% | 51,251 | 55.0% | 58.1% | 1 | 2/2 |

Graph state (sogr-epoch): 19 nodes (9 superseded, 1 compacted, 9 active), 50 dependency edges, 2 simulated `sogr_expand` calls.

## Scenario 2: Codebase Exploration & Refactor (30 turns)

| Mode | Cum. Input Tokens | Raw Saved | Peak Turn Tokens | Peak Saved | KV Cache Hit | Effective Cost (0.1x hit) | Cost Saved (0.1x) | Cost Saved (0.25x) | Recompiles / Masks | Latest Edits Retained |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| `raw` | 1,434,299 | 0.0% | 89,842 | 0.0% | 93.7% | 224,366 | 0.0% | 0.0% | 0 | 3/3 |
| `obs-masking` | 371,253 | 74.1% | 25,851 | 71.2% | 6.9% | 348,239 | -55.2% | 17.4% | 26 | 1/3 |
| `sogr-epoch` | 491,880 | 65.7% | 41,316 | 54.0% | 91.6% | 86,451 | 61.5% | 63.8% | 1 | 3/3 |

Graph state (sogr-epoch): 29 nodes (10 superseded, 1 compacted, 18 active), 103 dependency edges, 3 simulated `sogr_expand` calls.

## Scenario 3: Long Multi-Edit Session (40 turns)

| Mode | Cum. Input Tokens | Raw Saved | Peak Turn Tokens | Peak Saved | KV Cache Hit | Effective Cost (0.1x hit) | Cost Saved (0.1x) | Cost Saved (0.25x) | Recompiles / Masks | Latest Edits Retained |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| `raw` | 2,720,553 | 0.0% | 123,178 | 0.0% | 95.5% | 383,021 | 0.0% | 0.0% | 0 | 7/7 |
| `obs-masking` | 510,706 | 81.2% | 23,266 | 81.1% | 11.8% | 456,429 | -19.2% | 39.8% | 36 | 3/7 |
| `sogr-epoch` | 1,058,231 | 61.1% | 51,750 | 58.0% | 90.8% | 193,801 | 49.4% | 56.3% | 2 | 7/7 |

Graph state (sogr-epoch): 40 nodes (19 superseded, 8 compacted, 13 active), 152 dependency edges, 6 simulated `sogr_expand` calls.

## Key Takeaways

1. **Sliding-window Observation Masking (`obs-masking`) breaks KV prefix cache AND drops older active edits**: masking at a fixed 4-turn window destroys prefix continuity (low KV cache hit rate, hurting `0.1x` billed cost) and blindly masks edited files that were touched >4 turns ago.
2. **SOGR (`sogr-epoch` + skeleton ingress + high-water-mark PGR) preserves both KV cache and active edits**: below `triggerTokens=48000` it avoids prefix recompiles while large-file skeleton ingress and unchanged-read deduplication save tokens from turn 0 with zero cache penalty; above `48000` tokens PGR compresses superseded versions while retaining **100%** of latest edited files verbatim.
