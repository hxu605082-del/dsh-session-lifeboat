import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  applyLifeboatWatermark,
  buildAutoMemoryPackBody,
  buildHandoffPrompt,
  composeMemoryPackDocument,
  deriveSessionTitle,
  highestUsageTokens,
  summarizeEvents,
  usageTotal,
} from '../lib/core.js'
import {
  listQuarantine,
  moveToQuarantine,
  purgeQuarantine,
  restoreQuarantine,
  validateCandidate,
} from '../lib/quarantine.js'

const now = Date.UTC(2026, 11, 18, 1, 0, 0)
const sampleEvents = [
  { type: 'session', version: 4, id: 'session-test', createdAt: now },
  { type: 'session/title', seq: 1, time: now + 1, data: { title: 'Build something useful' } },
  {
    type: 'user/message', seq: 2, time: now + 2,
    data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Build feature X. Keep the change small.' }] },
  },
  {
    type: 'user/message', seq: 3, time: now + 3,
    data: { source: { kind: 'skill-catalog' }, content: [{ type: 'text', text: 'SYSTEM SKILL CATALOG SHOULD NOT APPEAR' }] },
  },
  {
    type: 'assistant/message', seq: 4, time: now + 4,
    data: {
      usage: { inputTokens: 100, cacheReadTokens: 20, outputTokens: 3, totalTokens: 123 },
      message: {
        role: 'assistant',
        content: [
          { type: 'reasoning', text: 'SECRET REASONING SHOULD NOT APPEAR' },
          { type: 'text', text: 'I inspected the project and wrote the first file.' },
        ],
      },
    },
  },
  { type: 'tool/call', seq: 5, time: now + 5, data: { callId: 'c1', name: 'write', arguments: JSON.stringify({ file_path: 'C:\\proj\\a.js', content: '...' }) } },
  { type: 'tool/call', seq: 6, time: now + 6, data: { callId: 'c2', name: 'pwsh', arguments: JSON.stringify({ description: 'Run unit tests' }) } },
  {
    type: 'tool/result', seq: 7, time: now + 7,
    data: {
      callId: 'c1',
      message: { isError: true, content: [{ type: 'text', text: 'a test failed' }] },
    },
  },
  { type: 'compaction/summary', seq: 8, time: now + 8, data: { summary: [{ type: 'text', text: 'Earlier work was compacted.' }] } },
  { type: 'turn/end', seq: 9, time: now + 9, data: { turn: 1, reason: { kind: 'completed' } } },
]

test('usage helpers understand totalTokens and fallback fields', () => {
  assert.equal(usageTotal({ totalTokens: 42 }), 42)
  assert.equal(usageTotal({ inputTokens: 5, cacheReadTokens: 2, cacheWriteTokens: 1, outputTokens: 3 }), 11)
  assert.equal(usageTotal(undefined), 0)
  assert.equal(highestUsageTokens(sampleEvents), 123)
})

test('auto memory pack uses visible text and excludes reasoning/catalog noise', () => {
  const body = buildAutoMemoryPackBody(sampleEvents)
  assert.match(body, /Build feature X/)
  assert.match(body, /I inspected the project/)
  assert.match(body, /C:\\proj\\a\.js/)
  assert.match(body, /Run unit tests/)
  assert.match(body, /Earlier work was compacted/)
  assert.doesNotMatch(body, /SECRET REASONING/)
  assert.doesNotMatch(body, /SYSTEM SKILL CATALOG/)
})

test('title and summary helpers are defensive', () => {
  assert.equal(deriveSessionTitle(sampleEvents), 'Build something useful')
  assert.equal(deriveSessionTitle([]), '')
  const summary = summarizeEvents(sampleEvents)
  assert.equal(summary.humanMessages, 1)
  assert.equal(summary.toolCalls, 2)
  assert.deepEqual(summary.topTools[0], ['write', 1])
})

test('composed memory document and handoff prompt are self-contained', () => {
  const body = buildAutoMemoryPackBody(sampleEvents) || ''
  const document = composeMemoryPackDocument({
    title: 'Build something useful',
    sourceSessionId: 'session-test',
    cwd: 'C:\\proj',
    mode: 'auto',
    createdAt: '2026-12-18T01:00:00.000Z',
    reason: 'test',
    pressureText: '100 / 1000 tokens (10.0%)',
    memory: body,
  })
  assert.match(document, /^# 会话记忆包/)
  assert.match(document, /版权水印｜不可商用/)
  assert.match(document, /仅供个人使用/)
  assert.match(document, /不得用于商业用途/)
  assert.equal(document, applyLifeboatWatermark(document), 'watermark must be idempotent')
  assert.match(document, /Build feature X/)
  const prompt = buildHandoffPrompt({
    sourceSessionId: 'session-test',
    sourceTitle: 'Build something useful',
    packPath: 'C:\\proj\\.dsh\\lifeboat\\packs\\x.md',
    memoryDocument: document,
  })
  assert.match(prompt, /<<<MEMORY PACK>>>/)
  assert.match(prompt, /不要重复已经完成的工作/)
  assert.match(prompt, /Build feature X/)
})

test('quarantine is recoverable, blocks protected paths, and purge requires confirmation', () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'session-lifeboat-test-'))
  try {
    fs.mkdirSync(path.join(cwd, 'node_modules', 'pkg'), { recursive: true })
    fs.writeFileSync(path.join(cwd, 'node_modules', 'pkg', 'index.js'), 'x'.repeat(1024))
    fs.mkdirSync(path.join(cwd, '.git'), { recursive: true })
    fs.writeFileSync(path.join(cwd, '.git', 'HEAD'), 'ref: refs/heads/main\n')

    assert.throws(() => validateCandidate(cwd, '.git'), /受保护/)
    assert.throws(() => validateCandidate(cwd, '../outside'), /不在当前工作区/)
    assert.throws(() => validateCandidate(cwd, path.join(cwd, '.git')), /相对路径/)

    const manifest = moveToQuarantine(cwd, ['node_modules'], { reason: 'test cleanup' })
    assert.equal(fs.existsSync(path.join(cwd, 'node_modules')), false)
    assert.equal(manifest.entries.length, 1)
    assert.equal(manifest.entries[0].path, 'node_modules')
    assert.equal(listQuarantine(cwd).length, 1)
    assert.equal(listQuarantine(cwd)[0].entryId, manifest.entryId)

    const restored = restoreQuarantine(cwd, manifest.entryId)
    assert.equal(restored.complete, true)
    assert.equal(fs.existsSync(path.join(cwd, 'node_modules', 'pkg', 'index.js')), true)
    assert.equal(listQuarantine(cwd).length, 0)

    const second = moveToQuarantine(cwd, ['node_modules'])
    assert.throws(() => purgeQuarantine(cwd, second.entryId, 'no'), /DELETE/)
    assert.equal(listQuarantine(cwd).length, 1)
    const purged = purgeQuarantine(cwd, second.entryId, 'DELETE')
    assert.equal(purged.purged, true)
    assert.equal(listQuarantine(cwd).length, 0)
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true })
  }
})
