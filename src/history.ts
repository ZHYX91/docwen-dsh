import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { hash, IMAGE_MEDIA, IMAGE_TYPES, imageTargets } from './documents.js'
import { DocWenIssue } from './issues.js'
import { object, objects, text } from './machine.js'
import { attachmentKey, isInputFilename, isRelativeWorkspacePath } from './task-request.js'

type Json = Record<string, unknown>
export type AdmittedAttachment = { type: 'file' | 'image'; attachment: Json }

export interface ImageStore {
  imageHostPath(ref: Json): string | undefined
  readImage(ref: Json, signal?: AbortSignal): Promise<{ data: Uint8Array }>
}

export interface WorkspaceScope { sessionId: string; workspaceRoot: string }
interface WorkspaceStat { absolutePath: string; version: string; bytes?: number }
export interface WorkspaceFiles {
  scopeOf(sessionId: string, signal: AbortSignal): Promise<WorkspaceScope | undefined>
  stat(scope: WorkspaceScope, path: string, signal: AbortSignal): Promise<WorkspaceStat>
  readBytes(scope: WorkspaceScope, path: string, options: Record<string, never>, signal: AbortSignal):
    Promise<WorkspaceStat & { offset: number; eof: boolean; data: Uint8Array }>
}

function pathApi(root: string) {
  return root.startsWith('/') ? path.posix : path.win32
}

function workspacePath(scope: WorkspaceScope, requested: string, trustedAbsolute: boolean): string {
  const root = scope.workspaceRoot
  const api = pathApi(root)
  const relativeName = isRelativeWorkspacePath(requested) && (api !== path.win32 || !/^[a-z]:/iu.test(requested))
  const nativeAbsolute = trustedAbsolute && api.isAbsolute(requested) && !/[\x00-\x1f]/u.test(requested)
  if (!api.isAbsolute(root) || (!relativeName && !nativeAbsolute)) {
    throw new DocWenIssue('invalid_request', 'Select a relative file inside this conversation’s workspace.')
  }
  const absolute = api.resolve(root, requested)
  const relative = api.relative(root, absolute)
  if (!relative || relative === '..' || relative.startsWith('..' + api.sep) || api.isAbsolute(relative)) {
    throw new Error('The file is outside this conversation’s workspace.')
  }
  return absolute
}

function workspaceKey(scope: WorkspaceScope, locator: string): string {
  return pathApi(scope.workspaceRoot) === path.win32 ? locator.toLowerCase() : locator
}

export function workspaceIdentity(scope: WorkspaceScope, requested: string): string | undefined {
  try {
    return workspaceKey(scope, workspacePath(scope, requested, false))
  } catch (error) {
    if (error instanceof DocWenIssue && error.code === 'invalid_request') return
    throw error
  }
}

/** workspaceFiles also serves outside-workspace files. Limit both the request and its
 * host-resolved identity before transferring any bytes, then verify the snapshot. */
export async function readWorkspaceFile(
  files: WorkspaceFiles, scope: WorkspaceScope, requested: string, limit: number, signal: AbortSignal,
  trustedAbsolute = false,
) {
  signal.throwIfAborted()
  const candidate = workspacePath(scope, requested, trustedAbsolute)
  const stat = await files.stat(scope, candidate, signal)
  const canonical = workspacePath(scope, stat.absolutePath, true)
  if (!pathApi(scope.workspaceRoot).isAbsolute(stat.absolutePath) || !stat.version ||
      (stat.bytes !== undefined && (!Number.isSafeInteger(stat.bytes) || stat.bytes < 0))) {
    throw new Error('The workspace file identity is unavailable.')
  }
  if (stat.bytes !== undefined && stat.bytes > limit) throw new DocWenIssue('input_too_large')
  signal.throwIfAborted()
  const read = await files.readBytes(scope, canonical, {}, signal)
  signal.throwIfAborted()
  if (read.absolutePath !== stat.absolutePath || read.version !== stat.version || read.offset !== 0 || !read.eof ||
      (stat.bytes !== undefined && stat.bytes !== read.data.byteLength) ||
      (read.bytes !== undefined && read.bytes !== read.data.byteLength)) {
    throw new Error('The workspace file changed or could not be read completely.')
  }
  if (read.data.byteLength > limit) throw new DocWenIssue('input_too_large')
  return { bytes: read.data, identity: workspaceKey(scope, candidate) }
}

interface HistoryMessage {
  assistantId?: string
  blocks: Json[]
}

/** In a fork the host supplies only the inherited prefix, with an open tail
 * closed as "forked". Completed turns and message IDs survive unchanged. */
function* committedMessages(events: Json[]): Generator<HistoryMessage> {
  const completed = new Set<Json>()
  let start: Json | undefined
  for (const event of events) {
    if (event.type === 'turn/start') start = event
    if (event.type === 'turn/end') {
      if (start && object(object(event.data).reason).kind === 'completed') completed.add(start)
      start = undefined
    }
  }

  start = undefined
  for (const event of events) {
    if (event.type === 'turn/start') start = event
    if (event.type === 'turn/end') start = undefined
    if (event.surfaceOp !== 'append') continue
    if (event.type === 'user/message') {
      const data = object(event.data)
      if (object(data.source).kind === 'user') yield { blocks: objects(data.content) }
    }
    if (event.type === 'assistant/message' && start && completed.has(start)) {
      const data = object(event.data)
      if (data.interrupted === true) continue
      const message = object(data.message)
      const blocks = objects(message.content)
      if (!blocks.some(block => block.type === 'tool-call')) {
        yield { assistantId: text(message.id), blocks }
      }
    }
  }
}

function inferredAttachmentName(ref: Json): string | undefined {
  if (typeof ref.name === 'string' && ref.name) return path.posix.basename(ref.name.replaceAll('\\', '/'))
  const extension = Object.keys(IMAGE_TYPES).find((key) => IMAGE_TYPES[key] === ref.mediaType)
  if (extension) return 'image-' + hash(text(ref.attachmentId)).slice(0, 12) + extension
}

export function attachmentName(ref: Json): string {
  const name = inferredAttachmentName(ref)
  if (!isInputFilename(name)) throw new DocWenIssue('invalid_request', 'A selected attachment has no recognized filename or image type.')
  return name
}

export function selectAttachment(
  candidates: readonly AdmittedAttachment[], attachmentId: string, requestedName?: string,
) {
  const byName = new Map<string, AdmittedAttachment>()
  for (const candidate of candidates) {
    if (candidate.attachment.attachmentId !== attachmentId) continue
    const name = inferredAttachmentName(candidate.attachment)
    if (name && !byName.has(name)) byName.set(name, candidate)
  }
  if (requestedName === undefined && byName.size > 1) throw new DocWenIssue('attachment_ambiguous')
  const selected = requestedName === undefined ? byName.values().next().value : byName.get(requestedName)
  if (!selected) throw new DocWenIssue('file_not_found', 'The selected attachment is no longer available in this conversation.')
  return { ...selected, name: attachmentName(selected.attachment) }
}

export function visibleAttachments(events: Json[]): AdmittedAttachment[] {
  const items = new Map<string, AdmittedAttachment>()
  for (const { blocks } of committedMessages(events)) {
    for (const block of blocks) {
      if (block.type !== 'file' && block.type !== 'image') continue
      const attachment = object(block.attachment)
      // Harness reuses its content ID for attachments with identical bytes.
      items.set(attachmentKey(text(attachment.attachmentId), inferredAttachmentName(attachment)), {
        type: block.type, attachment,
      })
    }
  }
  return [...items.values()]
}

export function completedReply(events: Json[], messageId: string): { markdown: string; refs: Json[] } {
  const images = new Map<string, Json>()
  for (const { assistantId, blocks } of committedMessages(events)) {
    const selected = assistantId === messageId
    const paragraphs: string[] = []
    for (const block of blocks) {
      if (selected && block.type === 'text' && typeof block.text === 'string') paragraphs.push(block.text)
      if (block.type !== 'image') continue
      const ref = object(block.attachment)
      const id = text(ref.attachmentId)
      images.set(id, ref)
      if (selected) {
        if (!/^[A-Za-z0-9._:-]+$/u.test(id)) throw new DocWenIssue('reply_unavailable', 'An attachment reference is invalid.')
        paragraphs.push(`![Image](dsh-attachment:${id})`)
      }
    }
    if (selected) {
      const markdown = paragraphs.join('\n\n')
      if (!markdown.trim()) throw new DocWenIssue('reply_unavailable', 'The reply has no visible content.')
      return { markdown, refs: [...images.values()] }
    }
  }
  throw new DocWenIssue('reply_unavailable', 'The selected reply is not a completed message in this conversation.')
}

interface ResolvedImage {
  token: string
  bytes: Uint8Array
  media: string
}

const MAX_IMAGE = 16 * 1024 * 1024

export function relativeImagePath(url: string): string {
  // A URI scheme belongs to the authored URL. A percent-encoded colon in a filename does not.
  if (/^[a-z][a-z\d+.\-]*:/iu.test(url)) throw new DocWenIssue('linked_image_unavailable')
  let decoded
  try { decoded = decodeURIComponent(url.replace(/%(?![a-f\d]{2})/giu, '%25')).replaceAll('\\', '/') }
  catch { throw new DocWenIssue('linked_image_unavailable') }
  if (!decoded || /^(?:[a-z]:)?\//iu.test(decoded) || /[\x00-\x1f]/u.test(decoded))
    throw new DocWenIssue('linked_image_unavailable')
  return decoded
}

export async function replyImages(
  markdown: string, refs: Json[], store: ImageStore, files: WorkspaceFiles,
  scope: WorkspaceScope, signal: AbortSignal,
): Promise<ResolvedImage[]> {
  const targets = imageTargets(markdown)
  if (targets.length > 32) throw new Error('The reply exceeds the limit of 32 referenced images.')
  if (!targets.length) return []
  const api = pathApi(scope.workspaceRoot)
  const byToken = new Map<string, ResolvedImage>()
  let total = 0
  for (const { token, url } of targets) {
    if (byToken.has(token)) continue
    signal.throwIfAborted()
    let raw = url
    const scoping = `dsh-resource://file/session/${scope.sessionId}/`
    if (raw.startsWith(scoping)) raw = raw.slice(scoping.length)
    const attachmentId = raw.startsWith('dsh-attachment:') ? raw.slice('dsh-attachment:'.length) : undefined
    if (raw.startsWith('file:')) {
      const file = new URL(raw)
      if (file.hostname && file.hostname !== 'localhost') throw new DocWenIssue('linked_image_unavailable')
      raw = fileURLToPath(file)
    } else if (attachmentId === undefined && !api.isAbsolute(raw)) raw = path.posix.normalize(relativeImagePath(raw))
    const canonical = api.isAbsolute(raw) ? api.normalize(raw) : null
    const ref = refs.find(candidate => {
      if (attachmentId !== undefined) return candidate.attachmentId === attachmentId
      if (!canonical) return false
      const stored = store.imageHostPath(candidate)
      return stored !== undefined && api.relative(stored, canonical) === ''
    })
    let media: string
    let bytes: Uint8Array
    if (ref) {
      media = text(ref.mediaType)
      if (!IMAGE_MEDIA.has(media) || typeof ref.bytes !== 'number' || !Number.isSafeInteger(ref.bytes) || ref.bytes < 0 || ref.bytes > MAX_IMAGE) {
        throw new Error('A referenced conversation attachment is not a supported image.')
      }
      try {
        bytes = (await store.readImage(ref, signal)).data
      } catch {
        signal.throwIfAborted()
        throw new DocWenIssue('linked_image_unavailable')
      }
      if (bytes.byteLength !== ref.bytes) throw new DocWenIssue('linked_image_unavailable')
    } else {
      if (attachmentId !== undefined) throw new DocWenIssue('linked_image_unavailable')
      media = IMAGE_TYPES[api.extname(raw).toLowerCase()]
      if (!media) throw new Error(`An image uses an unsupported format: ${url.slice(0, 150)}`)
      try {
        const snapshot = await readWorkspaceFile(files, scope, raw, MAX_IMAGE, signal, canonical !== null)
        bytes = snapshot.bytes
      } catch {
        signal.throwIfAborted()
        throw new DocWenIssue('linked_image_unavailable')
      }
    }
    total += bytes.length
    if (total > 64 * 1024 * 1024) throw new Error('The reply’s images exceed the total size limit.')
    byToken.set(token, { token, bytes, media })
  }
  return [...byToken.values()]
}
