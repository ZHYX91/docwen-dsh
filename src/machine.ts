import { MachineError, supportsCapability, withMachine, type InputHandle, type JsonObject, type Owner, type Session, type StagedBundle } from '@zhyx91/docwen-machine-client'
import { MAX_RESULT } from './limits.js'
import { outputStage, recheck, sourceLength } from './machine-stage.js'
import { DocWenIssue, permissionDenied } from './issues.js'
import { Readable, type Writable } from 'node:stream'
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

export type Input = InputHandle
export type Launch = () => ManagedProcess

export interface ManagedProcess {
  stdin?: Writable
  stdout?: Readable
  stderr?: Readable
  done: Promise<{ exitCode: number | null; signal?: string | null }>
  terminate(): void
  waitForExit(signal?: AbortSignal): Promise<boolean>
}

export class UnconfirmedExit extends DocWenIssue {
  constructor(private readonly child: ManagedProcess, private readonly pending: () => boolean) {
    super('process_exit_unconfirmed')
  }

  async confirm(): Promise<boolean> {
    if (this.pending()) return false
    return Promise.race([
      this.child.waitForExit(AbortSignal.timeout(250)).catch(() => false), delay(250, false),
    ])
  }
}

export interface MachineCatalog {
  version?: string
  capabilities: Json[]
  templates: Json[]
  numberingSchemes: Json[]
  optimizations: Json[]
}

function owner(child: ManagedProcess): Owner {
  const { stdin, stdout, stderr } = child
  let rejectPipe!: (error: Error) => void
  const errors = new Promise<never>((_, reject) => { rejectPipe = reject })
  const exit = child.done.then(({ exitCode, signal }) => ({ code: exitCode, signal: signal ?? null }))
  // Keep observing late pipe errors through the lifetime of these owned streams.
  for (const pipe of [stdin, stdout, stderr]) {
    pipe?.on('error', rejectPipe)
    pipe?.once('close', () => pipe.off('error', rejectPipe))
  }
  return {
    ready: stdin && stdout && stderr ? Promise.resolve() : Promise.reject(new Error('Missing Machine pipe.')),
    stdout: stdout ?? Readable.from([]),
    stderr: stderr ?? Readable.from([]),
    exit: Promise.race([exit, errors]),
    write: bytes => new Promise<void>((resolve, reject) => {
      if (!stdin?.writable || stdin.destroyed) return reject(new Error('Machine input is closed.'))
      stdin.write(bytes, error => error ? reject(error) : resolve())
    }),
    endInput: () => new Promise<void>((resolve, reject) => {
      if (!stdin || stdin.destroyed || stdin.writableEnded) return resolve()
      stdin.end((error?: Error) => error ? reject(error) : resolve())
    }),
    terminate: async () => child.terminate(),
    confirmStopped: signal => child.waitForExit(signal),
  }
}

function issue(error: MachineError, connected: boolean) {
  if (error.terminal === 'unconfirmed') return new DocWenIssue('result_unconfirmed')
  switch (error.code) {
    case 'proofread_no_rules_enabled': return new DocWenIssue('proofread_no_rules_enabled')
    case 'PDF-SPLIT-INVALID-INPUT': return new DocWenIssue('pdf_split_invalid_pages')
    case 'PDF-SPLIT-UNSUPPORTED-SHARED-FIELDS': return new DocWenIssue('pdf_split_shared_fields')
    case 'bundle_limit': return new DocWenIssue('result_too_large')
    case 'confirmation_required': return new DocWenIssue('unsupported_operation')
  }
  if (error.category === 'permission') return new DocWenIssue('docwen_permission_denied')
  if (error.category === 'cancelled') return new DocWenIssue('request_cancelled')
  if (error.category === 'timeout') return new DocWenIssue(connected ? 'task_timeout' : 'docwen_connection_timeout')
  if (error.category === 'negotiation' || error.category === 'protocol') return new DocWenIssue('docwen_incompatible')
  return new DocWenIssue(connected ? 'operation_failed' : 'docwen_unavailable')
}

async function useMachine<T>(
  launch: Launch, signal: AbortSignal, deadline: number, work: (session: Session, track: Track) => Promise<T>,
  access?: { authorize(signal: AbortSignal): Promise<void>; length(input: InputHandle): number },
): Promise<T> {
  let child: ManagedProcess | undefined, connected = false, pending = 0
  let local: DocWenIssue | undefined, settled: (() => void) | undefined
  const track = async <R>(run: () => Promise<R>): Promise<R> => {
    pending++
    try { return await run() }
    catch (error) {
      if (error instanceof DocWenIssue) local ??= error
      throw error
    } finally {
      pending--
      if (!pending) settled?.()
    }
  }
  try {
    return await withMachine({
      view: '2.0', client: { name: 'DocWen DSH', version: '0.2.0' },
      signal, now: () => performance.now(), deadline,
      queryTimeoutMs: 60_000, cancelGraceMs: 1500, closeTimeoutMs: 1500, terminateTimeoutMs: 6000,
      stderrBytes: 64 * 1024,
      limits: { artifacts: 1024, entries: 1024, relations: 4096, artifactBytes: MAX_RESULT, totalBytes: MAX_RESULT },
      acceptsVersion: value => /^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.]{1,24})?$/u.test(value),
      start: async control => {
        control.throwIfAborted()
        try {
          child = launch()
          return owner(child)
        } catch (error) {
          local = error instanceof DocWenIssue ? error :
            new DocWenIssue(permissionDenied(error) ? 'docwen_permission_denied' : 'docwen_unavailable')
          throw error
        }
      },
      recheck: (request, control) => track(async () => {
        if (!access) throw new DocWenIssue('session_unavailable')
        await access.authorize(control)
        await recheck(request.inputs, control)
      }),
      sourceLength: input => access?.length(input) ?? NaN,
    }, session => {
      connected = true
      return track(() => work(session, track))
    })
  } catch (error) {
    // A rejected frame can race an in-flight file read. Let it release its handle before cleanup.
    if (pending) await Promise.race([new Promise<void>(resolve => { settled = resolve }), delay(250, undefined, { ref: false })])
    if (child && (!(error instanceof MachineError) || !error.close?.stopped || pending)) {
      const blocked = new UnconfirmedExit(child, () => pending > 0)
      blocked.cause = error
      throw blocked
    }
    signal.throwIfAborted()
    if (local && (!(error instanceof MachineError) || ['startup', 'host'].includes(error.category))) throw local
    if (!(error instanceof MachineError)) throw error
    const result = issue(error, connected)
    result.cause = error
    throw result
  }
}

type Track = <T>(callback: () => Promise<T>) => Promise<T>
async function capabilities(session: Session) {
  const result = await session.query('capability/list', {})
  return result.capabilities.filter(c => c.capability_id !== 'convert.markdown.to_docx' &&
    supportsCapability(c) && !c.dependencies?.some(dep => dep.required && !dep.available))
}

export function discoverMachine(launch: Launch, signal: AbortSignal, deadline: number): Promise<MachineCatalog> {
  return useMachine(launch, signal, deadline, async session => ({
    version: session.server.version,
    capabilities: await capabilities(session),
    templates: [...(await session.query('resource/list', { kind: 'templates' })).resources],
    numberingSchemes: [...(await session.query('resource/list', { kind: 'numbering-schemes' })).resources],
    optimizations: [...(await session.query('resource/list', { kind: 'optimizations' })).resources],
  }))
}

type Run = (capabilityId: string, inputs: Input[], staging: string, requested: Json, sourceBytes: readonly Uint8Array[],
  onProgress?: (percent: number) => void) => Promise<StagedBundle>

export function runMachine<T>(
  launch: Launch, signal: AbortSignal, deadline: number, authorize: (control: AbortSignal) => Promise<void>,
  work: (perform: Run) => Promise<T>,
) {
  // Source diagnostics may occur during planning, before the execution recheck.
  const sources = new Map<string, Uint8Array>()
  return useMachine(launch, signal, deadline, async (session, track) => {
    const catalog = await capabilities(session)
    return work(async (id, inputs, staging, requested, sourceBytes, onProgress) => {
      sources.clear()
      inputs.forEach((input, index) => {
        if (input.media_type.startsWith('text/')) sources.set(input.input_id, sourceBytes[index])
      })
      const capability = catalog.find(c => c.capability_id === id)
      if (!capability || capability.availability === 'unavailable') throw new DocWenIssue('unsupported_operation')
      const properties = object(capability.options_schema.properties ?? {})
      const options = { ...requested }
      if (id === EXPORT && !Object.hasOwn(options, 'template_name') && Object.hasOwn(properties, 'template_name')) {
        const templates = await session.query('resource/list', { kind: 'templates', target: 'docx' })
        if (templates.kind !== 'templates') throw new DocWenIssue('docwen_incompatible')
        const defaults = templates.resources.filter(t => t.is_default)
        if (defaults.length > 1) throw new DocWenIssue('docwen_incompatible')
        if (defaults.length) options.template_name = defaults[0].id
      }
      if (Object.keys(options).some(key => !Object.hasOwn(properties, key))) throw new DocWenIssue('unsupported_operation')
      const stage = await outputStage(staging)
      const plan = await session.plan({ capability, inputs, options: options as JsonObject }, {
        root: stage.root,
        checkEmpty: control => track(() => stage.checkEmpty(control)),
        capture: (locator, size, control) => track(() => stage.capture(locator, size, control)),
      })
      return session.execute(plan, 'authorized', progress => { onProgress?.(progress.completed) })
    })
  }, {
    authorize,
    length: input => {
      const bytes = sources.get(input.input_id)
      return bytes ? sourceLength(bytes) : NaN
    },
  })
}
