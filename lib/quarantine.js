/**
 * Recoverable, workspace-local quarantine for build caches and generated clutter.
 *
 * Nothing here is called automatically.  The agent must first inspect the
 * workspace, then ask lifeboat_quarantine to move explicitly named paths.
 * A move is recorded in a per-batch manifest; restore puts paths back.
 */

import fs from 'node:fs'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import { measureDirectory } from './core.js'

const SEGMENTS = ['.dsh', 'lifeboat', 'quarantine']
const MANIFEST = '_lifeboat-manifest.json'
const PROTECTED = new Set(['.git', '.dsh', '.secrets', '.ssh'])

export function quarantineRoot(cwd) {
  return path.join(path.resolve(cwd), ...SEGMENTS)
}

function isInside(root, target) {
  const rel = path.relative(root, target)
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel)
}

function batchDirectory(cwd, entryId) {
  const id = String(entryId ?? '').trim()
  if (!/^[A-Za-z0-9._-]+$/.test(id)) throw new Error('entry_id 格式无效。')
  const root = quarantineRoot(cwd)
  const dir = path.join(root, id)
  if (!isInside(root, dir)) throw new Error('entry_id 指向隔离区之外。')
  return dir
}

function readManifest(dir) {
  const raw = fs.readFileSync(path.join(dir, MANIFEST), 'utf8')
  const value = JSON.parse(raw)
  if (!value || value.version !== 1 || !Array.isArray(value.entries)) throw new Error('隔离区清单格式无效。')
  return value
}

function newBatchId() {
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')
  return `${stamp}-${randomBytes(3).toString('hex')}`
}

/**
 * Validate one workspace-relative path without following symlinks.
 * @returns {{absolute: string, relative: string, stat: import('node:fs').Stats}}
 */
export function validateCandidate(cwd, input) {
  const root = path.resolve(cwd)
  if (typeof input !== 'string' || input.trim() === '') throw new Error('路径不能为空。')
  if (path.isAbsolute(input)) throw new Error(`只能传入工作区相对路径：${input}`)
  const absolute = path.resolve(root, input)
  const relative = path.relative(root, absolute)
  if (!isInside(root, absolute)) throw new Error(`路径不在当前工作区中：${input}`)
  const segments = relative.split(/[\\/]+/).map(part => part.toLowerCase())
  if (segments.some(part => PROTECTED.has(part))) throw new Error(`受保护的路径不允许隔离：${input}`)
  const stat = fs.lstatSync(absolute)
  if (stat.isSymbolicLink()) throw new Error(`拒绝隔离符号链接：${input}`)
  return { absolute, relative, stat }
}

/**
 * Move explicitly named workspace-relative paths into one quarantine batch.
 */
export function moveToQuarantine(cwd, paths, options = {}) {
  if (!Array.isArray(paths) || paths.length === 0) throw new Error('paths 需要至少一个工作区相对路径。')
  const root = quarantineRoot(cwd)
  fs.mkdirSync(root, { recursive: true })
  const batchId = newBatchId()
  const batchDir = path.join(root, batchId)
  fs.mkdirSync(batchDir, { recursive: true })
  const entries = []
  const errors = []
  const seen = new Set()
  const candidates = []

  for (const input of paths) {
    try {
      const candidate = validateCandidate(cwd, input)
      const key = candidate.relative.toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      candidates.push({ input, ...candidate })
    } catch (error) {
      errors.push({ path: String(input ?? ''), error: String(error?.message || error) })
    }
  }
  candidates.sort((a, b) => a.relative.length - b.relative.length)
  for (let i = 1; i < candidates.length; i++) {
    const previous = candidates[i - 1].relative.toLowerCase() + path.sep
    if (candidates[i].relative.toLowerCase().startsWith(previous)) {
      errors.push({ path: candidates[i].input, error: '与另一个已选路径重叠，请只选择父目录。' })
      candidates[i].blocked = true
    }
  }

  for (const candidate of candidates) {
    if (candidate.blocked) continue
    const { absolute, relative, stat } = candidate
    const destination = path.join(batchDir, relative)
    try {
      const before = stat.isDirectory()
        ? measureDirectory(absolute, { budgetMs: 250, maxEntries: 12000 }).bytes
        : stat.size
      fs.mkdirSync(path.dirname(destination), { recursive: true })
      try {
        fs.renameSync(absolute, destination)
      } catch (error) {
        if (error?.code !== 'EXDEV') throw error
        fs.cpSync(absolute, destination, { recursive: true, errorOnExist: true })
        fs.rmSync(absolute, { recursive: true, force: true })
      }
      entries.push({
        path: relative.split(path.sep).join('/'),
        kind: stat.isDirectory() ? 'dir' : 'file',
        bytes: before,
      })
    } catch (error) {
      errors.push({ path: candidate.input, error: String(error?.message || error) })
    }
  }

  if (entries.length === 0) {
    try { fs.rmSync(batchDir, { recursive: true, force: true }) } catch { /* ignore cleanup failure */ }
    const error = new Error(`没有路径被移入隔离区。${errors.map(item => `${item.path}: ${item.error}`).join('; ')}`)
    error.details = { errors }
    throw error
  }

  const manifest = {
    version: 1,
    entryId: batchId,
    createdAt: new Date().toISOString(),
    reason: typeof options.reason === 'string' ? options.reason.slice(0, 500) : '',
    entries,
    totalBytes: entries.reduce((sum, entry) => sum + entry.bytes, 0),
    errors,
  }
  fs.writeFileSync(path.join(batchDir, MANIFEST), JSON.stringify(manifest, null, 2) + '\n', 'utf8')
  return manifest
}

export function listQuarantine(cwd) {
  const root = quarantineRoot(cwd)
  let dirents = []
  try { dirents = fs.readdirSync(root, { withFileTypes: true }) } catch { return [] }
  const batches = []
  for (const dirent of dirents) {
    if (!dirent.isDirectory()) continue
    try {
      const dir = path.join(root, dirent.name)
      const manifest = readManifest(dir)
      batches.push({
        entryId: manifest.entryId ?? dirent.name,
        createdAt: manifest.createdAt,
        reason: manifest.reason || '',
        totalBytes: manifest.totalBytes ?? 0,
        count: manifest.entries.length,
        entries: manifest.entries,
      })
    } catch { /* a damaged or unrelated folder is not presented as a restorable batch */ }
  }
  return batches.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')))
}

export function restoreQuarantine(cwd, entryId) {
  const dir = batchDirectory(cwd, entryId)
  const manifest = readManifest(dir)
  const restored = []
  const errors = []
  const remaining = []
  for (const entry of manifest.entries) {
    try {
      const relative = String(entry.path || '').split('/').join(path.sep)
      const source = path.join(dir, relative)
      const destination = path.resolve(cwd, relative)
      if (!isInside(path.resolve(cwd), destination)) throw new Error('清单路径不在工作区内。')
      if (!fs.existsSync(source)) throw new Error('隔离区内的文件已不存在。')
      if (fs.existsSync(destination)) throw new Error('原位置已有同名文件或目录，未覆盖。')
      fs.mkdirSync(path.dirname(destination), { recursive: true })
      fs.renameSync(source, destination)
      restored.push(entry.path)
    } catch (error) {
      errors.push({ path: entry.path, error: String(error?.message || error) })
      remaining.push(entry)
    }
  }
  if (remaining.length === 0) {
    fs.rmSync(dir, { recursive: true, force: true })
  } else {
    manifest.entries = remaining
    manifest.updatedAt = new Date().toISOString()
    fs.writeFileSync(path.join(dir, MANIFEST), JSON.stringify(manifest, null, 2) + '\n', 'utf8')
  }
  return { entryId: String(entryId), restored, errors, complete: remaining.length === 0 }
}

export function purgeQuarantine(cwd, entryId, confirmation) {
  if (confirmation !== 'DELETE') throw new Error('purge 需要同时传入 confirm: "DELETE"；该操作不可恢复。')
  const dir = batchDirectory(cwd, entryId)
  if (!fs.existsSync(dir)) throw new Error(`找不到隔离批次：${entryId}`)
  fs.rmSync(dir, { recursive: true, force: true })
  return { entryId: String(entryId), purged: true }
}
