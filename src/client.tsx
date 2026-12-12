import { useCallback, useEffect, useId, useRef, useState, useSyncExternalStore, type ComponentType } from 'react'
import type { DocumentSection, Result, ResultFile } from './documents.js'
import { api, available, chineseName, EXPORT, json, resultItem, resultTime, savedResultTitle, type Catalog, type Job, type Options, type Reply, type Text } from './client-model.js'
import { checkOptionAvailability, OperationOptions } from './client-options.js'
import { issueMessage, requestIssue } from './client-messages.js'
import { closedResult, hasUnconfirmedJobs, isRunConnectionIssue, SessionBinding } from './client-session.js'
import { FilePreview, Workbench } from './client-workbench.js'
import { ClientStyles } from './client-styles.js'
import { hasMarkdownCompanionFiles } from './result-links.js'

export const name = 'docwen-dsh-client'
export const inject = ['slots', 'locale', 'remote']
interface Locale {
  getLocale(): { active: string }
  resolveText(value: { en: string; zh: string }): string
  subscribe(fn: () => void): () => void
}
type Scope = { binding: SessionBinding; locale: Locale }
type Composer = { insertQuote(markdown: string): boolean }
type View = Scope & { inputActions?: Composer }
interface Client {
  locale: Locale
  remote: { $on(event: 'api-session/removed', listener: (sessionId: string) => void): () => void }
  slots: {
    inject(slot: string, install: () => unknown): void
    register<Props>(definition: {
      name: string; id: string; order: number; label?: string
      inject(sessionId: string): Scope
    }, component: ComponentType<Props>): unknown
  }
  effect(callback: () => () => void, label: string): void
}
function useText(locale: Locale): Text {
  const subscribe = useCallback((fn: () => void) => locale.subscribe(fn), [locale])
  const active = useSyncExternalStore(subscribe, () => locale.getLocale().active)
  return useCallback((en, zh) => locale.resolveText({ en, zh: chineseName(zh, active) }), [locale, active])
}
function useBinding(binding: SessionBinding) { return useSyncExternalStore(binding.subscribe, binding.snapshot) }
function ConnectionNotice({ connection, retry, t }: {
  connection: ReturnType<SessionBinding['snapshot']>['connection']; retry(): void; t: Text
}) {
  if (connection.status === 'failed') return <div data-docwen-connection="failed">
    <p role="alert">{issueMessage(connection.code, t, 'docwen_unavailable')}</p>
    <a href={t('https://github.com/ZHYX91/docwen-dsh#readme',
      'https://github.com/ZHYX91/docwen-dsh/blob/main/README.zh-CN.md#安装并检查连接')} target="_blank" rel="noopener noreferrer">
      {t('Setup guide', '查看安装说明')}</a>{' '}
    <button type="button" onClick={retry}>{t('Check again', '重新检查')}</button>
  </div>
  return <p role="status" data-docwen-connection={connection.status}>
    {connection.status === 'ready'
      ? t('DocWen is connected.', '已连接到 DocWen · 博文简记。')
      : t('Checking connection to DocWen…', '正在检查与 DocWen · 博文简记 的连接…')}
    {connection.status === 'ready' && connection.version ? ' ' + connection.version : ''}
  </p>
}
const previewStyle = { maxHeight: '14rem', overflow: 'auto', whiteSpace: 'pre-wrap' } as const
function ExportForm({ binding, catalog, replies, t, scope = 'combined' }: { binding: SessionBinding; catalog: Catalog; replies: Reply[]; t: Text; scope?: string }) {
  const cap = catalog.capabilities.find(c => c.capability_id === EXPORT && available(c))
  const state = useBinding(binding)
  const options = state.exportOptions[scope] ?? (cap?.options_schema.properties?.proofread ? { proofread: {} } : {})
  const setOptions = (options: Options) => binding.updateExportOptions(scope, options)
  const drafts = state.exportOptionDrafts[scope] ?? {}
  if (!cap) return <p>{t('Markdown-to-Word export is unavailable in this DocWen installation.', '当前安装的博文简记未提供 Markdown 转 Word。')}</p>
  const availability = checkOptionAvailability(cap.options_schema, options, drafts)
  const blocked = availability.unavailable.length > 0 || !replies.length || hasUnconfirmedJobs(state.jobs)
  return <form onSubmit={e => {
    e.preventDefault()
    if (blocked) return
    void binding.submit([{ label: replies.map(r => r.label).join(' · '), status: 'queued', exportScope: scope,
      intent: { action: 'export', messageIds: replies.map(r => r.id), options } }])
  }}>
    <fieldset disabled={state.running || !!state.active || state.connection.status !== 'ready'}>
      <legend>{t('Word export', '导出 Word')}</legend>
      <OperationOptions schema={cap.options_schema} options={options} setOptions={setOptions} catalog={catalog} t={t} availability={availability}
        drafts={drafts} setDrafts={drafts => binding.updateExportOptionDrafts(scope, drafts)}/>
      <button type="submit" disabled={blocked}>{scope === 'combined' ? t('Export combined Word document','合编并导出 Word') : t('Export Word','导出 Word')}</button>
    </fieldset>
  </form>
}
interface ReplyInfo { label: string; previewAvailable: boolean }
interface ReplyPreview { markdown: string; imageCount: number }

function replyIssue(error: unknown, fallback: 'reply_lookup_failed' | 'reply_preview_failed') {
  const code = requestIssue(error, fallback)
  if (code === 'reply_unavailable' || code === 'session_unavailable') return code
  return fallback === 'reply_preview_failed' && code === 'reply_preview_too_large' ? code : fallback
}

function ReplyExport({ binding, messageId, t }: { binding: SessionBinding; messageId: string; t: Text }) {
  const state = useBinding(binding)
  const [info, setInfo] = useState<ReplyInfo>()
  const [infoError, setInfoError] = useState('')
  const [previewRequested, setPreviewRequested] = useState(false)
  const [preview, setPreview] = useState<ReplyPreview>()
  const [previewError, setPreviewError] = useState('')
  useEffect(() => {
    const ctrl = new AbortController()
    void json<ReplyInfo>(api(binding.sessionId, 'reply', { messageId }), { signal: ctrl.signal })
      .then(value => { if (!ctrl.signal.aborted) setInfo(value) })
      .catch(error => { if (!ctrl.signal.aborted) setInfoError(replyIssue(error, 'reply_lookup_failed')) })
    return () => ctrl.abort()
  }, [binding, messageId])
  useEffect(() => {
    if (!previewRequested) return
    const ctrl = new AbortController()
    void json<ReplyPreview>(api(binding.sessionId, 'preview', { messageId }), { signal: ctrl.signal })
      .then(value => { if (!ctrl.signal.aborted) setPreview(value) })
      .catch(error => { if (!ctrl.signal.aborted) setPreviewError(replyIssue(error, 'reply_preview_failed')) })
    return () => ctrl.abort()
  }, [binding, messageId, previewRequested])

  const unavailable = infoError || (previewError === 'reply_unavailable' || previewError === 'session_unavailable' ? previewError : '')
  if (unavailable) return <p role="alert">{issueMessage(unavailable, t)}</p>
  if (!info) return <p role="status">{t('Checking this reply…','正在检查这条回复…')}</p>

  const reply = { id: messageId, label: info.label }
  const selected = state.replies.some(r => r.id === messageId)
  return <>
    {info.previewAvailable ? <details onToggle={event => {
      if (event.currentTarget.open) setPreviewRequested(true)
    }}>
      <summary>{t('Preview reply','预览回复')}</summary>
      {previewRequested && !preview && !previewError && <p role="status">{t('Loading preview…','正在读取预览…')}</p>}
      {previewError && <p role="status">{issueMessage(previewError, t)}</p>}
      {preview && <>
        <pre style={previewStyle}>{preview.markdown}</pre>
        {preview.imageCount > 0 && <p>{preview.imageCount === 1 ? t('1 image referenced in this reply', '这条回复引用了 1 张图片')
          : t(`${preview.imageCount} images referenced in this reply`, `这条回复引用了 ${preview.imageCount} 张图片`)}</p>}
      </>}
    </details> : <p role="status">{issueMessage('reply_preview_too_large', t)}</p>}
    <label><input type="checkbox" checked={selected} onChange={() => binding.toggle(reply)}/>
      {t('Include in combined export in the DocWen panel', '加入 DocWen 会话面板的合编列表')}</label>
    {state.catalog && state.connection.status !== 'failed' && <ExportForm binding={binding} catalog={state.catalog}
      replies={[reply]} scope={'reply:' + messageId} t={t}/>}
  </>
}

function unconfirmedTaskMessage(t: Text) {
  return t('Check the earlier result or stop checking before starting another task in this conversation.',
    '请先核对上一项任务的结果，或停止核对，再在当前会话开始新任务。')
}
function StopChecking({ binding, taskId, t }: { binding: SessionBinding; taskId: string; t: Text }) {
  const [confirm, setConfirm] = useState(false)
  const state = useBinding(binding)
  const disabled = !!(state.running || state.active || state.deleting)
  return confirm ? <span>
    {t('The result may still appear in Saved results. Starting over could create a duplicate.',
      '原结果仍可能出现在已保存的结果中。重新处理可能产生重复文件。')}{' '}
    <button type="button" disabled={disabled} onClick={() => binding.stopChecking(taskId)}>
      {t('Stop checking', '确认停止核对')}</button>{' '}
    <button type="button" onClick={() => setConfirm(false)}>{t('Keep checking', '继续核对')}</button>
  </span> : <button type="button" disabled={disabled} onClick={() => setConfirm(true)}>{t('Stop checking…', '停止核对…')}</button>
}
function ExportAction({ binding, locale, messageId }: Scope & { messageId: string }) {
  const t = useText(locale)
  const state = useBinding(binding)
  const [open, setOpen] = useState(false)
  const [checkedTaskId, setCheckedTaskId] = useState<string>()
  const dialog = useRef<HTMLDialogElement>(null)
  const dialogTitle = useId()
  useEffect(() => {
    if (!open) return
    void binding.refreshCatalog()
    return binding.watchStatus()
  }, [binding, open])
  const checkedTask = checkedTaskId ? state.jobs.find(job => job.taskId === checkedTaskId) : undefined
  const job = checkedTask ?? state.jobs.find(job => job.exportScope === 'reply:' + messageId)
  const unconfirmed = state.jobs.filter(job => job.status === 'uncertain')
  const retryable = job?.status === 'failed' && isRunConnectionIssue(job.error) ? [...unconfirmed, job] : unconfirmed
  const canRetry = !state.running && !state.active && !state.deleting && state.connection.status === 'ready'
  const result = job?.resultId ? state.results.find(r => r.id === job.resultId) : undefined
  const primary = result?.files.find(f => f.id === result.primary)
  return <div>
    <button type="button" aria-haspopup="dialog" aria-expanded={open} onClick={() => {
      setCheckedTaskId(undefined)
      dialog.current?.showModal()
      setOpen(true)
    }}>{t('Export Word…','导出 Word…')}</button>
    <dialog ref={dialog} className="docwen-dsh" aria-labelledby={dialogTitle} onClose={event => setOpen(event.currentTarget.open)}
      style={{ boxSizing: 'border-box', width: 'min(36rem, calc(100vw - 2rem))',
        maxHeight: 'calc(100dvh - 2rem)', overflow: 'auto', margin: 'auto', overflowWrap: 'anywhere' }}>
      <header style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '1rem' }}>
        <h2 id={dialogTitle}>{t('Export reply to Word','将回复导出为 Word')}</h2>
        <button type="button" onClick={() => dialog.current?.close()}>{t('Close','关闭')}</button>
      </header>
      {open && <>
        <ClientStyles/>
        <ReplyExport key={JSON.stringify([binding.sessionId, messageId])} binding={binding} messageId={messageId} t={t}/>
        {state.connection.status !== 'ready' && <ConnectionNotice connection={state.connection}
          retry={() => void binding.refreshCatalog(true)} t={t}/>}
        {state.error && <p role="alert">{issueMessage(state.error, t)}</p>}
        {state.cleanupPending && <p role="status">{issueMessage('cleanup_pending', t)}</p>}
        {retryable.length > 0 && <div>
          {unconfirmed.length > 0 && <p role="status">{unconfirmedTaskMessage(t)}</p>}
          <ul>{retryable.map(task => <li key={task.taskId}>{task.label}{' '}
            <button type="button" disabled={!canRetry || !task.taskId} onClick={() => {
              if (!task.taskId) return
              setCheckedTaskId(task.taskId)
              void binding.retry(task.taskId)
            }}>{t('Check and retry this task','核对并重试此任务')}</button>
            {task.status === 'uncertain' && task.taskId && <StopChecking binding={binding} taskId={task.taskId} t={t}/>}
          </li>)}</ul>
        </div>}
        {job && <p role="status">{checkedTask && <>{checkedTask.label} · </>}{statusText(job, t)} {job.error && issueMessage(job.error, t)} {primary && result && <Download binding={binding} result={result} file={primary}/>}
          {job.status === 'running' && <button type="button" disabled={state.stopping} onClick={() => void binding.cancel()}>{t('Cancel','取消')}</button>}
        </p>}
        {primary && result && <ResultWarning result={result} t={t}/>}
      </>}
    </dialog>
  </div>
}
function statusText(job: Job, t: Text) {
  const statuses: Record<Job['status'], [string,string]> = { queued: ['Queued','等待中'], running: ['Running','处理中'],
    done: ['Completed','已完成'], failed: ['Failed','失败'], uncertain: ['Result not confirmed','结果未确认'], dismissed: ['Stopped checking, outcome unknown','已停止核对，结果未知'], cancelled: ['Cancelled','已取消'] }
  return t(...statuses[job.status])
}
function ResultWarning({ result, t }: { result: Result; t: Text }) {
  if (!result.warnings.length) return null
  const code = result.warnings.includes('proofread_skipped') ? 'proofread_skipped' : 'saved_with_warnings'
  return <p role="status">{issueMessage(code, t)}</p>
}
function Download({ binding, result, file, label = file.path }: { binding: SessionBinding; result: Result; file: ResultFile; label?: string }) {
  return <a download style={{ overflowWrap: 'anywhere' }} href={api(binding.sessionId, 'file', { resultId: result.id, artifactId: file.id })}>{label}</a>
}
const sectionLabels = {
  entire: ['Entire document', '全文'], introduction: ['Introduction', '引言'], untitled: ['Untitled section', '无标题章节'],
} satisfies Record<string, [string, string]>
function DocumentSections({ binding, result, inputActions, t, index, select }: {
  binding: SessionBinding; result: Result; inputActions?: Composer; t: Text; index: number; select(index: number): void
}) {
  const [sections, setSections] = useState<DocumentSection[]>()
  const [error, setError] = useState('')
  const [feedback, setFeedback] = useState<'added' | 'failed'>()
  useEffect(() => {
    const ctrl = new AbortController()
    void json<DocumentSection[]>(api(binding.sessionId, 'sections', { resultId: result.id }), { signal: ctrl.signal })
      .then(v => { if (!ctrl.signal.aborted) setSections(v) })
      .catch(e => { if (!ctrl.signal.aborted) setError(requestIssue(e, 'sections_unavailable')) })
    return () => ctrl.abort()
  }, [binding, result.id])
  if (error) return <p role="alert">{issueMessage(error, t, 'sections_unavailable')}</p>
  if (!sections) return <p role="status">{t('Loading sections…', '正在读取章节…')}</p>
  const section = sections[index] ?? sections[0]
  return <div>
    {section && <>
      <label>{t('Section','章节')} <select aria-label={t('Section','章节')} value={section === sections[index] ? index : 0} onChange={e => { select(Number(e.target.value)); setFeedback(undefined) }}>
        {sections.map((s,i) => <option key={i} value={i}>{'title' in s ? s.title : t(...sectionLabels[s.label])}</option>)}</select></label>
      <pre style={previewStyle}>{section.markdown}</pre>
      {inputActions && <>
        {section.draftMarkdown !== undefined && <p>{t('Only the section text is added to the draft. Download all files (ZIP) for the images.', '这里只会把文字加入草稿。图片可在「下载完整结果（ZIP）」中获取。')}</p>}
        <button type="button" disabled={section.draftMarkdown?.trim() === ''}
          onClick={() => setFeedback(inputActions.insertQuote(section.draftMarkdown ?? section.markdown) ? 'added' : 'failed')}>
          {t('Add section to draft','将所选章节加入草稿')}</button>
      </>}
    </>}
    {!section && <p>{issueMessage('sections_unavailable', t)}</p>}
    {feedback && <p role="status">{feedback === 'added'
      ? t('Added to the conversation draft.', '已添加到对话草稿。')
      : t('The draft could not accept this section. Click the draft, then try again.', '无法将该章节加入草稿。请先点一下草稿输入框，再重试。')}</p>}
  </div>
}
function ResultRow({ binding, result, inputActions, t }: {
  binding: SessionBinding; result: Result; inputActions?: Composer; t: Text
}) {
  const { running, deleting, resultViews } = useBinding(binding)
  const { expanded, imageId, sectionIndex } = resultViews[result.id] ?? closedResult
  const [confirm, setConfirm] = useState(false)
  const primary = result.files.find(f => f.id === result.primary)
  const images = result.files.filter(f => ['image/png','image/jpeg','image/gif','image/webp','image/bmp'].includes(f.media))
  const image = images.find(f => f.id === imageId)
  const timestamp = resultTime(result.created, t)
  const markdownWithCompanions = hasMarkdownCompanionFiles(result)
  const archive = <a download href={api(binding.sessionId, 'archive', { resultId: result.id })}>{t('Download all files (ZIP)','下载完整结果（ZIP）')}</a>
  return <li>
    {primary ? <>{markdownWithCompanions
      ? <><span style={{ overflowWrap: 'anywhere' }}>{primary.path}</span> · {archive}</>
      : <Download binding={binding} result={result} file={primary}/>}
      {' · '}{timestamp ? <time dateTime={result.created}>{timestamp}</time> : t('Time not recorded', '未记录时间')}{' '}
      <button type="button" aria-expanded={expanded} onClick={() => binding.updateResultView(result.id, { expanded: !expanded })}>{t('Open result','打开结果')}</button></>
      : <span>{t('Cannot open this saved result. Check the backup before deleting it.', '无法打开此结果。请先核对备份，再决定是否删除。')}</span>}{' '}
    <small style={{ overflowWrap: 'anywhere' }} title={result.id}>
      {expanded || !primary ? t('Result ID', '结果 ID') + ' ' + result.id : '#' + result.id.slice(-8)}
    </small>{' '}
    <button type="button" disabled={running || !!deleting} onClick={() => setConfirm(!confirm)}>{t('Delete…','删除…')}</button>
    {confirm && <p>{t('Delete this saved result and its files?', '删除这份结果及其全部文件？')}{' '}
      <button type="button" disabled={running || !!deleting} onClick={() => { setConfirm(false); void binding.remove(result.id) }}>{t('Delete result', '确认删除')}</button>{' '}
      <button type="button" onClick={() => setConfirm(false)}>{t('Keep','保留')}</button></p>}
    {expanded && primary && <div>
      <p>{savedResultTitle(result.label, t)}</p>
      {!markdownWithCompanions && archive}
      {result.files.length > 1 && <ul>{result.files.map(f => <li key={f.id}>
        <Download binding={binding} result={result} file={f}
          label={markdownWithCompanions && f.id === primary.id ? t('Download Markdown only', '仅下载 Markdown') : undefined}/>
      </li>)}</ul>}
      {primary.media === 'text/markdown' && <DocumentSections binding={binding} result={result} inputActions={inputActions} t={t}
        index={sectionIndex} select={sectionIndex => binding.updateResultView(result.id, { sectionIndex })}/>}
      {images.length > 0 && <label>{t('Preview image', '预览图片')} <select aria-label={t('Preview image', '预览图片')} value={imageId}
        onChange={e => binding.updateResultView(result.id, { imageId: e.target.value })}>
        <option value="">{t('Choose an image…', '选择图片…')}</option>
        {images.map(f => <option key={f.id} value={f.id}>{f.path}</option>)}
      </select></label>}
      {image && <ResultPreview key={image.id} result={result} file={image} binding={binding} t={t}/>}
    </div>}
    {primary && <ResultWarning result={result} t={t}/>}
  </li>
}
function ResultPreview({ result, file, binding, t }: { result: Result; file: ResultFile; binding: SessionBinding; t: Text }) {
  const [item] = useState(() => resultItem(result, file))
  return <FilePreview item={item} sessionId={binding.sessionId} t={t}/>
}
function Panel({ binding, locale, inputActions }: View) {
  const state = useBinding(binding)
  const t = useText(locale)
  const busy = state.running || !!state.active
  const workbench = useRef<HTMLDivElement>(null)
  const savedResults = useRef<HTMLHeadingElement>(null)
  const [selectingSection, setSelectingSection] = useState(false)
  const isReady = state.connection.status === 'ready'
  const unconfirmed = hasUnconfirmedJobs(state.jobs)
  const waiting = state.jobs.some(job => job.status === 'queued')
  const showWorkbench = !!state.catalog && state.connection.status !== 'failed'
  const hasDocument = state.results.some(result => result.files.some(file => file.id === result.primary && file.media === 'text/markdown'))
  useEffect(() => {
    const ctrl = new AbortController()
    void binding.refreshCatalog()
    void binding.refreshAttachments(ctrl.signal)
    const stopWatching = binding.watchStatus()
    return () => { ctrl.abort(); stopWatching() }
  }, [binding])
  const p = state.active?.progress
  const percent = typeof p === 'number' ? p : p?.total ? Math.round(100 * (p.completed ?? 0) / p.total) : undefined
  return <div className="docwen-dsh" data-docwen-panel="">
    <ClientStyles/>
    <ConnectionNotice connection={state.connection} retry={() => void binding.refreshCatalog(true)} t={t}/>
    {state.error && <p role="alert">{issueMessage(state.error, t)}</p>}
    {state.cleanupPending && <p role="status">{issueMessage('cleanup_pending', t)}</p>}
    <div className="docwen-dsh-actions">
      {(showWorkbench || hasDocument) && <button type="button" onClick={() => {
        setSelectingSection(true)
        if (hasDocument) savedResults.current?.focus()
        else workbench.current?.focus()
      }}>{t('Choose a document section', '从文档选段')}</button>}
      {showWorkbench && <button type="button" onClick={() => {
        setSelectingSection(false)
        workbench.current?.focus()
      }}>{t('Convert or process files', '转换或处理文件')}</button>}
      <button type="button" onClick={() => savedResults.current?.focus()}>{t('Saved results', '已保存的结果')}</button>
      {isReady && <button type="button" onClick={() => {
        void binding.refreshCatalog(true); void binding.refreshResults(); void binding.refreshAttachments(AbortSignal.timeout(15000))
      }}>{t('Refresh', '刷新')}</button>}
    </div>
    {unconfirmed && <p role="status">{unconfirmedTaskMessage(t)}{' '}
      <button type="button" disabled={busy || !!state.deleting || !isReady} onClick={() => void binding.retry()}>
        {t('Check and retry unfinished items','核对并重试未完成项')}
      </button>
    </p>}
    {state.replies.length > 0 && <fieldset><legend>{t('Selected replies','待合编回复')}</legend>
      <ol>{state.replies.map((r,i) => <li key={r.id}>{r.label}{' '}
        <button type="button" disabled={!i} onClick={() => binding.moveReply(i,-1)}>{t('Up','上移')}</button>{' '}
        <button type="button" disabled={i === state.replies.length - 1} onClick={() => binding.moveReply(i,1)}>{t('Down','下移')}</button>{' '}
        <button type="button" onClick={() => binding.toggle(r)}>{t('Remove','移除')}</button>
      </li>)}</ol>
      {state.catalog && showWorkbench && <ExportForm binding={binding} catalog={state.catalog} replies={state.replies} t={t}/>}
    </fieldset>}
    {state.catalog && showWorkbench && <div ref={workbench} tabIndex={-1} role="region" aria-label={t('File processing', '文件处理')} data-docwen-workbench="">
      <Workbench binding={binding} catalog={state.catalog} results={state.results} attachments={state.attachments}
        busy={busy || !isReady} selectingSection={selectingSection} t={t}/>
    </div>}
    {busy && (state.active?.phase === 'awaiting_exit'
      ? <p role="status">{t('Waiting for DocWen to stop…', '正在等待博文简记停止…')}</p>
      : <p role="status">{t('Processing…','正在处理…')} <progress value={percent} max={100}/>{' '}
        <button type="button" disabled={state.stopping} onClick={() => void binding.cancel()}>{t('Cancel','取消')}</button></p>)}
    {state.jobs.length > 0 && <div><ul>{state.jobs.map((job,i) => <li key={job.taskId ?? i}>{job.label} · {statusText(job,t)} {job.error && issueMessage(job.error, t)}
      {job.status === 'uncertain' && job.taskId && <StopChecking binding={binding} taskId={job.taskId} t={t}/>}</li>)}</ul>
      {!unconfirmed && (waiting || state.jobs.some(job => job.status === 'failed')) && <button type="button" disabled={busy || !!state.deleting || !isReady}
        onClick={() => void binding.retry()}>{waiting ? t('Resume unfinished items','继续处理未完成项') : t('Retry failed items','重试失败项')}</button>}</div>}
    <h4 ref={savedResults} tabIndex={-1} data-docwen-results="">{t('Saved results','已保存的结果')}</h4>
    {selectingSection && hasDocument && <p>{t('Open a Markdown result, then choose the section to add to your draft.',
      '打开一份 Markdown 结果，选择要加入草稿的章节。')}</p>}
    {state.results.length > 0 ? <ul>{state.results.map(result =>
      <ResultRow key={result.id} binding={binding} result={result} t={t} inputActions={inputActions}/>)}</ul>
      : <p>{t('Completed files will appear here.', '处理完成的文件会显示在这里。')}</p>}
    {state.resultsCursor && <button type="button" onClick={() => void binding.moreResults()}>
      {t('Load older results','载入更早的结果')}</button>}
  </div>
}
export function apply(ctx: Client): void {
  // The browser views may all unmount while the Host session still owns unsent inputs.
  const sessions = new Map<string, SessionBinding>()
  const bind = (sessionId: string): Scope => {
    let binding = sessions.get(sessionId)
    if (!binding) {
      binding = new SessionBinding(sessionId)
      sessions.set(sessionId, binding)
    }
    return { binding, locale: ctx.locale }
  }
  ctx.effect(() => {
    const unsubscribe = ctx.remote.$on('api-session/removed', sessionId => {
      const binding = sessions.get(sessionId)
      sessions.delete(sessionId)
      binding?.dispose()
    })
    return () => {
      unsubscribe()
      sessions.forEach(binding => binding.dispose())
      sessions.clear()
    }
  }, 'docwen-dsh: release session UI')
  ctx.slots.inject('conversation.chat.assistant-actions', () => ctx.slots.register({
    name: 'conversation.chat.assistant-actions', id: 'docwen-dsh-export', order: 30, inject: bind,
  }, ExportAction))
  ctx.slots.inject('conversation.session.panel.section', () => ctx.slots.register({
    name: 'conversation.session.panel.section', id: 'docwen-dsh', order: 40, label: 'DocWen', inject: bind,
  }, Panel))
}
