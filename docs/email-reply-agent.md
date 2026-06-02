# 设计方案：供应商邮件回复 Agent（draft-only）

> 状态：第 1 期已实现初稿（`lib/email-reply.mjs` / `modes/email-reply.md` / `email-agent.mjs` / `tests/email-reply.test.mjs`）。本期只产出"解析 + 抽取 + 起草回信"，**不自动发送、不改业务表**。
> 入站来源：本地 `.eml` / `.json` 文件夹。
> 本文遵循 `DATA_CONTRACT.md` 的层级约定与 `AGENTS.md` 的 Node↔LLM 协作范式。

---

## 1. 定位

这个 agent **不是自动群发工具**，而是一个**双向的供应商邮件助手**，两条主线：

- **出站（首封触达）**：读评估报告（`reports/evaluations/*` / `data/llm-evaluations.tsv` / `data/companies.tsv`）→ **自行抓取目标公司邮箱** → 按该公司的 O/E/D 等级与"已知/缺口"生成**首封询问邮件**草稿。
- **入站（回信续问）**：读供应商回信 → 分流、抽取报价/产能/视频线索 → 起草下一轮回信。

它要回答的核心问题不是"怎么自动回复客户"，而是：

> 这家被评估出的待开发货源，邮箱是什么？首封该用对方语言怎么写才能拿到回复和视频？
> 对方回信里是真 Omasum 还是 mixed tripe？透露了哪些线索？该推进到哪个状态？下一轮问什么、要什么证据？

对应蓝皮书模块 **7 供应商审问助手** 与 **8 证据与视频 QC**：把已有的 `supplier-interview` 询问清单从"线下第一轮发问"落地成"出站首封邮件 + 入站回信续问"。

### 为什么仍然只起草、不自动发

三条硬约束决定了人工必须留在发送环节（CLAUDE.md §10、`modes/_shared.md`）：

1. **证据优先**：邮件纯文本不能升级证据等级。对方说"有 omasum、能发越南"只是 claim，证据等级最高封顶 **E1**，必须等到视频/照片/单据才升级。**抓取到的邮箱本身也是低置信线索**（来源未必准），同样不升级证据，且发错地址不可逆。
2. **人机协同 + 对外不可逆**：发信是对外动作，不可撤回。AI 负责抓邮箱、起草、抽取、给评分增量；人负责核对邮箱与内容后按下发送。
3. **不做群发**：每封首封都按单家公司的评估报告**个性化生成**，不是同一模板群发。

---

## 1b. 出站首封邮件设计

### 邮箱抓取来源与置信度（按优先级）

| 优先级 | 来源 | 置信度 | 说明 |
| --- | --- | --- | --- |
| 1 | `data/contacts.tsv` 已有 `email` | 高 | 之前已联系/已核实，直接复用 |
| 2 | `data/companies.tsv` 的 `official_registration` / 官方名单页 | 中 | SENACSA/SIF/INAC 等名单常带联系邮箱 |
| 3 | 评估报告 `url_or_file` 指向的公司官网 | 中低 | 需抓取官网 `contact`/`info@` 页（出站网络动作，受环境网络策略约束）|
| 4 | 公开目录 / 社媒页面 | 低 | 弱信号，标注待核实 |
| 5 | 抓不到 | — | 转本地任务（`local-tasks.tsv`）让现场人员问邮箱/WhatsApp |

护栏：抓到的邮箱写入 `contacts.tsv` 时 `trust_level` 标低、`relationship_source` 记来源；**首封草稿一律 draft，人核对邮箱后才发**。官网抓取是出站网络操作，作为后续一期接入，第一版可先用来源 1/2 + 人工补邮箱。

### 首封邮件的个性化变量（全部来自评估报告，不编造）

| 变量 | 取值来源 |
| --- | --- |
| `{{company_name}}` | `companies.tsv.normalized_company_name` |
| `{{contact_name}}` | `contacts.tsv.contact_name`，无则用敬称 |
| `{{country}}` | `companies.tsv.country` |
| `{{language}}` | 按国家映射：Brazil→Portuguese；Paraguay/Uruguay/Argentina/Colombia→Spanish；其他→English |
| `{{product_local}}` | PT=folhoso / ES=librillo(omaso) / EN=book tripe，跟随 `{{language}}` |
| `{{source_basis}}` | 报告里"我们怎么发现这家"的中性表述，如"an export-listed frigorífico on the SENACSA list"——**只能引用报告已有事实** |
| `{{destination}}` | `mission.yml.destinations`（Hai Phong / Hong Kong）|
| `{{signature}}` | `mission.yml.email.signature` |

首封不是把 12 条必问全堆上，而是从 `supplier-interview` 清单里挑**最关键的 4 条 + 要视频**，先拿到回复。

### 首封 = 固定骨架 + 客制化层（两层都要有）

每封首封都由两层拼成，缺一不可：

- **固定骨架（每封都一样，由模板写死）**：保证合规、不跑偏、不编造。
  - 主题行（产品 + purchase inquiry）
  - 身份与目的：我们是买家，为 `{{destination}}` 采购冷冻 Omasum
  - 4 条核心必问（omasum vs mixed / 原料来源 + 周屠宰 / 能否按标准加工 / 要视频）
  - "本阶段不问最低价"声明
  - 礼貌结尾 + `{{signature}}`
- **客制化层（按这家公司的评估报告生成，插进骨架的指定槽位）**：让对方一眼看出"这不是群发"。
  | 槽位 | 内容 | 取值 |
  | --- | --- | --- |
  | 语言/称呼 | 跟随 `{{language}}`、`{{contact_name}}` | 按国家映射 |
  | `{{source_basis}}` | "我们怎么发现你" | 报告中性表述（如 SENACSA 名单）|
  | `{{custom_hook}}` | **1–2 句针对这家公司的开场**：基于评估报告 B(Omasum 信号) / C(待开发潜力) / E(证据缺口)，点出"为什么找你 + 我们想确认的具体点" | 由 LLM 按报告生成 |
  | 问题侧重 | 4 条必问按报告**缺口**微调措辞/顺序（如缺口在"是否自有屠宰"就强调那条）| 由 LLM 按报告挑选 |
  | `{{product_local}}` | folhoso / librillo / book tripe | 跟随 `{{language}}` |

**客制化硬约束**：`{{custom_hook}}` 与问题侧重**只能引用评估报告里的事实**（带 citations），报告里没有的交易/认证/规格/价格一律不写；报告信息不足时，`{{custom_hook}}` 退化为中性的发现渠道一句，**绝不编造**。

`{{custom_hook}}` 示例（巴拉圭一家 SENACSA 名单上、有出口但 Omasum 未开发的 frigorífico，报告 C=待开发、E 缺口=未确认是否单独处理 folhoso）：

> ES: "Vimos que ya exportan subproductos bovinos y nos interesa saber si procesan el librillo (omaso) por separado, ya que es justamente el producto que buscamos."
> （我们看到你们已出口牛副产品，想确认是否单独处理 librillo——这正是我们要找的。）

### 首封模板（固定骨架，EN / ES / PT 跟随 `{{language}}`，`{{custom_hook}}` 为客制化槽）

**English（默认 / 其他语区）**

```
Subject: Frozen bovine omasum (book tripe) — purchase inquiry

Dear {{contact_name|Sir/Madam}},

We are a buyer sourcing frozen bovine omasum (book tripe / leaf tripe) for
regular shipment to {{destination}}. We came across {{company_name}} as
{{source_basis}} and would like to explore working together.

{{custom_hook}}   ← per-company, 1–2 sentences grounded in the evaluation report

To see if there is a fit, could you let us know:
1. Do you handle bovine omasum specifically — separated from rumen and
   honeycomb tripe, not mixed tripe?
2. Is the raw material from your own slaughter line or sourced elsewhere?
   Roughly how many cattle per week?
3. Can you clean, salt, pack and freeze to a buyer's specification?
4. Could you send a short video or current photos of the product
   (washing, salting, packing, cold storage)?

We are not asking for your lowest price at this stage — we first want to
understand the product and the source.

Looking forward to your reply.

{{signature}}
```

**Español（Paraguay / Uruguay / Argentina / Colombia）**

```
Asunto: Librillo bovino (omaso) congelado — consulta de compra

Estimado/a {{contact_name|Señor/Señora}}:

Somos compradores de librillo bovino (omaso) congelado para envío regular a
{{destination}}. Encontramos a {{company_name}} como {{source_basis}} y nos
gustaría explorar una posible colaboración.

{{custom_hook}}   ← por empresa, 1–2 frases basadas en el informe de evaluación

Para evaluar si encaja, ¿podría indicarnos?:
1. ¿Manejan específicamente librillo (omaso) bovino, separado del rumen y del
   panal (honeycomb), y no mondongo mezclado?
2. ¿La materia prima proviene de su propia faena o de terceros?
   ¿Aproximadamente cuántas reses por semana?
3. ¿Pueden lavar, salar, empacar y congelar según el estándar del comprador?
4. ¿Podrían enviarnos un video corto o fotos actuales del producto
   (lavado, salado, empaque, cámara de frío)?

En esta etapa no pedimos su precio más bajo: primero queremos entender el
producto y el origen.

Quedamos atentos a su respuesta.

{{signature}}
```

**Português（Brazil）**

```
Assunto: Folhoso bovino (omaso) congelado — consulta de compra

Prezado(a) {{contact_name|Senhor(a)}},

Somos compradores de folhoso bovino (omaso) congelado para envio regular a
{{destination}}. Encontramos a {{company_name}} como {{source_basis}} e
gostaríamos de explorar uma possível parceria.

{{custom_hook}}   ← por empresa, 1–2 frases baseadas no relatório de avaliação

Para avaliar se há encaixe, poderia nos informar:
1. Vocês trabalham especificamente com folhoso (omaso) bovino, separado do
   rúmen e do favo (honeycomb), e não bucho misturado?
2. A matéria-prima vem do abate próprio ou de terceiros?
   Aproximadamente quantas cabeças por semana?
3. Vocês conseguem lavar, salgar, embalar e congelar conforme o padrão do
   comprador?
4. Poderiam enviar um vídeo curto ou fotos atuais do produto
   (lavagem, salga, embalagem, câmara fria)?

Nesta fase não pedimos o preço mais baixo: primeiro queremos entender o
produto e a origem.

No aguardo do seu retorno.

{{signature}}
```

### 首封护栏

- **骨架不可删**：4 条核心必问、要视频、不报价声明属固定骨架，客制化层只能在指定槽位增改，不能替换或删掉骨架。
- 首封不报价、不催预付款、第一句不提最低价（与入站回信策略一致）。
- 邮箱低置信 → 草稿头部标注 `⚠ 邮箱来源: {{source}}，发送前请核对`。
- `{{source_basis}}`、`{{custom_hook}}`、问题侧重**只能引用评估报告里的事实**（带 citations）；报告里没有的交易/认证/规格/价格一律不写，信息不足时退化为中性发现渠道，**绝不编造**。
- `{{custom_hook}}` 控制在 1–2 句，避免喧宾夺主盖过必问。
- 产出落 `data/email-threads.tsv`（`direction=outbound`、`draft_status=draft`）+ `reports/emails/`，**不自动发送**。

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

1. **第 1 期（已实现）**：入站 `.eml`/`.json` → 拼 prompt → JSON → 护栏 → 起草回信 + 落 `email-threads.tsv` + 报告。纯本地、零外部依赖。
2. **第 2 期（出站首封，本次新增定位）**：读评估报告 + `companies.tsv`/`contacts.tsv` → 取邮箱（来源 1/2，抓不到转本地任务）→ 按 §1b 模板生成首封草稿（`direction=outbound`）。仍 draft-only。
3. **第 3 期**：抽取结果增量写回 `contacts.tsv` / `quotes.tsv` / `evidence.tsv` / `companies.tsv`，接入 `weekly-report`（待发首封 + 待回复 + 待确认草稿）。
4. **第 4 期（后置，单独评估）**：官网邮箱抓取（出站网络）+ IMAP/Gmail 拉取 + "人工点确认后发送"。涉及凭据与对外动作，受环境网络策略约束，必须人工逐封点发。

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

第 2 期（出站首封，待做）：

- [ ] `modes/email-outreach.md`：首封邮件 prompt（个性化变量 + §1b 模板 + 护栏）
- [ ] `lib/email-reply.mjs` 扩展 `buildOutreachCases` / 邮箱来源解析 / 国家→语言映射
- [ ] `email-agent.mjs` 加 `--outreach`（按 `source_id` / Top-N 评估报告生成首封草稿）
- [ ] `data/email-threads.tsv` 增加 `direction=outbound` 行 + 邮箱来源/置信标注

第 3 期（待做）：抽取结果增量写回 `contacts.tsv` / `quotes.tsv` / `evidence.tsv` / `companies.tsv`，接入周报。

第 4 期（后置）：官网邮箱抓取 + IMAP/Gmail 拉取 + 人工确认后发送。

### 已知限制（初稿）

- 关键词风险网（`RISK_RULES`）会误报：如"separado do rumen（与瘤胃分开）"会触发"混装风险"。LLM 返回的 `risk_flags` 为主，关键词为补充，最终由人工复核。
- `.eml` 解析为最小 MIME：单段正文 + multipart 的首个 text/plain，未处理嵌套 multipart 与 RFC2047 编码标题。
