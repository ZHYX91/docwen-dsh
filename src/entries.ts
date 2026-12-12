import type { Result, ResultPage } from './documents.js'
import { markdownDownloadNotice } from './result-links.js'
import { attachmentName, type AdmittedAttachment } from './history.js'
import type { MachineCatalog } from './machine.js'
import { MAX_FILES_PER_TASK } from './limits.js'
import { DocWenIssue, documentIssue } from './issues.js'
import { INPUT_ROLES, identifier as id, keys, parseTaskRequest, record, type RemoteSource, type TaskRequest } from './task-request.js'

type Json = Record<string, unknown>
export type EntryIntent = TaskRequest<RemoteSource>
type DeliveredFile = { path: string; description?: string }
export interface EntryApi {
  list(sessionId: string, signal: AbortSignal, before?: string): Promise<ResultPage>
  catalog(sessionId: string, signal: AbortSignal): Promise<MachineCatalog>
  run(sessionId: string, intent: EntryIntent, signal: AbortSignal, admitted?: readonly AdmittedAttachment[]): Promise<Result>
  active(sessionId: string): Promise<{ id: string; progress?: number; phase?: 'awaiting_exit' } | null>
  cancel(sessionId: string, taskId: string): boolean
  delivery?(sessionId: string, resultId: string, signal: AbortSignal): Promise<DeliveredFile[]>
}

interface Session {
  id: string
  append(event: 'deliverables/presented', data: { turn: number; callId: string; files: DeliveredFile[] }): unknown
}
interface Invocation {
  agent: { session: Session }
  rawInput: string
  attachments: readonly AdmittedAttachment[]
  signal: AbortSignal
}
interface ToolCall {
  callId: string
  agent?: { session: Session }
  signal: AbortSignal
}
export interface EntryHost {
  inject(services: string[], callback: (scope: EntryHost) => void): unknown
  commands?: { register(definition: {
    name: string; description: string; input: { hint: string; attachments: boolean }; recordInput: boolean
    handler(invocation: Invocation): Promise<{ kind: 'success' | 'error'; text: string }>
  }): unknown }
  tools?: { register(definition: {
    name: string; description: string; parameters: Json
    output: { schema: Json; render(args: unknown, output: unknown): { type: 'text'; text: string }[] }
    execute(args: unknown, exec: ToolCall): Promise<Json>
  }): unknown }
  agents?: { turnBoundaryOf(session: Session): { openTurnStartSeq: number | null; lastTurn: number } }
  on(event: 'tools/result', listener: (exec: ToolCall, result: { isError?: boolean }) => void): unknown
}

const help = [
  '/docwen capabilities [capability-id] — discover operations, options and templates',
  '/docwen results [cursor] — list saved results in this conversation',
  '/docwen status — get the active document task and its ID',
  '/docwen export <message-id> [more IDs] — export completed replies in order',
  '/docwen process <capability-id> — process the files attached to this command in order',
  '/docwen run <JSON> — specify export or process options and ordered sources',
  '/docwen cancel <task-id> — cancel the task identified by status',
].join('\n')

function commandInput(raw: string, attached: readonly AdmittedAttachment[]): Json {
  if (raw.length > 65536) throw new DocWenIssue('input_too_large')
  const line = raw.trim()
  const [verb, ...words] = line.split(/\s+/u)
  if (attached.length && verb !== 'process') throw new DocWenIssue('invalid_request', 'Use /docwen process <operation> with attached files.')
  if ((!verb || verb === 'help') && !words.length) return { action: verb || 'help' }
  if (verb === 'results' && words.length <= 1) return { action: verb, before: words[0] }
  if (verb === 'capabilities' && words.length <= 1) return { action: verb, ...(words[0] ? { capabilityId: words[0] } : {}) }
  if (verb === 'status' && !words.length) return { action: verb }
  if (verb === 'cancel' && words.length === 1) return { action: verb, taskId: words[0] }
  if (verb === 'export') return { action: verb, messageIds: words }
  if (verb === 'process' && words.length === 1 && attached.length) {
    const sources = attached.map(({ attachment }) => ({
      kind: 'attachment', attachmentId: id(attachment.attachmentId), attachmentName: attachmentName(attachment),
    }))
    return { action: verb, capabilityId: words[0], sources }
  }
  if (verb === 'run') {
    const parsed = record(JSON.parse(line.slice(3)), 'run')
    return parseTaskRequest(parsed)
  }
  throw new DocWenIssue('invalid_request', help)
}

const warningMessages = new Map([
  ['cleanup_pending', 'Some temporary files remain. Ask the Harness administrator to check the cleanup record.'],
  ['proofread_skipped', 'DocWen saved the file and could not run the requested proofreading checks.'],
  ['saved_with_warnings', 'Open the saved file to check its contents.'],
])

function summary(result: Result) {
  const warnings = [...new Set(result.warnings)].flatMap(code => {
    const message = warningMessages.get(code)
    return message ? [{ code, message }] : []
  })
  const downloadNotice = markdownDownloadNotice(result)
  return { id: result.id, label: result.label, created: result.created || null, primary: result.primary,
    files: result.files.map(file => ({ id: file.id, name: file.path, media: file.media, bytes: file.bytes })),
    warnings, ...(downloadNotice ? { downloadNotice } : {}) }
}

function catalogView(catalog: MachineCatalog, capabilityId?: string): Json {
  if (capabilityId !== undefined) {
    const selected = catalog.capabilities.find(item => item.capability_id === capabilityId)
    if (!selected) throw new DocWenIssue('unsupported_operation')
    return { id: capabilityId, availability: selected.availability, inputs: selected.input_shape, outputs: selected.output_shape,
      options: selected.options_schema }
  }
  const names = (items: Json[]) => items.map(({ id, name }) => ({ id, name }))
  return { capabilities: catalog.capabilities.map(({ capability_id, availability }) => ({ id: capability_id, availability })),
    templates: names(catalog.templates), numberingSchemes: names(catalog.numberingSchemes), optimizations: names(catalog.optimizations) }
}

const parameters = {
  type: 'object', additionalProperties: false, required: ['action'], properties: {
    action: { type: 'string', enum: ['capabilities', 'results', 'status', 'export', 'process', 'cancel'] },
    capabilityId: { type: 'string', description: 'Use an ID advertised by capabilities. Optional to describe one capability.' },
    taskId: { type: 'string', description: 'Active task ID returned by status.' },
    before: { type: 'string', description: 'Next cursor from a previous results listing.' },
    messageIds: { type: 'array', minItems: 1, maxItems: MAX_FILES_PER_TASK, items: { type: 'string' }, description: 'Completed historical reply IDs, in requested order.' },
    sources: { type: 'array', minItems: 1, maxItems: MAX_FILES_PER_TASK, items: { type: 'object', additionalProperties: false, required: ['kind'], properties: {
      kind: { type: 'string', enum: ['workspace', 'attachment', 'result'] }, path: { type: 'string', description: 'Requested workspace-relative file.' },
      attachmentId: { type: 'string' }, attachmentName: { type: 'string', description: 'Exact filename when the attachment ID has several names.' },
      resultId: { type: 'string' }, artifactId: { type: 'string' },
      role: { type: 'string', enum: INPUT_ROLES }, logicalPath: { type: 'string', description: 'Relative path used for linked resources.' },
    } } }, options: { type: 'object', additionalProperties: true, description: 'Options declared for the selected capability.' },
  },
}

export function registerEntries(ctx: EntryHost, api: EntryApi): void {
  async function invoke(session: Session, args: Json, signal: AbortSignal, admitted?: readonly AdmittedAttachment[]) {
    signal.throwIfAborted()
    if (args.action === 'help') { keys(args, ['action']); return { value: { help } } }
    if (args.action === 'results') {
      keys(args, ['action', 'before'])
      const before = args.before === undefined ? undefined : id(args.before)
      const page = await api.list(session.id, signal, before)
      return { value: { results: page.results.map(summary), next: page.next } }
    }
    if (args.action === 'capabilities') {
      keys(args, ['action', 'capabilityId'])
      const requested = args.capabilityId === undefined ? undefined : id(args.capabilityId)
      return { value: catalogView(await api.catalog(session.id, signal), requested) }
    }
    if (args.action === 'status') {
      keys(args, ['action'])
      const active = await api.active(session.id)
      signal.throwIfAborted()
      return { value: { active } }
    }
    if (args.action === 'cancel') {
      keys(args, ['action', 'taskId'])
      return { value: { cancellationRequested: api.cancel(session.id, id(args.taskId)) } }
    }
    const result = await api.run(session.id, parseTaskRequest(args), signal, admitted)
    return { value: { result: summary(result) }, result }
  }

  ctx.inject(['commands'], scope => scope.commands?.register({
    name: 'docwen', description: 'Process documents in this conversation without a model call.',
    input: { hint: 'help, capabilities, results, status, export, process, run or cancel', attachments: true }, recordInput: false,
    async handler({ agent, rawInput, attachments, signal }) {
      try {
        const args = commandInput(rawInput, attachments)
        const { value, result } = await invoke(agent.session, args, signal, attachments)
        if (result) {
          const saved = summary(result)
          return { kind: 'success', text: [
            `Saved ${saved.label} (${saved.id}). ${saved.downloadNotice ?? 'Open DocWen in the session panel.'}`,
            ...saved.warnings.map(warning => warning.message),
          ].join('\n') }
        }
        return { kind: 'success', text: 'help' in value ? String(value.help) : JSON.stringify(value, null, 2) }
      } catch (error) {
        signal.throwIfAborted()
        return { kind: 'error', text: documentIssue(error).message }
      }
    },
  }))

  ctx.inject(['tools', 'agents'], scope => {
    const pending = new WeakMap<ToolCall, { session: Session; turn: number; files: DeliveredFile[] }>()
    scope.tools?.register({
      name: 'docwen', description: 'Discover local DocWen operations, export committed replies, process selected files in order, and list saved results. Use only inputs requested by the user. Generated files are available in the DocWen session panel.',
      parameters, output: { schema: { type: 'object', additionalProperties: true },
        render: (_args, output) => [{ type: 'text', text: JSON.stringify(output) }] },
      async execute(raw, exec) {
        const session = exec.agent?.session
        if (!session) throw new DocWenIssue('session_unavailable')
        const boundary = scope.agents?.turnBoundaryOf(session)
        const { value, result } = await invoke(session, record(raw, 'arguments'), exec.signal).catch(error => {
          exec.signal.throwIfAborted()
          throw documentIssue(error)
        })
        if (result && boundary && boundary.openTurnStartSeq !== null && api.delivery) {
          try {
            const files = await api.delivery(session.id, result.id, exec.signal)
            if (files.length) pending.set(exec, { session, turn: boundary.lastTurn, files })
          } catch {
            exec.signal.throwIfAborted() // The completed result remains accessible in the panel.
          }
        }
        return value
      },
    })
    scope.on('tools/result', (exec, outcome) => {
      const delivery = pending.get(exec)
      pending.delete(exec)
      if (delivery && !outcome.isError && !exec.signal.aborted) delivery.session.append('deliverables/presented', {
        turn: delivery.turn, callId: exec.callId, files: delivery.files,
      })
    })
  })
}
