# dsh-sogr-compiler — 面向 DeepSeek Harness (`dsh`) 的 SOGR 上下文编译器

把 **SOGR（语义对象图运行时）** 落地为标准的 **DeepSeek Harness (`dsh`) / Cordis** 插件。

它管的是**多轮 Agent 对话流中的动态上下文状态**：把工具结果编译进一张语义对象图，并在结果**进入历史之前**决定它该以什么形态交给模型——完整正文、符号大纲、去重引用，还是摘要。

---

## 为什么必须在 `tools/post-execute` 里压缩

DSH 的消息历史一旦发送就会被前缀缓存（DeepSeek 的 **0.1x** 缓存价）复用。**任何对已发送历史的改写都会让缓存整体失效**，省下的 token 往往还不够赔上缓存折扣。

所以本插件只做**入站优化（ingress optimization）**：

```text
tools/post-execute(exec, result, next)
    ├─ 把结果写入 Semantic Object Graph（文件 / 命令 / 搜索 + 版本与依赖边）
    ├─ 大文件首次读取 ──▶ 返回 { kind:'accept', content: 符号大纲 }
    ├─ 未变化重复读取 ──▶ 返回 { kind:'accept', content: 去重引用 }
    └─ 其它 ─────────▶ 原样放行 next()，字节不变，缓存零损失
```

因为替换发生在消息**写入历史之前**，模型看到的第一个版本就已经是压缩后的版本，后续轮次的前缀保持逐字节一致。

---

## 修复记录（v0.2.0）

v0.1.x 在真实 DSH 上装不起来也用不了，原因有四个，均已修复：

| # | 问题 | 真实 API | 后果 |
|---|---|---|---|
| 1 | `tools/post-execute` 签名写成 `(exec, next)` | `(exec, result, next)` | 第二个参数拿到的是 `result` 对象，`typeof next === 'function'` 恒为假，监听器返回 `undefined`，真实 pipeline 随即在 `decision.additionalContexts` 上抛 `TypeError` —— **这就是「装了会报错」** |
| 2 | `agent/pre-step` 改写 `step.messages` 后 `return next()` | 必须 `return { kind:'enter', messages }` | 压缩结果被完全丢弃，插件等于没干活 |
| 3 | 工具定义用自定义 DSL `{ type, required }`，且未经 `defineTool` | `ctx.tools.register` 需要对象根 JSON Schema + `output { schema, render }` | `register` 抛 `TypeError`，`sogr_expand` / `sogr_stats` 注册失败 |
| 4 | 用 `payload.sessionId / agentId` 取会话身份，`typeof content === 'string'` 取文本 | 身份在 `payload.agent.id`，消息 `content` 恒为 `ContentBlock[]` | 所有会话塌缩成 `'default'` 共享同一张图；查询相关性判断永远拿到空串 |

另外修正：`useOutlineOnIngress` 原先只对 `read` 生效（编辑后的大文件永远不压），`inject` 未声明在 `apply` 上（工具注册不等待 `tools` 就绪）。

### 缓存命中率不再由插件瞎算

v0.1.x 的 `sogr_stats` 在 `agent/pre-step` 里用「本步新增消息」估算缓存命中，结果恒为 `0`。**这个算法从定义上就是错的**：`payload.messages` 只是本轮从 inbox 取出的增量消息，不是完整 prompt，拿它算前缀命中率没有意义。

现在改为读取 `ctx.tokenMeter.measure(session).baseline.usage` —— 那是 **provider 上报的真实 `cacheReadTokens`**：

```text
cacheHitRate = cacheReadTokens / (inputTokens + cacheReadTokens + cacheWriteTokens)
```

**重要：很多 provider 根本不报告缓存字段。** 例如 `magpie` 网关只返回 `inputTokens` / `outputTokens` / `totalTokens`。实测 216 次调用，`cacheReadTokens` 出现 **0 次**。

所以插件严格区分三种情况，`sogr_stats` 的 `cacheNote` 会说明属于哪一种：

| 情况 | `cacheHitRate` | `cacheNote` |
|---|---|---|
| provider 没报告缓存字段（如 magpie） | `null` | 「cannot be measured here — unknown, not 0%」 |
| 还没有锚定任何完成调用 | `null` | 「No provider usage anchored yet」 |
| provider 明确报告缓存为 0 | `0` | 「this is a real 0%」 |

**「没有数据」和「缓存全未命中」是两件事。** 把前者显示成 0% 会让人误判插件把缓存搞坏了——这正是 v0.2.0 初版仍然犯的错误（`usage.cacheReadTokens ?? 0`），已在 v0.2.1 修正。

插件自身的收益用 `savedTokens` / `compactedResults` 单独汇报——那是入站压缩真实省下的 token，**始终可知**，和缓存命中率是两个独立指标。

> 想看真实缓存命中率，需要用会报告缓存字段的 provider（如 DeepSeek 官方 API 的 `prompt_cache_hit_tokens`）。走 magpie 这类网关时该指标不可测，这是网关的限制，不是插件的问题。

---

## 核心架构

```text
tools/post-execute ──▶ SemanticObjectGraph (文件/符号子节点/命令/搜索 + 版本与依赖边)
                            ├─ 大文件首次读取 ──▶ 符号大纲入站 (OUTLINE + 行号 span)
                            ├─ 未变化重复读取 ──▶ 去重引用折叠
                            ├─ 超预算命令/搜索 ──▶ 摘要入站（失败结果永不压缩）
                            └─ 可选外部依赖源 ──▶ dependencyProvider (CodeGraph / LSP)
                            │
agent/pre-step     ──▶ 仅做计量与缓存命中统计，绝不改写消息
                            │
ctx.tools.register ──▶ sogr_expand(id, symbol?, start_line?, end_line?) / sogr_stats()
```

`sogr_expand` 是可逆展开：被压成大纲或摘要的内容仍完整保存在图里，模型可以按节点 id 无损取回全文、单个符号或指定行区间。

---

## 安装

```bash
# 桌面客户端
dsh plugin --profile desktop add "github:heiyantutu/dsh-sogr-compiler"

# Web 端
dsh plugin --profile web add "github:heiyantutu/dsh-sogr-compiler"

# 本地开发（软链）
dsh plugin --profile desktop add "link:<path-to-dsh-sogr-compiler>"
```

`dsh plugin` 会把参数原样转发给 pnpm，所以 `add` / `remove` / `why` 都可用。包内自带 [cordis.patch.yml](cordis.patch.yml)，**安装即可，不需要再手动合并到 profile**。

安装后重启 `dsh web`（或桌面端进程），在 **Plugins** 页面确认 `sogr-context-compiler` 这一行为启用状态。

---

## 配置项

| 参数 | 默认值 | 说明 |
|---|---|---|
| `mode` | `'sogr-epoch'` | `'raw'` 完全透传（用于对照基线）\| `'sogr-epoch'` 启用入站优化 |
| `triggerTokens` | `48000` | 高水位：低于该值时不做周期图修复 |
| `outlineThresholdLines` | `120` | 超过该行数的文件以符号大纲入站 |
| `repairIntervalK` | `12` | 高水位以上的图修复周期（轮） |
| `staleThreshold` | `0.4` | 高水位以上触发修复的失效 token 占比 |
| `keepRecentTurns` | `3` | 最近几轮的节点保留在活跃工作集 |
| `maxCommandSummaryLines` | `12` | 折叠命令输出时的摘要行数上限 |
| `ingressTokenBudget` | `2000` | 单个工具结果超过该 token 数才考虑压缩 |
| `registerTools` | `true` | 是否注册 `sogr_expand` / `sogr_stats` |
| `dependencyProvider` | `null` | 可选 `{ getDependencies(path), getDependents(path) }`，接 CodeGraph / LSP |

**失败结果永不压缩**：`exitCode !== 0` 的命令输出原样保留，因为诊断尾部正是模型需要的信息。

---

## 实测效果

[benchmark/run.js](benchmark/run.js) 用本仓库真实文件模拟 3 组多轮会话，对比 `raw`、滑动窗口 `obs-masking`（SWE-agent / JetBrains 基线）与 `sogr-epoch`（完整数据见 [benchmark/report.md](benchmark/report.md)）：

| 场景 | 模式 | 累计输入 Token | 原始 Token 节省 | KV 缓存命中率 | 等效计费 (0.1x) | 成本节省 (0.1x) | 最新编辑保留 |
|---|---|---:|---:|---:|---:|---:|---:|
| 30 轮重构探索 | `raw` | 1,123,958 | 0.0% | 93.5% | 177,982 | 0.0% | 3/3 |
| 30 轮重构探索 | `obs-masking` | 302,300 | 73.1% | 8.0% | 280,592 | **-57.7%** | 2/3 |
| 30 轮重构探索 | `sogr-epoch` | 534,566 | 52.4% | **92.5%** | 89,460 | **+49.7%** | **3/3** |
| 40 轮长程编辑 | `raw` | 1,832,413 | 0.0% | 95.5% | 256,974 | 0.0% | 7/7 |
| 40 轮长程编辑 | `obs-masking` | 349,889 | 80.9% | 15.7% | 300,454 | **-16.9%** | 3/7 |
| 40 轮长程编辑 | `sogr-epoch` | 890,496 | 51.4% | **90.7%** | 163,208 | **+36.5%** | **7/7** |

关键点：`obs-masking` 的 token 节省更漂亮，但**打碎了前缀缓存**，在 0.1x 缓存价下反而更贵，并且会误删早已编辑过的文件。`sogr-epoch` 用更少的 token 节省换来 90%+ 的缓存命中率和 100% 的最新编辑保留。

> 说明：`compile()` 是**离线模拟器**，用于复现论文测量；插件运行时走的是 `planIngress()`（在 `tools/post-execute` 内联压缩）。

---

## 本地运行

```bash
npm test       # 22 项单元与 Cordis 集成测试
npm run bench  # 3 场景对比基准
```

测试用真实的 Cordis waterfall 语义驱动监听器，因此签名错误会被直接测出来。

---

## 许可

MIT
