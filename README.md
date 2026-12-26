# dsh-work-gate

[反 Anthropic 宣言](MANIFESTO.md) · [许可原文](LICENSE)

DSH（DeepSeek Harness）工作闸插件：把「先复述再派活、改提示词要登记、回执要有证据、不可逆动作先批准」这套做法做成宿主层的机器闸，而不是靠自觉。

## 四道闸

| 闸 | 时机 | 做什么 |
| --- | --- | --- |
| 派活闸 | `subagent*` / `orch_dispatch` 调用前 | 正文必须含 `目标：` 行；引用的任务书过 lint；流程三查：`挖深收口：`、一页纸规格（问题/方案/测试 seam/验收）、`批次：Lx` 前一批须 PASS |
| 提示词闸 | `edit` / `write` 调用前 | 白名单里的提示词文件 30 分钟内没在规则台账登记就拦 |
| 回执闸 | 派活工具返回后 + `agent/pre-step` | 无运行证据的回执被点名纠错；带 `dsh-receipt` 合同/回执块的结构化对账（PASS / FAIL / NEED_REVIEW）；异步回执在 pre-step 只读对账并记账 |
| 动作闸 | 所有工具调用前 | `action-classes.json` 里标记为不可逆的工具，需台账里近期批准记录才放行 |

## 安装（DSH 桌面 profile）

1. 把本目录放进你的插件目录（例如 `vendor/plugins/dsh-work-gate`），在 profile 的 `package.json` 依赖里加：`"dsh-work-gate": "link:<绝对路径>"`。
2. 在 profile 的 `cordis.patch.yml` 末尾加：

```yaml
- insert:
    - id: work-gate
      name: 'dsh-work-gate'
      config:
        gateFanout: true
        gatePromptFiles: true
        gateReceipt: true
        gateWorkflow: true
        gateAction: true
        # promptFiles: ['~/AGENTS.md', '/path/to/notes/工作原则.md']
```

3. 重启 DSH。插件内置的 `cordis.patch.yml` 是空数组，避免和 profile 里的 `insert` 二次注册（DSH 0.3.0 起 bundle patch 也会被合并）。

## 配置

- 配置项（apply 的 config）：`gateFanout` / `gatePromptFiles` / `gateReceipt` / `gateWorkflow` / `gateAction`，默认全开；`promptFiles` 为受保护提示词文件数组。
- 环境变量：
  | 变量 | 作用 |
  | --- | --- |
  | `DSH_WORK_GATE=off` | 全部闸关闭 |
  | `DSH_WORK_GATE_ROOT` | 工作区根（默认 `process.cwd()`）；读 `<root>/tools/action-classes.json`、`<root>/notes/*.jsonl`、`<root>/.scratch/workflow/` |
  | `DSH_WORK_GATE_ACTION_CLASSES` | 指定动作闸清单文件 |
  | `DSH_WORK_GATE_PROMPT_FILES` | 受保护文件列表，`;` 分隔 |
  | `DSH_WORK_GATE_LEDGER` | 规则台账 jsonl 路径 |
  | `DSH_WORK_GATE_RECEIPT_LOG` | 回执对账账本 jsonl 路径 |

动作闸清单示例见 `lib/action-classes.json`：`irreversible` 按工具名精确匹配；`arg-pattern` 支持工具名 + 单个字段的 `equals` / `regex`（只判指定字段，不对整串 JSON 做包含匹配）。

## 目录

```
index.js              插件本体（零 @deepseek-ai import）
lib/                  dispatch-guard / task-order-lint / receipt-lint / rules-ledger（CommonJS）
lib/action-classes.json
test*.mjs             95 条桩断言（5 个测试文件）
```

## 自测

```sh
node test.mjs
node test-receipt-gate.mjs
node test-workflow-gate.mjs
node test-prestep-gate.mjs
node test-inject-source.mjs
```

全部使用临时目录与假 ctx，不启动真宿主。

## 许可

见 `LICENSE`（非商业使用，含 NO CLAUDE 排除条款）。

## 如何发现有回复却没交付

工具返回一段完成说明，仍可能缺少可复核的结果。派工前明确验收对象，执行后对照合同检查证据，把异步迟到的回执留给对应批次。

**复核方法**　在隔离项目准备一份缺证据的回执，再补入真实测试结果，对比两次闸门反馈。若两次都通过，先确认宿主是否加载插件。不要为通过测试执行不可逆操作。

### 研究路径与边界

从派工前检查扩展到回执核对。后续可在验收失败时按需补充历史经验，经验不能授权动作。 参见[跨项目研究笔记与原始论文](https://github.com/Mu-1221/agent-workflow-kit/blob/main/recall/RESEARCH.md)。这些是可对照的方法，未接入宿主的功能不计入本版能力。


## 工作闸 · 异步回执对账 · v0.2.1

按任务号匹配最近五份合同。无匹配记 NO_CONTRACT，同号多版本记 AMBIGUOUS_CONTRACT，均不计通过。请为修订使用独立编号。
