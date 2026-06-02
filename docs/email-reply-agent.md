# 设计方案：供应商邮件回复 Agent（draft-only）

> 状态：第 1 期已实现初稿（`lib/email-reply.mjs` / `modes/email-reply.md` / `email-agent.mjs` / `tests/email-reply.test.mjs`）。本期只产出"解析 + 抽取 + 起草回信"，**不自动发送、不改业务表**。
> 入站来源：本地 `.eml` / `.json` 文件夹。
> 本文遵循 `DATA_CONTRACT.md` 的层级约定与 `AGENTS.md` 的 Node↔LLM 协作范式。

---

## 1. 定位

这个 agent **不是自动群发工具**，而是**供应商回信的分流与下一轮回信起草器**。

它要回答的核心问题不是"怎么自动回复客户"，而是：

> 这封供应商回信里，对方是什么角色？是真 Omasum 还是 mixed tripe？透露了哪些报价/产能/视频线索？该把这家公司推进到哪个状态？下一轮该用对方语言问什么、要什么证据？

对应蓝皮书模块 **7 供应商审问助手** 与 **8 证据与视频 QC** 的"回流"环节，把已有的 `supplier-interview` 询问清单从"第一轮发问"延伸到"读懂回信 + 起草续问"。

### 为什么只起草、不自动发

两条硬约束决定了人工必须留在发送环节（CLAUDE.md §10、`modes/_shared.md`）：

1. **证据优先**：邮件纯文本不能升级证据等级。对方在邮件里说"有 omasum、能发越南"只是 claim，证据等级最高封顶 **E1**，必须等到视频/照片/单据才升级。
2. **人机协同 + 对外不可逆**：发信是对外动作，不可撤回。AI 负责读懂、抽取、起草、给出评分增量；人负责按下发送。

---

## 2. 架构：套用现有 `score` 流水线，不另起炉灶

本项目已有统一范式（`AGENTS.md`）：**Node 准备数据 → 拼带护栏的 LLM prompt → LLM 返回 JSON → Node 套硬护栏 → 写 TSV + reports + 审计日志**。邮件 agent 完全照抄这个结构。

| 现有（A-G 评估） | 新增（邮件回复） | 层 |
| --- | --- | --- |
| `lib/llm-evaluation.mjs` | `lib/email-reply.mjs` | 系统层 |
| `modes/evaluate.md` | `modes/email-reply.md` | 系统层（prompt）|
| `score.mjs` / `llm-evaluate.mjs` | `email-agent.mjs` | 系统层（CLI 入口）|
| `data/llm-evaluations.tsv`（审计）| `data/email-threads.tsv`（往来+草稿审计）| 用户层 |
| `reports/evaluations/*` | `reports/emails/*` | 用户层 |
| 复用 `modes/_shared.md` 护栏 | 同左 | 系统层 |
| — | 复用 `modes/supplier-interview.md` 作为"必问清单"来源 | 系统层 |

落库**复用已有业务表**，不新建多余表：

- 联系人 / 语言 / WhatsApp / 角色 → `data/contacts.tsv`
- 报价 / 装柜 / 港口 / 付款条件 / 周供量 → `data/quotes.tsv`
- 邮件里提到的视频/照片链接 → `data/evidence.tsv`（写入但 `human_review` 留空、`evidence_level` 由护栏封顶 E1）
- 公司状态推进（如 `已联系 → 要视频`）与评分增量 → `data/companies.tsv`
- 唯一新增表：`data/email-threads.tsv`（每封回信一行 + 起草内容 + draft/approved 状态）

---

## 3. 数据流（一封回信进来）

```
inbound/  *.eml | *.json
  │
  ├─[lib/email-reply.mjs] 解析：发件人、主题、正文、附件名、检测语言
  │     纯解析，零外部依赖（Node 内置；.eml 用最小 MIME 拆头/正文）
  │
  ├─ 用 lib/text.mjs 的 companyKey/normalizeText 把发件人邮箱/公司名
  │     匹配到 data/companies.tsv 与 data/contacts.tsv 的既有记录
  │
  ├─ 拼 prompt（lib/email-reply.mjs::buildEmailReplyPrompt）：
  │     modes/_shared.md  +  modes/supplier-interview.md（必问清单）
  │   + modes/email-reply.md（输出契约） + 本公司当前 O/E/D/status
  │   + config/mission.yml（产品/关键词/语言/目的港/装柜标准）
  │   + 这封邮件正文
  │
  ├─ LLM 返回 JSON（见 §4）
  │
  ├─[Node 套硬护栏] constrainEmailAssessment()：
  │     · evidence_level 一律封顶 E1（纯文本不升级，复用 capEvidenceLevel 思路）
  │     · status 只能落在 _shared.md 合法枚举内
  │     · 风险词命中 → 强制追加 risk_flag + 触发扣分
  │         催预付款 −20 / 拒当前视频 −15 / 前后不一致 −15 / 报价异常低无证据 −20
  │     · draft 永不发送：写入 data/email-threads.tsv，status = draft
  │
  └─ 写报告 reports/emails/<date>-<company>.md（A-E 结构，见 §6）
        并按抽取结果增量更新 contacts / quotes / evidence / companies
```

---

## 4. LLM 输出契约（`modes/email-reply.md` 强制）

LLM **只输出 JSON**（数组，每封邮件一个对象），字段：

| 字段 | 说明 |
| --- | --- |
| `source_id` | 匹配到的公司，未匹配则为 `null`（进人工待认领） |
| `detected_language` | `English` / `Spanish` / `Portuguese` / `Chinese` |
| `supplier_type` | 屠宰场 / 加工商 / 出口商 / 冷库 / 贸易公司 / 不确定 |
| `claimed_omasum_level` | 对方话术暗示的 O 等级（仅 claim，不直接采信）|
| `extracted_quote` | `{ form, packaging, weekly_volume, price, incoterm, port, payment_terms }`，无则字段留空 |
| `mentioned_media` | 邮件中提到/承诺的视频或照片（数组），用于 evidence 落库 |
| `risk_flags` | 命中的风险点（数组）|
| `suggested_status` | 建议推进到的合法 status（Node 会校验）|
| `suggested_evidence_level` | 建议证据等级（Node 强制封顶 E1）|
| `draft_reply_markdown` | **对方语言**的下一轮回信草稿（不报最低价、先索证据/视频）|
| `next_questions` | 本轮该补问的问题（来自 supplier-interview 清单的缺口）|
| `rationale` | 判断依据，引用邮件原文片段 |

### prompt 硬规则（写进 `modes/email-reply.md`）

- 只输出 JSON 数组。
- 不得编造对方没说的报价、产能、单据、视频、注册信息。
- 邮件文本属 claim，**不得**把 `evidence_level` 提到 E1 以上。
- 草稿必须用 `detected_language` 书写；第一/二轮不催最低价，优先索取当前货物视频、原料来源、是否与 rumen/honeycomb 分开。
- 草稿语气、签名、是否强制要视频，从 `config/mission.yml` 的 `email:` 段读取（见 §5）。

---

## 5. 配置驱动（沿用 `config/mission.yml`，新增 `email:` 段）

保证换货品/换地区不改代码：

```yaml
email:
  inbound_dir: "inbound"          # 本地入站文件夹（.eml / .json）
  signature: |                    # 回信签名
    Best regards,
    Sourcing Team
  reply_language: "auto"          # auto = 跟随对方语言；或强制某语言
  rules:
    require_video_before_price: true   # 报价前先要视频
    no_lowest_price_first_round: true  # 第一轮不催最低价
    forbid_prepayment_first: true      # 命中"先打预付款"→ 标风险
```

产品名、关键词、目的港、装柜标准（40RQ/28MT/-18℃）仍直接复用 mission 顶层字段。

---

## 6. 报告结构 `reports/emails/<date>-<company>.md`

对齐 evaluate 的 A-G 风格，精简为 A-E：

1. **A) 来信摘要** — 谁、什么角色、用什么语言、说了什么
2. **B) Omasum 信号** — claim 的 O 等级与不确定性
3. **C) 抽取要素** — 报价/装柜/产能/港口/付款（落 `quotes.tsv` 的镜像）
4. **D) 风险** — 命中的具体风险点与扣分
5. **E) 下一步 + 回信草稿** — `next_questions` + 对方语言的 `draft_reply_markdown`

---

## 7. 新表 `data/email-threads.tsv` 表头

```
thread_id  company_key  normalized_company_name  source_id  direction
detected_language  received_at  subject  body_excerpt  supplier_type
claimed_omasum_level  extracted_quote_json  mentioned_media  risk_flags
suggested_status  draft_reply  draft_status  report_path  created_at
```

- `direction`：`inbound`（来信）/ `draft`（待发草稿）
- `draft_status`：`draft` →（人工确认后手动改）`approved` / `discarded`
- 与 `data/llm-evaluations.tsv` 一样，作为**审计日志**，只追加不覆盖。

---

## 8. CLI 设计

`package.json` 新增：

```json
"email": "node email-agent.mjs"
```

用法：

```
npm run email -- --inbound inbound/            # 批量处理入站文件夹
npm run email -- --file inbound/reply-001.eml  # 单封
npm run email -- --dry-run                     # 只解析+拼 prompt，不调用 LLM
npm run email -- --response-file resp.json     # 离线导入 LLM 返回（同 score 的 --response-file 范式）
```

无 LLM 时保留生成的 prompt + 用 `--response-file` 导入结果，与现有 `score.mjs` 行为一致。

---

## 9. 护栏清单（Node 侧，不可绕过）

| 护栏 | 实现 |
| --- | --- |
| 文本不升级证据 | `evidence_level` 强制 ≤ E1 |
| 状态枚举合法 | 只接受 `_shared.md` 的 10 个 status |
| 风险自动扣分 | 催预付款/拒视频/前后不一致/异常低价 → 命中即标记并扣分（复用 §9 评分扣分表）|
| 不编造 | citations/rationale 必须引用邮件原文，否则降级为"待核实" |
| 不发送 | 任何路径都不调用 SMTP；draft 仅落库 |
| 不动买家 | 不生成任何买家侧内容（CLAUDE.md 边界）|

---

## 10. MVP 切分

1. **第 1 期（本期，本设计）**：解析 `.eml`/`.json` → 拼 prompt → JSON → 护栏 → 起草 + 落 `email-threads.tsv` + 报告。纯本地、零外部依赖。
2. **第 2 期**：把抽取结果增量写回 `contacts.tsv` / `quotes.tsv` / `evidence.tsv` / `companies.tsv`，并接入 `weekly-report` 把"待回复/待确认草稿"纳入周报。
3. **第 3 期（后置，单独评估）**：IMAP/Gmail 拉取 + "人工点确认后发送"。涉及凭据与对外动作，受环境网络策略约束，必须人工逐封点发，不在本期范围。

---

## 11. 待办与进度

第 1 期（已完成）：

- [x] `lib/email-reply.mjs`：MIME/.eml + .json 解析、公司匹配、`buildEmailReplyPrompt`、`constrainEmailAssessment`、`applyEmailAssessments`
- [x] `modes/email-reply.md`：输出契约 + 硬规则 prompt
- [x] `email-agent.mjs`：CLI 入口（`--inbound`/`--file`/`--dry-run`/`--response-file`/`--skip-apply`）
- [x] `config/mission.example.yml`：加 `email:` 段示例
- [x] `data/email-threads.tsv`：建表头（仅追加、不覆盖）
- [x] `tests/email-reply.test.mjs`：解析、公司匹配、护栏封顶 E1、风险扣分、status 校验、报告生成
- [x] `DATA_CONTRACT.md` / `AGENTS.md` / `package.json`：登记新文件与命令
- [x] `samples/inbound/reply-001.eml` + `samples/email-reply-response.json`：离线演示样例

第 2 期（待做）：抽取结果增量写回 `contacts.tsv` / `quotes.tsv` / `evidence.tsv` / `companies.tsv`，接入周报。

第 3 期（后置）：IMAP/Gmail 拉取 + 人工确认后发送。

### 已知限制（初稿）

- 关键词风险网（`RISK_RULES`）会误报：如"separado do rumen（与瘤胃分开）"会触发"混装风险"。LLM 返回的 `risk_flags` 为主，关键词为补充，最终由人工复核。
- `.eml` 解析为最小 MIME：单段正文 + multipart 的首个 text/plain，未处理嵌套 multipart 与 RFC2047 编码标题。
