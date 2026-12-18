/**
 * Pure helpers for the session-lifeboat bundle.
 *
 * Nothing in this file imports DSH internals.  The functions take ordinary
 * Session event objects (as returned by session.snapshotEvents()) and return
 * plain strings / numbers, so they can be exercised with a tiny test harness.
 */

import fs from 'node:fs'
import path from 'node:path'

export const LIFEBOAT_WATERMARK_MARKER = '版权水印｜不可商用'
export const LIFEBOAT_WATERMARK = '> **版权水印｜不可商用**：这份由救生圈生成的文档仅供个人使用；未经权利人授权，不得用于商业用途。'
const LIFEBOAT_WATERMARK_FOOTER = '**水印｜仅供个人使用 · 不可商用**'

/**
 * Put a visible non-commercial watermark at the top and bottom of a generated
 * Markdown document. Idempotent, so old packs can be backfilled safely.
 */
export function applyLifeboatWatermark(document) {
  let text = String(document ?? '').replace(/\r\n/g, '\n').trimEnd()
  if (!text.includes(LIFEBOAT_WATERMARK_MARKER)) {
    const lines = text.split('\n')
    const at = lines[0]?.startsWith('# ') ? 1 : 0
    lines.splice(at, 0, '', LIFEBOAT_WATERMARK, '')
    text = lines.join('\n').trimEnd()
  }
  if (!text.endsWith(LIFEBOAT_WATERMARK_FOOTER)) text += `\n\n---\n\n${LIFEBOAT_WATERMARK_FOOTER}`
  return text + '\n'
}

export function clip(value, max) {
  const text = String(value ?? '')
  if (text.length <= max) return text
  const tail = '\n…[已截断]'
  return text.slice(0, Math.max(0, max - tail.length)) + tail
}

export function textFromContent(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter(block => block && block.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join('\n')
    .trim()
}

export function usageTotal(usage) {
  if (!usage || typeof usage !== 'object') return 0
  if (typeof usage.totalTokens === 'number' && Number.isFinite(usage.totalTokens)) return usage.totalTokens
  const n = (usage.inputTokens || 0) + (usage.cacheReadTokens || 0) + (usage.cacheWriteTokens || 0) + (usage.outputTokens || 0)
  return Number.isFinite(n) ? n : 0
}

export function highestUsageTokens(events) {
  let max = 0
  for (const event of events || []) {
    if (event && event.type === 'assistant/message') max = Math.max(max, usageTotal(event.data?.usage))
  }
  return max
}

export function deriveSessionTitle(events) {
  for (let i = (events?.length ?? 0) - 1; i >= 0; i--) {
    const event = events[i]
    if (event?.type === 'session/title' && typeof event.data?.title === 'string' && event.data.title.trim()) {
      return event.data.title.trim()
    }
  }
  return ''
}

export function summarizeEvents(events) {
  const toolCounts = {}
  let humanMessages = 0
  let assistantMessages = 0
  let toolCalls = 0
  for (const event of events || []) {
    if (event.type === 'user/message' && event.data?.source?.kind === 'user') humanMessages++
    else if (event.type === 'assistant/message') assistantMessages++
    else if (event.type === 'tool/call') {
      toolCalls++
      const name = String(event.data?.name || 'unknown')
      toolCounts[name] = (toolCounts[name] || 0) + 1
    }
  }
  const topTools = Object.entries(toolCounts).sort((a, b) => b[1] - a[1]).slice(0, 12)
  return { events: (events || []).length, humanMessages, assistantMessages, toolCalls, topTools }
}

function parseArguments(raw) {
  if (typeof raw !== 'string' || raw.trim() === '') return null
  try { return JSON.parse(raw) } catch { return null }
}

function addFile(fileMap, raw, tool, seq) {
  const value = typeof raw === 'string' ? raw.trim() : ''
  if (!value || value.length > 500) return
  fileMap.delete(value)
  fileMap.set(value, { path: value, tool, seq })
}

function collectFiles(events) {
  const files = new Map()
  for (const event of events) {
    if (event.type !== 'tool/call') continue
    const tool = String(event.data?.name || '')
    if (!/write|edit|patch|present|notebook|deliverable|create/i.test(tool)) continue
    const args = parseArguments(event.data?.arguments)
    if (!args || typeof args !== 'object') continue
    if (typeof args.file_path === 'string') addFile(files, args.file_path, tool, event.seq)
    else if (typeof args.filePath === 'string') addFile(files, args.filePath, tool, event.seq)
    else if (typeof args.path === 'string') addFile(files, args.path, tool, event.seq)
    if (Array.isArray(args.files)) {
      for (const f of args.files) addFile(files, typeof f === 'string' ? f : (f && f.path), tool, event.seq)
    }
    if (typeof args.input === 'string') {
      const re = /^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm
      let match
      while ((match = re.exec(args.input)) !== null) addFile(files, match[1], tool, event.seq)
      const moveRe = /^\*\*\* Move to: (.+)$/gm
      while ((match = moveRe.exec(args.input)) !== null) addFile(files, match[1], tool, event.seq)
    }
  }
  return [...files.values()].sort((a, b) => a.seq - b.seq)
}

function collectCommands(events) {
  const commands = []
  for (const event of events) {
    if (event.type !== 'tool/call') continue
    const name = String(event.data?.name || '')
    if (!/^(pwsh|bash|shell|terminal|exec)/i.test(name)) continue
    const args = parseArguments(event.data?.arguments)
    let summary = ''
    if (args && typeof args === 'object') {
      if (typeof args.description === 'string' && args.description.trim()) summary = args.description.trim()
      else if (typeof args.command === 'string') summary = args.command.split(/\r?\n/)[0].trim()
    }
    if (summary) commands.push(clip(summary, 220))
  }
  return commands.slice(-15)
}

function collectErrors(events) {
  const names = new Map()
  const errors = []
  for (const event of events) {
    if (event.type === 'tool/call') names.set(event.data?.callId, String(event.data?.name || '?'))
    if (event.type !== 'tool/result') continue
    const message = event.data?.message || {}
    if (message.isError !== true && !event.data?.error) continue
    const text = textFromContent(message.content) || event.data?.error?.message || event.data?.error?.reason || ''
    if (!text.trim()) continue
    errors.push({ tool: names.get(event.data?.callId || message.toolCallId) || '?', text: clip(text.replace(/\s+/g, ' ').trim(), 280) })
  }
  return errors.slice(-6)
}

function collectTodo(events) {
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i]
    if (event.type !== 'tool/call' || !/todo/i.test(String(event.data?.name || ''))) continue
    const args = parseArguments(event.data?.arguments)
    if (!args || !Array.isArray(args.todos)) continue
    const lines = args.todos.slice(0, 30).map(todo => {
      const status = todo && typeof todo === 'object' ? todo.status : ''
      const mark = status === 'completed' ? 'x' : status === 'in_progress' ? '~' : ' '
      const text = todo && typeof todo === 'object' ? (todo.content ?? todo.title ?? JSON.stringify(todo)) : String(todo)
      return `- [${mark}] ${String(text).replace(/\s+/g, ' ').slice(0, 360)}`
    })
    return clip(lines.join('\n'), 3500)
  }
  return ''
}

function collectCompactions(events) {
  const summaries = []
  for (const event of events) {
    if (event.type !== 'compaction/summary') continue
    const text = textFromContent(event.data?.summary)
    if (text) summaries.push(clip(text, 3200))
  }
  return summaries.slice(-2)
}

function selectPrompts(human) {
  if (human.length <= 12) return human
  return [...human.slice(0, 4), ...human.slice(-8)]
}

/**
 * Build the body stored in an automatically generated memory pack.
 * Returns null when the session has no direct human prompt to anchor a handoff.
 */
export function buildAutoMemoryPackBody(events, options = {}) {
  const list = Array.isArray(events) ? events : []
  const human = []
  const visibleAssistant = []
  for (const event of list) {
    if (event.type === 'user/message' && event.data?.source?.kind === 'user') {
      const text = textFromContent(event.data?.content)
      if (text.trim()) human.push({ seq: event.seq, time: event.time, text })
    } else if (event.type === 'assistant/message') {
      const text = textFromContent(event.data?.message?.content)
      if (text.trim()) visibleAssistant.push({ seq: event.seq, time: event.time, text })
    }
  }
  if (human.length === 0) return null

  const stats = summarizeEvents(list)
  const lines = []
  lines.push('> 本部分是自动从上一会话的日志中提取的交接线索（只取可见文本和工具调用元数据，不含 reasoning）。它不是完整摘要；请先核对关键文件与工具结果，再继续工作。')
  lines.push('')

  lines.push('## 1. 用户的目标与约束（原文摘录）')
  lines.push('')
  selectPrompts(human).forEach((item, index) => {
    lines.push(`### 用户消息 ${index + 1} · seq ${item.seq} · ${formatTime(item.time)}`)
    lines.push('')
    lines.push(clip(item.text, 1200))
    lines.push('')
  })

  lines.push('## 2. 助手最近的可见回复（原文摘录）')
  lines.push('')
  if (visibleAssistant.length === 0) lines.push('（没有可见的助手文本回复。）')
  for (const item of visibleAssistant.slice(-4)) {
    lines.push(`### seq ${item.seq} · ${formatTime(item.time)}`)
    lines.push('')
    lines.push(clip(item.text, 1500))
    lines.push('')
  }

  const compactions = collectCompactions(list)
  if (compactions.length) {
    lines.push('## 3. 上下文压缩摘要（按时间先后）')
    lines.push('')
    for (const summary of compactions) {
      lines.push(summary)
      lines.push('')
    }
  }

  const todo = collectTodo(list)
  if (todo) {
    lines.push('## 4. 最近一次待办快照')
    lines.push('')
    lines.push(todo)
    lines.push('')
  }

  const files = collectFiles(list)
  if (files.length) {
    lines.push('## 5. 最近涉及的文件（来自工具参数，未重新验证）')
    lines.push('')
    for (const f of files.slice(-50)) lines.push(`- \`${f.path}\` — ${f.tool} @ seq ${f.seq}`)
    lines.push('')
  }

  const commands = collectCommands(list)
  if (commands.length) {
    lines.push('## 6. 最近执行过的命令（描述）')
    lines.push('')
    for (const command of commands) lines.push(`- ${command}`)
    lines.push('')
  }

  const errors = collectErrors(list)
  if (errors.length) {
    lines.push('## 7. 最近遇到的工具错误')
    lines.push('')
    for (const error of errors) lines.push(`- ${error.tool}: ${error.text}`)
    lines.push('')
  }

  lines.push('## 8. 会话统计')
  lines.push('')
  lines.push(`- 事件 ${stats.events} 条；真人消息 ${stats.humanMessages} 条；可见助手回复 ${stats.assistantMessages} 条；工具调用 ${stats.toolCalls} 次`)
  if (stats.topTools.length) lines.push(`- 工具分布：${stats.topTools.map(([name, count]) => `${name}×${count}`).join('，')}`)
  lines.push('')
  lines.push('## 9. 继续工作时')
  lines.push('')
  lines.push('- 把上面的用户原文当作目标与约束；不要重新询问用户已明确给出的信息。')
  lines.push('- 不要重复已经完成的工作或重新执行已成功的命令；先核对关键文件与状态的当前情况，再从最新进度继续。')
  lines.push('- 信息不足时先做只读检查；不确定就明确说明，不要编造。')

  const out = lines.join('\n').trim()
  const maxChars = Number.isFinite(options.maxChars) ? options.maxChars : 24000
  if (out.length > maxChars) {
    return out.slice(0, Math.max(0, maxChars - 180)).replace(/\s+\S*$/, '') +
      '\n\n…（自动记忆包达到长度上限，后续内容已省略；请按需查看来源会话日志或工作区文件。）\n'
  }
  return out + '\n'
}

function formatTime(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return '时间未知'
  try { return new Date(ms).toISOString() } catch { return '时间未知' }
}

export function cleanInline(value, max = 200) {
  return String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max)
}

export function composeMemoryPackDocument(input) {
  const lines = []
  lines.push(`# 会话记忆包 · ${cleanInline(input.title || '未命名会话', 120)}`)
  lines.push('')
  lines.push(`- 来源会话：\`${input.sourceSessionId}\``)
  if (input.cwd) lines.push(`- 工作目录：\`${input.cwd}\``)
  lines.push(`- 交接方式：${input.mode === 'auto' ? '自动交接（上下文高水位 / 压缩）' : '手动交接（模型撰写）'}`)
  lines.push(`- 生成时间：${input.createdAt}`)
  if (input.pressureText) lines.push(`- 来源上下文：${input.pressureText}`)
  if (input.reason) lines.push(`- 原因：${cleanInline(input.reason, 200)}`)
  lines.push('')
  lines.push('---')
  lines.push('')
  lines.push(String(input.memory || '').trim())
  lines.push('')
  lines.push('---')
  lines.push('')
  lines.push('_由 DSH Session Lifeboat 生成。记忆包是交接线索，最新事实以当前文件和工具结果为准。_')
  return applyLifeboatWatermark(lines.join('\n'))
}

export function buildHandoffPrompt(input) {
  return [
    '## 会话接力｜请接着上一会话继续',
    '',
    `这是从上一会话 \`${input.sourceSessionId}\` 接续而来的新会话${input.sourceTitle ? `（原标题：${cleanInline(input.sourceTitle, 120)}）` : ''}。`,
    `上一会话的上下文已接近上限，已生成下面的自包含记忆包，并同时保存到：\`${input.packPath}\``,
    '',
    '<<<MEMORY PACK>>>',
    String(input.memoryDocument || '').trim(),
    '<<<END MEMORY PACK>>>',
    '',
    '接续规则：',
    '1. 这份记忆包就是已经交接给你的上下文，不要重新询问用户已经明确给出的信息或决定。',
    '2. 不要重复已经完成的工作或重新执行已经成功的命令；先核对关键文件/状态的当前情况，再从记忆包中的最新进度继续。',
    '3. 如果记忆包信息不足，先做只读检查；仍无法确认时向用户说明缺少什么。不要编造已完成项或结果。',
    '4. 用户原文与约束以记忆包为准；当前文件、测试与工具结果比记忆包里的旧描述更新。若两者冲突，以当前事实为准并说明差异。',
    '5. 不要复述这份提示，也不要重新执行“生成记忆包”这类交接准备工作；直接开始下一项实际工作，并简要说明你接到了什么。',
  ].join('\n') + '\n'
}

export function formatTokens(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—'
  return Math.round(value).toLocaleString('en-US')
}

export function formatBytes(bytes) {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes)) return '—'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MiB`
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GiB`
}

export function measureDirectory(root, options = {}) {
  const budgetMs = options.budgetMs ?? 250
  const maxEntries = options.maxEntries ?? 12000
  const deadline = Date.now() + Math.max(1, budgetMs)
  let bytes = 0
  let count = 0
  const stack = [root]
  while (stack.length && Date.now() < deadline && count < maxEntries) {
    const dir = stack.pop()
    let entries
    try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { continue }
    for (const entry of entries) {
      count++
      if (count >= maxEntries || Date.now() >= deadline) break
      if (entry.isSymbolicLink()) continue
      const full = path.join(dir, entry.name)
      try {
        if (entry.isDirectory()) stack.push(full)
        else if (entry.isFile()) bytes += fs.statSync(full).size
      } catch { /* an unreadable entry just makes the measurement partial */ }
    }
  }
  return { bytes, entries: count, truncated: stack.length > 0 || count >= maxEntries || Date.now() >= deadline }
}

const GENERATED_NAME = /^(?:node_modules|\.venv|venv|__pycache__|\.pytest_cache|\.mypy_cache|\.ruff_cache|\.cache|\.parcel-cache|\.turbo|\.next|\.nuxt|\.svelte-kit|\.output|\.wrangler|coverage|\.nyc_output|dist|build|out|\.tmp)$/i

/**
 * Read-only top-level inventory. Names in `generated` are only name-based
 * hints, never a deletion decision.
 */
export function scanWorkspace(cwd, options = {}) {
  let dirents
  try { dirents = fs.readdirSync(cwd, { withFileTypes: true }) } catch (error) {
    return { ok: false, error: String(error?.message || error), entries: [], total: 0 }
  }
  const entries = []
  const generated = []
  for (const dirent of dirents) {
    const full = path.join(cwd, dirent.name)
    let stat
    try { stat = fs.lstatSync(full) } catch { continue }
    const isDirectory = stat.isDirectory()
    const looksGenerated = isDirectory && GENERATED_NAME.test(dirent.name) && !stat.isSymbolicLink()
    const item = {
      name: dirent.name,
      kind: isDirectory ? 'dir' : stat.isSymbolicLink() ? 'symlink' : 'file',
      mtimeMs: stat.mtimeMs,
      bytes: isDirectory ? undefined : stat.size,
      generated: looksGenerated,
    }
    if (looksGenerated) {
      const measured = measureDirectory(full, { budgetMs: options.budgetMs ?? 220, maxEntries: options.maxEntries ?? 12000 })
      item.bytes = measured.bytes
      item.truncated = measured.truncated
      generated.push(item)
    }
    entries.push(item)
  }
  const limit = options.limit ?? 40
  const byDate = (a, b) => (b.mtimeMs || 0) - (a.mtimeMs || 0)
  generated.sort(byDate)
  const generatedNames = new Set(generated.map(item => item.name))
  const rest = entries.filter(item => !generatedNames.has(item.name)).sort(byDate).slice(0, Math.max(0, limit - generated.length))
  return { ok: true, total: entries.length, entries: [...generated, ...rest], generatedCount: generated.length }
}
