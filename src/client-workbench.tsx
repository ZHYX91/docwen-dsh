import { useEffect, useState, useSyncExternalStore } from 'react'
import type { Result } from './documents.js'
import { checkOptionAvailability, OperationOptions } from './client-options.js'
import { issueMessage, requestIssue } from './client-messages.js'
import { api, attachmentChoices, available, capName, compatible, fileMedia, HttpFailure, identifier, IMPORT, itemLabel, jobsFor, LAYOUT_MERGE, resultItem, savedFileOption, savedResultTitle, shifted, sourceSlot, workbenchOptions,
  type Attachment, type Catalog, type Item, type Options, type Text } from './client-model.js'
import { hasUnconfirmedJobs, type SessionBinding } from './client-session.js'
import { MAX_PREVIEW } from './limits.js'

const raster = new Set(['image/png', 'image/gif', 'image/jpeg', 'image/webp', 'image/bmp'])
const plain = new Set(['text/markdown', 'text/plain'])
export function FilePreview({ sessionId, item, t }: { sessionId: string; item: Item; t: Text }) {
  const [view, setView] = useState<{ text?: string; image?: string; error?: string }>({})
  useEffect(() => {
    const controller = new AbortController()
    let objectUrl: string | undefined
    setView({})
    async function load() {
      const source = item.source
      let blob: Blob
      const limit = MAX_PREVIEW
      const tooLarge = new HttpFailure('', 413, 'preview_too_large')
      if (item.bytes !== undefined && item.bytes > limit) throw tooLarge
      if (source.kind === 'upload') blob = source.file
      else {
        let url: string
        if (source.kind === 'result') url = api(sessionId, 'file', { resultId: source.resultId, artifactId: source.artifactId })
        else if (source.kind === 'workspace') url = api(sessionId, 'source-preview', { kind: source.kind, path: source.path })
        else url = api(sessionId, 'source-preview', {
          kind: source.kind, attachmentId: source.attachmentId, attachmentName: source.attachmentName,
        })
        const response = await fetch(url, { signal: controller.signal })
        if (!response.ok) {
          const data = await response.json().catch(() => undefined)
          throw new HttpFailure('', response.status, typeof data?.code === 'string' ? data.code : undefined)
        }
        if (Number(response.headers.get('content-length')) > limit) throw tooLarge
        blob = await response.blob()
      }
      if (blob.size > limit) throw tooLarge
      if (controller.signal.aborted) return
      if (raster.has(item.media)) {
        objectUrl = URL.createObjectURL(blob)
        setView({ image: objectUrl })
      } else {
        const text = new TextDecoder('utf-8', { fatal: true }).decode(await blob.arrayBuffer())
        if (!controller.signal.aborted) setView({ text })
      }
    }
    void load().catch(error => { if (!controller.signal.aborted) setView({ error: requestIssue(error, 'preview_failed') }) })
    return () => { controller.abort(); if (objectUrl) URL.revokeObjectURL(objectUrl) }
  }, [sessionId, item])
  if (view.image) return <img style={{ maxWidth: '100%', maxHeight: '16rem' }} alt={item.label} src={view.image}/>
  if (view.error) return <p role="alert">{issueMessage(view.error, t, 'preview_failed')}</p>
  return <pre style={{ maxHeight: '15rem', overflow: 'auto', whiteSpace: 'pre-wrap' }}>{view.text ?? t('Loading…', '正在载入…')}</pre>
}

export function Workbench({ binding, catalog, attachments, results, busy, selectingSection, t }: {
  binding: SessionBinding; catalog: Catalog; attachments: Attachment[]; results: Result[]; busy: boolean; selectingSection: boolean; t: Text
}) {
  const state = useSyncExternalStore(binding.subscribe, binding.snapshot)
  const { items, path, selected, options, optionDrafts, preview } = state.workbench
  const setPath = (path: string) => binding.updateWorkbench({ path })
  const setOptions = (options: Options) => binding.updateWorkbench({ options })
  const choices = catalog.capabilities.filter(cap => compatible(cap, items))
  const operation = choices.find(c => c.capability_id === selected)
  const availability = operation && checkOptionAvailability(operation.options_schema, options, optionDrafts)
  const jobs = operation ? jobsFor(operation, items, options) : []
  const canRun = jobs.length > 0 && availability?.unavailable.length === 0 && !hasUnconfirmedJobs(state.jobs)
  const layout = items.some(i => ['application/vnd.ofd', 'application/vnd.ms-xpsdocument'].includes(i.media))
    && items.length >= 2 && items.every(i => ['application/vnd.ofd', 'application/vnd.ms-xpsdocument', 'application/pdf'].includes(i.media))
  const pdfMerge = catalog.capabilities.some(c => c.capability_id !== LAYOUT_MERGE && available(c) &&
    c.operation === 'merge' && c.output_media_types.includes('application/pdf') && sourceSlot(c)?.media_types.includes('application/pdf'))
  const mixed = catalog.capabilities.find(c => c.capability_id === LAYOUT_MERGE && available(c))
  const missingRoutes = [...new Set(items.map(i => i.media).filter(m => m !== 'application/pdf' &&
    !mixed?.input_shape.slots.find(s => s.role === 'source')?.media_types.includes(m)))]
    .map(m => (m === 'application/vnd.ofd' ? 'OFD' : 'XPS') + ' → PDF')
  function changeItems(next: Item[]) {
    const incompatible = selected && !catalog.capabilities.some(c => c.capability_id === selected && compatible(c, next))
    const suggestedImport = selectingSection && (!selected || incompatible) && next.length > 0
      ? catalog.capabilities.find(c => c.capability_id === IMPORT && compatible(c, next))
      : undefined
    binding.updateWorkbench({ items: next,
      ...(suggestedImport ? { selected: IMPORT, options: workbenchOptions(suggestedImport), optionDrafts: {} }
        : incompatible ? { selected: '', options: {}, optionDrafts: {} } : {}),
      ...(!next.some(item => item.key === preview) ? { preview: '' } : {}) })
  }
  const attachmentOptions = attachmentChoices(attachments, t)
  const attached = (id: string) => {
    const value = attachmentOptions.find(a => a.value === id)
    if (value) changeItems([...items, { key: identifier(), label: value.label, bytes: value.bytes,
      media: fileMedia(value.name, value.mediaType),
      source: { kind: 'attachment', attachmentId: value.id, attachmentName: value.name } }])
  }
  const saved = (id: string) => {
    if (!id) return
    const [resultId, artifactId]: string[] = JSON.parse(id)
    const result = results.find(r => r.id === resultId)
    const file = result?.files.find(f => f.id === artifactId)
    if (result && file) changeItems([...items, resultItem(result, file)])
  }
  return <fieldset disabled={busy}>
    <legend>{t('File processing', '转换或处理文件')}</legend>
    {selectingSection && <p>{t('Add a Word document, choose Word → Markdown and run the conversion. Open the saved result to choose a section.',
      '添加 Word 文档后，选择「Word → Markdown」并开始处理。打开已保存的结果，就能选择章节。')}</p>}
    {!items.length && !selectingSection && <p>{t('Choose files to see what you can do with them.', '先添加文件，查看可用操作。')}</p>}
    <p><label>{t('Local files', '本机文件')} <input type="file" multiple onChange={e => {
      const files = Array.from(e.target.files ?? [])
      changeItems([...items, ...files.map(file => ({ key: identifier(), label: file.name, media: fileMedia(file.name, file.type), bytes: file.size,
        source: { kind: 'upload' as const, file } }))])
      e.target.value = ''
    }}/></label></p>
    <form onSubmit={e => {
      e.preventDefault()
      const name = path.trim()
      if (!name) return
      changeItems([...items, { key: identifier(), label: name, media: fileMedia(name), source: { kind: 'workspace', path: name }}])
      setPath('')
    }}>
      <label>{t('Workspace file', '从当前项目添加文件')} <input value={path} placeholder={t('e.g. documents/report.docx', '例如 资料/报告.docx')}
        onChange={e => setPath(e.target.value)}/></label> <button type="submit" disabled={!path.trim()}>{t('Add', '添加')}</button>
    </form>
    <p><label>{t('Session attachment', '会话附件')} <select aria-label={t('Session attachment', '会话附件')}
      disabled={!attachments.length} value="" onChange={e => attached(e.target.value)}>
      <option value="">{attachments.length ? t('Choose an attachment…', '选择附件…') : t('No attachments yet', '暂无会话附件')}</option>
      {attachmentOptions.map(a => <option key={a.value} value={a.value}>{a.label}</option>)}</select></label>{' '}
      <button type="button" onClick={() => void binding.refreshAttachments()}>{t('Refresh attachments', '刷新附件')}</button></p>
    {results.length > 0 && <p><label>{t('Saved file', '已有结果文件')} <select aria-label={t('Saved file', '已有结果文件')} value="" onChange={e => saved(e.target.value)}>
      <option value="">{t('Choose a result…', '选择结果…')}</option>
      {results.map(r => <optgroup key={r.id} label={savedResultTitle(r.label, t)}>{r.files.map(f => {
        const option = savedFileOption(r, f, t)
        return <option key={f.id} value={option.value}>{option.label}</option>
      })}</optgroup>)}</select></label></p>}
    {items.length > 0 && <ol>{items.map((item, i) => <li key={item.key}>
      {itemLabel(item, t)} {' '}
      <button type="button" disabled={!i} onClick={() => changeItems(shifted(items, i, -1))}>{t('Up', '上移')}</button>{' '}
      <button type="button" disabled={i === items.length - 1} onClick={() => changeItems(shifted(items, i, 1))}>{t('Down', '下移')}</button>{' '}
      <button type="button" onClick={() => changeItems(items.filter(v => v.key !== item.key))}>{t('Remove', '移除')}</button>{' '}
      {(raster.has(item.media) || plain.has(item.media)) && <button type="button" aria-expanded={preview === item.key}
        onClick={() => binding.updateWorkbench({ preview: preview === item.key ? '' : item.key })}>{t('Preview', '预览')}</button>}
      {preview === item.key && <FilePreview item={item} sessionId={binding.sessionId} t={t}/>}
      </li>)}</ol>}
    {items.length > 0 && <form onSubmit={e => { e.preventDefault(); if (canRun) void binding.submit(jobs) }}>
      <label>{t('Operation', '操作')} <select aria-label={t('Operation', '操作')} value={operation?.capability_id ?? ''} onChange={e => {
        binding.updateWorkbench({ selected: e.target.value, options: workbenchOptions(choices.find(c => c.capability_id === e.target.value)), optionDrafts: {} })
      }}><option value="">{t('Choose an operation…', '选择操作…')}</option>
        {choices.map(c => <option key={c.capability_id} value={c.capability_id}>{capName(c, t)}</option>)}
      </select></label>
      {!choices.length && <p>{t('This DocWen installation offers no operation for this combination of files.',
        '这组文件没有匹配的操作。请换一种文件，或分开处理。')}</p>}
      {layout && !choices.some(c => c.capability_id === LAYOUT_MERGE || c.operation === 'merge' && c.output_media_types.includes('application/pdf')) &&
        <p>{t('Unavailable in this DocWen installation: ', '当前 DocWen 缺少可用操作：')}
          {pdfMerge ? missingRoutes.join(', ') : t('PDF merge','PDF 合并')}</p>}
      {operation && availability && <div key={operation.capability_id}>
        <OperationOptions t={t} schema={operation.options_schema} options={options} setOptions={setOptions} catalog={catalog} availability={availability}
          drafts={optionDrafts} setDrafts={optionDrafts => binding.updateWorkbench({ optionDrafts })}/>
        {!jobs.length && <p>{items.length < (sourceSlot(operation)?.min_items ?? 1)
          ? t('More source files are required.', '请再添加要处理的文件。')
          : t('Check the number, size and format of the selected files.', '请检查所选文件的数量、大小和格式。')}</p>}
        <button type="submit" disabled={!canRun}>{jobs.length > 1 ? t('Run batch', '批量处理') : t('Run', '开始处理')}</button>
      </div>}
    </form>}
  </fieldset>
}
