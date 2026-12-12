import { lstat, mkdir, mkdtemp, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { fileWithin, hash, readResult, readResultFile, resultTimeKey, type Result, type ResultPage } from './documents.js'
import { DocWenIssue } from './issues.js'

export const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu
export const sessionKey = /^[\w.:-]{1,180}$/u
const absent = (error: unknown) => (error as NodeJS.ErrnoException)?.code === 'ENOENT'
const PAGE_SIZE = 24
const INDEX_BATCH_SIZE = 4
type ResultKey = { time: number; id: string; unreadable?: true }
const newestFirst = (left: ResultKey, right: ResultKey) => right.time - left.time || (left.id < right.id ? 1 : left.id > right.id ? -1 : 0)

function pageKey(cursor: string): ResultKey {
  if (cursor.length > 64) throw new Error('Invalid result page cursor.')
  const [timestamp, id, extra] = cursor.split(':')
  const time = Number(timestamp)
  if (extra !== undefined || String(time) !== timestamp || !Number.isSafeInteger(time) || !uuid.test(id ?? '') ||
      (time !== Number.MIN_SAFE_INTEGER && !Number.isFinite(new Date(time).getTime())))
    throw new Error('Invalid result page cursor.')
  return { time, id }
}

// Keep only recent conversation indexes; manifests and artifact bytes are always read from disk.
const MAX_RECENT_INDEXES = 4
const MAX_INDEX_KEYS = 65_536
type ResultIndex = { identity: string; generation: string; byId: Map<string, ResultKey>; keys: ResultKey[] }

async function directoryGeneration(root: string) {
  const { dev, ino, birthtimeNs, ctimeNs, mtimeNs } = await lstat(root, { bigint: true })
  const identity = [dev, ino, birthtimeNs].join(':')
  return { identity, generation: [identity, ctimeNs, mtimeNs].join(':') }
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

export type PrivateDirectory = { path: string; identity: string }

export class ResultStore {
  private readonly recovery = new Map<string, boolean>()
  private readonly unrecorded = new Set<string>()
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
  async status(session: string) {
    try {
      const root = await this.root(session)
      const resultRevision = hash((await directoryGeneration(root)).generation + '|' + (this.sessionRevisions.get(session) ?? ''))
      let pending = this.recovery.get(resultRevision)
      if (pending === undefined) {
        pending = (await readdir(root)).some(name => name.startsWith('.cleanup-'))
        this.recovery.set(resultRevision, pending)
        if (this.recovery.size > 256) this.recovery.delete(this.recovery.keys().next().value!)
      }
      return { resultRevision, cleanupPending: pending || this.unrecorded.has(session) }
    } catch (error) {
      if (absent(error)) return { resultRevision: '', cleanupPending: this.unrecorded.has(session) }
      throw error
    }
  }
  async reserve(session: string, id: string): Promise<PrivateDirectory> {
    const folder = await this.staging(session)
    try {
      return { path: folder, identity: (await directoryGeneration(folder)).identity }
    } catch (error) {
      await this.record(session, id, { path: folder, identity: 'unknown' }, 'cleanup_pending', error)
      throw error
    }
  }
  private async checkOwner(session: string, folder: PrivateDirectory) {
    const root = await this.root(session)
    if (path.dirname(folder.path) !== root || !/^\.(staging|deleted)-[a-z0-9-]+$/iu.test(path.basename(folder.path)) ||
        await realpath(folder.path) !== folder.path || (await directoryGeneration(folder.path)).identity !== folder.identity)
      throw new Error('Private document directory changed.')
  }
  async record(session: string, id: string, folder: PrivateDirectory, state: 'awaiting_exit' | 'cleanup_pending', error?: unknown) {
    const code = (error as NodeJS.ErrnoException)?.code
    const receipt = JSON.stringify({ state, id, directory: path.basename(folder.path), identity: folder.identity,
      at: new Date().toISOString(), code: typeof code === 'string' && /^[A-Z_]+$/u.test(code) ? code : undefined })
    try {
      const root = await this.root(session)
      if (state === 'awaiting_exit') await this.checkOwner(session, folder)
      const target = state === 'awaiting_exit' ? path.join(folder.path, '.awaiting-exit.json')
        : path.join(root, '.cleanup-' + randomUUID() + '.json')
      await writeFile(target, receipt, { flag: 'wx', mode: 0o600 })
      this.recovery.clear()
    } catch {
      this.unrecorded.add(session)
      process.emitWarning(receipt, { code: 'DOCWEN_RECOVERY' })
    }
  }
  async release(session: string, id: string, folder: PrivateDirectory) {
    try {
      await this.checkOwner(session, folder)
      await rm(folder.path, { recursive: true, force: true })
      return true
    } catch (error) {
      await this.record(session, id, folder, 'cleanup_pending', error)
      return false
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
    signal.throwIfAborted()
    const { id, created } = result
    if (!uuid.test(id) || !created) throw new Error('Invalid document result identity or creation time.')
    const data = JSON.stringify(result)
    const root = await this.root(session)
    const work = path.basename(from) === 'result' ? path.dirname(from) : from
    if (path.dirname(work) !== root || !/^\.staging-[a-zA-Z0-9]{6}$/u.test(path.basename(work)) ||
        await realpath(from) !== from) throw new Error('Invalid document staging directory.')
    await directory(from, 'files', false)
    const manifest = path.join(from, 'result.json')
    await writeFile(manifest, data, { flag: 'wx', mode: 0o600, signal })
    // A successful publication must be readable by the same loader after a restart.
    const saved = await readResult(manifest, signal)
    if (saved.id !== id || saved.created !== created) throw new Error('Unexpected document result metadata.')
    if (await this.exists(session, id)) throw new DocWenIssue('result_already_saved')
    signal.throwIfAborted()
    await rename(from, path.join(root, id))
    this.changed(root, session, id)
  }
  async get(session: string, id: string, signal?: AbortSignal) {
    signal?.throwIfAborted()
    if (!uuid.test(id)) throw new Error('Invalid document result identity.')
    const folder = await directory(await this.root(session), id, false)
    const result = await readResult(await fileWithin(folder, path.join(folder, 'result.json')), signal)
    if (result.id !== id) throw new Error('The saved result has an unexpected identity.')
    return { result, files: await directory(folder, 'files', false) }
  }
  private async orderedKeys(root: string, firstPage: boolean, signal: AbortSignal): Promise<ResultKey[]> {
    const revision = this.revision
    const { identity, generation } = await directoryGeneration(root)
    const previousIndex = this.indexes.get(root)
    // A restored directory can have the same pathname and UUIDs as the old one.
    const cached = previousIndex?.identity === identity ? previousIndex : undefined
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
      if (previous) keys.push(previous)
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
          return { time: Number.MIN_SAFE_INTEGER, id, unreadable: true as const }
        }
      }))
      for (const key of found) if (key) keys.push(key)
    }
    signal.throwIfAborted()
    keys.sort(newestFirst)
    if (keys.length === ids.length && keys.length > PAGE_SIZE && ids.length <= MAX_INDEX_KEYS &&
        (await directoryGeneration(root)).generation === generation && this.revision === revision) {
      this.indexes.delete(root)
      // Retry broken manifests on the next refresh. An undated but readable preview is a stable key.
      const byId = new Map(keys.filter(key => !key.unreadable).map(key => [key.id, key]))
      this.indexes.set(root, { identity, generation, keys, byId })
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
        results.push((await this.get(session, id, signal)).result)
      } catch {
        signal.throwIfAborted()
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
    signal.throwIfAborted()
    const last = candidates[scanned - 1]
    return { results, next: last && scanned < candidates.length ? `${last.time}:${last.id}` : undefined }
  }
  async read(session: string, id: string, artifact: string, signal: AbortSignal, inputLimit?: number) {
    const { result, files } = await this.get(session, id, signal)
    const file = result.files.find((f) => f.id === artifact)
    if (!file) throw new Error('The selected artifact does not belong to this result.')
    return { file, bytes: await readResultFile(files, file, signal, inputLimit) }
  }
  async remove(session: string, id: string) {
    if (!uuid.test(id)) throw new Error('Invalid document result identity.')
    const root = await this.root(session)
    const source = path.join(root, id)
    const trash = path.join(root, '.deleted-' + randomUUID())
    const { identity } = await directoryGeneration(source)
    await rename(source, trash)
    this.changed(root, session, id)
    return this.release(session, id, { path: trash, identity })
  }
}
