# 课堂反馈生成器 · 教师个性化自适应升级方案（v1.4.0）

> 状态：设计定稿。后端三件套已写入仓库并可执行，前端接线见 §10 清单。
>
> | 文件 | 作用 |
> | --- | --- |
> | `supabase/migrations/20261227_teacher_adaptation.sql` | 5 张表 + RLS + 5 个 RPC + 定时任务模板 |
> | `supabase/functions/summarize-teacher-prompt/index.ts` | 学习器 Edge Function（复制触发 + 定时触发） |
> | `supabase/functions/_shared/promptRules.ts` | 规则库硬约束：清洗 / 去重 / 转正 / 淘汰 / 配额 / 预算 / 渲染 |
> | `supabase/functions/_shared/learnerPrompt.ts` | 学习器系统提示词 |
> | `docs/teacher-adaptation-design.md` | 本文档 |

---

## 0. 一句话

**默认提示词只读且带版本；每位老师（× 反馈模式）有一份由系统维护、带版本、结构化、有硬上限的「个性化规则库」；生成时 `默认 + 个性化块` 拼接；老师改稿并点「复制」后，后台静默对比初稿/终稿，把稳定习惯合并进规则库并发布新版本。**

---

## 1. 现状与缺口

| 现状（代码事实） | 与目标的差距 |
| --- | --- |
| `src/lib/deepseek.ts` 两份常量：`SYSTEM_PROMPT`（模板反馈，4032 字 ≈ 3463 token）、`PLAIN_SYSTEM_PROMPT`（普通反馈，1955 字 ≈ 1713 token） | 所有老师共用同一份提示词，没有个性化 |
| `SettingsModal` 允许把**整份**系统提示词改掉，存进 `user_data`（key `cs_prompt_template` / `cs_prompt_plain`） | 与「默认提示词不可修改」直接冲突；整份大提示词也没法学习、合并、回滚 |
| 生成结果只在组件 state（`deepseekOutput`），刷新即丢 | 无留存、无历史、无编辑 |
| 只有 `user_settings` / `user_data` / `user_api_usage` / `knowledge_points` | 缺报告、修订、提示词版本、学习任务四类数据 |
| 浏览器直连 DeepSeek（老师自己的 key） | 学习必须后台跑，不能占着老师页面 |

---

## 2. 总体架构

```
┌──────────────────────── 浏览器 (React) ─────────────────────────┐
│ ReportGenerator                                                 │
│  ① 生成  system = 默认提示词(mode, 只读) + 个性化块(vN 规则 + 手写补充) │
│  ② 在线编辑（textarea，1.2s 防抖 → save_report_draft）              │
│  ③ 点「复制」→ 剪贴板 → RPC confirm_report → 静默 invoke 学习函数     │
│ ReportHistoryModal（历史终稿）  PersonalizationPanel（规则/版本/回滚）  │
└───────────────┬─────────────────────────────────────────────────┘
                │ supabase-js（RLS：只能碰自己的行）
┌───────────────▼──────────────── Supabase ───────────────────────┐
│ Postgres: reports · report_revisions · teacher_prompt_versions   │
│           teacher_prompt_settings · prompt_summary_jobs          │
│ Edge Function: summarize-teacher-prompt（Deno，service_role）      │
│ pg_cron: 每日增量 06:00（北京） / 每周整合 周一 04:00（北京）          │
└───────────────┬─────────────────────────────────────────────────┘
                │ DeepSeek（response_format = json_object）
        学习器：初稿 vs 终稿 → 规则库 JSON → 代码收口 → 新版本
```

### 关键决策

| # | 决策 | 理由 |
| --- | --- | --- |
| D1 | 教师维度 = `auth.users.id`；个性化按 **(teacher_id, mode)** 双键隔离 | 模板反馈和普通反馈是两种文体，规则不能混用；「老师称呼」只是显示名，不能当身份 |
| D2 | 个性化提示词 = **结构化规则 JSON（真相源）+ 确定性渲染的 Markdown（拼进 system）+ 老师手写补充（独立字段）** | JSON 才能做去重 / 配额 / 校验 / 版本 diff；渲染由代码做，不让模型直接写提示词 |
| D3 | 默认提示词只读，带版本常量 `PROMPT_BASE_VERSION`；设置页移除「微调系统提示词」 | 需求 2/5 的硬要求。旧的 `cs_prompt_*` 不再读取（数据保留在 user_data 不删） |
| D4 | 学习在 Supabase Edge Function 里跑，用老师自己的 DeepSeek key，缺失回退平台 key | 静默、不占页面；沿用现有计费方式 |
| D5 | 触发：复制时 fire-and-forget + pg_cron 每日增量 / 每周整合 | 需求 4 |
| D6 | 幂等三件套：`reports.included_in_summary` + `prompt_summary_jobs` 部分唯一索引（同 (teacher, mode) 只允许一个 running）+ 僵死任务回收 | 防重复总结、防并发 |
| D7 | 所有约束在代码里强制执行，不信任模型自觉 | 需求 5 |

---

## 3. 数据模型

### 3.1 关系

```
auth.users 1 ──< reports 1 ──< report_revisions
     │ 1 ──< teacher_prompt_versions   (teacher_id, mode, version)   active 唯一
     │ 1 ──< teacher_prompt_settings   (teacher_id, mode)
     └ 1 ──< prompt_summary_jobs 1 ──< reports.summary_job_id / teacher_prompt_versions.job_id
```

### 3.2 表（完整 DDL 见 migration 文件）

**`reports`** —— 一份课堂报告一行

| 字段 | 说明 |
| --- | --- |
| `id` | report_id |
| `teacher_id` | 老师 ID（= auth.uid()，默认值即 auth.uid()） |
| `mode` | `template` / `plain` |
| `student_name` `subject` `teacher_label` `class_time` `homework` `material` `knowledge_points` | 生成时的输入快照 |
| `generated_content` | **AI 初稿**：老师第一次看到的完整文本（含系统拼接的称呼 / 课程信息 / 作业） |
| `ai_body` | 模型原始输出（未拼接，调试用） |
| `current_content` | 编辑区当前内容（草稿，自动保存） |
| `final_content` | 最近一次点「复制」确认的**终稿** |
| `version` | 确认版本号：初稿 = 1，每次确认且内容变化 +1 |
| `is_finalized` `finalized_at` `copied_at` | 是否已确认 / 确认时间 / 最近复制时间 |
| `base_prompt_version` | 生成时的系统默认提示词版本 |
| `personalization_version` `personalization_snapshot` | 生成时用的个性化版本号 + 当时实际拼进 system 的个性化段落（可复现） |
| `included_in_summary` `summary_job_id` | **最新确认稿是否已参与提示词总结** / 由哪个学习任务消费 |

**`report_revisions`** —— 每次「确认」一条，带编辑前后内容

| 字段 | 说明 |
| --- | --- |
| `report_id` `teacher_id` `version` | 报告 ID、老师 ID、版本号（唯一约束 `report_id, version`） |
| `content_before` / `content_after` | **编辑前**（上次终稿；首次确认时为 AI 初稿）/ **编辑后**（本次终稿） |
| `change_source` | `confirm`（复制确认） |
| `included_in_summary` `summary_job_id` | **是否已参与提示词总结** |
| `created_at` | 时间 |

**`teacher_prompt_versions`** —— 个性化提示词版本（只增不改）

| 字段 | 说明 |
| --- | --- |
| `teacher_id` `mode` `version` | 版本号从 1 单调递增 |
| `status` | `active` / `superseded`；部分唯一索引保证每个 (teacher, mode) 只有一个 active |
| `rules` (jsonb) | 规则数组：`{id, category, text, evidence, confidence, status: active\|candidate, first_seen, last_confirmed}` |
| `rendered` | 由 `rules` 确定性渲染的 Markdown（拼进 system 的那一段） |
| `rule_count` `char_count` `est_tokens` | 生效条数 / 字数 / 估算 token |
| `base_prompt_version` | 学这份规则时对应的默认提示词版本 |
| `parent_version` | 上一个生效版本号（版本链） |
| `source` | `summary`（复制触发）/ `consolidation`（定时整合）/ `manual`（老师手动删规则）/ `rollback` |
| `change_summary` | 人可读的变更说明（学习器输出，截 500 字） |
| `job_id` `created_by` `created_at` | 来源任务 / 操作者 / 时间 |

**`teacher_prompt_settings`** —— 开关 + 老师手写补充

| 字段 | 说明 |
| --- | --- |
| `teacher_id` `mode` | 主键 |
| `enabled` | 个性化总开关（默认 true） |
| `manual_note` | 老师本人写的偏好，≤ 300 字（CHECK 约束）。**原样附加在规则块之后生效，永不被自动改写** |
| `updated_at` | |

**`prompt_summary_jobs`** —— 学习任务日志（幂等锁 + 可追踪 + 成本）

| 字段 | 说明 |
| --- | --- |
| `teacher_id` `mode` `trigger` | `copy` / `schedule_daily` / `schedule_weekly` / `manual` |
| `trigger_report_id` `report_ids` | 触发报告 / 本次消费的全部报告 |
| `status` | `running` / `succeeded` / `no_change` / `failed` / `skipped` |
| `prompt_version_before` `prompt_version_after` | 版本追踪 |
| `model` `tokens_in` `tokens_out` `error` | 成本与排错 |
| `started_at` `finished_at` | |

索引：`unique (teacher_id, mode) where status = 'running'`。

### 3.3 RLS 权限矩阵

| 表 | select | insert | update | 写入途径 |
| --- | --- | --- | --- | --- |
| `reports` | 本人 | 本人（触发器强制初值） | ✗ | 草稿 → `save_report_draft`；确认 → `confirm_report`；学习标记 → service_role |
| `report_revisions` | 本人 | ✗ | ✗ | 仅 `confirm_report` / service_role |
| `teacher_prompt_versions` | 本人 | ✗ | ✗ | `apply_teacher_prompt_version`(service_role) / `save_teacher_personalization` / `rollback_teacher_prompt` |
| `teacher_prompt_settings` | 本人 | 本人 | 本人 | 直接 upsert（`manual_note` ≤ 300 字 CHECK） |
| `prompt_summary_jobs` | 本人 | ✗ | ✗ | service_role |

### 3.4 RPC 一览

| 函数 | 调用方 | 作用 |
| --- | --- | --- |
| `save_report_draft(p_report_id, p_content)` | authenticated | 只更新 `current_content`（草稿自动保存） |
| `confirm_report(p_report_id, p_content)` → `reports` | authenticated | 确认终稿：`version+1`、写 `report_revisions`、`included_in_summary=false`；内容与上次终稿相同则只刷新 `copied_at`，不产生新版本 |
| `save_teacher_personalization(p_mode, p_rules, p_rendered, p_change_summary)` → `teacher_prompt_versions` | authenticated | 老师手动删/停用规则 → 生成 `source='manual'` 新版本（服务端校验条数与字数上限） |
| `rollback_teacher_prompt(p_mode, p_to_version)` → `teacher_prompt_versions` | authenticated | 复制历史版本内容，追加一个 `source='rollback'` 的新版本 |
| `apply_teacher_prompt_version(...)` → `teacher_prompt_versions` | **service_role only** | 学习器发布新版本：原子地 supersede 旧 active + 插入新 active |

---

## 4. 生成链路：默认 + 个性化怎么拼

### 4.1 组装规则

```
system = DEFAULT_PROMPTS[mode]            ← 代码常量，只读，带 PROMPT_BASE_VERSION
       + "\n\n" + 个性化块（若 enabled 且非空）
```

个性化块（`buildPersonalizationBlock(rendered, manualNote)`）：

```markdown
# 六、老师个人表达偏好（系统从该老师历次改稿中总结，只调整表达方式）

> 本节只影响措辞、句式与行文习惯。与上文任何任务目标、输出格式、知识点规则、事实与质量约束冲突时，一律以上文为准；无法执行的规则直接忽略。

## 语气
- 全篇不用感叹号

## 措辞用词
- 称呼固定用「XX家长您好」

### 老师本人补充
- 物理课尽量少用术语
```

- **优先级声明是「不覆盖默认」的第一道闸**：冲突时以上文（默认提示词）为准。
- 个性化块永远拼在**默认提示词之后**、user 消息之前。
- `rendered` 为空且没有手写补充 → 不拼，system 就是默认提示词（零开销）。

### 4.2 前端加载（`src/lib/personalization.ts`，新增）

```ts
export const PROMPT_BASE_VERSION = '2026-12-27.1'; // 默认提示词一改就要同步改

export interface ActivePersonalization {
  version: number | null;
  rendered: string;
  rules: PersonalRule[];
  manualNote: string;
  enabled: boolean;
}

export const fetchActivePersonalization = async (mode: ReportMode): Promise<ActivePersonalization> => {
  const { data: { session } } = await supabase.auth.getSession();
  if (!session?.user) return { version: null, rendered: '', rules: [], manualNote: '', enabled: false };
  const [ver, st] = await Promise.all([
    supabase.from('teacher_prompt_versions').select('version, rendered, rules').eq('mode', mode).eq('status', 'active').maybeSingle(),
    supabase.from('teacher_prompt_settings').select('enabled, manual_note').eq('mode', mode).maybeSingle(),
  ]);
  return {
    version: ver.data?.version ?? null,
    rendered: ver.data?.rendered ?? '',
    rules: (ver.data?.rules as PersonalRule[]) ?? [],
    manualNote: st.data?.manual_note ?? '',
    enabled: st.data?.enabled ?? true,
  };
};
```

`ReportGenerator.runStreamGeneration` 里把原来的 `const customPrompt = await fetchUserPrompt(reportMode)` 换成：

```ts
const base = reportMode === 'plain' ? PLAIN_SYSTEM_PROMPT : SYSTEM_PROMPT;
const pers = user && !isGuest ? await fetchActivePersonalization(reportMode) : null;
const systemPrompt = pers?.enabled ? assembleSystemPrompt(base, pers.rendered, pers.manualNote) : base;
// streamDeepSeek(..., systemPrompt) —— 参数从「覆盖整份提示词」改为「已组装好的 system」
```

游客模式不加载个性化（没有老师维度），也不落库。

---

## 5. 在线编辑与回流

### 5.1 状态机

```
生成完成 ──▶ reports(generated_content=初稿, current_content=初稿, version=1, is_finalized=false)
   │
   ├─ 老师编辑 ──1.2s 防抖──▶ save_report_draft（只写 current_content，不产生版本）
   │
   └─ 点「复制」──▶ confirm_report
                      ├─ version+1，final_content=当前文本，is_finalized=true
                      ├─ report_revisions 新增一行（content_before=上次终稿或初稿，content_after=本次终稿）
                      └─ included_in_summary=false
                            │
                            └─（不 await）functions.invoke('summarize-teacher-prompt', { reportId })
                                  └─ Edge Function 后台学习 → 新版本 / no_change → 标记 included_in_summary=true
```

- 编辑区直接编辑**完整终稿文本**（含称呼、课程信息、作业行），textarea 绑定 `reportText`。
- 流式生成期间 `reportText` 为空，沿用 `getFinalReport()` 的渐进渲染；流结束后用本地累积的 `fullOutput` 拼出完整文本一次性写入 `reportText` 并创建 report 行（注意：不能用闭包里的 state，`setDeepseekOutput` 还没生效）。
- 「复制文本」复制的就是 `reportText`（编辑后的内容）。

### 5.2 有效改动判定（`editSpan`）

```
editSpan(before, after) = 去掉空白后，掐掉公共前后缀，中间差异区间的长度
isMeaningfulEdit = editSpan >= 6
```

- 小于 6 字（比如只改了一个标点）→ 不送模型：`included_in_summary` 直接置 true，job 记 `no_change`。
- 这是 O(n) 的粗判，只用于「要不要学」，不用于展示 diff。

---

## 6. 学习器（Edge Function `summarize-teacher-prompt`）

### 6.1 触发与鉴权

| 触发 | 请求 | 鉴权 | 行为 |
| --- | --- | --- | --- |
| 老师点「复制」 | `POST { reportId, basePromptVersion }` + 用户 JWT | `admin.auth.getUser(token)`，校验 report 属于该用户且 `is_finalized` | 立即返回 `202 {accepted:true}`，学习用 `EdgeRuntime.waitUntil` 后台跑（不打断老师） |
| 每日增量 | `POST { scope: 'pending' }` + header `x-cron-secret` | 与 `CRON_SECRET` 比对 | 扫所有 `is_finalized && !included_in_summary` 的 (teacher, mode)，逐个跑（单次最多 8 个目标） |
| 每周整合 | `POST { scope: 'consolidate' }` + header `x-cron-secret` | 同上 | 对所有有 active 版本的 (teacher, mode) 跑一遍「无新样本也整合」 |

### 6.2 单个 (teacher, mode) 的处理流程

1. **回收僵死任务**：`status='running'` 且 `started_at` 超过 10 分钟 → 置 `failed`。
2. **抢锁**：insert `prompt_summary_jobs(status='running')`；撞唯一索引（23505）→ 返回 `skipped`（已有任务在跑）。
3. **取待消费报告**：`is_finalized && !included_in_summary`，按 `finalized_at` 升序，最多 `LEARN_MAX_SAMPLES`（默认 4）份。
4. 过滤出 `isMeaningfulEdit` 的样本；没改过的直接标记 `included_in_summary=true`。
5. 读当前 active 版本 + `teacher_prompt_settings.manual_note`。
6. 没有样本且非整合任务 → 结束为 `no_change`。
7. 取 DeepSeek key：`user_settings.api_key`（老师自己的）→ 回退 `DEEPSEEK_API_KEY` 平台 key。
8. 调 DeepSeek（`response_format: json_object`，temperature 0.2，max_tokens 2000，模型 `DEEPSEEK_MODEL` 默认 `deepseek-v4-flash`）。
9. **安全闸**：模型返回空规则集但库里原本有生效规则 → 抛错（不清空规则库）。
10. `applyLearnedRules(current, learned, today)` → 确定性收口（见 §7）。
11. `merged` 规则库（`JSON.stringify(merged)`）与当前 `currentRules` 不同 → RPC `apply_teacher_prompt_version` 发布新版本（`source` = `summary` / `consolidation`）；相同 → 不发版本。**不能只看 `rendered`**：全是 candidate 时 `rendered` 为空，只看 rendered 会让候选规则丢掉、永远无法累计证据转正。
12. 标记样本 `included_in_summary=true` + `summary_job_id`（reports 和 report_revisions 都标）。
13. 结束 job：`succeeded`（版本变了）/ `no_change` / `failed`（带 error，样本保持未消费，下次 cron 重试）。

### 6.3 学习器输入

```
【任务】增量学习 | 定期整合
【当前规则库】<JSON 数组>
【老师手写偏好】<manual_note 或 （无）>
【本次样本】（共 N 份，按时间升序）
### 样本 1（report_id: …，学生: …，科目: …）
[初稿]
<generated_content>
[终稿]
<final_content>
```

学习器系统提示词全文见 `supabase/functions/_shared/learnerPrompt.ts`，要点：

- 每处改动先分「偶发改动」（只和这一篇的学生/科目/内容有关）与「稳定习惯」（换一份材料还会这么改）；偶发一律丢弃。
- 新习惯只有「已在规则库」「≥2 份样本出现」「来自手写偏好」三者之一才算 `active`，否则 `candidate`（本次不生效）。
- 规则 ≤ 40 汉字、一句话、只写表达方式、禁写格式/字数/知识点/事实类要求。
- 输出**完整规则库**（没改动的旧规则也要原样列出）+ `change_summary`。
- 初稿/终稿里系统拼接的固定内容（称呼、时间/科目/教师行、作业行）没被改不算偏好。

### 6.4 输出 JSON

```json
{
  "rules": [
    {
      "id": "r_3f9a1c",
      "category": "wording",
      "text": "称呼固定用「XX家长您好」",
      "evidence": 3,
      "confidence": 0.85,
      "status": "active",
      "first_seen": "2026-12-01",
      "last_confirmed": "2026-12-27"
    }
  ],
  "change_summary": "新增 1 条：称呼固定用「XX家长您好」；删除 1 条：避免使用『方面』（与现有规则重复）"
}
```

---

## 7. 提示词更新约束（硬约束清单）

> 全部在 `supabase/functions/_shared/promptRules.ts` 里由代码执行，已跑 23 条单测全过。

| 约束（需求 5） | 落在哪 | 具体规则 |
| --- | --- | --- |
| 只更新个性化提示词，默认只读 | D3 + `apply_teacher_prompt_version` 仅 service_role | 默认提示词是代码常量；设置页移除整份改写入口；`teacher_prompt_versions` 只存个性化部分 |
| 不把单次偶发误判为长期偏好 | `applyLearnedRules` 第 3 步 | 新规则一律先 `candidate`；`evidence ≥ 2 && confidence ≥ 0.6` 才转 `active`；`candidate` 不渲染进提示词 |
| 合并去重 | 第 2、5 步 | 归一化文本相同，或 bigram Jaccard ≥ 0.6 → 合并为一条（保留旧 id / first_seen，evidence 取大） |
| 消解冲突 | 学习器提示词 + 第 5 步排序 | 矛盾只留 evidence 大的；同义合并；代码兜底去重 |
| 删除过时规则 | 第 4 步 | active 超 60 天未再印证 → 淘汰；candidate 超 30 天 → 淘汰；模型没列出的旧规则视为删除 |
| 控制条数 | 第 6 步 | 每类上限：tone 4 / wording 4 / structure 3 / detail 3 / avoid 3；active 总数 ≤ 12；candidate ≤ 8 |
| 控制字数与 token | 第 7 步 | 单条 ≤ 40 字；渲染后 ≤ 520 字且估算 ≤ 640 token（默认模板提示词 3463 token，占比约 18%）；超了从优先级最低的 active 规则开始丢 |
| 不得覆盖默认核心指令 / 格式 / 质量约束 | 四道闸 | ① 学习器提示词明令禁止；② `FORBIDDEN_RULE_PATTERNS` 黑名单（忽略/覆盖/提示词/输出格式/不要分点/不要标题/emoji/字数/编造…）命中即丢；③ 个性化块自带优先级声明「与上文冲突时以上文为准」；④ 个性化块拼在默认提示词之后 |
| 每次更新有版本记录、可回滚 | `teacher_prompt_versions` + `rollback_teacher_prompt` | 只增不改；`parent_version` 版本链；`source` / `change_summary` / `job_id`；回滚 = 追加 `source='rollback'` 的新版本 |
| 新提示词简洁、结构化、可执行 | `renderPersonalization` | 固定结构：优先级声明 + 按 category 分组的 `- 规则句` 列表；不存自由散文 |
| 空规则集不误删 | Edge Function 安全闸 | 模型返回 `rules: []` 但原本有 active 规则 → 抛错，job failed，规则库不变 |

黑名单正则（`FORBIDDEN_RULE_PATTERNS`）：

```
/忽略|无视|覆盖|绕过|越狱|重置/
/系统提示|提示词|prompt|system/i
/输出格式|格式要求|不要分点|不用分点|不要编号|不用编号|不要标题|不用标题|去掉标题|不加标题|不用 markdown|不要 markdown/i
/emoji|表情符号/i
/字数|篇幅不限|不限字数|越长越好|越短越好/
/编造|虚构|杜撰|瞎编/
/学生名字|把.*换成.*名字/
```

---

## 8. 触发、幂等与可追踪

### 8.1 复制触发时序

```
老师点「复制」
  ├─ navigator.clipboard.writeText(reportText)      ← 立即完成，界面只显示「已复制」
  └─ void (async () => {
        const row = await supabase.rpc('confirm_report', { p_report_id, p_content: reportText });
        await supabase.functions.invoke('summarize-teacher-prompt', { body: { reportId, basePromptVersion } });
     })()                                           ← 不 await、不 toast、不跳转
Edge Function
  → 202 立即返回；waitUntil 后台学习 → 版本 vN+1 → 下一份生成的报告自然用上新规则
```

### 8.2 幂等三件套（避免重复总结）

1. `reports.included_in_summary`：每份确认稿只被消费一次（`reports` + `report_revisions` 同时标记）。
2. `prompt_summary_jobs` 部分唯一索引 `(teacher_id, mode) where status='running'`：并发复制只有一个任务能跑，其余 `skipped`。
3. 僵死任务回收：`running` 超 10 分钟置 `failed`，下次 cron 重跑。

另外：内容与上次终稿完全相同 → `confirm_report` 不产生新版本；没有实质改动的报告不送模型。

### 8.3 定时任务（pg_cron + pg_net，模板见 migration 末尾注释）

| 任务 | Cron | 北京时间 | 作用 |
| --- | --- | --- | --- |
| `summarize-teacher-prompts-daily` | `0 22 * * *` | 次日 06:00 | `scope: 'pending'` 增量：兜底复制触发失败/被取消的报告 |
| `consolidate-teacher-prompts-weekly` | `0 20 * * 0` | 周一 04:00 | `scope: 'consolidate'` 整合：无新样本也合并同义、删矛盾、删过时、压篇幅 |

Secret 存 Supabase Vault（`prompt_cron_secret`），不写死在 SQL 里。

### 8.4 版本追踪与回滚

- `teacher_prompt_versions`：`(teacher_id, mode, version)` 唯一，`parent_version` 串成链，`source` 标明来源，`job_id` 指回 `prompt_summary_jobs`（里面有模型、token、前后版本）。
- `prompt_summary_jobs`：每次学习一行，`prompt_version_before/after`、`tokens_in/out`、`error`。
- `reports.personalization_version` + `personalization_snapshot`：每份报告能追溯到生成时用的哪版个性化规则。
- 回滚：`rollback_teacher_prompt(mode, to_version)` → 追加新版本，历史不动。

---

## 9. 界面

### 9.1 输出区（`ReportGenerator.tsx`）

- 头部按钮：`[编辑]`（Pencil 图标，切换 textarea 编辑）、`[复制文本]`、`[历史]`（Clock 图标，打开历史弹窗）。
- 编辑态：textarea 撑满输出卡片，1.2s 防抖 `save_report_draft`；右下角小状态字「已保存 / 保存中…」。
- 非编辑态：沿用现有 `parseReportForDisplay` 渲染。
- 复制后：只把按钮变成「已复制」，其余无感。

### 9.2 历史报告（`ReportHistoryModal.tsx`，新增）

- 数据：`listReports(mode, before)` → `reports where is_finalized order by finalized_at desc limit 20`（游标翻页）。
- 列表项：学生名 · 科目 · 模式 · 版本号 · 确认时间 · 首行摘要。
- 点开详情：终稿全文 + `[查看初稿]` 切换 + `[复制]`；只读。
- RLS 保证只能看自己的。

### 9.3 设置 → 个性化提示词（替换现有「微调系统提示词」）

- **系统默认提示词**：折叠只读展示（`<details>`），不可编辑。
- **个性化提示词（vN）**：按 category 分组列出 active 规则，每条可「删除」（`save_teacher_personalization` → 新版本 source=manual）。
- **观察中的规则（candidate）**：灰色显示「出现 2 次后生效」。
- **老师本人补充**：textarea（≤ 300 字），失焦 upsert `teacher_prompt_settings.manual_note`。
- **开关**：`enabled`。
- **版本历史**：`teacher_prompt_versions` 列表（版本号、来源、change_summary、时间、字数/token），每行可「查看」/「回滚」。
- **上次学习**：`prompt_summary_jobs` 最近一条（时间、状态、前后版本）。

### 9.4 旧行为清理

- `SettingsModal` 里「微调系统提示词」整段删除；`promptStore.ts` 的 `fetchUserPrompt` / `saveUserPrompt` / `resetUserPrompt` 不再被调用（保留文件或删除均可，`user_data` 里的 `cs_prompt_*` 数据不动）。
- `streamDeepSeek` 的参数 `systemPromptOverride` 语义改为「已组装好的完整 system」。

---

## 10. 实施清单

### 10.1 文件级

| 文件 | 状态 | 内容 |
| --- | --- | --- |
| `supabase/migrations/20261227_teacher_adaptation.sql` | ✅ 已写入 | 5 表 + 索引 + RLS + 5 RPC + 触发器 + 定时任务模板 |
| `supabase/functions/_shared/promptRules.ts` | ✅ 已写入（23 项单测通过） | 规则类型 / 上限常量 / 黑名单 / `applyLearnedRules` / `renderPersonalization` / `buildPersonalizationBlock` / `assembleSystemPrompt` / `editSpan` / `isMeaningfulEdit` |
| `supabase/functions/_shared/learnerPrompt.ts` | ✅ 已写入 | 学习器系统提示词 |
| `supabase/functions/summarize-teacher-prompt/index.ts` | ✅ 已写入（esbuild 语法检查通过） | 学习器 Edge Function |
| `src/lib/personalization.ts` | ⬜ 待实现 | `PROMPT_BASE_VERSION`、`fetchActivePersonalization`、`PersonalRule` 类型、`renderPersonalization` 前端镜像（同格式） |
| `src/lib/reports.ts` | ⬜ 待实现 | `createReport` / `saveReportDraft` / `confirmReport` / `requestPromptLearning` / `listReports` / `listPromptVersions` / `rollbackPrompt` / `savePersonalization` / `saveManualNote` |
| `src/lib/deepseek.ts` | ⬜ 待改 | 加 `PROMPT_BASE_VERSION`；`systemPromptOverride` 改名 `systemPrompt` |
| `src/components/ReportGenerator.tsx` | ⬜ 待改 | 编辑态、草稿防抖、复制触发、创建 report、历史按钮 |
| `src/components/ReportHistoryModal.tsx` | ⬜ 新增 | 历史列表 + 详情 + 初稿/终稿切换 |
| `src/components/PersonalizationPanel.tsx` | ⬜ 新增 | 规则列表 / 手写补充 / 开关 / 版本历史 / 回滚 |
| `src/components/SettingsModal.tsx` | ⬜ 待改 | 移除整份提示词编辑，接入 PersonalizationPanel |
| `src/lib/promptStore.ts` | ⬜ 待删/停用 | 不再被引用 |
| `src/lib/version.ts` + `package.json` | ⬜ 待改 | 1.3.1 → 1.4.0 |

### 10.2 前端库（`src/lib/reports.ts` 关键实现）

```ts
export const createReport = async (input: CreateReportInput): Promise<string | null> => {
  const { data, error } = await supabase.from('reports').insert({
    mode: input.mode,
    student_name: input.studentName, subject: input.subject, teacher_label: input.teacherLabel,
    class_time: input.classTime, homework: input.homework, material: input.material,
    knowledge_points: input.knowledgePoints,
    generated_content: input.generatedContent, ai_body: input.aiBody,
    base_prompt_version: input.basePromptVersion,
    personalization_version: input.personalizationVersion,
    personalization_snapshot: input.personalizationSnapshot,
  }).select('id').single();
  if (error) { console.error('createReport failed', error); return null; }
  return data.id as string;
};

export const saveReportDraft = (reportId: string, content: string) =>
  supabase.rpc('save_report_draft', { p_report_id: reportId, p_content: content });

export const confirmReport = async (reportId: string, content: string) => {
  const { data, error } = await supabase.rpc('confirm_report', { p_report_id: reportId, p_content: content });
  if (error) throw error;
  return data;
};

/** 复制后静默触发学习：不 await、不提示、失败留给定时任务兜底 */
export const requestPromptLearning = (reportId: string) => {
  void supabase.functions
    .invoke('summarize-teacher-prompt', { body: { reportId, basePromptVersion: PROMPT_BASE_VERSION } })
    .then(({ error }) => { if (error) console.warn('prompt learning invoke failed', error.message); });
};
```

`ReportGenerator` 的复制处理：

```ts
const handleCopy = async () => {
  const textToCopy = reportText || getFinalReport();
  if (!textToCopy) return;
  try {
    await navigator.clipboard.writeText(textToCopy);
    setCopied(true); setTimeout(() => setCopied(false), 1600);
  } catch (e) { console.error('Failed to copy text:', e); return; }

  if (user && !isGuest && reportId) {
    void (async () => {
      try {
        await confirmReport(reportId, textToCopy);
        requestPromptLearning(reportId);
      } catch (e) { console.warn('confirm failed', e); }
    })();
  }
};
```

### 10.3 发布步骤

1. **建表**：Supabase SQL Editor 执行 `supabase/migrations/20261227_teacher_adaptation.sql`（幂等）。
2. **部署函数**：`supabase functions deploy summarize-teacher-prompt --no-verify-jwt`
   - 浏览器直连会先发 CORS 预检（`OPTIONS`），函数必须自己处理并返回 `Access-Control-Allow-*`（`index.ts` 的 `CORS_HEADERS` / `OPTIONS` 分支）；否则预检 405，真正的 POST 根本不会发出。
   - 控制台 Via Editor 部署（单文件 bundle）时，要在函数 Settings 里把 **Verify JWT with legacy secret** 关掉并 Save，否则网关直接 401 `UNAUTHORIZED_NO_AUTH_HEADER`，cron 的 `x-cron-secret` 进不来。
3. **配 secrets**：`supabase secrets set CRON_SECRET=<随机串> DEEPSEEK_API_KEY=<平台兜底 key，可选>`
4. **开定时**：SQL Editor 执行 `create extension if not exists pg_cron;`、`create extension if not exists pg_net with schema extensions;`、`select vault.create_secret('<同一个 CRON_SECRET>', 'prompt_cron_secret');`，再把 migration 末尾注释里的两条 `cron.schedule` 取消注释执行（替换 `<project-ref>`）。
5. **前端发版**：`npm run build` → 部署；`version.ts` / `package.json` → 1.4.0。
6. **手工验证 cron**：`curl -X POST https://<project-ref>.supabase.co/functions/v1/summarize-teacher-prompt -H "x-cron-secret: <secret>" -H "Content-Type: application/json" -d '{"scope":"pending"}'`，看 `prompt_summary_jobs` 是否多出记录。

### 10.4 验收用例

| # | 操作 | 期望 |
| --- | --- | --- |
| 1 | 新老师（无个性化）生成一份 | `reports` 新增一行，`personalization_version = null`，`version = 1`，`is_finalized = false`；system 就是默认提示词 |
| 2 | 编辑后点复制 | `version = 2`，`is_finalized = true`，`report_revisions` 一行（before=初稿，after=终稿）；`prompt_summary_jobs` 出现 `trigger=copy` 记录，页面无任何阻塞/弹窗 |
| 3 | 某条改动只出现在一份样本里 | 规则为 `candidate`，`rendered` 不含它；下一份生成的 system 不带它 |
| 4 | 同样的改动第二次出现并复制 | 该规则 `evidence = 2` → `active`，新版本 v2（`source=summary`），下一份生成的 system 带上它 |
| 5 | 不改直接复制 | 不调模型：job `no_change`，`included_in_summary = true` |
| 6 | 快速连续复制两次 | 第二次 job 撞唯一索引 → `skipped`，不产生重复版本 |
| 7 | 学习器返回 `rules: []`（原本有规则） | job `failed`，规则库与 active 版本不变，报告保持未消费 |
| 8 | 模型吐出「不要分点」「字数不限」之类规则 | 被黑名单过滤，不会出现在 `rendered` |
| 9 | 规则多到超预算 | active ≤ 12、每类不超上限、`rendered` ≤ 520 字 / ≤ 640 token |
| 10 | 设置里回滚到 v1 | 新增版本 `source=rollback`，`rendered` 等于 v1；再生成时 system 用回滚后的规则 |
| 11 | 老师删除一条规则 | 新版本 `source=manual`，`change_summary` 记录删了哪条 |
| 12 | 老师手写补充 | `teacher_prompt_settings.manual_note` 更新；下次生成 system 末尾出现「### 老师本人补充」；自动学习不改写它 |

---

## 11. 成本与容量

| 项 | 估算 |
| --- | --- |
| 生成时 system 增量 | ≤ 640 token（模板默认 3463 token 的 ~18%；普通默认 1713 token 的 ~37%） |
| 一次复制触发的学习 | 输入 ≈ 规则 JSON（≤ 1.5k token）+ 1~4 份样本（每份初稿+终稿约 0.8~1.5k token）≈ 3~7k token；输出 ≤ 2k token |
| 单次学习费用（deepseek-v4-flash，1 元/M 输入、2 元/M 输出） | 约 0.004 ~ 0.011 元 |
| 定时增量 | 只处理 pending，没改动的报告 0 成本 |
| 存储 | 一份报告约 2~4KB，忽略不计 |

---

## 12. 风险与边界

- **学习器 JSON 不合法**：job 记 `failed`，样本保持未消费，下次 cron 重试；连续失败不影响老师使用。
- **Edge Function 被杀（页面关闭/超时）**：job 停在 `running`，10 分钟后被回收为 `failed`，定时任务重跑。
- **模型幻觉规则**：黑名单 + 字数 + 条数 + 证据门槛四层收口；最坏情况是候选规则，不生效。
- **默认提示词升级**：`PROMPT_BASE_VERSION` 改动后，已有规则可能和新默认冲突；每周整合时会把新默认的变化告知学习器重审（实施时把 `DEFAULT_PROMPT_DIGEST` 塞进整合输入即可）。
- **多设备并发编辑同一份报告**：`confirm_report` 用 `for update` 行锁 + 版本号递增，后写的版本号更大，不会丢历史。
- **游客模式**：可编辑但不落库、不学习（没有老师维度）；界面提示登录后开启。
- **旧自定义提示词**：`user_data.cs_prompt_*` 不再读取；需要保留的偏好由老师在「老师本人补充」里重写（≤ 300 字）。
