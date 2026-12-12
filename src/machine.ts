import { DocWenIssue, permissionDenied } from './issues.js'
import type { Readable, Writable } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'

export { DOCX, MARKDOWN } from './media.js'
export const EXPORT = 'convert.markdown_source.to_docx'
export const IMPORT = 'convert.docx.to_markdown'

type Json = Record<string, unknown>

export function object(value: unknown): Json {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Expected a Machine object.')
  }
  return value as Json
}

export function text(value: unknown): string {
  if (typeof value !== 'string' || !value) throw new Error('Expected a nonempty Machine string.')
  return value
}

export function objects(value: unknown): Json[] {
  if (!Array.isArray(value)) throw new Error('Expected a Machine array.')
  return value.map(object)
}

export interface Input {
  input_id: string
  locator: { kind: 'local_path'; path: string }
  role: string
  kind: 'document' | 'resource'
  logical_path: string
  media_type: string
  size_bytes: number
  sha256: string
}

export interface ManagedProcess {
  stdin?: Writable
  stdout?: Readable
  stderr?: Readable
  done: Promise<{ exitCode: number | null }>
  terminate(): void
  waitForExit(signal?: AbortSignal): Promise<boolean>
}

export class UnconfirmedExit extends DocWenIssue {
  constructor(private readonly child: ManagedProcess) {
    super('process_exit_unconfirmed')
  }

  async confirm(): Promise<boolean> {
    return Promise.race([
      this.child.waitForExit(AbortSignal.timeout(250)).catch(() => false), delay(250, false),
    ])
  }
}

const MAX_FRAME = 16 * 1024 * 1024
const FRAME_LIMIT_MESSAGE = 'The DocWen Machine message exceeds the 16 MiB limit.'
const MAX_HEADER = 64
// Preserve a leading BOM so JSON.parse rejects it as required by Machine v2.
const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
const END = Buffer.from('\r\n\r\n')

async function* messages(stream: Readable): AsyncGenerator<Json> {
  const header = Buffer.alloc(MAX_HEADER)
  let used = 0
  let body: Buffer | undefined
  for await (const incoming of stream) {
    const chunk = Buffer.isBuffer(incoming) ? incoming : Buffer.from(incoming)
    let offset = 0
    while (offset < chunk.length) {
      if (!body) {
        if (used === MAX_HEADER) throw new Error('Invalid Machine frame header.')
        header[used++] = chunk[offset++]
        if (used < END.length || !header.subarray(used - END.length, used).equals(END)) continue
        const match = /^Content-Length: ([1-9][0-9]*)$/.exec(header.subarray(0, used - END.length).toString('latin1'))
        if (!match) throw new Error('Invalid Machine frame header.')
        const length = Number(match[1])
        if (length > MAX_FRAME) throw new Error(FRAME_LIMIT_MESSAGE)
        body = Buffer.allocUnsafe(length)
        used = 0
      }
      const count = Math.min(body.length - used, chunk.length - offset)
      chunk.copy(body, used, offset, offset + count)
      offset += count
      used += count
      if (used !== body.length) continue
      const message = object(JSON.parse(UTF8_DECODER.decode(body)))
      if (message.jsonrpc !== '2.0') throw new Error('Invalid Machine message.')
      body = undefined
      used = 0
      yield message
    }
  }
  if (used || body) throw new Error('Truncated Machine frame.')
}

function write(stream: Writable, message: Json): void {
  if (!stream.writable || stream.destroyed) throw new Error('DocWen closed its input.')
  const body = Buffer.from(JSON.stringify({ jsonrpc: '2.0', ...message }))
  if (body.length > MAX_FRAME) throw new Error(FRAME_LIMIT_MESSAGE)
  stream.write(Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`), body]))
}

interface Session {
  version?: string
  call(method: string, params: Json): Promise<Json>
  next(): Promise<Json>
  accepted(id: string): void
}

async function withMachine<T>(
  child: ManagedProcess, signal: AbortSignal, work: (session: Session) => Promise<T>,
): Promise<T> {
  const { stdin: input, stdout: output } = child
  let task: string | undefined
  let failed = true
  let initialized = false
  let outputFinished: Promise<void> | undefined
  // Interrupt a pending frame read even if a broken child never closes its pipes.
  let interrupt!: (error: unknown) => void
  const interrupted = new Promise<never>((_resolve, reject) => { interrupt = reject })
  void interrupted.catch(() => {})
  let launchDenied: DocWenIssue | undefined
  const done = child.done.catch(error => {
    if (permissionDenied(error)) {
      launchDenied = new DocWenIssue('docwen_permission_denied')
      interrupt(launchDenied)
    }
    return { exitCode: null }
  })
  const abort = () => {
    if (task && input) {
      try { write(input, { id: 'cancel', method: 'task/cancel', params: { task_id: task } }) } catch { /* close below */ }
    }
    interrupt(signal.reason)
  }
  const onPipeError = () => interrupt(new Error('The DocWen process pipe failed.'))
  let stderrBytes = 0
  const onStderr = (chunk: Buffer) => {
    stderrBytes += chunk.length
    if (stderrBytes > 64 * 1024) interrupt(new Error('DocWen exceeded the diagnostic output limit.'))
  }
  signal.addEventListener('abort', abort, { once: true })
  input?.on('error', onPipeError)
  child.stderr?.on('data', onStderr)
  try {
    signal.throwIfAborted()
    if (!input || !output) throw new Error('The DSH subprocess provider did not return both DocWen pipes.')
    const frames = messages(output)
    const next = async () => {
      const frame = await Promise.race([frames.next(), interrupted])
      if (frame.done) throw new Error('DocWen closed its Machine stream before completion.')
      return frame.value
    }
    let requestId = 0
    const call = async (method: string, params: Json) => {
      signal.throwIfAborted()
      const id = ++requestId
      write(input, { id, method, params })
      const response = await next()
      if (response.id !== id) throw new Error(`Unexpected response to ${method}.`)
      if (response.error) {
        const err = object(response.error)
        const detail = objectOrEmpty(objectOrEmpty(err.data).task_error)
        if (detail.code === 'proofread_no_rules_enabled') throw new DocWenIssue('proofread_no_rules_enabled')
        const code = typeof detail.code === 'string' ? ` (${detail.code})` : ''
        throw new Error(`${method}${code}: ${text(err.message)}`)
      }
      return object(response.result)
    }
    const hello = await call('initialize', {
      protocol: { name: 'docwen.machine', major: 2, minor: 0 },
      client: { name: 'DocWen DSH', version: '0.2.0' },
      features: { progress: true, cancellation: true },
    })
    const protocol = object(hello.protocol)
    if (protocol.name !== 'docwen.machine' || protocol.major !== 2 || protocol.minor !== 0 ||
        object(hello.server).name !== 'DocWen' || hello.artifact_bundle_schema !== 'docwen.artifact_bundle.v3') {
      throw new DocWenIssue('docwen_incompatible', 'DocWen Machine v2 and Artifact Bundle v3 are required.')
    }
    initialized = true
    const version = object(hello.server).version
    const result = await work({ call, next, accepted: id => { task = id },
      version: typeof version === 'string' && /^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.]{1,24})?$/u.test(version) ? version : undefined })
    signal.throwIfAborted()
    // A terminal response is not a transport boundary. Keep consuming through EOF
    // so a duplicate response or a truncated trailing frame cannot publish a result.
    outputFinished = frames.next().then(frame => {
      if (!frame.done) throw new Error('DocWen sent an unexpected message after completion.')
    })
    void outputFinished.catch(() => {})
    failed = false
    return result
  } catch (error) {
    signal.throwIfAborted()
    if (initialized || error instanceof DocWenIssue) throw error
    const issue = new DocWenIssue('docwen_unavailable')
    issue.cause = error
    throw issue
  } finally {
    signal.removeEventListener('abort', abort)
    try {
      input?.end()
      const exit = await Promise.race([done, delay(1500, null, { ref: false })])
      if (!exit) child.terminate()
      const stopped = await Promise.race([
        child.waitForExit(AbortSignal.timeout(6000)).catch(() => false), delay(6000, false, { ref: false }),
      ])
      if (!stopped) throw new UnconfirmedExit(child)
      if (launchDenied && !signal.aborted) throw launchDenied
      if (!failed && (exit ?? await Promise.race([done, delay(500, null, { ref: false })]))?.exitCode !== 0) {
        throw new Error('DocWen did not exit cleanly.')
      }
      if (!failed) await Promise.race([
        outputFinished, interrupted,
        delay(500, undefined, { ref: false }).then(() => { throw new Error('DocWen did not close its Machine stream.') }),
      ])
      signal.throwIfAborted()
    } finally {
      input?.off('error', onPipeError)
      child.stderr?.off('data', onStderr)
    }
  }
}

function objectOrEmpty(value: unknown): Json {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Json : {}
}

export interface MachineCatalog {
  version?: string
  capabilities: Json[]
  templates: Json[]
  numberingSchemes: Json[]
  optimizations: Json[]
}

async function resources(session: Session, kind: string): Promise<Json[]> {
  return objects((await session.call('resource/list', { kind })).resources)
}

async function documentCapabilities(session: Session): Promise<Json[]> {
  const result = await session.call('capability/list', {})
  // The structured route requires DocWen interchange formats that Harness cannot admit as inputs.
  return objects(result.capabilities).filter(capability => capability.capability_id !== 'convert.markdown.to_docx')
}

export async function discoverMachine(child: ManagedProcess, signal: AbortSignal): Promise<MachineCatalog> {
  return withMachine(child, signal, async session => ({
    ...(session.version ? { version: session.version } : {}),
    capabilities: await documentCapabilities(session),
    templates: await resources(session, 'templates'),
    numberingSchemes: await resources(session, 'numbering-schemes'),
    optimizations: await resources(session, 'optimizations'),
  }))
}

export async function runMachine(
  child: ManagedProcess, capabilityId: string, inputs: Input[], staging: string, requested: Json,
  signal: AbortSignal, onProgress?: (percent: number) => void,
): Promise<{ taskId: string; bundle: Json; diagnostics: Json[] }> {
  return withMachine(child, signal, async session => {
    const capability = (await documentCapabilities(session)).find(item => item.capability_id === capabilityId)
    if (capability?.availability !== 'available' && capability?.availability !== 'limited') {
      throw new DocWenIssue('unsupported_operation', 'DocWen cannot run this operation in this installation.')
    }
    const properties = object(object(capability.options_schema).properties)
    const options = { ...requested }
    if (capabilityId === EXPORT && !Object.hasOwn(options, 'template_name') && Object.hasOwn(properties, 'template_name')) {
      const templates = await resources(session, 'templates')
      const template = templates.find(item => item.target === 'docx' && item.is_default === true)
      if (template) options.template_name = text(template.id)
    }
    for (const key of Object.keys(options)) {
      if (!Object.hasOwn(properties, key)) throw new DocWenIssue('unsupported_operation', 'The installed DocWen does not support one of the selected options.')
    }
    const plan = await session.call('task/plan', {
      capability_id: capabilityId, inputs, options,
      output: { staging_root: { kind: 'local_path', path: staging }, staging_policy: 'require_empty' },
    })
    const planId = plan.plan_id
    if (typeof planId !== 'string' || !planId || plan.capability_id !== capabilityId) throw new DocWenIssue('docwen_incompatible')
    if (plan.requires_confirmation === true) throw new Error('This DocWen plan requires explicit confirmation.')
    const accepted = await session.call('task/execute', { plan_id: planId })
    const taskId = accepted.task_id
    if (accepted.state !== 'accepted' || typeof taskId !== 'string' || !taskId) throw new DocWenIssue('docwen_incompatible')
    session.accepted(taskId)
    let sequence = 0
    while (true) {
      const message = await session.next()
      const params = object(message.params)
      if (params.task_id !== taskId || typeof params.sequence !== 'number' ||
          !Number.isSafeInteger(params.sequence) || params.sequence <= sequence) {
        throw new Error('DocWen sent a notification for the wrong task or sequence.')
      }
      sequence = params.sequence
      if (message.method === 'task/progress') {
        if (typeof params.completed === 'number' && Number.isFinite(params.completed) &&
            typeof params.total === 'number' && Number.isFinite(params.total) && params.total > 0 &&
            params.completed >= 0 && params.completed <= params.total) {
          onProgress?.(Math.round(100 * params.completed / params.total))
        }
        continue
      }
      if (message.method === 'task/cancelled') throw new DocWenIssue('request_cancelled')
      if (message.method === 'task/failed') {
        const error = object(params.error)
        if (error.code === 'proofread_no_rules_enabled') throw new DocWenIssue('proofread_no_rules_enabled')
        if (error.code === 'PDF-SPLIT-INVALID-INPUT') throw new DocWenIssue('pdf_split_invalid_pages')
        if (error.code === 'PDF-SPLIT-UNSUPPORTED-SHARED-FIELDS') throw new DocWenIssue('pdf_split_shared_fields')
        throw new Error(text(error.message))
      }
      if (message.method !== 'task/completed') throw new Error('Unexpected DocWen task notification.')
      return { taskId, bundle: object(params.bundle), diagnostics: objects(params.diagnostics) }
    }
  })
}
