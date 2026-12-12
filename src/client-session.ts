import { requestIssue } from './client-messages.js'
import type { Result, ResultPage } from './documents.js'
import { api, HttpFailure, identifier, json, shifted, wireIntent, type Attachment, type Catalog, type Item, type Job, type OptionDrafts, type Options, type Reply } from './client-model.js'

export interface WorkbenchDraft {
  items: Item[]
  path: string
  selected: string
  options: Options
  optionDrafts: OptionDrafts
  preview: string
}
export interface ResultView {
  expanded: boolean
  sectionIndex: number
  imageId: string
}
export const closedResult: Readonly<ResultView> = { expanded: false, sectionIndex: 0, imageId: '' }

export interface Active {
  id: string
  phase?: 'awaiting_exit'
  progress?: number | { completed?: number; total?: number; message?: string }
}
interface Connection {
  status: 'idle' | 'checking' | 'ready' | 'failed'
  version?: string
  code?: string
}
interface SessionStatus {
  active: Active | null
  resultRevision: string
  cleanupPending?: boolean
}
type ErrorSource = 'results' | 'status' | 'attachments' | 'request'
interface State {
  deleting?: string
  cleanupPending?: boolean
  connection: Connection
  results: Result[]
  resultsCursor?: string
  catalog?: Catalog
  attachments: Attachment[]
  jobs: Job[]
  replies: Reply[]
  active: Active | null
  running: boolean
  busyId?: string
  stopping: boolean
  error?: string
  workbench: WorkbenchDraft
  resultViews: Record<string, ResultView>
  exportOptions: Record<string, Options>
  exportOptionDrafts: Record<string, OptionDrafts>
}
function initialState(): State {
  return { connection: { status: 'idle' }, results: [], attachments: [], jobs: [], replies: [],
    active: null, running: false, stopping: false,
    workbench: { items: [], path: '', selected: '', options: {}, optionDrafts: {}, preview: '' },
    resultViews: {}, exportOptions: {}, exportOptionDrafts: {} }
}
export function hasUnconfirmedJobs(jobs: Job[]) {
  return jobs.some(job => job.status === 'uncertain')
}

const runConnectionStatuses = new Map([
  ['docwen_connection_timeout', 504],
  ['docwen_not_found', 404], ['docwen_permission_denied', 403], ['docwen_incompatible', 409], ['docwen_unavailable', 503],
])
export function isRunConnectionIssue(code: string | undefined): boolean {
  return code !== undefined && runConnectionStatuses.has(code)
}

// A list can also contain an unavailable placeholder for a damaged manifest.
function hasPrimary(result: Result) {
  return typeof result.primary === 'string' && !!result.primary && Array.isArray(result.files) &&
    result.files.some(file => file?.id === result.primary &&
      typeof file.path === 'string' && !!file.path && typeof file.media === 'string' && !!file.media &&
      Number.isSafeInteger(file.bytes) && file.bytes >= 0 && typeof file.sha256 === 'string' &&
      /^[a-f0-9]{64}$/iu.test(file.sha256))
}

function reconcile(jobs: Job[], results: Result[]) {
  return jobs.map(job => {
    if ((job.status !== 'uncertain' && job.status !== 'dismissed') || !job.taskId) return job
    return results.some(result => result.id === job.taskId && hasPrimary(result)) ? finish(job, 'done', job.taskId) : job
  })
}

function finish(job: Job, status: 'done' | 'cancelled' | 'dismissed', resultId?: string): Job {
  // Only retryable jobs need to keep their input bytes.
  const intent = job.intent.action === 'process' ? { ...job.intent, inputs: [] } : job.intent
  return { ...job, intent, status, resultId, error: undefined }
}

// The list endpoint orders cursors by creation time, then by result ID.
function cursorReached(next: string, end: string) {
  if (next === end) return true
  const [nextTime, nextId] = next.split(':')
  const [endTime, endId] = end.split(':')
  if (!nextTime || !endTime || !nextId || !endId) return false
  return Number(nextTime) < Number(endTime) ||
    (nextTime === endTime && nextId <= endId)
}

export class SessionBinding {
  private listeners = new Set<() => void>()
  // The host unmounts panel sections when docking room changes or the panel hides.
  // Keep unsent files/options and result choices in the owning session, not its DOM.
  private state: State = initialState()
  private revision = 0
  private resultSequence = 0
  private pendingResultFetches = 0
  private errorSource?: ErrorSource
  private observedResultRevision?: string
  private olderPagesLoaded = false
  private attachmentSequence = 0
  private sequence = 0
  private statusWatchers = 0
  private stopStatusPoll?: () => void
  private disposed = false
  private lifecycle = new AbortController()
  private request?: { controller: AbortController; dispatched: boolean }
  private loading?: { control: AbortController; done: Promise<void> }
  constructor(readonly sessionId: string) {}
  snapshot = () => this.state
  subscribe = (fn: () => void) => { this.listeners.add(fn); return () => { this.listeners.delete(fn) } }
  private set(changes: Partial<State>) {
    if (this.disposed) return
    this.state = { ...this.state, ...changes }
    this.listeners.forEach(fn => fn())
  }
  private setError(source: ErrorSource, error?: string) {
    if (this.disposed || (error === undefined && source !== this.errorSource)) return
    this.errorSource = error === undefined ? undefined : source
    if (error !== this.state.error) this.set({ error })
  }
  updateWorkbench(changes: Partial<WorkbenchDraft>) {
    this.set({ workbench: { ...this.state.workbench, ...changes } })
  }
  updateResultView(resultId: string, changes: Partial<ResultView>) {
    this.set({ resultViews: { ...this.state.resultViews,
      [resultId]: { ...(this.state.resultViews[resultId] ?? closedResult), ...changes } } })
  }
  updateExportOptions(scope: string, options: Options) {
    this.set({ exportOptions: { ...this.state.exportOptions, [scope]: options } })
  }
  updateExportOptionDrafts(scope: string, drafts: OptionDrafts) {
    this.set({ exportOptionDrafts: { ...this.state.exportOptionDrafts, [scope]: drafts } })
  }
  private url(action: string, fields: Record<string, string> = {}, upload = false) {
    return api(this.sessionId, action, fields, upload)
  }
  refreshCatalog = async (force = false) => {
    if (this.disposed || (this.state.connection.status === 'ready' && !force)) return
    if (this.loading) return this.loading.done
    const control = new AbortController()
    const signal = AbortSignal.any([control.signal, this.lifecycle.signal])
    const done = json<Catalog>(this.url('catalog'), { signal }).then(catalog => {
      if (!signal.aborted) this.set({ catalog, connection: { status: 'ready', version: catalog.version } })
    }).catch(error => {
      if (!signal.aborted) this.set({ catalog: undefined,
        connection: { status: 'failed', code: requestIssue(error, 'docwen_unavailable') } })
    }).finally(() => { if (this.loading?.control === control) this.loading = undefined })
    this.loading = { control, done }
    this.set({ connection: { status: 'checking' } })
    return done
  }
  refreshResults = (signal = this.lifecycle.signal) => this.fetchResults(signal)
  moreResults = () => {
    const before = this.state.resultsCursor
    if (before) return this.fetchResults(this.lifecycle.signal, before)
  }
  private async fetchResults(signal: AbortSignal, before?: string): Promise<boolean> {
    const revision = this.revision
    const sequence = ++this.resultSequence
    const isCurrent = () => !this.disposed && !signal.aborted &&
      revision === this.revision && sequence === this.resultSequence
    const end = this.state.resultsCursor
    if (!isCurrent()) return false
    this.pendingResultFetches++
    try {
      const results = before ? [...this.state.results] : []
      const seen = new Set(results.map(result => result.id))
      const cursors = new Set<string>()
      let next = before
      do {
        const page = await json<ResultPage>(this.url('list', next ? { before: next } : {}), { signal })
        if (!isCurrent()) return false
        for (const result of page.results) {
          if (seen.has(result.id)) continue
          seen.add(result.id)
          results.push(result)
        }
        next = page.next
        if (!next || before || !this.olderPagesLoaded || (end && cursorReached(next, end))) break
        if (cursors.has(next)) throw new Error('Repeated results cursor.')
        cursors.add(next)
      } while (true)
      // Revisit loaded pages from the head so deleted results disappear and
      // inserts that cross page boundaries leave one continuous list.
      if (before) this.olderPagesLoaded = true
      else if (!results.length) this.olderPagesLoaded = false
      this.set({ results, resultsCursor: next, jobs: reconcile(this.state.jobs, results) })
      this.setError('results')
      return true
    } catch (error) {
      if (isCurrent()) this.setError('results', requestIssue(error))
      return false
    } finally {
      this.pendingResultFetches--
    }
  }
  refreshAttachments = async (signal = AbortSignal.any([this.lifecycle.signal, AbortSignal.timeout(15_000)])) => {
    const sequence = ++this.attachmentSequence
    const isCurrent = () => !signal.aborted && !this.disposed && sequence === this.attachmentSequence
    try {
      const attachments = await json<Attachment[]>(this.url('attachments'), { signal })
      if (isCurrent()) {
        this.set({ attachments })
        this.setError('attachments')
      }
    } catch (error) { if (isCurrent()) this.setError('attachments', requestIssue(error)) }
  }
  watchStatus = () => {
    if (this.disposed) return () => {}
    if (++this.statusWatchers === 1) {
      const control = new AbortController()
      let timer: ReturnType<typeof setTimeout> | undefined
      const poll = async () => {
        await this.refreshActive(control.signal)
        if (!control.signal.aborted)
          timer = setTimeout(poll, this.state.active || this.state.running ? 800 : 6000)
      }
      this.stopStatusPoll = () => {
        control.abort()
        clearTimeout(timer)
      }
      void poll()
    }
    let watching = true
    return () => {
      if (!watching || this.disposed) return
      watching = false
      if (--this.statusWatchers === 0) {
        this.stopStatusPoll?.()
        this.stopStatusPoll = undefined
      }
    }
  }
  refreshActive = async (signal: AbortSignal) => {
    const generation = ++this.sequence
    const isCurrent = () => !signal.aborted && !this.disposed && generation === this.sequence
    try {
      const { active, resultRevision, cleanupPending } = await json<SessionStatus>(this.url('status'), { signal })
      if (!isCurrent()) return
      if (typeof resultRevision !== 'string') throw new Error('Missing result revision.')
      if (active || this.state.active || cleanupPending !== this.state.cleanupPending) this.set({ active, cleanupPending })
      this.setError('status')
      if (resultRevision !== this.observedResultRevision && !this.state.running && !this.pendingResultFetches &&
        await this.refreshResults(signal) && isCurrent()) this.observedResultRevision = resultRevision
    } catch (error) {
      if (isCurrent()) this.setError('status', requestIssue(error))
    }
  }
  toggle(reply: Reply) {
    const existing = this.state.replies
    this.set({ replies: existing.some(r => r.id === reply.id) ? existing.filter(r => r.id !== reply.id) : [...existing, reply] })
  }
  moveReply(index: number, delta: number) { this.set({ replies: shifted(this.state.replies, index, delta) }) }
  private async savedResult(taskId: string, signal: AbortSignal): Promise<Result | undefined> {
    if (signal.aborted) return
    try {
      const saved = await json<Result>(this.url('result', { resultId: taskId }), {
        signal: AbortSignal.any([signal, AbortSignal.timeout(5_000)]),
      })
      if (!signal.aborted && saved?.id === taskId && hasPrimary(saved)) return saved
    } catch { /* A missing or unavailable result does not prove the task failed. */ }
  }
  private acceptResult(result: Result) {
    this.revision++
    if (result.warnings?.includes('cleanup_pending')) {
      this.set({ cleanupPending: true })
      result = { ...result, warnings: result.warnings.filter(warning => warning !== 'cleanup_pending') }
    }
    // A recovered task can predate the current page, and two tasks can finish in one millisecond.
    const results = this.state.results.filter(r => r.id !== result.id)
    const time = result.created ? Date.parse(result.created) : Number.MIN_SAFE_INTEGER
    const position = results.findIndex(other => {
      const otherTime = other.created ? Date.parse(other.created) : Number.MIN_SAFE_INTEGER
      return otherTime < time || (otherTime === time && other.id < result.id)
    })
    results.splice(position === -1 ? results.length : position, 0, result)
    this.set({ results })
  }
  submit = async (jobs: Job[]) => {
    if (hasUnconfirmedJobs(this.state.jobs)) return
    await this.runJobs(jobs)
  }
  stopChecking(taskId: string) {
    if (this.state.running || this.state.active || this.state.deleting) return
    this.set({ jobs: this.state.jobs.map(job =>
      job.status === 'uncertain' && job.taskId === taskId ? finish(job, 'dismissed') : job) })
  }
  retry = (taskId?: string) => this.runJobs(this.state.jobs, true, taskId)
  private async runJobs(jobs: Job[], retry = false, retryId?: string) {
    if (this.disposed || this.state.running || this.state.active || (retry && this.state.deleting) ||
        this.state.connection.status === 'failed' || this.state.connection.status === 'checking') return
    const eligible = (job: Job) => (retryId === undefined || retryId === job.taskId) &&
      (job.status === 'queued' || (retry && (job.status === 'failed' || job.status === 'uncertain')))
    if (!jobs.some(eligible)) return
    const queue = [...jobs]
    this.errorSource = undefined
    this.set({ jobs: queue, running: true, stopping: false, error: undefined })
    try {
      for (let index = 0; index < queue.length; index++) {
        if (this.disposed || !eligible(queue[index])) continue
        const beforeRetry = queue[index]
        const cancelledBeforeDispatch = () => beforeRetry.status === 'uncertain' ? beforeRetry : finish(queue[index], 'cancelled')
        if (this.state.stopping) { queue[index] = cancelledBeforeDispatch(); continue }
        const previousId = retry ? queue[index].taskId : undefined
        const taskId = previousId ?? identifier()
        const request = { controller: new AbortController(), dispatched: false }
        this.request = request
        const signal = AbortSignal.any([this.lifecycle.signal, request.controller.signal])
        queue[index] = { ...beforeRetry, taskId, status: 'running', error: undefined }
        this.set({ jobs: [...queue], busyId: taskId })
        try {
          // Read back the exact attempt before a manual retry. If the result appears
          // between this lookup and the POST, the host also fences the same ID.
          let result = previousId ? await this.savedResult(taskId, signal) : undefined
          // A list refresh can finish while the direct lookup is in flight.
          if (!result && previousId) result = this.state.results.find(row => row.id === previousId && hasPrimary(row))
          if (!result && this.state.stopping) {
            queue[index] = cancelledBeforeDispatch()
            continue
          }
          if (!result) {
            signal.throwIfAborted()
            const { body, multipart } = wireIntent(queue[index].intent)
            request.dispatched = true
            result = await json<Result>(this.url('run', { taskId }, multipart), {
              method: 'POST', headers: multipart ? { 'x-docwen-dsh': '1' } : { 'x-docwen-dsh': '1', 'content-type': 'application/json' },
              body, signal,
            })
            if (result?.id !== taskId || !hasPrimary(result)) throw new Error('DocWen returned an unexpected task result.')
          }
          this.acceptResult(result)
          queue[index] = finish(queue[index], 'done', taskId)
        } catch (error) {
          const connectionIssue = request.dispatched && error instanceof HttpFailure && error.code &&
            runConnectionStatuses.get(error.code) === error.status ? error.code : undefined
          const saved = await this.savedResult(taskId, this.lifecycle.signal)
          if (saved) {
            this.acceptResult(saved)
            queue[index] = finish(queue[index], 'done', taskId)
          } else if (beforeRetry.status === 'uncertain') {
            // Even a definite rejection or cancellation can precede the host's saved-ID
            // check. Only a matching result confirms the outcome of the earlier POST.
            queue[index] = { ...beforeRetry, error: 'result_unconfirmed' }
          } else if (error instanceof HttpFailure && error.code === 'request_cancelled') {
            queue[index] = finish(queue[index], 'cancelled')
          } else {
            const rejected = !!connectionIssue || error instanceof HttpFailure && (
              [400, 403, 404, 413, 422].includes(error.status) ||
              error.code === 'task_timeout' || error.code === 'task_busy'
            )
            queue[index] = { ...queue[index], status: rejected ? 'failed' : 'uncertain',
              error: requestIssue(error, rejected ? 'operation_failed' : 'result_unconfirmed') }
          }
          if (connectionIssue) {
            this.loading?.control.abort()
            this.loading = undefined
            this.set({ catalog: undefined, connection: { status: 'failed', code: connectionIssue } })
            break
          }
        } finally {
          this.request = undefined
          ++this.sequence
          this.set({ busyId: undefined, active: null, jobs: [...queue] })
        }
      }
    } finally { this.set({ running: false, stopping: false, jobs: reconcile(queue, this.state.results) }) }
  }
  cancel = async () => {
    const taskId = this.state.busyId ?? this.state.active?.id
    if (!taskId || this.state.stopping) return
    this.set({ stopping: true })
    if (this.request && !this.request.dispatched) {
      this.request.controller.abort()
      return
    }
    try {
      const result = await this.post('cancel', { taskId })
      if (!result.ok) {
        // The upload may still be arriving at the host, before a task is registered.
        if (this.state.busyId === taskId) this.request?.controller.abort()
        await this.refreshResults()
      }
      this.setError('request')
    } catch (error) { this.setError('request', requestIssue(error)); this.set({ stopping: false }) }
    finally { if (!this.state.running) this.set({ stopping: false }) }
  }
  async remove(resultId: string) {
    if (this.state.running || this.state.deleting) return
    this.set({ deleting: resultId })
    try {
      const data = await this.post('delete', { resultId })
      if (!data.ok) throw new Error('DocWen HTTP: delete failed.')
      this.revision++
      const resultViews = { ...this.state.resultViews }
      delete resultViews[resultId]
      const draft = this.state.workbench
      const items = draft.items.filter(item => item.source.kind !== 'result' || item.source.resultId !== resultId)
      const preview = items.some(item => item.key === draft.preview) ? draft.preview : ''
      this.set({
        results: this.state.results.filter(r => r.id !== resultId), resultViews,
        jobs: this.state.jobs.filter(job => job.taskId !== resultId),
        workbench: items.length === draft.items.length ? draft : { ...draft, items, preview },
      })
      if (data.warning === 'cleanup_pending') this.set({ cleanupPending: true })
      this.setError('request')
    } catch (error) { this.setError('request', requestIssue(error)) }
    finally { this.set({ deleting: undefined }) }
  }
  private post(action: string, params: unknown) {
    return json<{ ok: boolean; warning?: string }>(this.url(action), { method: 'POST',
      headers: { 'content-type': 'application/json', 'x-docwen-dsh': '1' }, body: JSON.stringify(params), signal: this.lifecycle.signal })
  }
  dispose() {
    this.disposed = true
    this.stopStatusPoll?.()
    this.stopStatusPoll = undefined
    this.statusWatchers = 0
    this.lifecycle.abort()
    this.listeners.clear()
    this.state = initialState()
  }
}
