# dsh-sogr-compiler — 面向 DeepSeek Harness (`dsh`) 的 SOGR 上下文编译器

将 **SOGR（语义对象图运行时）** 落地为标准的 **DeepSeek Harness (`dsh`) / Cordis** 插件。它不重复造 CodeGraph/LSP 等静态代码索引轮子，而是专注管好 **多轮 Agent 对话流中的动态上下文状态**：

1. **分层骨架入站（Hierarchical Outline Ingress）**：超过 `outlineThresholdLines`（默认 120 行）的大文件首次 `read_file` 时，只把带行号范围的**符号大纲**注入上下文，不从源头污染 KV 前缀；需要修改某段代码时，模型调用 `sogr_expand(id, { symbol | startLine, endLine })` 按需无损展开。
2. **入站零破坏去重（Zero-Break Ingress Dedup）**：对未改动文件的重复 `read_file` 直接折叠为短引用，不改写历史前缀。
3. **高水位 PGR + HBR 前缀冻结（`sogr-epoch`）**：低于 `triggerTokens`（默认 48,000）时不触发前缀重编译，最大化吃满 DeepSeek **0.1x** KV 前缀缓存折扣；超过高水位且失效占比达标时才做一次 PGR，同时按 `supersedes` 版本覆盖与依赖子图保留全部最新编辑与活跃上下文。
4. **可插拔外部依赖接口（`dependencyProvider`）**：内置轻量 `import` 依赖提取，同时预留可选的 `dependencyProvider`（`getDependencies` / `getDependents`），可直接接入 CodeGraph 或 LSP 的静态调用图，不强绑任何单一索引器。

---

## 核心架构

```text
tools/post-execute ──▶ SemanticObjectGraph (文件/符号子节点/命令/搜索 + 版本与依赖边)
                            ├─ 大文件首次读取 ──▶ 分层符号大纲入站 (OUTLINE + 行号 span)
                            ├─ 未变化重复读取 ──▶ 入站零破坏引用折叠
                            ├─ 可选外部依赖源 ──▶ dependencyProvider (如 CodeGraph / LSP)
                            │
agent/pre-step     ──▶ ContextCompiler (sogr-epoch)
                            ├─ 未达高水位 (< triggerTokens)：HBR 冻结前缀，KV Cache 零损失
                            └─ 超过高水位且过期比例超阈值：触发 PGR 清理旧版本/过期命令
                            │
tools.register     ──▶ sogr_expand(id, symbol?, startLine?, endLine?) / sogr_stats()
```

---

## 在 DeepSeek Harness (`dsh`) 中安装与加载

### 方式 A：直接从 GitHub 安装

```bash
# 桌面客户端 (desktop profile)
dsh plugin --profile desktop add "github:heiyantutu/dsh-sogr-compiler"

# 或 Web 端 (web profile)
dsh plugin --profile web add "github:heiyantutu/dsh-sogr-compiler"
```

### 方式 B：从本地目录软链安装（开发调试）

```bash
dsh plugin --profile desktop add "link:<path-to-dsh-sogr-compiler>"
```

安装后**重启** `dsh web`（或桌面端进程）使配置生效，并验证插件已挂载：

```powershell
# PowerShell
dsh web --dump-config | Select-String sogr
```

```bash
# macOS / Linux
dsh web --dump-config | grep sogr
```

### 方式 C：手动合并到 Profile 的 `cordis.patch.yml`

将 [cordis.patch.yml](cordis.patch.yml) 加入 `~/.dsh/profiles/<profile>/cordis.patch.yml`：

```yaml
- insert:
    - id: sogr-context-compiler
      name: dsh-sogr-compiler
      config:
        mode: sogr-epoch
        triggerTokens: 48000
        outlineThresholdLines: 120
        repairIntervalK: 12
        staleThreshold: 0.4
        keepRecentTurns: 3
        maxCommandSummaryLines: 12
        cacheHitCostRatio: 0.1
        registerTools: true
```

### 配置项

| 参数 | 默认值 | 说明 |
|---|---|---|
| `mode` | `'sogr-epoch'` | `'raw'` \| `'sogr-epoch'` |
| `triggerTokens` | `48000` | 高水位门控阈值：低于该 token 数时不触发前缀重编译 |
| `outlineThresholdLines` | `120` | 超过该行数的大文件首次读取时先注入分层符号大纲 |
| `repairIntervalK` | `12` | 达到高水位后的 PGR 周期修复轮次间隔 |
| `staleThreshold` | `0.4` | 达到高水位后触发 PGR 的失效 token 占比阈值 |
| `keepRecentTurns` | `3` | 最近几轮的节点保留在活跃工作集中 |
| `maxCommandSummaryLines` | `12` | 折叠命令输出时提取的摘要行数上限 |
| `registerTools` | `true` | 是否注册 `sogr_expand` 与 `sogr_stats` 工具 |
| `dependencyProvider` | `null` | 可选外部依赖提供器 `{ getDependencies(path), getDependents(path) }`（如接 CodeGraph/LSP） |

---

## 实测效果（基于本仓库真实代码文件）

在 [benchmark/run.js](benchmark/run.js) 中，使用本仓库真实的 `.py` 与 `.md` 文件模拟 3 组多轮 Coding Agent 会话，对比 `raw`、经典滑动窗口 `obs-masking`（SWE-agent / JetBrains 基线）与 `sogr-epoch`；所有大文件在后续被编辑前均模拟扣除了显式 `sogr_expand` 的展开 token（完整数据见 [benchmark/report.md](benchmark/report.md)）：

| 场景 | 模式 | 累计输入 Token | 原始 Token 节省 | 峰值上下文 | 峰值节省 | KV 缓存命中率 | 等效计费 (0.1x) | 成本节省 (0.1x) | 成本节省 (0.25x) | 最新编辑保留 |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| 20 轮 Bugfix | `raw` | 660,883 | 0.0% | 53,041 | 0.0% | 92.0% | 113,877 | 0.0% | 0.0% | 2/2 |
| 20 轮 Bugfix | `obs-masking` | 214,231 | 67.6% | 21,670 | 59.1% | 12.6% | 189,977 | -66.8% | +5.4% | 1/2 |
| 20 轮 Bugfix | `sogr-epoch` | 259,054 | **60.8%** | 28,105 | **47.0%** | **89.1%** | 51,251 | **+55.0%** | **+58.1%** | **2/2** |
| 30 轮重构探索 | `raw` | 1,434,299 | 0.0% | 89,842 | 0.0% | 93.7% | 224,366 | 0.0% | 0.0% | 3/3 |
| 30 轮重构探索 | `obs-masking` | 371,253 | 74.1% | 25,851 | 71.2% | 6.9% | 348,239 | -55.2% | +17.4% | 1/3 |
| 30 轮重构探索 | `sogr-epoch` | 491,880 | **65.7%** | 41,316 | **54.0%** | **91.6%** | 86,451 | **+61.5%** | **+63.8%** | **3/3** |
| 40 轮长程编辑 | `raw` | 2,720,553 | 0.0% | 123,178 | 0.0% | 95.5% | 383,021 | 0.0% | 0.0% | 7/7 |
| 40 轮长程编辑 | `obs-masking` | 510,706 | 81.2% | 23,266 | 81.1% | 11.8% | 456,429 | -19.2% | +39.8% | 3/7 |
| 40 轮长程编辑 | `sogr-epoch` | 1,058,231 | **61.1%** | 51,750 | **58.0%** | **90.8%** | 193,801 | **+49.4%** | **+56.3%** | **7/7** |

---

## 本地运行测试与基准

```bash
npm test       # 运行 9 项单元与 Cordis 集成测试
npm run bench  # 基于本仓库真实文件运行 3 场景对比基准
```
