import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  applyRelay,
  buildRelayBrief,
  buildRelayInstruction,
  buildRelayPackParts,
  composeRelayMemoryDocument,
  isStrictDescendant,
  planRelay,
  readRelayState,
  redactSensitiveText,
  relaysPath,
  relaySuccessorTitle,
  selectRelayTargets,
} from '../lib/relay.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const now = Date.UTC(2026, 11, 18, 6, 0, 0)
// Synthetic values assembled at runtime so secret scanners do not mistake
// test fixtures for real credentials.
const FAKE_ARK_KEY = ['ark', '01234567', '89ab', 'cdef', '0123', '456789abcdef'].join('-')
const FAKE_OPENAI_KEY = 'sk-' + 'abcdefghijklmnopqrstuvwx'
const FAKE_GITHUB_TOKEN = 'ghp_' + '123456789012345678901234'
const FAKE_JWT = 'eyJ' + '1234567890abcdef' + '.' + 'abcdefghijklmnop' + '.' + 'qrstuvwxyz123456'
const FAKE_ENV_SECRET = 'abcdefghijklmnopqrstuvwxyz' + '123456'

function tempRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'session-lifeboat-relay-'))
}

function demoEvents(title, userText, assistantText) {
  return [
    { type: 'session/title', seq: 1, time: now, data: { title } },
    { type: 'user/message', seq: 2, time: now + 1, data: { source: { kind: 'user' }, content: [{ type: 'text', text: userText }] } },
    { type: 'assistant/message', seq: 3, time: now + 2, data: { message: { role: 'assistant', content: [{ type: 'reasoning', text: 'PRIVATE REASONING' }, { type: 'text', text: assistantText }] } } },
  ]
}

function makeWorkspaces(root) {
  const games = path.join(root, 'games')
  const study = path.join(root, 'study')
  fs.mkdirSync(path.join(games, 'demo-game'), { recursive: true })
  fs.mkdirSync(study, { recursive: true })
  fs.writeFileSync(path.join(games, 'AGENTS.md'), '# 游戏 / 互动原型\n\n先保证可玩。\n', 'utf8')
  fs.writeFileSync(path.join(study, 'AGENTS.md'), '# 学习 / 论文\n\n来源优先。\n', 'utf8')
  return [
    { id: 'ws-root', title: '默认工作区', path: root, sessionIds: ['session-s1', 'session-s2', 'session-s3', 'session-s4', 'session-s5', 'session-s7'] },
    { id: 'ws-games', title: '游戏 · 互动原型', path: games, sessionIds: ['session-new-placeholder'] },
    { id: 'ws-study', title: '学习 · 论文', path: study, sessionIds: [] },
  ]
}

function makeContext(root, options = {}) {
  const workspaces = options.workspaces || makeWorkspaces(root)
  const games = workspaces.find(w => w.id === 'ws-games')
  const eventsById = options.eventsById || {
    'session-s1': demoEvents('旧游戏会话', '做一个像素游戏。Key: ' + FAKE_ARK_KEY, '游戏原型已完成，还差真机试玩。'),
    'session-s2': demoEvents('论文修改', '帮我给论文评分并修改。', '修改版和评分报告已交付。'),
    'session-s3': demoEvents('仍在运行的提醒游戏会话', '这是一个带活动提醒的旧游戏会话。', '原型可以玩了，但提醒仍开着。'),
  }
  const rows = options.rows || [
    { sessionId: 'session-s1', running: false, blank: false, updatedAt: now + 100 },
    { sessionId: 'session-s2', running: false, blank: false, updatedAt: now + 90 },
    { sessionId: 'session-s3', running: false, blank: false, updatedAt: now + 80 },
    { sessionId: 'session-s4', running: true, blank: false, updatedAt: now + 70 },
    { sessionId: 'session-s5', running: false, blank: false, updatedAt: now + 60 },
    { sessionId: 'session-s6', running: false, blank: false, updatedAt: now + 50 },
    { sessionId: 'session-s7', running: false, blank: true, updatedAt: now + 40 },
  ]
  const archived = new Set(options.archived || [])
  const pinned = new Set(options.pinned || ['session-s1'])
  const created = []
  const renames = []
  const prompts = []
  const pinCalls = []
  const archiveCalls = []
  const modelSelections = []
  const disposed = []
  const agents = new Map()
  let createdSeq = 0
  const ctx = {
    workingDirectory: { ensure: async () => root },
    workspaceRegistry: {
      list: () => workspaces,
      get archivedSessionIds() { return [...archived] },
      get pinnedSessionIds() { return [...pinned] },
      archiveSession: async (id) => {
        archiveCalls.push(id)
        if (options.activeIds?.has(id)) throw new Error(`cannot archive session '${id}': the session is active (schedule)`)
        archived.add(id)
        pinned.delete(id)
      },
      pinSession: async (id) => {
        pinCalls.push(id)
        pinned.add(id)
      },
    },
    sessionController: {
      list: async () => ({ items: rows }),
      create: async (request) => {
        const id = `session-new-${++createdSeq}`
        created.push({ id, request })
        const events = []
        agents.set(id, {
          model: { select: selection => modelSelections.push({ id, selection }) },
          session: { snapshotEvents: () => events },
          whenIdle: async () => {},
        })
        return { sessionId: id }
      },
      rename: async (request) => { renames.push(request) },
      prompt: async (request) => {
        prompts.push(request)
        if (options.acknowledge === false) return
        const text = request.content[0].text
        const match = text.match(/这个新会话是旧会话《(.+?)》的分类接续/)
        agents.get(request.sessionId).session.snapshotEvents = () => [
          { type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text: `已接手《${match[1]}》。当前主题已确认。` }] } } },
        ]
      },
    },
    sessionQuery: {
      observeSession: async (id) => ({
        events: eventsById[id] || [],
        header: { agentPreset: 'standard' },
        [Symbol.dispose]() { disposed.push(id) },
      }),
    },
    agents: { get: id => agents.get(id) },
  }
  return { ctx, workspaces, games, archived, pinned, created, renames, prompts, pinCalls, archiveCalls, modelSelections, disposed, eventsById, agents }
}

test('relay targets are strict registered descendants only', () => {
  const root = tempRoot()
  try {
    const workspaces = makeWorkspaces(root)
    const source = workspaces[0]
    const outside = path.join(path.dirname(root), path.basename(root) + '-other')
    assert.equal(isStrictDescendant(root, root), false)
    assert.equal(isStrictDescendant(root, path.join(root, 'games')), true)
    assert.equal(isStrictDescendant(path.join(root, 'games'), outside), false)
    assert.deepEqual(selectRelayTargets([...workspaces, { id: 'ws-outside', title: 'outside', path: outside }], source).map(w => w.id).sort(), ['ws-games', 'ws-study'])
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('relay redaction hides common credentials but keeps ordinary text', () => {
  const raw = [
    'Ark: ' + FAKE_ARK_KEY,
    'OpenAI: ' + FAKE_OPENAI_KEY,
    'GitHub: ' + FAKE_GITHUB_TOKEN,
    'Authorization: Bearer ' + FAKE_JWT,
    'MY_API_KEY=' + FAKE_ENV_SECRET,
    '正常内容 keep this sentence and hash 0123456789abcdef0123456789abcdef',
  ].join('\n')
  const { text, redactions } = redactSensitiveText(raw)
  assert.ok(redactions >= 5, `expected at least five redactions, got ${redactions}`)
  assert.equal(text.includes(FAKE_ARK_KEY) || text.includes(FAKE_OPENAI_KEY) || text.includes(FAKE_GITHUB_TOKEN) || text.includes(FAKE_JWT) || text.includes(FAKE_ENV_SECRET), false)
  assert.match(text, /\[已隐去疑似密钥\]/)
  assert.match(text, /正常内容 keep this sentence/)
  assert.match(buildRelayBrief(demoEvents('t', '用户内容', '最近进展')), /用户内容/)
})

test('relay memory document and instruction are self-contained and mark secrets', () => {
  const events = demoEvents('有密钥的旧游戏会话', '旧会话用户要求做游戏；key ' + FAKE_ARK_KEY, '最近进展：游戏原型可运行。')
  const parts = buildRelayPackParts(events)
  assert.ok(parts)
  assert.equal(parts.redactions, 1)
  assert.equal(parts.text.includes(FAKE_ARK_KEY), false)
  assert.match(parts.text, /\[已隐去疑似密钥\]/)
  const document = composeRelayMemoryDocument({ sourceSessionId: 'session-s1', sourceTitle: '有密钥的旧游戏会话', sourceRoot: 'C:\\root', targetTitle: '游戏 · 互动原型', targetRoot: 'C:\\root\\games', createdAt: '2026-12-18T06:00:00.000Z', reason: '主要是游戏原型', body: parts.text, redactions: parts.redactions })
  assert.match(document, /会话分类接续记忆包/)
  assert.match(document, /版权水印｜不可商用/)
  assert.match(document, /仅供个人使用 · 不可商用/)
  assert.match(document, /游戏 · 互动原型/)
  assert.match(document, /正常进展|游戏原型可运行/)
  assert.doesNotMatch(document, /PRIVATE REASONING/)
  const instruction = buildRelayInstruction({ sourceSessionId: 'session-s1', sourceTitle: '有密钥的旧游戏会话', targetRoot: 'C:\\root\\games', packPath: 'C:\\root\\games\\.dsh\\lifeboat\\packs\\relay.md', memoryDocument: document })
  assert.match(instruction, /只做接手确认/)
  assert.match(instruction, /不要调用工具/)
  assert.match(instruction, /以当前工作区和实际文件为准/)
  assert.match(instruction, /已接手《有密钥的旧游戏会话》/)
  assert.equal(relaySuccessorTitle(' old '), 'old（接续）')
})

test('plan is read-only and excludes the caller, running, blank, derived and already-relayed sources', async () => {
  const root = tempRoot()
  try {
    const fixture = makeContext(root, { pinned: ['session-s1'] })
    fs.mkdirSync(path.join(root, '.dsh', 'lifeboat'), { recursive: true })
    fs.writeFileSync(relaysPath(root), JSON.stringify({ version: 1, relays: [{ sourceSessionId: 'session-s5', newSessionId: 'session-old-new' }] }), 'utf8')
    const agent = { session: { id: 'session-s4' } }
    const result = await planRelay(fixture.ctx, { agent, signal: new AbortController().signal })
    assert.equal(result.ok, true)
    assert.deepEqual(result.candidates.map(c => c.sessionId).sort(), ['session-s1', 'session-s2', 'session-s3'])
    assert.deepEqual(result.targets.map(t => t.id).sort(), ['ws-games', 'ws-study'])
    assert.match(result.text, /旧会话归位 · 只读方案/)
    assert.match(result.text, /运行逻辑摘要/)
    assert.match(result.text, /旧游戏会话/)
    assert.match(result.text, /原会话已置顶/)
    assert.match(result.text, /lifeboat_relay/)
    assert.equal(result.text.includes(FAKE_ARK_KEY), false)
    assert.ok(result.text.includes('[已隐去疑似密钥]'))
    assert.equal(JSON.parse(fs.readFileSync(relaysPath(root), 'utf8')).relays.length, 1, 'plan must not change state')
    assert.equal(fixture.created.length, 0)
    assert.ok(fixture.disposed.length >= 3)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('apply builds packs, creates target sessions, acknowledges before archiving and preserves pins', async () => {
  const root = tempRoot()
  try {
    const fixture = makeContext(root, { activeIds: new Set(['session-s3']) })
    const original = JSON.stringify(fixture.eventsById['session-s1'])
    const result = await applyRelay(fixture.ctx, {
      action: 'apply',
      archive_sources: true,
      assignments: [
        { source_session_id: 'session-s1', target_workspace_id: 'ws-games', reason: '主要是可玩的像素游戏' },
        { source_session_id: 'session-s2', target_workspace_id: 'ws-study', reason: '论文评分和修订' },
        { source_session_id: 'session-s3', target_workspace_id: 'ws-games', reason: '游戏原型仍然有效' },
      ],
    }, { agent: { session: { id: 'session-current' } }, signal: new AbortController().signal, maxMemoryChars: 24000 })
    assert.equal(result.ok, true)
    assert.equal(fixture.created.length, 3)
    assert.equal(fixture.prompts.length, 3)
    assert.equal(result.records.length, 3)
    const bySource = Object.fromEntries(result.records.map(r => [r.sourceSessionId, r]))
    assert.equal(bySource['session-s1'].targetWorkspaceId, 'ws-games')
    assert.equal(bySource['session-s2'].targetWorkspaceId, 'ws-study')
    assert.equal(bySource['session-s3'].targetWorkspaceId, 'ws-games')
    assert.equal(bySource['session-s1'].status, 'acknowledged-archived')
    assert.equal(bySource['session-s2'].status, 'acknowledged-archived')
    assert.equal(bySource['session-s3'].status, 'acknowledged-source-kept')
    assert.match(bySource['session-s3'].archiveError, /active \(schedule\)/)
    assert.equal(bySource['session-s1'].sourceArchived, true)
    assert.equal(bySource['session-s3'].sourceArchived, false)
    assert.equal(bySource['session-s1'].redactions, 1)
    assert.equal(bySource['session-s1'].successorPinned, true)
    assert.equal(bySource['session-s2'].successorPinned, false)
    assert.deepEqual(fixture.pinCalls, [bySource['session-s1'].newSessionId])
    assert.deepEqual(fixture.archiveCalls.sort(), ['session-s1', 'session-s2', 'session-s3'].sort())
    assert.equal(fixture.pinned.has(bySource['session-s1'].newSessionId), true)
    assert.equal(fixture.pinned.has('session-s1'), false, 'archiving clears the old pin')
    assert.equal(fixture.created.find(x => x.id === bySource['session-s1'].newSessionId).request.workspaceId, 'ws-games')
    assert.equal(fixture.created.find(x => x.id === bySource['session-s2'].newSessionId).request.workspaceId, 'ws-study')
    assert.ok(fixture.renames.some(r => r.title === '旧游戏会话（接续）'))
    const prompt1 = fixture.prompts.find(p => p.sessionId === bySource['session-s1'].newSessionId).content[0].text
    assert.match(prompt1, /旧游戏会话/)
    assert.match(prompt1, /<<<MEMORY PACK>>>/)
    assert.equal(prompt1.includes(FAKE_ARK_KEY), false)
    assert.ok(fs.existsSync(bySource['session-s1'].packPath))
    assert.equal(bySource['session-s1'].packPath, path.join(fixture.games.path, '.dsh', 'lifeboat', 'packs', 'relay-session-s1.md'))
    const pack = fs.readFileSync(bySource['session-s1'].packPath, 'utf8')
    assert.match(pack, /\[已隐去疑似密钥\]/)
    assert.doesNotMatch(pack, /PRIVATE REASONING/)
    assert.equal(JSON.stringify(fixture.eventsById['session-s1']), original, 'source events must stay untouched')
    const state = readRelayState(root)
    assert.equal(state.version, 1)
    assert.equal(state.relays.length, 3)
    assert.ok(state.relays.every(r => r.batchId === result.records[0].batchId))
    const sourceHandoffs = JSON.parse(fs.readFileSync(path.join(root, '.dsh', 'lifeboat', 'handoffs.json'), 'utf8'))
    assert.equal(sourceHandoffs.handoffs.filter(h => h.mode === 'relay').length, 3)
    const gameHandoffs = JSON.parse(fs.readFileSync(path.join(fixture.games.path, '.dsh', 'lifeboat', 'handoffs.json'), 'utf8'))
    assert.equal(gameHandoffs.handoffs.length, 2)
    assert.equal(gameHandoffs.handoffs.filter(h => h.sourceArchived === true).length, 1)
    assert.equal(gameHandoffs.handoffs.filter(h => h.sourceArchived === false).length, 1)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('apply rejects the whole batch before writing when a target is not a registered descendant', async () => {
  const root = tempRoot()
  try {
    const fixture = makeContext(root)
    const result = await applyRelay(fixture.ctx, {
      action: 'apply', archive_sources: true,
      assignments: [
        { source_session_id: 'session-s1', target_workspace_id: 'ws-games' },
        { source_session_id: 'session-s2', target_workspace_id: 'ws-root' },
      ],
    }, { agent: { session: { id: 'session-current' } } })
    assert.equal(result.ok, false)
    assert.match(result.text, /整批校验没有通过/)
    assert.match(result.text, /目标不是当前工作区的已注册子工作区/)
    assert.equal(fixture.created.length, 0)
    assert.equal(fixture.archiveCalls.length, 0)
    assert.equal(fs.existsSync(relaysPath(root)), false)
    assert.equal(fs.existsSync(path.join(fixture.games.path, '.dsh')), false)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('apply is idempotent and never archives an unacknowledged successor', async () => {
  const root = tempRoot()
  try {
    const fixture = makeContext(root)
    const first = await applyRelay(fixture.ctx, { action: 'apply', assignments: [{ source_session_id: 'session-s1', target_workspace_id: 'ws-games', reason: '游戏' }] }, { agent: { session: { id: 'session-current' } } })
    assert.equal(first.ok, true)
    assert.equal(first.records.length, 1)
    assert.equal(fixture.created.length, 1)
    const again = await applyRelay(fixture.ctx, { action: 'apply', assignments: [{ source_session_id: 'session-s1', target_workspace_id: 'ws-games' }] }, { agent: { session: { id: 'session-current' } } })
    assert.equal(again.ok, true)
    assert.equal(fixture.created.length, 1, 'second run must not create another successor')
    assert.match(again.text, /跳过/)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('unacknowledged relay keeps source unarchived and records why', async () => {
  const root = tempRoot()
  try {
    const fixture = makeContext(root, { acknowledge: false })
    const result = await applyRelay(fixture.ctx, { action: 'apply', assignments: [{ source_session_id: 'session-s1', target_workspace_id: 'ws-games' }] }, { agent: { session: { id: 'session-current' } } })
    assert.equal(result.records.length, 1)
    assert.equal(result.records[0].acknowledged, false)
    assert.equal(result.records[0].status, 'created-unconfirmed')
    assert.equal(result.records[0].sourceArchived, false)
    assert.equal(fixture.archiveCalls.length, 0)
    assert.match(result.text, /旧副本保留，未归档/)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('the lifeboat quick menu exposes the one-click relay entry', () => {
  const client = fs.readFileSync(path.join(here, '..', 'client.js'), 'utf8')
  assert.match(client, /'action\.relay\.title': '旧会话归位'/)
  assert.match(client, /id: 'relay'/)
  assert.match(client, /lifeboat_relay action="plan"/)
  assert.match(client, /lifeboat_relay action="apply"/)
  assert.match(client, /不要再次询问确认/)
  const skill = fs.readFileSync(path.join(here, '..', 'SKILL.md'), 'utf8')
  assert.match(skill, /## 2\. 旧会话归位（一键）/)
  const manifest = JSON.parse(fs.readFileSync(path.join(here, '..', 'package.json'), 'utf8'))
  assert.equal(manifest.version, '0.2.1')
})
