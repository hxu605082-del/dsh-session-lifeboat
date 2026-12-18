# Session lifeboat / 会话救生艇

DeepSeek Harness 的常驻技能与宿主插件：把“工作区清理、冗余会话归档、上下文满了以后记忆接力”放在同一个可恢复的流程里。

![救生圈快捷菜单](assets/screenshots/menu.png)

## 你会得到什么

- **常驻技能 `session-lifeboat`**：在所有普通会话的技能目录里出现。用中文说明如何先体检、如何清理、如何判断冗余会话、如何写记忆包。
- **救生圈快捷按钮**：输入框下方统计行的「救生圈」小药丸。点开后是体检、清理工作区、**旧会话归位**、记忆交接、归档旧会话五个快捷动作；选择后把对应的 `/session-lifeboat …` 指令写进当前输入框并自动发送。如果输入框里已有草稿或附件，会先弹出确认，确认后才会清空草稿并发送。也可以用 DSH 原生 `/` 菜单或直接输入 `/session-lifeboat`。
- **只读体检** `lifeboat_status`：当前会话的上下文 token 估算、高水位、自动交接阈值、交接记录，以及可选的顶层工作区速览。
- **记忆包接力** `lifeboat_handoff`：把你写的自包含记忆包存到 `.dsh/lifeboat/packs/`，创建一个同工作目录、同预设、同模型选择的新会话，并把记忆包作为第一条消息唤醒它。自动和手动交接生成的记忆包都带可见的“仅供个人使用 · 不可商用”水印。
- **旧会话一键归位** `lifeboat_relay`：在救生圈菜单点一次「旧会话归位」，自动按主题把旧会话分到已注册的分类子工作区。先只读 `plan`，再由模型立即 `apply`：生成脱敏记忆包、在新工作区建立「原标题（接续）」会话并等它确认接手；确认后归档旧副本、继承置顶。拿不准的留原处，带活动提醒的旧会话不强停；原始日志不改，可恢复、可回滚。
- **自动接力**：普通顶层会话每轮结束时，若观测高水位 ≥ `autoHandoffRatio`（默认 0.65）或本轮发生过上下文压缩，就自动做一次同样的交接。不需要用户记得说“开新会话”。子代理、空白或已交接过的会话不会重复触发。
- **会话归档** `lifeboat_sessions` + `lifeboat_archive`：列出会话并调用 DSH 原生 `workspaceRegistry.archiveSession/unarchiveSession`。归档可恢复、不删日志。
- **工作区隔离** `lifeboat_quarantine`：把确认可再生的缓存/产物移动到 `.dsh/lifeboat/quarantine/<批次>/`；带清单，可 `list`、`restore`，用户明确要求后才能 `purge`。

输入框下方的「救生圈」来自本包的 Client 插件（`client.js`），它只调用当前输入框的 `setDraft`/`submit`，不另开 API、不替模型作答；菜单里的一条指令就是一条普通的 `/session-lifeboat …` 用户消息。菜单支持 Esc、方向键和外部点击关闭，并适配减少动态效果设置。

## 默认行为（重要）

1. 自动交接**只读 Session 日志、写记忆包文件和交接索引**，不会清理工作区。
2. `autoArchiveSource: true` 时，自动交接成功后会等待旧会话空闲，再调用 DSH 原生归档把旧会话隐藏。归档不是删除；仍可在归档里找到。若旧会话还有活动任务（例如后台任务），归档会失败并只记录 `archiveError`，不会强制停止任务。
3. 自动交接不会自动调用 `lifeboat_handoff` 的模型写版本，而是从日志里提取一份**自包含的抽取式记忆包**：用户原话、最近助手可见回复、压缩摘要、待办、涉及的文件、命令描述、工具错误、会话统计。它不含 reasoning，不是完美总结；包内已注明“请核对”。
4. 自动交接每个来源会话只做一次；手动交接也写同一个索引，所以做过任何一次交接的会话不会再被自动交接。
5. 自动交接只在 `session/event` 的 `assistant/message` / `compaction/summary` / `turn/end` 上报后判断；不会在没有活动时凭空运行。默认阈值是 contextWindow 的 65%。DSH 自带的压缩默认约 0.8 比例（并扣除输出预留），所以通常是提前预防式接力。
6. 旧会话归位只处理**当前工作区**旧会话和它下面已注册的子工作区，不跨到任意目录；同一来源只会创建一次接续。旧会话仍保留原工作区归属，但成功接手后默认把旧副本可恢复归档。
7. **不可商用水印**：救生圈生成并保存的 Markdown 文档（自动/手动记忆包、旧会话归位记忆包）开头和结尾都带可见的“版权水印｜不可商用”。已有救生圈记忆包已由版本 0.2.1 补齐；不会改动原始会话记录、源码、外部文档或 JSON 状态。

## 旧会话归位怎么用

1. 确保分类目录已注册为 DSH 工作区（例如 `games/`、`projects/`），从它们的父工作区（如「默认工作区」）里点输入框下方「救生圈」。
2. 点 **旧会话归位**。不需要写提示词、不需要手工建会话。
3. 模型会在同一轮完成：

```text
旧会话 ──标题、开头/最近用户、最近进展──▶ 归到最合适的已注册子工作区
      ──▶ 自动提取并脱敏记忆包 ──▶ 新工作区里新建「原标题（接续）」
      ──▶ 新会话确认接手 ──▶ 旧副本可恢复归档（活动任务除外）
```

内置安全边界：

- `plan` 排除当前运行会话、空白、子代理、已归档和已接续来源。
- 只接受当前工作区之下的已注册子工作区 ID；整批校验失败不会写入任何会话。
- 记忆包只取可见文本，不取 reasoning；疑似 API Key、GitHub Token、Bearer 等会替换为占位符。
- 生成并保存的记忆包首尾自动带“仅供个人使用 · 不可商用”水印，随接手消息一起进入新会话。
- 新会话先只确认接手，不改文件、不启动旧任务；30 秒内没有确认则保留旧副本。
- 原置顶继承给新会话；带活动提醒的旧会话归档失败时继续保留且**不停止任务**。
- 重复运行会跳过已成功记录的来源；记录包含回滚归档所需的旧会话 ID。

## 工具速查

工具签名都由 `defineTool` 校验；模型一般在加载 `session-lifeboat` 技能后按技能流程调用。

| 工具 | 作用 |
|---|---|
| `lifeboat_status({include_workspace?})` | 只读体检 |
| `lifeboat_relay({action:"plan"})` | 只读盘点旧会话、已注册分类目标与脱敏线索 |
| `lifeboat_relay({action:"apply",assignments,archive_sources?})` | 一次完成记忆包、接续会话、确认、归档与置顶继承；默认 `archive_sources:true` |
| `lifeboat_sessions({scope?, include_archived?, include_subagents?, limit?})` | 只读会话列表（默认当前工作区，最近活跃优先，隐藏已归档和子代理） |
| `lifeboat_archive({action, session_ids, stop_running?})` | 原生归档 / 取消归档；默认拒绝归档有活动工作的会话 |
| `lifeboat_handoff({memory, title?, reason?, archive_source?})` | 手动交接；成功后返回新会话 ID 与记忆包路径 |
| `lifeboat_quarantine({action, paths?, reason?, entry_id?, confirm?})` | `move` / `list` / `restore` / `purge` |

## 数据放在哪里

所有数据都在当前工作目录的 `.dsh/lifeboat/`：

```text
.dsh/lifeboat/
  handoffs.json          # 交接索引：来源、新会话、记忆包路径、归档结果
  relays.json            # 旧会话归位批次：来源→目标、新会话、确认 / 归档 / 置顶结果
  archive-log.jsonl      # lifeboat_archive 的逐次结果
  packs/*.md             # 记忆包
  quarantine/<批次>/      # 隔离的文件/目录（保留原相对路径）
```

这里没有工作区外或远程的数据。工具运行在 DSH 宿主本地文件系统上，操作当前会话的 `workingDirectory`。

## 配置

在 Plugins 页找到 **Session lifeboat**，或修改 profile 的 `cordis.patch.yml` 中 `session-lifeboat` 行的 `config`：

| 字段 | 默认 | 说明 |
|---|---:|---|
| `autoHandoff` | `true` | 自动交接总开关 |
| `autoHandoffRatio` | `0.65` | 观测高水位 / contextWindow 的阈值；设为关闭总开关才完全不自动交接 |
| `autoHandoffOnCompaction` | `true` | 发生过上下文压缩也触发一次 |
| `autoArchiveSource` | `true` | 自动交接后尝试归档旧会话（空闲时；可恢复） |
| `maxMemoryChars` | `24000` | 记忆包正文上限（字符数）；手动超过会报错让模型缩短 |

## 安全边界与限制

- DSH 当前没有暴露会话“硬删除”的能力：归档只是把会话从可见列表隐藏，日志与索引仍保留。本插件不会改 `$DSH_HOME/sessions` 下的文件或数据库。
- `lifeboat_quarantine` 是**移动**：隔离区仍占磁盘；只有 `purge` 才真正释放空间且不可恢复，必须带 `confirm: "DELETE"`。它拒绝工作区之外的路径、符号链接、包含 `.git` / `.dsh` / `.secrets` / `.ssh` 段的路径。
- `lifeboat_quarantine` 不会自动判断文件是否重要，也不读取 Git 追踪状态；模型必须先用 `lifeboat_status` + `git status` 等检查并取得用户授权。
- 自动交接把抽取式摘要送给同工作目录的新会话，会使用当前模型（并复制当前请求的 provider/model/reasoningEffort）。它不等于保真摘要，可能漏掉细节；记忆包开头已提示核对文件与工具结果。
- 自动交接的判定在回合结束：如果用户中途取消（`turn/end` 原因为 `aborted`）、会话被归档阻止（`blocked`）或 fork 结束，不会触发。
- 没有独立管理面板或新的斜杠命令；救生圈菜单只负责发 `/session-lifeboat` 指令，实际归类与接续由 `lifeboat_relay` 工具完成。可以在 `lifeboat_sessions` 看到“接力自 / 已交接”标记，在 `lifeboat_status` 看到交接记录，在 `relays.json` 看到完整归位结果。

## 安装 / 开发

公开仓库：<https://github.com/hxu605082-del/dsh-session-lifeboat>。

- 插件市场收录后可从市场搜索 **Session lifeboat / 会话救生艇** 安装。
- 也可从 GitHub 源码安装：`dsh plugin add github:hxu605082-del/dsh-session-lifeboat`。
- 本地开发时，在 DSH Plugins > Add plugin 选择这个目录，或调用 `plugin_manager` 的 `install_bundle`，目标为该目录绝对路径。

`package.json` 声明 `engines.dsh: ^0.3.0-rc.3`，与编写时运行的 DSH 版本一致；无第三方运行时依赖，也没有安装期构建脚本。

改代码后可运行：

```powershell
node --test dsh-session-lifeboat/tests/core.test.mjs
node --test dsh-session-lifeboat/tests/relay.test.mjs
```

## 授权 / License

源码公开，采用 **PolyForm Noncommercial License 1.0.0**：允许个人学习、研究和非商业使用；**不可商用**。商业授权需另行取得版权持有人的书面许可。完整条款见 [LICENSE](LICENSE) 与 [NOTICE](NOTICE)。记忆包中的“仅供个人使用 · 不可商用”水印用于提示这一授权边界。
