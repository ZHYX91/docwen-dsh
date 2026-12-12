import { randomUUID } from 'node:crypto'
import { mkdir, rm } from 'node:fs/promises'
import path from 'node:path'
import {
  collectBundle,
  fileWithin,
  hash,
  IMAGE_MEDIA,
  IMAGE_TYPES,
  imageTargets,
  markdownImages,
  isPortablePath,
  isolateReplyMarkdown,
  MAX_DOCUMENT,
  MAX_RESULT,
  portablePath,
  readLimited,
  readResultFile,
  snapshot,
  type Result,
} from './documents.js'
import {
  attachmentName,
  completedReply,
  readWorkspaceFile,
  workspaceIdentity,
  relativeImagePath,
  replyImages,
  selectAttachment,
  visibleAttachments,
  type AdmittedAttachment,
  type ImageStore,
  type WorkspaceFiles,
} from './history.js'
import {
  assignInputs,
  available,
  layoutPlan,
  mediaFor,
  MIXED,
  PDF,
  bindImagePaths,
  withLayoutMerge,
  type Json,
  type Source,
} from './inputs.js'
import {
  discoverMachine,
  DOCX,
  EXPORT,
  IMPORT,
  MARKDOWN,
  runMachine,
  text,
  UnconfirmedExit,
  type Input,
  type MachineCatalog,
  type ManagedProcess,
} from './machine.js'
import { fileMedia } from './media.js'
import { DocWenIssue, documentIssue, permissionDenied, type IssueCode } from './issues.js'
import { isRelativeWorkspacePath, parseTaskRequest, type TaskRequest } from './task-request.js'
import { MAX_FILES_PER_TASK, MAX_PREVIEW } from './limits.js'
import { markdownDownloadNotice } from './result-links.js'
import { ResultStore, sessionKey, uuid } from './result-store.js'
import type { StagedUpload } from './uploads.js'

export interface TaskPorts {
  sessionQuery: { readSession(sessionId: string): Promise<{ events: Json[] } | undefined> }
  workspaceFiles: WorkspaceFiles
  attachments: ImageStore & { readFileStream(ref: Json, signal?: AbortSignal): AsyncIterable<Uint8Array> }
  subprocess: {
    resolveExecutable(command: string, env: undefined, signal: AbortSignal): Promise<string>
    spawn(spec: {
      argv: string[]
      cwd: string
      stdio: { stdin: 'pipe'; stdout: 'pipe'; stderr: 'pipe' }
      graceMs: number
    }): ManagedProcess
  }
}
type Scope = NonNullable<Awaited<ReturnType<WorkspaceFiles['scopeOf']>>>
export type OpenInput = { intent: unknown; uploads?: Map<string, StagedUpload> }
interface Operation {
  id: string
  progress: number
  control: AbortController
  done: Promise<Result>
}
export class Busy extends DocWenIssue {
  constructor(message?: string) { super('task_busy', message) }
}

function executableIssue(error: unknown, fallback: IssueCode) {
  return new DocWenIssue(permissionDenied(error) ? 'docwen_permission_denied' : fallback)
}

const TASK_DEADLINE_MS = 5 * 60_000
const MAX_CANCELLED_TASKS = 256

export class DocumentTasks {
  private running = new Map<string, Operation>()
  private cancelledTasks = new Map<string, number>()
  private awaitingExit = new Set<{ session: string; id: string; error: UnconfirmedExit; work?: string }>()
  private closing = new AbortController()
  private catalogs = new Map<string, { at: number; value: MachineCatalog }>()
  private probes = new Map<Promise<MachineCatalog>, { session: string; control: AbortController }>()
  constructor(
    readonly ports: TaskPorts,
    readonly store: ResultStore,
    readonly executable: string,
  ) {}

  async scope(id: string, signal: AbortSignal): Promise<Scope> {
    signal.throwIfAborted()
    if (!sessionKey.test(id)) throw new Error('Invalid session identity.')
    const scope = await this.ports.workspaceFiles.scopeOf(id, signal)
    if (!scope || scope.sessionId !== id) throw new DocWenIssue('session_unavailable')
    return scope
  }
  private async events(id: string) {
    const session = await this.ports.sessionQuery.readSession(id)
    if (!session) throw new DocWenIssue('session_unavailable')
    return session.events
  }
  private async launcher(cwd: string, signal: AbortSignal) {
    let bin: string
    try {
      bin = await this.ports.subprocess.resolveExecutable(this.executable, undefined, signal)
    } catch (error) {
      signal.throwIfAborted()
      throw executableIssue(error, 'docwen_not_found')
    }
    signal.throwIfAborted()
    return () => {
      signal.throwIfAborted()
      return this.ports.subprocess.spawn({
        argv: [bin, 'serve', '--stdio'],
        cwd,
        graceMs: 3000,
        stdio: { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' },
      })
    }
  }
  async catalog(id: string, caller: AbortSignal) {
    const control = new AbortController()
    const until = performance.now() + 60_000
    const deadline = AbortSignal.timeout(60_000)
    const signal = AbortSignal.any([caller, control.signal, this.closing.signal, deadline])
    signal.throwIfAborted()
    if (this.probes.size >= 4) throw new Busy('DocWen is checking other installations. Try again shortly.')
    const probe = this.probeCatalog(id, signal, until)
    this.probes.set(probe, { session: id, control })
    try {
      return await probe
    } catch (error) {
      if (!(error instanceof UnconfirmedExit) && deadline.aborted && signal.reason === deadline.reason)
        throw new DocWenIssue('docwen_connection_timeout')
      throw error
    } finally {
      this.probes.delete(probe)
    }
  }

  private async probeCatalog(id: string, signal: AbortSignal, until: number) {
    await this.scope(id, signal)
    if (this.awaitingExit.size) await this.confirmExits()
    signal.throwIfAborted()
    const pending = this.pendingFor(id)
    if (pending) throw pending.error
    // This probe already owns one slot, including while its session scope is being checked.
    if (this.probes.size + this.awaitingExit.size > 4)
      throw new Busy('DocWen is checking other installations. Try again shortly.')
    try {
      const value = await discoverMachine(await this.launcher(await this.store.root(id, true), signal), signal, until)
      this.remember(id, value)
      return withLayoutMerge(value)
    } catch (error) {
      // A catalog probe has no private task staging to remove.
      if (error instanceof UnconfirmedExit) {
        this.awaitingExit.add({ session: id, id: randomUUID(), error })
        throw error
      }
      signal.throwIfAborted()
      if (error instanceof DocWenIssue) throw error
      throw new DocWenIssue('docwen_unavailable')
    }
  }
  private remember(id: string, value: MachineCatalog) {
    this.catalogs.delete(id)
    this.catalogs.set(id, { at: Date.now(), value })
    if (this.catalogs.size > 16) this.catalogs.delete(this.catalogs.keys().next().value!)
  }
  async list(id: string, signal: AbortSignal, before?: string) {
    await this.scope(id, signal)
    return this.store.list(id, signal, before)
  }
  private async replyMarkdown(id: string, messageId: string, signal: AbortSignal) {
    await this.scope(id, signal)
    const events = await this.events(id)
    signal.throwIfAborted()
    return completedReply(events, messageId).markdown
  }
  async replyInfo(id: string, messageId: string, signal: AbortSignal) {
    const markdown = await this.replyMarkdown(id, messageId, signal)
    const label = markdown.trimStart().slice(0, 75).split(/\r?\n/, 1)[0] || messageId
    return { label, previewAvailable: Buffer.byteLength(markdown) <= MAX_PREVIEW }
  }
  async preview(id: string, messageId: string, signal: AbortSignal) {
    const markdown = await this.replyMarkdown(id, messageId, signal)
    if (Buffer.byteLength(markdown) > MAX_PREVIEW) throw new DocWenIssue('reply_preview_too_large')
    return { markdown, imageCount: imageTargets(markdown).length }
  }
  async attachments(id: string, signal: AbortSignal) {
    await this.scope(id, signal)
    return visibleAttachments(await this.events(id)).map((item) => {
      const name = attachmentName(item.attachment)
      const bytes = item.attachment.bytes
      const media = typeof item.attachment.mediaType === 'string' ? item.attachment.mediaType : 'application/octet-stream'
      return {
        id: item.attachment.attachmentId,
        name,
        bytes: typeof bytes === 'number' && Number.isSafeInteger(bytes) && bytes >= 0 ? bytes : undefined,
        mediaType: item.type === 'image' ? media : fileMedia(name, 'application/octet-stream'),
      }
    })
  }
  private pendingFor(session: string) {
    return [...this.awaitingExit].find(pending => pending.session === session)
  }
  private async confirmExits(session?: string) {
    await Promise.all([...this.awaitingExit].map(async pending => {
      if (session !== undefined && pending.session !== session) return
      if (await pending.error.confirm() && this.awaitingExit.delete(pending) && pending.work)
        await rm(pending.work, { recursive: true, force: true }).catch(() => undefined)
    }))
  }
  async active(id: string) {
    await this.confirmExits(id)
    const pending = this.pendingFor(id)
    if (pending) return { id: pending.id, phase: 'awaiting_exit' as const }
    const task = this.running.get(id)
    return task ? { id: task.id, progress: task.progress } : null
  }
  cancel(id: string, taskId: string, allowPendingUpload = false) {
    if (!sessionKey.test(id) || !uuid.test(taskId)) return false
    const task = this.running.get(id)
    const running = task?.id.toLowerCase() === taskId.toLowerCase()
    if (!running && !allowPendingUpload) return false
    if (running) task.control.abort(new DocWenIssue('request_cancelled'))
    const now = Date.now()
    for (const [key, expires] of this.cancelledTasks) {
      if (expires <= now) this.cancelledTasks.delete(key)
    }
    const key = id + ':' + taskId.toLowerCase()
    if (!this.cancelledTasks.has(key) && this.cancelledTasks.size >= MAX_CANCELLED_TASKS) return running
    // The cancel request may reach the host before the run request starts.
    this.cancelledTasks.set(key, now + TASK_DEADLINE_MS)
    return true
  }
  closeSession(id: string) {
    this.store.forgetRevision(id)
    this.catalogs.delete(id)
    const reason = new Error('The conversation was closed.')
    this.running.get(id)?.control.abort(reason)
    for (const probe of this.probes.values()) {
      if (probe.session === id) probe.control.abort(reason)
    }
  }
  async dispose() {
    this.closing.abort(new Error('The DocWen plugin was stopped.'))
    this.cancelledTasks.clear()
    await Promise.allSettled([...this.running.values()].map((t) => t.done))
    await Promise.allSettled(this.probes.keys())
    await this.confirmExits()
  }
  async delivery(id: string, resultId: string, signal: AbortSignal) {
    await this.scope(id, signal)
    const { result, files } = await this.store.get(id, resultId)
    const byId = new Map(result.files.map((file) => [file.id, file]))
    const primary = byId.get(result.primary)
    if (!primary) return []
    const entries = result.entries
      .filter(entry => entry.preferred || entry.role !== 'supplementary' || byId.get(entry.artifact_id)?.media === primary.media)
      .map(entry => byId.get(entry.artifact_id))
    // Core uses supplementary for both table peers and optional audit files.
    // Same-format peers are outputs, while the panel retains the complete bundle.
    const selected = !result.relations.length && entries.length ? entries : [primary]
    const notice = markdownDownloadNotice(result)
    const delivered = []
    for (const file of selected) {
      if (!file) throw new Error('A saved result entry is missing.')
      await readResultFile(files, file, signal)
      delivered.push({
        path: await fileWithin(files, path.join(files, portablePath(file.path))),
        description: notice ? result.label + '. ' + notice : result.label,
      })
    }
    signal.throwIfAborted()
    return delivered
  }
  run(id: string, intent: unknown, signal: AbortSignal, admitted?: readonly AdmittedAttachment[]) {
    return this.submit(id, randomUUID(), signal, async () => ({ intent }), admitted)
  }
  async submit(
    id: string,
    taskId: string,
    caller: AbortSignal,
    open: (signal: AbortSignal, stageUploads: () => Promise<string>) => Promise<OpenInput>,
    admitted: readonly AdmittedAttachment[] = [],
  ): Promise<Result> {
    if (!sessionKey.test(id) || !uuid.test(taskId)) throw new Error('Invalid document task identity.')
    if (this.awaitingExit.size) await this.confirmExits()
    caller.throwIfAborted()
    this.closing.signal.throwIfAborted()
    if ((this.cancelledTasks.get(id + ':' + taskId.toLowerCase()) ?? 0) > Date.now()) throw new DocWenIssue('request_cancelled')
    const pending = this.pendingFor(id)
    if (pending) throw pending.error
    if (this.running.has(id)) throw new Busy('This conversation already has a running document task.')
    if (this.running.size + this.awaitingExit.size >= 4)
      throw new Busy('DocWen is busy. Try again after another task finishes.')
    const control = new AbortController()
    const until = performance.now() + TASK_DEADLINE_MS
    const deadline = AbortSignal.timeout(TASK_DEADLINE_MS)
    const signal = AbortSignal.any([
      caller,
      this.closing.signal,
      control.signal,
      deadline,
    ])
    const done = this.scope(id, signal).then(async (scope) => {
      if (await this.store.exists(id, taskId))
        throw new DocWenIssue('result_already_saved')
      let uploadRoot: Promise<string> | undefined
      try {
        const { intent, uploads } = await open(signal, () => uploadRoot ??= this.store.staging(id))
        signal.throwIfAborted()
        const request = parseTaskRequest(intent, uploads !== undefined)
        if (uploads) {
          const fields = request.action === 'process'
            ? request.sources.flatMap(source => source.kind === 'upload' ? [source.field] : [])
            : []
          if (!fields.length || fields.length !== uploads.size || new Set(fields).size !== fields.length ||
            fields.some(field => !uploads.has(field))) {
            throw new DocWenIssue('invalid_request', 'Each uploaded file must match one file selection.')
          }
        }
        return await this.execute(id, taskId, scope, request, uploads ?? new Map(), admitted, signal, until, (n) => {
          const task = this.running.get(id)
          if (task) task.progress = Math.max(task.progress, Math.min(99, n))
        })
      } finally {
        const directory = await uploadRoot?.catch(() => undefined)
        if (directory) await rm(directory, { recursive: true, force: true }).catch(() => undefined)
      }
    })
    this.running.set(id, { id: taskId, progress: 0, control, done })
    try {
      return await done
    } catch (error) {
      if (!(error instanceof UnconfirmedExit) && deadline.aborted && signal.reason === deadline.reason)
        throw new DocWenIssue('task_timeout')
      throw error
    } finally {
      this.running.delete(id)
    }
  }

  private async loadSource(
    scope: Scope,
    desc: Json,
    uploads: Map<string, StagedUpload>,
    admitted: readonly AdmittedAttachment[],
    signal: AbortSignal,
    limit = MAX_DOCUMENT,
  ): Promise<Source> {
    signal.throwIfAborted()
    const logicalPath = desc.logicalPath === undefined ? undefined : text(desc.logicalPath)
    if (logicalPath !== undefined && !isPortablePath(logicalPath))
      throw new DocWenIssue('invalid_request', 'Choose a portable logical path for the input.')
    let name: string, bytes: Uint8Array, media: string
    let workspace: string | undefined
    let stagingName: string | undefined
    if (desc.kind === 'workspace') {
      const locator = text(desc.path)
      name = path.posix.basename(locator.replaceAll('\\', '/'))
      media = mediaFor(name)
      const snapshot = await readWorkspaceFile(this.ports.workspaceFiles, scope, locator, limit, signal)
      bytes = snapshot.bytes
      workspace = snapshot.identity
    } else if (desc.kind === 'upload') {
      const file = uploads.get(text(desc.field))
      if (!file) throw new DocWenIssue('file_not_found')
      if (file.size > limit) throw new DocWenIssue('input_too_large')
      name = text(desc.name)
      media = mediaFor(name)
      bytes = await readLimited(file.path, limit, signal)
      if (bytes.byteLength !== file.size) throw new Error('The selected upload changed size.')
    } else if (desc.kind === 'result') {
      const result = await this.store.read(
        scope.sessionId,
        text(desc.resultId),
        text(desc.artifactId),
        signal,
        limit,
      )
      name = result.file.path
      media = result.file.media
      bytes = result.bytes
    } else if (desc.kind === 'attachment') {
      const selected = selectAttachment(
        admitted, text(desc.attachmentId), desc.attachmentName === undefined ? undefined : text(desc.attachmentName),
      )
      const ref = selected.attachment
      name = selected.name
      media = selected.type === 'image' ? text(ref.mediaType) : mediaFor(name)
      if (
        typeof ref.bytes !== 'number' ||
        !Number.isSafeInteger(ref.bytes) ||
        ref.bytes < 0 ||
        ref.bytes > limit
      )
        throw new DocWenIssue('input_too_large')
      if (selected.type === 'image') {
        bytes = (await this.ports.attachments.readImage(ref, signal)).data
        if (logicalPath === undefined && fileMedia(name) !== media) {
          const extension = Object.keys(IMAGE_TYPES).find(ext => IMAGE_TYPES[ext] === media)
          if (extension) {
            const stem = name.slice(0, name.length - path.posix.extname(name).length)
            stagingName = stem.slice(0, 1024 - extension.length) + extension
          }
        }
      } else {
        const chunks: Uint8Array[] = []
        let n = 0
        for await (const chunk of this.ports.attachments.readFileStream(ref, signal)) {
          signal.throwIfAborted()
          n += chunk.length
          if (n > ref.bytes) throw new Error('The session attachment changed size.')
          chunks.push(chunk)
        }
        bytes = Buffer.concat(chunks)
      }
      if (bytes.length !== ref.bytes) throw new Error('The session attachment is incomplete.')
    } else throw new Error('Unknown input source.')
    if (bytes.length > limit) throw new DocWenIssue('input_too_large')
    return {
      name,
      logicalPath,
      stagingName,
      workspaceIdentity: workspace,
      bytes,
      media,
      role: typeof desc.role === 'string' ? desc.role : undefined,
    }
  }

  async previewSource(id: string, desc: Json, signal: AbortSignal) {
    if (!['workspace', 'attachment'].includes(String(desc.kind))) throw new Error('Invalid preview source.')
    const scope = await this.scope(id, signal)
    const items = desc.kind === 'attachment' ? visibleAttachments(await this.events(id)) : []
    try {
      return await this.loadSource(scope, desc, new Map(), items, signal, MAX_PREVIEW)
    } catch (error) {
      if (error instanceof DocWenIssue && error.code === 'input_too_large') throw new DocWenIssue('preview_too_large')
      throw error
    }
  }

  private async replySources(id: string, scope: Scope, ids: unknown, signal: AbortSignal) {
    if (
      !Array.isArray(ids) ||
      ids.length < 1 ||
      ids.length > MAX_FILES_PER_TASK ||
      ids.some((m) => typeof m !== 'string' || !sessionKey.test(m)) ||
      new Set(ids).size !== ids.length
    )
      throw new Error('Choose one or more distinct completed replies.')
    const events = await this.events(id)
    const replies = ids.map(messageId => completedReply(events, messageId))
    const separator = '\n\n---\n\n'
    const separatorBytes = (replies.length - 1) * Buffer.byteLength(separator)
    const replyBytes = replies.reduce((sum, reply) => sum + Buffer.byteLength(reply.markdown), separatorBytes)
    if (replyBytes > MAX_DOCUMENT) throw new DocWenIssue('input_too_large')
    const parts: string[] = [],
      images: Source[] = [],
      bindings: Json[] = []
    let imageBytes = 0
    let boundBytes = separatorBytes
    for (const { markdown, refs } of replies) {
      const resolved = await replyImages(
        markdown,
        refs,
        this.ports.attachments,
        this.ports.workspaceFiles,
        scope,
        { images: MAX_FILES_PER_TASK - 1 - images.length, bytes: MAX_RESULT - replyBytes - imageBytes },
        signal,
      )
      const replacements = new Map<string, string>()
      for (const image of resolved) {
        const ext = Object.keys(IMAGE_TYPES).find((k) => IMAGE_TYPES[k] === image.media)
        if (!ext) throw new DocWenIssue('linked_image_unavailable')
        imageBytes += image.bytes.byteLength
        const name = `images/image-${images.length + 1}${ext}`
        for (const token of image.tokens) replacements.set(token, name)
        images.push({ name, bytes: image.bytes, media: image.media, role: 'linked_resource' })
      }
      const bound = bindImagePaths(markdown, replacements)
      boundBytes += Buffer.byteLength(bound.markdown)
      if (boundBytes > MAX_DOCUMENT || boundBytes + imageBytes > MAX_RESULT) throw new DocWenIssue('input_too_large')
      parts.push(bound.markdown)
      bindings.push(...bound.images)
    }
    const combined = isolateReplyMarkdown(parts).join(separator)
    const combinedBytes = Buffer.byteLength(combined)
    if (combinedBytes > MAX_DOCUMENT || combinedBytes + imageBytes > MAX_RESULT) throw new DocWenIssue('input_too_large')
    const bytes = Buffer.from(combined)
    return {
      sources: [{ name: 'Conversation.md', bytes, media: MARKDOWN, role: 'source' }, ...images],
      bindings: bindings.length ? { authored_sha256: hash(bytes), images: bindings } : undefined,
    }
  }

  /** Resolve Markdown images from selected resources, the source workspace directory,
   * or the same verified bundle. Uploads and attachments only use selected images. */
  private async markdownSources(scope: Scope, descriptors: Json[], sources: Source[], signal: AbortSignal) {
    const index = sources.findIndex((s) => s.media === MARKDOWN && (!s.role || s.role === 'source'))
    if (index < 0) return
    const source = sources[index]
    const markdown = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(source.bytes)
    const references = markdownImages(markdown)
    if (!references.length) return
    const targets = imageTargets(markdown, references)
    const desc = descriptors[index]
    const images = sources.filter(s => s !== source && IMAGE_MEDIA.has(s.media))
    const unplacedWorkspace = images.filter(s => s.logicalPath === undefined && s.workspaceIdentity !== undefined)
    const unplacedOther = images.filter(s => s.logicalPath === undefined && s.workspaceIdentity === undefined)
    const basenameOnly = unplacedOther.filter(s => {
      const kind = descriptors[sources.indexOf(s)].kind
      return kind === 'upload' || kind === 'attachment'
    })
    const paths = new Map<string, string>()
    const resources = new Map<string, Source>()
    const assignedPaths = new Map<Source, string>()
    let size = sources.reduce((n, s) => n + s.bytes.length, 0)
    for (const { token, url } of targets) {
      if (paths.has(token)) continue
      const relative = relativeImagePath(url)
      const logical = path.posix.join(path.posix.dirname(source.logicalPath ?? source.name), relative)
      const workspaceTarget = desc.kind === 'workspace'
        ? path.posix.join(path.posix.dirname(text(desc.path).replaceAll('\\', '/')), relative)
        : undefined
      if (!isRelativeWorkspacePath(workspaceTarget ?? logical)) throw new DocWenIssue('linked_image_unavailable')
      let image = resources.get(logical)
      if (!image) {
        const selected = images.filter(s => s.logicalPath === logical)
        if (!selected.length && unplacedWorkspace.length) {
          const identity = workspaceIdentity(scope, workspaceTarget ?? logical)
          selected.push(...unplacedWorkspace.filter(s => s.workspaceIdentity === identity))
        }
        if (!selected.length && workspaceTarget === undefined) {
          selected.push(...unplacedOther.filter(s => s.name === logical))
        }
        if (!selected.length && (desc.kind === 'upload' || desc.kind === 'attachment')) {
          const basename = path.posix.basename(relative)
          selected.push(...basenameOnly.filter(s => s.name === basename))
        }
        if (selected.length > 1) throw new DocWenIssue('markdown_image_ambiguous')
        image = selected[0]
        if (!image) {
          let automatic: Json | undefined
          if (workspaceTarget !== undefined) {
            automatic = { kind: 'workspace', path: workspaceTarget }
          } else if (desc.kind === 'result') {
            const group = await this.store.get(scope.sessionId, text(desc.resultId))
            const file = group.result.files.find(f => f.path === logical && IMAGE_MEDIA.has(f.media))
            if (file) automatic = { kind: 'result', resultId: desc.resultId, artifactId: file.id }
          }
          if (!automatic) throw new DocWenIssue('markdown_image_missing')
          if (sources.length >= MAX_FILES_PER_TASK) throw new DocWenIssue('too_many_input_files')
          try {
            image = await this.loadSource(scope, automatic, new Map(), [], signal, Math.min(MAX_DOCUMENT, MAX_RESULT - size))
          } catch (error) {
            signal.throwIfAborted()
            const issue = documentIssue(error)
            if (issue.code === 'file_not_found') throw new DocWenIssue('markdown_image_missing')
            if (issue.code === 'file_access_denied') throw new DocWenIssue('linked_image_unavailable')
            throw error
          }
          if (!IMAGE_MEDIA.has(image.media)) throw new DocWenIssue('linked_image_unavailable')
          size += image.bytes.byteLength
          sources.push(image)
        }
        const previous = assignedPaths.get(image)
        if (previous !== undefined && previous !== logical) throw new DocWenIssue('markdown_image_ambiguous')
        assignedPaths.set(image, logical)
        image.role = 'linked_resource'
        resources.set(logical, image)
      }
      const num = sources.indexOf(image) + 1
      const ext = Object.keys(IMAGE_TYPES).find((key) => IMAGE_TYPES[key] === image.media)!
      paths.set(token, `images/asset-${num}${ext}`)
    }
    for (const image of new Set(resources.values())) {
      const ext = Object.keys(IMAGE_TYPES).find((key) => IMAGE_TYPES[key] === image.media)!
      image.logicalPath = `images/asset-${sources.indexOf(image) + 1}${ext}`
    }
    const bound = bindImagePaths(markdown, paths, references)
    if (bound.markdown !== markdown) {
      const rewrittenSize = Buffer.byteLength(bound.markdown)
      if (rewrittenSize > MAX_DOCUMENT || size - source.bytes.byteLength + rewrittenSize > MAX_RESULT)
        throw new DocWenIssue('input_too_large')
      source.bytes = Buffer.from(bound.markdown)
    }
    return bound.images.length ? { authored_sha256: hash(source.bytes), images: bound.images } : undefined
  }

  private async execute(
    id: string,
    taskId: string,
    scope: Scope,
    intent: TaskRequest,
    uploads: Map<string, StagedUpload>,
    admitted: readonly AdmittedAttachment[],
    signal: AbortSignal,
    until: number,
    progress: (n: number) => void,
  ): Promise<Result> {
    const action = intent.action
    if (action !== 'export' && action !== 'process') throw new Error('Choose an export or file operation.')
    const capId = action === 'export' ? EXPORT : text(intent.capabilityId)
    const options = { ...intent.options }
    const work = await this.store.staging(id)
    let clean = true
    try {
      // This cache avoids a second process for each batch row. Every real stage still negotiates
      // and checks its live route and options on the same connection as task/plan and task/execute.
      const cached = this.catalogs.get(id)
      const catalog =
        cached && Date.now() - cached.at < 30_000
          ? cached.value
          : await discoverMachine(await this.launcher(work, signal), signal, until)
      if (catalog !== cached?.value) this.remember(id, catalog)
      const cap =
        capId === MIXED
          ? undefined
          : catalog.capabilities.find((c) => c.capability_id === capId && available(c))
      if (!cap && capId !== MIXED) throw new DocWenIssue('unsupported_operation')
      let sources: Source[], label: string
      if (Object.hasOwn(options, 'markdown_resource_bindings'))
        throw new DocWenIssue('invalid_request', 'Choose the images linked in the Markdown document.')
      if (action === 'export') {
        const exportData = await this.replySources(id, scope, intent.messageIds, signal)
        sources = exportData.sources
        if (exportData.bindings) options.markdown_resource_bindings = exportData.bindings
        label = (intent.messageIds).length === 1 ? 'Conversation reply' : 'Conversation replies'
      } else {
        const raw = intent.sources
        const refs = raw.some((s) => s.kind === 'attachment')
          ? [...admitted, ...visibleAttachments(await this.events(id))]
          : []
        sources = []
        let total = 0
        for (const desc of raw) {
          const source = await this.loadSource(
            scope,
            desc,
            uploads,
            refs,
            signal,
            Math.min(MAX_DOCUMENT, MAX_RESULT - total),
          )
          total += source.bytes.length
          sources.push(source)
        }
        if (capId === EXPORT) {
          const bindings = await this.markdownSources(scope, raw, sources, signal)
          if (bindings) options.markdown_resource_bindings = bindings
        }
        label = raw.length === 1 ? sources[0].name : `${sources[0].name} (+${sources.length - 1})`
      }
      // A multi-step merge is one private operation. Only publish after clean EOF and owner confirmation.
      const warnings = new Set<string>()
      const authorize = async (control: AbortSignal) => {
        const current = await this.scope(id, control)
        if (current.workspaceRoot !== scope.workspaceRoot) throw new DocWenIssue('session_unavailable')
      }
      const terminal = await runMachine(await this.launcher(work, signal), signal, until, authorize, async run => {
        const plan =
          capId === MIXED
            ? layoutPlan(
                catalog.capabilities,
                sources.map((s) => s.media),
              )
            : undefined
        const finalCap = cap ?? plan!.merge
        const steps = (plan?.converters.filter(Boolean).length ?? 0) + 1
        let step = 0
        const perform = async (c: Json, files: Source[], opts: Json) => {
          signal.throwIfAborted()
          const root = path.join(work, 'step-' + step)
          const inputsDir = path.join(root, 'input'), staging = path.join(root, 'engine')
          await mkdir(root, { mode: 0o700 })
          await mkdir(inputsDir, { mode: 0o700 })
          await mkdir(staging, { mode: 0o700 })
          const slots = assignInputs(c, files)
          const inputs: Input[] = []
          for (const [index, src] of files.entries()) {
            signal.throwIfAborted()
            const slot = slots[index]
            inputs.push(await snapshot(inputsDir, src.bytes, slot.name, src.media, slot.role, slot.kind))
          }
          const terminal = await run(
            text(c.capability_id),
            inputs,
            staging,
            opts,
            files.map(file => file.bytes),
            (percent) => progress(Math.floor((step * 100 + percent) / steps)),
          )
          for (const diagnostic of terminal.diagnostics) {
            if (diagnostic.code === 'POSTPROCESS_PROOFREAD_SKIPPED' || diagnostic.code === 'PROOFREAD-SKIPPED')
              warnings.add('proofread_skipped')
            else if (diagnostic.severity === 'warning') warnings.add('saved_with_warnings')
          }
          step++
          return terminal
        }
        for (const [index, converter] of (plan?.converters ?? []).entries()) {
          if (!converter) continue
          const { bundle, captures } = await perform(converter, [sources[index]], {})
          const [pdf] = bundle.artifacts
          const bytes = captures.get(pdf.artifact_id)?.handle
          if (bundle.artifacts.length !== 1 || pdf.media_type !== PDF || pdf.kind !== 'document' ||
              !bundle.entries.some(e => e.artifact_id === pdf.artifact_id && e.preferred && e.role === 'primary') ||
              !Buffer.isBuffer(bytes)) throw new DocWenIssue('operation_failed')
          const otherBytes = sources.reduce((sum, source, i) => i === index ? sum : sum + source.bytes.length, 0)
          if (bytes.length > Math.min(MAX_DOCUMENT, MAX_RESULT - otherBytes)) throw new DocWenIssue('input_too_large')
          sources[index] = { name: `layout-${index + 1}.pdf`, bytes, media: PDF }
        }
        return perform(finalCap, sources, options)
      })
      signal.throwIfAborted()
      const output = path.join(work, 'result')
      await mkdir(output, { mode: 0o700 })
      const destination = path.join(output, 'files')
      await mkdir(destination, { mode: 0o700 })
      const expected = capId === EXPORT ? DOCX : capId === IMPORT ? MARKDOWN : undefined
      const collected = await collectBundle(terminal, destination, expected, signal)
      const result: Result = {
        ...collected, id: taskId, label, created: new Date().toISOString(), warnings: [...warnings],
      }
      await this.store.publish(id, output, result, signal)
      return result
    } catch (error) {
      if (error instanceof UnconfirmedExit) {
        clean = false
        this.awaitingExit.add({ session: id, id: taskId, error, work })
      }
      throw error
    } finally {
      if (clean) await rm(work, { recursive: true, force: true }).catch(() => undefined)
    }
  }
}
