import { lstat, mkdir, mkdtemp, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { fileWithin, hash, readResult, readResultFile, resultTimeKey, type Result, type ResultPage } from './documents.js'

export const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu
export const sessionKey = /^[\w.:-]{1,180}$/u
const absent = (error: unknown) => (error as NodeJS.ErrnoException)?.code === 'ENOENT'
const PAGE_SIZE = 24
const INDEX_BATCH_SIZE = 4
type ResultKey = { time: number; id: string }
const newestFirst = (left: ResultKey, right: ResultKey) => right.time - left.time || (left.id < right.id ? 1 : left.id > right.id ? -1 : 0)

function pageKey(cursor: string): ResultKey {
  if (cursor.length > 64) throw new Error('Invalid result page cursor.')
  const [timestamp, id, extra] = cursor.split(':')
  const time = Number(timestamp)
  if (extra !== undefined || !/^-?\d+$/u.test(timestamp) || !Number.isSafeInteger(time) || !uuid.test(id ?? ''))
    throw new Error('Invalid result page cursor.')
  return { time, id }
}

// Keep only recent conversation indexes; manifests and artifact bytes are always read from disk.
const MAX_RECENT_INDEXES = 4
const MAX_INDEX_KEYS = 65_536
type ResultIndex = { generation: string; byId: Map<string, ResultKey>; keys: ResultKey[] }

async function directoryGeneration(root: string): Promise<string> {
  const { dev, ino, ctimeNs, mtimeNs } = await lstat(root, { bigint: true })
  return `${dev}:${ino}:${ctimeNs}:${mtimeNs}`
}

function pageStart(keys: ResultKey[], boundary: ResultKey): number {
  let left = 0, right = keys.length
  while (left < right) {
    const middle = left + Math.floor((right - left) / 2)
    if (newestFirst(keys[middle], boundary) <= 0) left = middle + 1
    else right = middle
  }
  return left
}

async function directory(parent: string, name: string, create: boolean): Promise<string> {
  const target = path.join(parent, name)
  if (create) await mkdir(target, { recursive: true, mode: 0o700 })
  if (!(await lstat(target)).isDirectory() || (await realpath(target)) !== target)
    throw new Error('The document storage directory was redirected.')
  return target
}

export class ResultStore {
  private readonly indexes = new Map<string, ResultIndex>()
  private revision = 0
  private readonly sessionRevisions = new Map<string, string>()

  constructor(readonly home: string) {}

  private changed(root: string, session: string, id: string) {
    this.revision++
    const cached = this.indexes.get(root)
    if (cached) {
      cached.generation = ''
      cached.byId.delete(id)
    }
    this.sessionRevisions.delete(session)
    this.sessionRevisions.set(session, randomUUID())
    const oldest = this.sessionRevisions.keys().next().value
    if (this.sessionRevisions.size > 256 && oldest !== undefined) this.sessionRevisions.delete(oldest)
  }
  forgetRevision(session: string) { this.sessionRevisions.delete(session) }
  async root(session: string, create = false): Promise<string> {
    if (!sessionKey.test(session)) throw new Error('Invalid session identity.')
    if (create) await mkdir(this.home, { recursive: true, mode: 0o700 })
    return directory(await directory(await realpath(this.home), 'docwen-dsh', create), hash(session), create)
  }
  async resultRevision(session: string): Promise<string> {
    try {
      return hash((await directoryGeneration(await this.root(session))) + '|' + (this.sessionRevisions.get(session) ?? ''))
    } catch (error) {
      if (absent(error)) return ''
      throw error
    }
  }
  async staging(session: string) {
    return mkdtemp(path.join(await this.root(session, true), '.staging-'))
  }
  async exists(session: string, id: string) {
    if (!uuid.test(id)) throw new Error('Invalid document result identity.')
    try {
      await lstat(path.join(await this.root(session), id))
      return true
    } catch (error) {
      if (absent(error)) return false
      throw error
    }
  }
  async publish(session: string, from: string, result: Result, signal: AbortSignal) {
    const root = await this.root(session)
    await writeFile(path.join(from, 'result.json'), JSON.stringify(result), { flag: 'wx', mode: 0o600 })
    signal.throwIfAborted()
    await rename(from, path.join(root, result.id))
    this.changed(root, session, result.id)
  }
  async get(session: string, id: string) {
    if (!uuid.test(id)) throw new Error('Invalid document result identity.')
    const folder = await directory(await this.root(session), id, false)
    const result = await readResult(await fileWithin(folder, path.join(folder, 'result.json')))
    if (result.id !== id) throw new Error('The saved result has an unexpected identity.')
    return { result, files: await directory(folder, 'files', false) }
  }
  private async orderedKeys(root: string, firstPage: boolean, signal: AbortSignal): Promise<ResultKey[]> {
    const revision = this.revision
    const generation = await directoryGeneration(root)
    const cached = this.indexes.get(root)
    // A first-page refresh also checks membership, even on low-resolution filesystems.
    if (cached?.generation === generation && !firstPage) return cached.keys
    const ids = (await readdir(root)).filter(name => uuid.test(name))
    if (cached?.generation === generation && ids.length === cached.byId.size &&
        ids.every(id => cached.byId.has(id))) return cached.keys

    // Rebuild from immutable manifests. Keep only keys, never cached artifact access or file data.
    const keys: ResultKey[] = []
    const pending: string[] = []
    for (const id of ids) {
      const previous = cached?.byId.get(id)
      if (previous && previous.time !== Number.MIN_SAFE_INTEGER) keys.push(previous)
      else pending.push(id)
    }
    for (let offset = 0; offset < pending.length; offset += INDEX_BATCH_SIZE) {
      signal.throwIfAborted()
      const batch = pending.slice(offset, offset + INDEX_BATCH_SIZE)
      const found = await Promise.all(batch.map(async id => {
        const folder = path.join(root, id)
        try {
          if (!(await lstat(folder)).isDirectory() || await realpath(folder) !== folder) return
        } catch (error) {
          if (absent(error)) return
          throw error
        }
        try {
          const file = await fileWithin(folder, path.join(folder, 'result.json'))
          return { time: await resultTimeKey(file, id, signal), id }
        } catch {
          signal.throwIfAborted()
          // Keep damaged groups discoverable alongside undated ones.
          return { time: Number.MIN_SAFE_INTEGER, id }
        }
      }))
      for (const key of found) if (key) keys.push(key)
    }
    signal.throwIfAborted()
    keys.sort(newestFirst)
    if (keys.length === ids.length && keys.length > PAGE_SIZE && ids.length <= MAX_INDEX_KEYS &&
        await directoryGeneration(root) === generation && this.revision === revision) {
      this.indexes.delete(root)
      this.indexes.set(root, { generation, keys, byId: new Map(keys.map(key => [key.id, key])) })
      if (this.indexes.size > MAX_RECENT_INDEXES) this.indexes.delete(this.indexes.keys().next().value!)
    }
    return keys
  }

  async list(session: string, signal: AbortSignal, before?: string): Promise<ResultPage> {
    const boundary = before === undefined ? undefined : pageKey(before)
    signal.throwIfAborted()
    let root: string, candidates: ResultKey[]
    try {
      root = await this.root(session)
      candidates = await this.orderedKeys(root, !boundary, signal)
    } catch (error) {
      if (absent(error)) return { results: [] }
      throw error
    }
    signal.throwIfAborted()
    const results: Result[] = []
    let scanned = boundary ? pageStart(candidates, boundary) : 0
    while (results.length < PAGE_SIZE && scanned < candidates.length) {
      signal.throwIfAborted()
      const { id } = candidates[scanned++]
      try {
        results.push((await this.get(session, id)).result)
      } catch {
        // A missing or corrupt manifest must not hide healthy groups. A concurrent deletion can disappear.
        if (!(await lstat(path.join(root, id)).catch(() => undefined))) continue
        results.push({
          id,
          label: 'Unavailable result',
          created: '',
          primary: '',
          files: [],
          warnings: ['This saved result is incomplete.'],
        })
      }
    }
    const last = candidates[scanned - 1]
    return { results, next: last && scanned < candidates.length ? `${last.time}:${last.id}` : undefined }
  }
  async read(session: string, id: string, artifact: string, signal: AbortSignal, inputLimit?: number) {
    const { result, files } = await this.get(session, id)
    const file = result.files.find((f) => f.id === artifact)
    if (!file) throw new Error('The selected artifact does not belong to this result.')
    return { file, bytes: await readResultFile(files, file, signal, inputLimit) }
  }
  async remove(session: string, id: string) {
    if (!uuid.test(id)) throw new Error('Invalid document result identity.')
    const root = await this.root(session)
    const source = path.join(root, id)
    const trash = path.join(root, '.deleted-' + randomUUID())
    await rename(source, trash)
    this.changed(root, session, id)
    await rm(trash, { recursive: true, force: true })
  }
}
