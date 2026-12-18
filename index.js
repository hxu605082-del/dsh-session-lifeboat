import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { randomUUID } from 'node:crypto'
import {
  buildAutoMemoryPackBody,
  buildHandoffPrompt,
  cleanInline,
  composeMemoryPackDocument,
  deriveSessionTitle,
  formatBytes,
  formatTokens,
  highestUsageTokens,
  scanWorkspace,
  summarizeEvents,
  usageTotal,
} from './lib/core.js'
import {
  listQuarantine,
  moveToQuarantine,
  purgeQuarantine,
  quarantineRoot,
  restoreQuarantine,
} from './lib/quarantine.js'
import { applyRelay, planRelay } from './lib/relay.js'

// A local bundle is linked from the workspace, outside the profile's module
// graph, so a bare `@deepseek-ai/dsh-tools` import cannot be resolved from its
// real path. Prefer normal resolution when available, then resolve the exact
// running installation's tool module. This avoids declaring a dependency that
// the DSH loader already supplies.
let defineTool
try {
  ({ defineTool } = await import('@deepseek-ai/dsh-tools'))
} catch (bareImportError) {
  const candidates = []
  if (process.env.DSH_INSTALL_DIR) {
    candidates.push(path.join(path.dirname(process.env.DSH_INSTALL_DIR), 'dsh-tools', 'lib', 'index.js'))
  }
  if (process.resourcesPath) {
    candidates.push(path.join(process.resourcesPath, 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh-tools', 'lib', 'index.js'))
  }
  let importError = bareImportError
  for (const toolsEntry of candidates) {
    try {
      const toolsModule = await import(pathToFileURL(toolsEntry).href)
      if (typeof toolsModule.defineTool === 'function') {
        defineTool = toolsModule.defineTool
        break
      }
    } catch (error) {
      importError = error
    }
  }
  if (typeof defineTool !== 'function') throw importError
}

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SKILL_RAW = fs.readFileSync(new URL('./SKILL.md', import.meta.url), 'utf8')
const SKILL_CONTENT = SKILL_RAW.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '')
const SKILL_DESCRIPTION = '会话与工作区救生艇：工作区杂乱需要盘点/清理、旧会话堆积需要找出冗余并归档、想把旧会话按主题一键归位到已注册的分类工作区、当前会话上下文快满或已经发生上下文压缩、想生成记忆包后继续工作时使用。提供体检、旧会话一键归位与接续、自动记忆包接力、会话归档和可恢复隔离区；生成的记忆包自动带“不可商用”水印。'

const DEFAULT_CONFIG = {
  autoHandoff: true,
  autoHandoffRatio: 0.65,
  autoHandoffOnCompaction: true,
  autoArchiveSource: true,
  maxMemoryChars: 24000,
}

export const name = 'session-lifeboat'
export const inject = [
  'tools',
  'skills',
  'agents',
  'sessionController',
  'sessionQuery',
  'tokenMeter',
  'workspaceRegistry',
  'workingDirectory',
]

const TEXT_OUTPUT = {
  schema: { type: 'string' },
  render: (_args, value) => [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }],
}

function normaliseConfig(input) {
  const cfg = { ...DEFAULT_CONFIG, ...(input && typeof input === 'object' ? input : {}) }
  const ratio = Number(cfg.autoHandoffRatio)
  cfg.autoHandoffRatio = Number.isFinite(ratio) && ratio > 0 && ratio <= 1 ? ratio : DEFAULT_CONFIG.autoHandoffRatio
  const max = Number(cfg.maxMemoryChars)
  cfg.maxMemoryChars = Number.isFinite(max) && max >= 4000 ? Math.floor(max) : DEFAULT_CONFIG.maxMemoryChars
  cfg.autoHandoff = cfg.autoHandoff !== false
  cfg.autoHandoffOnCompaction = cfg.autoHandoffOnCompaction !== false
  cfg.autoArchiveSource = cfg.autoArchiveSource !== false
  return cfg
}

function samePath(a, b) {
  if (!a || !b) return false
  const left = path.resolve(a)
  const right = path.resolve(b)
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right
}

function errorText(error) {
  return cleanInline(String(error?.message || error || '未知错误'), 500)
}

function shortDate(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return '—'
  const date = new Date(ms)
  const pad = n => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

function renderWorkspaceReport(cwd) {
  const scan = scanWorkspace(cwd)
  if (!scan.ok) return `\n## 工作区速览\n- 无法读取工作区：${scan.error}`
  const lines = ['', '## 工作区速览（只读；仅按目录名标记可能的可再生缓存）']
  lines.push(`- 工作目录：\`${cwd}\``)
  lines.push(`- 顶层条目共 ${scan.total} 个；下面列出 ${scan.entries.length} 个（优先显示可能的缓存/产物，其余按最近修改时间）。`)
  for (const item of scan.entries) {
    const kind = item.kind === 'dir' ? '目录' : item.kind === 'symlink' ? '符号链接' : '文件'
    const pieces = [kind, shortDate(item.mtimeMs)]
    if (typeof item.bytes === 'number') pieces.push(`约 ${formatBytes(item.bytes)}${item.truncated ? '+' : ''}`)
    if (item.generated) pieces.push('可能是可再生缓存/产物（未验证）')
    lines.push(`- \`${item.name}${item.kind === 'dir' ? '/' : ''}\` — ${pieces.join(' · ')}`)
  }
  lines.push('- 注意：`generated` 只是按名字猜测，不是删除建议。先检查 Git 追踪状态、用途和最近修改；只把确认可再生且已获用户授权的路径交给 `lifeboat_quarantine`。')
  return lines.join('\n')
}

/**
 * Session-lifeboat plugin entry.
 * @param {object} ctx
 * @param {object} [rawConfig]
 */
export function apply(ctx, rawConfig = {}) {
  const cfg = normaliseConfig(rawConfig)
  const watchers = new Map()
  const autoBusy = new Set()

  function warn(message) {
    try { ctx.logger?.warn?.('session-lifeboat: ' + message) } catch { /* logging must never break the plugin */ }
  }

  function sessionCwd(session) {
    try {
      const value = ctx.workingDirectory.get(session)
      if (value) return value
    } catch { /* fall through */ }
    return session?.header?.cwd || ''
  }

  function lifeboatDir(cwd) {
    return path.join(cwd, '.dsh', 'lifeboat')
  }

  function statePath(cwd) {
    return path.join(lifeboatDir(cwd), 'handoffs.json')
  }

  function readState(cwd) {
    try {
      const value = JSON.parse(fs.readFileSync(statePath(cwd), 'utf8'))
      if (!value || !Array.isArray(value.handoffs)) return { version: 1, handoffs: [] }
      return value
    } catch {
      return { version: 1, handoffs: [] }
    }
  }

  function writeState(cwd, state) {
    const dir = lifeboatDir(cwd)
    fs.mkdirSync(dir, { recursive: true })
    const file = statePath(cwd)
    const tmp = `${file}.${process.pid}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n', 'utf8')
    fs.renameSync(tmp, file)
  }

  function addHandoffRecord(cwd, record) {
    const state = readState(cwd)
    state.handoffs.push(record)
    if (state.handoffs.length > 500) state.handoffs = state.handoffs.slice(-500)
    try { writeState(cwd, state) } catch (error) { warn('could not persist handoff index: ' + errorText(error)) }
  }

  function updateHandoffRecord(cwd, recordId, patch) {
    try {
      const state = readState(cwd)
      const record = state.handoffs.find(item => item.id === recordId)
      if (!record) return
      Object.assign(record, patch)
      writeState(cwd, state)
    } catch (error) {
      warn('could not update handoff index: ' + errorText(error))
    }
  }

  function readPressure(session) {
    let tokens = 0
    try { tokens = ctx.tokenMeter.measure(session).totalTokens || 0 } catch (error) { warn('token measurement failed: ' + errorText(error)) }
    let window = Number(session.requestContext?.()?.contextWindow) || 0
    if (!window) {
      try { window = Number(ctx.tokenMeter.contextPressure(session).contextWindow) || 0 } catch { /* no window yet */ }
    }
    return { tokens, window, ratio: window > 0 ? tokens / window : 0 }
  }

  function ensureWatcher(session) {
    let watcher = watchers.get(session.id)
    if (watcher) return watcher
    let highWater = 0
    let hadCompaction = false
    try {
      const events = session.snapshotEvents()
      highWater = highestUsageTokens(events)
      hadCompaction = events.some(event => event.type === 'compaction/summary')
    } catch { /* an empty or partially restored session starts from zero */ }
    watcher = { highWaterTokens: highWater, compactionSeen: hadCompaction, autoDone: false }
    watchers.set(session.id, watcher)
    return watcher
  }

  function shouldConsiderAuto(session) {
    if (!cfg.autoHandoff) return false
    if (!session) return false
    if (session.header?.origin) return false
    if (Number(session.header?.delegationDepth) > 0) return false
    return true
  }

  async function findWorkspace(cwd) {
    try {
      if (typeof ctx.workspaceRegistry.resolveByPath === 'function') {
        const workspace = await ctx.workspaceRegistry.resolveByPath(cwd)
        if (workspace) return workspace
      }
    } catch { /* no workspace record for this directory */ }
    try { return ctx.workspaceRegistry.list().find(item => samePath(item.path, cwd)) } catch { return undefined }
  }

  function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms))
  }

  async function waitForIdle(agent, timeoutMs = 20000) {
    if (!agent) return
    let timer
    try {
      await Promise.race([
        agent.whenIdle().catch(() => undefined),
        new Promise(resolve => { timer = setTimeout(resolve, timeoutMs) }),
      ])
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  function scheduleArchiveAfterIdle(cwd, sourceSessionId, handoffId) {
    void (async () => {
      const agent = ctx.agents.get(sourceSessionId)
      await waitForIdle(agent)
      let lastError
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          await ctx.workspaceRegistry.archiveSession(sourceSessionId)
          updateHandoffRecord(cwd, handoffId, { sourceArchived: true, archiveError: undefined })
          return
        } catch (error) {
          lastError = error
          if (attempt < 2) await sleep(400 * (attempt + 1))
        }
      }
      updateHandoffRecord(cwd, handoffId, { sourceArchived: false, archiveError: errorText(lastError) })
      warn(`source session was handed off but not archived: ${errorText(lastError)}`)
    })()
  }

  async function performHandoff(input) {
    const { session, memoryDocument, title, mode, reason, archiveSource, pressure } = input
    const cwd = sessionCwd(session)
    if (!cwd) throw new Error('当前会话没有可用的工作目录，无法保存记忆包。')
    const sourceTitle = deriveSessionTitle(session.snapshotEvents()) || '未命名会话'
    const createdAt = new Date().toISOString()
    const packDirectory = path.join(lifeboatDir(cwd), 'packs')
    fs.mkdirSync(packDirectory, { recursive: true })
    const stamp = createdAt.replace(/[:.]/g, '-')
    const suffix = String(session.id).replace(/[^a-zA-Z0-9_-]/g, '').slice(-12)
    const packPath = path.join(packDirectory, `${stamp}-${suffix}-${mode}.md`)
    fs.writeFileSync(packPath, memoryDocument, 'utf8')

    const workspace = await findWorkspace(cwd)
    const createRequest = workspace ? { workspaceId: workspace.id } : { cwd }
    if (session.header?.agentPreset) createRequest.agentPreset = session.header.agentPreset
    const created = await ctx.sessionController.create(createRequest)
    const newSessionId = created.sessionId

    const newAgent = ctx.agents.get(newSessionId)
    if (newAgent?.model?.select) {
      const sourceConfig = session.requestHeader?.()?.config
      if (sourceConfig?.provider && sourceConfig?.model) {
        try {
          newAgent.model.select({
            provider: sourceConfig.provider,
            model: sourceConfig.model,
            ...(sourceConfig.reasoningEffort ? { reasoningEffort: sourceConfig.reasoningEffort } : {}),
          })
        } catch (error) { warn('could not copy model selection: ' + errorText(error)) }
      }
    }

    if (title) {
      try {
        await ctx.sessionController.rename({ sessionId: newSessionId, title: cleanInline(title, 120) })
      } catch (error) { warn('could not rename successor session: ' + errorText(error)) }
    }

    const promptText = buildHandoffPrompt({
      sourceSessionId: session.id,
      sourceTitle,
      packPath,
      memoryDocument,
    })
    await ctx.sessionController.prompt({
      requestId: randomUUID(),
      sessionId: newSessionId,
      mode: 'queue',
      content: [{ type: 'text', text: promptText }],
    }, new AbortController().signal)

    const record = {
      id: 'ho-' + randomUUID().slice(0, 8),
      createdAt,
      mode,
      reason: cleanInline(reason || '', 200),
      sourceSessionId: session.id,
      sourceTitle: cleanInline(sourceTitle, 160),
      newSessionId,
      packPath,
      contextWindow: pressure?.window ?? null,
      pressureTokens: pressure?.tokens ?? null,
      pressureRatioPercent: pressure?.ratio ? Math.round(pressure.ratio * 1000) / 10 : null,
      sourceArchived: false,
    }
    addHandoffRecord(cwd, record)
    if (archiveSource) {
      scheduleArchiveAfterIdle(cwd, session.id, record.id)
    }
    return { record, newSessionId, packPath }
  }

  async function maybeAutoHandoff(session, event) {
    if (!shouldConsiderAuto(session)) return
    if (event?.type !== 'turn/end') return
    const kind = event.data?.reason?.kind
    if (kind === 'aborted' || kind === 'blocked' || kind === 'forked') return
    if (autoBusy.has(session.id)) return
    const watcher = ensureWatcher(session)
    if (watcher.autoDone) return
    const cwd = sessionCwd(session)
    if (!cwd) return
    const pressure = readPressure(session)
    watcher.highWaterTokens = Math.max(watcher.highWaterTokens, pressure.tokens)
    const ratioFired = pressure.window > 0 && watcher.highWaterTokens / pressure.window >= cfg.autoHandoffRatio
    const compactionFired = cfg.autoHandoffOnCompaction && watcher.compactionSeen
    if (!ratioFired && !compactionFired) return
    const stateAlready = readState(cwd).handoffs.some(item => item.sourceSessionId === session.id)
    if (stateAlready) { watcher.autoDone = true; return }

    autoBusy.add(session.id)
    try {
      const events = session.snapshotEvents()
      if (!events.some(item => item.type === 'user/message' && item.data?.source?.kind === 'user')) return
      const sourceTitle = deriveSessionTitle(events) || '未命名会话'
      const body = buildAutoMemoryPackBody(events, { maxChars: Math.max(4000, cfg.maxMemoryChars - 1400) })
      if (!body) return
      const ratioPercent = pressure.window > 0 ? (pressure.tokens / pressure.window) * 100 : 0
      const highPercent = pressure.window > 0 ? (watcher.highWaterTokens / pressure.window) * 100 : 0
      const reason = compactionFired ? '上下文已触发压缩（达到容量上限）' : '上下文高水位达到自动交接阈值'
      const memoryDocument = composeMemoryPackDocument({
        title: sourceTitle,
        sourceSessionId: session.id,
        cwd,
        mode: 'auto',
        createdAt: new Date().toISOString(),
        reason,
        pressureText: `当前约 ${formatTokens(pressure.tokens)} / ${formatTokens(pressure.window)} tokens（${ratioPercent.toFixed(1)}%）；已观测高水位 ${highPercent.toFixed(1)}%`,
        memory: body,
      })
      const result = await performHandoff({
        session,
        memoryDocument,
        title: `${cleanInline(sourceTitle, 70)}（续）`,
        mode: 'auto',
        reason,
        archiveSource: cfg.autoArchiveSource,
        pressure,
      })
      watcher.autoDone = true
      try {
        ctx.logger?.info?.('session-lifeboat: automatic handoff ' + session.id + ' -> ' + result.newSessionId)
      } catch { /* logging is optional */ }
    } catch (error) {
      warn('automatic handoff failed: ' + errorText(error))
    } finally {
      autoBusy.delete(session.id)
    }
  }

  function registerSkill() {
    ctx.skills.register({
      name: 'session-lifeboat',
      description: SKILL_DESCRIPTION,
      content: SKILL_CONTENT,
      source: 'bundled',
      invocation: { modelInvocable: true, userInvocable: true },
      resourceBase: { kind: 'directory', path: HERE },
    })
  }

  // ------------------------------------------------------------------ skill
  registerSkill()

  // ------------------------------------------------------------------ tools
  ctx.tools.register(defineTool({
    name: 'lifeboat_status',
    description: '会话救生艇的只读体检。返回当前会话的上下文占用、已观测高水位、自动交接阈值，以及可选的顶层工作区速览。做清理、归档或交接前可先调用。',
    parameters: {
      include_workspace: { type: 'boolean', description: '为 true 时附加当前工作区的顶层条目/可能可再生缓存的只读速览。' },
    },
    output: TEXT_OUTPUT,
    async execute(args, exec) {
      if (!exec.agent) throw new Error('lifeboat_status 需要在一个 Agent 会话中调用。')
      const session = exec.agent.session
      const watcher = ensureWatcher(session)
      const pressure = readPressure(session)
      watcher.highWaterTokens = Math.max(watcher.highWaterTokens, pressure.tokens)
      const cwd = await ctx.workingDirectory.ensure(exec.agent, exec.signal)
      const state = readState(cwd)
      const own = state.handoffs.filter(item => item.sourceSessionId === session.id)
      const highRatio = pressure.window > 0 ? watcher.highWaterTokens / pressure.window : 0
      const thresholdPercent = (cfg.autoHandoffRatio * 100).toFixed(1)
      const lines = []
      lines.push('# 会话救生艇 · 体检')
      lines.push('')
      lines.push(`- 会话：\`${session.id}\` 「${cleanInline(deriveSessionTitle(session.snapshotEvents()) || '未命名会话', 120)}」`)
      lines.push(`- 工作目录：\`${cwd}\``)
      lines.push(`- 当前上下文：约 ${formatTokens(pressure.tokens)} / ${formatTokens(pressure.window)} tokens（${(pressure.ratio * 100).toFixed(1)}%，tokenMeter 估算）`)
      lines.push(`- 已观测高水位：${(highRatio * 100).toFixed(1)}% · 自动交接阈值：${thresholdPercent}%`)
      lines.push(`- 自动交接：${cfg.autoHandoff ? '开启' : '关闭'}（回合结束时判断；阈值或发生上下文压缩都会触发）`)
      const fired = cfg.autoHandoff && (highRatio >= cfg.autoHandoffRatio || (cfg.autoHandoffOnCompaction && watcher.compactionSeen))
      lines.push(`- 当前是否满足自动交接条件：${fired ? '是（且尚未交接时，本轮结束后会触发）' : '否'}`)
      if (own.length) {
        lines.push('')
        lines.push('已有交接记录：')
        for (const item of own.slice(-5)) {
          lines.push(`- ${item.createdAt} · ${item.mode} · 新会话 \`${item.newSessionId}\` · 记忆包 \`${item.packPath}\` · 源会话已归档=${item.sourceArchived === true}`)
        }
      } else {
        lines.push('- 还没有交接记录。')
      }
      if (args.include_workspace) lines.push(renderWorkspaceReport(cwd))
      return lines.join('\n') + '\n'
    },
  }))

  ctx.tools.register(defineTool({
    name: 'lifeboat_handoff',
    description: '把当前会话交接给一个新会话：将你写的自包含记忆包（memory）写入 .dsh/lifeboat/packs（自动加首尾可见的“仅供个人使用 · 不可商用”水印），创建同一工作目录/预设的新会话，并把记忆包作为初始消息唤醒它。成功后会返回 newSessionId。写完记忆包并调用本工具后，旧会话只做很短的收尾说明，不再继续原任务。',
    parameters: {
      memory: {
        type: 'string', required: true,
        description: '自包含的交接记忆包正文（Markdown，建议 2000–8000 字符，硬上限约 maxMemoryChars）。必须写明目标/约束、已确认决策、当前状态、关键文件和下一步；不要写密钥，不要粘贴完整对话。',
      },
      title: { type: 'string', description: '可选：给新会话的标题；不传则自动从当前会话标题生成“（续）”。' },
      reason: { type: 'string', description: '可选：交接原因，例如“上下文快满，用户要求现在交接”。' },
      archive_source: { type: 'boolean', description: '为 true 时，在本回合结束后归档源会话（DSH 的可恢复归档，不删除日志）。' },
    },
    output: TEXT_OUTPUT,
    async execute(args, exec) {
      if (!exec.agent) throw new Error('lifeboat_handoff 需要在一个 Agent 会话中调用。')
      const session = exec.agent.session
      const memory = typeof args.memory === 'string' ? args.memory.trim() : ''
      if (memory.length < 20) throw new Error('memory 太短。请先写一份结构完整、自包含的交接记忆包。')
      if (memory.length > cfg.maxMemoryChars) {
        throw new Error(`memory 有 ${memory.length} 字符，超过上限 ${cfg.maxMemoryChars}。请压缩为结构化要点后再调用。`)
      }
      const cwd = await ctx.workingDirectory.ensure(exec.agent, exec.signal)
      const pressure = readPressure(session)
      const sourceTitle = deriveSessionTitle(session.snapshotEvents()) || '未命名会话'
      const memoryDocument = composeMemoryPackDocument({
        title: sourceTitle,
        sourceSessionId: session.id,
        cwd,
        mode: 'manual',
        createdAt: new Date().toISOString(),
        reason: args.reason || '',
        pressureText: `当前约 ${formatTokens(pressure.tokens)} / ${formatTokens(pressure.window)} tokens（${(pressure.ratio * 100).toFixed(1)}%）`,
        memory,
      })
      const result = await performHandoff({
        session,
        memoryDocument,
        title: args.title ? cleanInline(args.title, 120) : `${cleanInline(sourceTitle, 70)}（续）`,
        mode: 'manual',
        reason: args.reason || 'manual handoff',
        archiveSource: args.archive_source === true,
        pressure,
      })
      const lines = [
        '已生成记忆包并开启新会话。',
        '',
        `- 新会话：\`${result.newSessionId}\``,
        `- 记忆包：\`${result.packPath}\``,
        `- 源会话归档：${args.archive_source === true ? '已安排在本回合结束后归档（若有活动任务则会保留并记录原因）' : '未归档'}`,
        '',
        '现在请在旧会话里给用户一句简短的中文回复，说明已交接、新会话 ID，并停止继续原任务。不要在新会话里重复本说明。',
      ]
      return lines.join('\n')
    },
  }))

  ctx.tools.register(defineTool({
    name: 'lifeboat_relay',
    description: '一键归位旧会话（低门槛分类接续）。先 action="plan" 只读盘点当前工作区的旧会话和可接收的已注册子工作区（附标题、脱敏线索和 AGENTS 摘要）；你按主题判断后，用 action="apply" 传入 assignments 一次性完成：自动提炼脱敏并带“不可商用”水印的记忆包、在目标工作区新建「原标题（接续）」会话并确认接手、再尝试无强制归档旧副本。旧日志不改，不停止活动任务；已处理的来源不会重复创建。',
    parameters: {
      action: { type: 'string', enum: ['plan', 'apply'], required: true, description: 'plan=只读盘点和线索；apply=按 assignments 批量归位。' },
      assignments: {
        type: 'array',
        description: 'apply 必填。每条为一条明确归属：source_session_id 来自 plan 的候选，target_workspace_id 来自 plan 的可接收目标，reason 是一句归类理由。拿不准的来源不要放入。',
        items: {
          type: 'object',
          properties: {
            source_session_id: { type: 'string', description: '要归位的旧会话 ID' },
            target_workspace_id: { type: 'string', description: '接收它的已注册子工作区 ID' },
            reason: { type: 'string', description: '简短归类理由' },
          },
          additionalProperties: false,
        },
      },
      archive_sources: { type: 'boolean', description: 'apply 时默认 true：接续会话确认接手后，尝试把旧副本可恢复归档。带活动提醒的旧会话不会被强停，只保留并记录原因。' },
    },
    output: TEXT_OUTPUT,
    async execute(args, exec) {
      if (!exec.agent) throw new Error('lifeboat_relay 需要在一个 Agent 会话中调用。')
      const options = { agent: exec.agent, signal: exec.signal, warn }
      if (args.action === 'plan') return (await planRelay(ctx, options)).text
      if (args.action === 'apply') return (await applyRelay(ctx, args, { ...options, maxMemoryChars: cfg.maxMemoryChars })).text
      throw new Error('未知的 action；请使用 plan 或 apply。')
    },
  }))

  ctx.tools.register(defineTool({
    name: 'lifeboat_sessions',
    description: '只读地列出一个范围（当前工作区或全部）的会话及其标题、最近活跃时间、运行/归档/空白状态，供判断冗余会话。配合 lifeboat_archive 归档。',
    parameters: {
      scope: { type: 'string', enum: ['workspace', 'all'], description: 'workspace=只看当前工作目录的会话（默认）；all=全部目录。' },
      include_archived: { type: 'boolean', description: '为 true 时也包含已归档会话（默认 false）。' },
      include_subagents: { type: 'boolean', description: '为 true 时也包含 subagent 子会话（默认 false）。' },
      limit: { type: 'number', description: '最多返回多少条，1–100，默认 20。' },
    },
    output: TEXT_OUTPUT,
    async execute(args, exec) {
      if (!exec.agent) throw new Error('lifeboat_sessions 需要在一个 Agent 会话中调用。')
      const cwd = await ctx.workingDirectory.ensure(exec.agent, exec.signal)
      const timeout = AbortSignal.timeout(20000)
      let list
      try { list = await ctx.sessionController.list({}, timeout) } catch (error) { throw new Error('读取会话列表失败：' + errorText(error)) }
      const archived = new Set(Array.isArray(ctx.workspaceRegistry.archivedSessionIds) ? ctx.workspaceRegistry.archivedSessionIds : [])
      const includeArchived = args.include_archived === true
      const includeSubagents = args.include_subagents === true
      const scope = args.scope === 'all' ? 'all' : 'workspace'
      let filtered = list.items.filter(item => {
        if (!includeArchived && archived.has(item.sessionId)) return false
        if (!includeSubagents && item.origin === 'subagent') return false
        if (scope === 'workspace' && !samePath(item.cwd || '', cwd)) return false
        return true
      })
      filtered.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
      const total = filtered.length
      const limit = Math.max(1, Math.min(100, Math.floor(Number(args.limit) || 20)))
      const page = filtered.slice(0, limit)
      const titleMap = new Map()
      if (page.length) {
        try {
          const results = await ctx.sessionQuery.readTitleSnapshots(page.map(item => item.sessionId), timeout)
          for (const result of results || []) {
            if (result?.status === 'fulfilled') {
              const title = result.value?.title?.title
              if (typeof title === 'string') titleMap.set(result.sessionId, title)
            }
          }
        } catch (error) { warn('could not read session titles: ' + errorText(error)) }
      }
      const state = readState(cwd)
      const sourceToSuccessor = new Map()
      const successorToSource = new Map()
      for (const record of state.handoffs) {
        sourceToSuccessor.set(record.sourceSessionId, record.newSessionId)
        successorToSource.set(record.newSessionId, record.sourceSessionId)
      }
      const titleCounts = new Map()
      for (const item of page) {
        const title = (titleMap.get(item.sessionId) || '').trim().toLowerCase()
        if (title) titleCounts.set(title, (titleCounts.get(title) || 0) + 1)
      }
      const lines = ['# 会话审计（只读）', '']
      lines.push(`- 范围：${scope === 'all' ? '全部工作区' : '当前工作区'} · 匹配 ${total} 条 · 显示 ${page.length} 条 · 已归档 ${includeArchived ? '包含' : '隐藏'} · subagent ${includeSubagents ? '包含' : '隐藏'}`)
      lines.push('')
      if (page.length === 0) {
        lines.push('没有符合条件的会话。')
      } else {
        for (const item of page) {
          const title = titleMap.get(item.sessionId) || '(无标题)'
          const flags = []
          if (item.running) flags.push('运行中')
          if (archived.has(item.sessionId)) flags.push('已归档')
          if (item.blank) flags.push('空白')
          if (item.origin === 'subagent') flags.push('subagent')
          else if (item.origin) flags.push(item.origin)
          if (sourceToSuccessor.has(item.sessionId)) flags.push(`已交接→${sourceToSuccessor.get(item.sessionId)}`)
          if (successorToSource.has(item.sessionId)) flags.push(`接力自${successorToSource.get(item.sessionId)}`)
          const normalized = title.trim().toLowerCase()
          if (normalized && titleCounts.get(normalized) > 1) flags.push('同标题重复（本页）')
          lines.push(`- \`${item.sessionId}\` · ${cleanInline(title, 100)} · 最近活跃 ${shortDate(item.updatedAt)}${flags.length ? ' · ' + flags.join('，') : ''}`)
        }
      }
      lines.push('')
      lines.push('提示：归档是 DSH 内置的可恢复操作（日志不删除）。仅归档确有冗余证据、且用户已授权的会话；不要归档正在运行或用户仍在使用的会话。')
      return lines.join('\n') + '\n'
    },
  }))

  ctx.tools.register(defineTool({
    name: 'lifeboat_archive',
    description: '对指定会话执行 DSH 的原生归档或取消归档。归档只是从可见列表隐藏，会话日志保留，可随时用 action=unarchive 恢复；DSH 没有可调用的硬删除。运行中的会话默认会被拒绝归档；只有用户明确同意停止其工作时才传 stop_running:true。',
    parameters: {
      action: { type: 'string', enum: ['archive', 'unarchive'], required: true, description: 'archive=归档；unarchive=取消归档。' },
      session_ids: { type: 'array', items: { type: 'string' }, required: true, description: '要处理的完整会话 ID，来自 lifeboat_sessions。1–50 个。' },
      stop_running: { type: 'boolean', description: '仅 archive：为 true 时停止该会话正在运行的工作后再归档。只有用户明确同意才可设 true。' },
    },
    output: TEXT_OUTPUT,
    async execute(args, exec) {
      if (!exec.agent) throw new Error('lifeboat_archive 需要在一个 Agent 会话中调用。')
      const ids = [...new Set((args.session_ids || []).map(id => String(id).trim()).filter(Boolean))]
      if (ids.length === 0) throw new Error('session_ids 不能为空。')
      if (ids.length > 50) throw new Error('一次最多处理 50 个会话。')
      const stopRunning = args.stop_running === true
      const results = []
      for (const sessionId of ids) {
        try {
          if (args.action === 'archive') {
            await ctx.workspaceRegistry.archiveSession(sessionId, stopRunning ? { stopActivity: true } : {})
          } else {
            await ctx.workspaceRegistry.unarchiveSession(sessionId)
          }
          results.push({ sessionId, ok: true })
        } catch (error) {
          results.push({ sessionId, ok: false, error: errorText(error) })
        }
      }
      try {
        const cwd = await ctx.workingDirectory.ensure(exec.agent, exec.signal)
        const logFile = path.join(lifeboatDir(cwd), 'archive-log.jsonl')
        fs.mkdirSync(path.dirname(logFile), { recursive: true })
        fs.appendFileSync(logFile, JSON.stringify({
          time: new Date().toISOString(),
          actorSessionId: exec.agent.session.id,
          action: args.action,
          stopRunning,
          results,
        }) + '\n', 'utf8')
      } catch { /* the audit log is best-effort */ }
      const ok = results.filter(item => item.ok).length
      const lines = [`lifeboat_archive：${ok} 成功，${results.length - ok} 失败。`]
      for (const result of results) {
        lines.push(result.ok
          ? `- 成功：\`${result.sessionId}\`（${args.action === 'archive' ? '已归档' : '已取消归档'}）`
          : `- 失败：\`${result.sessionId}\` — ${result.error}`)
      }
      if (results.some(item => !item.ok && /运行|active/i.test(item.error || ''))) {
        lines.push('提示：有活动工作的会话需要在用户明确同意后传 stop_running:true，或在它空闲后再归档。')
      }
      return lines.join('\n') + '\n'
    },
  }))

  ctx.tools.register(defineTool({
    name: 'lifeboat_quarantine',
    description: '把工作区里确认可再生的缓存/产物移入 .dsh/lifeboat/quarantine 的可恢复隔离区（不是直接删除），并可按批次列出、恢复，或在用户明确要求后彻底清除隔离批次。move 需要传入工作区相对路径，工具会拒绝工作区外路径、符号链接、.git、.dsh 和 .secrets。',
    parameters: {
      action: { type: 'string', enum: ['move', 'list', 'restore', 'purge'], required: true, description: 'move=移入隔离区；list=列出批次；restore=恢复一个批次；purge=永久删除一个隔离批次（需 confirm）。' },
      paths: { type: 'array', items: { type: 'string' }, description: 'move 必填：要隔离的工作区相对路径，例如 ["node_modules", ".tmp/build-cache"]。' },
      reason: { type: 'string', description: 'move 可选：原因/说明，会写入批次清单。' },
      entry_id: { type: 'string', description: 'restore 或 purge 必填：move 返回的批次 ID。' },
      confirm: { type: 'string', description: '仅 purge：必须精确传入 DELETE，表示确认不可恢复地清空该隔离批次。' },
    },
    output: TEXT_OUTPUT,
    async execute(args, exec) {
      if (!exec.agent) throw new Error('lifeboat_quarantine 需要在一个 Agent 会话中调用。')
      const cwd = await ctx.workingDirectory.ensure(exec.agent, exec.signal)
      if (args.action === 'move') {
        const manifest = moveToQuarantine(cwd, args.paths || [], { reason: args.reason || '' })
        const lines = ['已移入可恢复隔离区（原路径已清空）。', '', `- 批次：\`${manifest.entryId}\``, `- 位置：\`${quarantineRoot(cwd)}\``, `- 共 ${manifest.entries.length} 项，约 ${formatBytes(manifest.totalBytes)}。`]
        for (const entry of manifest.entries) lines.push(`  - \`${entry.path}\`（${entry.kind}，约 ${formatBytes(entry.bytes)}）`)
        if (manifest.errors?.length) {
          lines.push('', '以下路径未移动：')
          for (const failure of manifest.errors) lines.push(`- \`${failure.path}\`：${failure.error}`)
        }
        lines.push('', `恢复：lifeboat_quarantine action="restore" entry_id="${manifest.entryId}"。`, '永久清空该批次需要用户明确要求，并传 action="purge"、同一 entry_id 与 confirm="DELETE"。')
        return lines.join('\n') + '\n'
      }
      if (args.action === 'list') {
        const batches = listQuarantine(cwd)
        if (batches.length === 0) return `隔离区为空：\`${quarantineRoot(cwd)}\``
        const lines = [`隔离区批次（${batches.length} 个，共约 ${formatBytes(batches.reduce((sum, b) => sum + (b.totalBytes || 0), 0))}）：`]
        for (const batch of batches.slice(0, 30)) {
          lines.push(`- \`${batch.entryId}\` · ${batch.createdAt || '时间未知'} · ${batch.count} 项 · ${formatBytes(batch.totalBytes)}${batch.reason ? ' · ' + cleanInline(batch.reason, 100) : ''}`)
          lines.push(`  - ${batch.entries.map(entry => entry.path).join('，')}`)
        }
        return lines.join('\n') + '\n'
      }
      const entryId = typeof args.entry_id === 'string' ? args.entry_id.trim() : ''
      if (!entryId) throw new Error('entry_id 必填；可先 action="list" 查看批次。')
      if (args.action === 'restore') {
        const result = restoreQuarantine(cwd, entryId)
        const lines = [`已从隔离区恢复 ${result.restored.length} 项。`]
        for (const restored of result.restored) lines.push(`- \`${restored}\``)
        for (const failure of result.errors) lines.push(`- 失败 \`${failure.path}\`：${failure.error}`)
        if (!result.complete) lines.push('该批次部分路径未能恢复，剩余项仍留在隔离区；解决冲突后可再次 restore。')
        return lines.join('\n') + '\n'
      }
      if (args.action === 'purge') {
        purgeQuarantine(cwd, entryId, args.confirm)
        return `已永久清除隔离批次 \`${entryId}\`。该操作不可恢复。`
      }
      throw new Error('未知的 action。')
    },
  }))

  // ------------------------------------------------------------- automation
  const onSessionEvent = (session, event) => {
    if (!session || !event) return
    const watcher = ensureWatcher(session)
    if (event.type === 'assistant/message') {
      watcher.highWaterTokens = Math.max(watcher.highWaterTokens, usageTotal(event.data?.usage))
    } else if (event.type === 'compaction/summary') {
      watcher.compactionSeen = true
    } else if (event.type === 'turn/end') {
      if (shouldConsiderAuto(session)) {
        void maybeAutoHandoff(session, event).catch(error => warn('automatic handoff failed: ' + errorText(error)))
      }
    }
  }
  ctx.on('session/event', onSessionEvent)
  ctx.on('agent/created', ({ agent }) => { ensureWatcher(agent.session) })
  try {
    for (const agent of ctx.agents.list()) ensureWatcher(agent.session)
  } catch { /* existing agents are also initialized lazily by the event listener */ }
}
