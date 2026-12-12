import { fitsInputSlots, matchInputSlots, type InputSlot } from './input-assignment.js'
import { attachmentKey, type InputRole } from './task-request.js'
import type { Result, ResultFile } from './documents.js'
import { MAX_DOCUMENT, MAX_FILES_PER_TASK, MAX_RESULT } from './limits.js'

export const EXPORT = 'convert.markdown_source.to_docx'
export const IMPORT = 'convert.docx.to_markdown'

export type Options = Record<string, unknown>
export interface OptionDrafts { [name: string]: string | OptionDrafts }
export type Text = (en: string, zh: string) => string

// Harness exposes one Chinese message slot. Respect the active script for the product name.
export function chineseName(message: string, locale: string): string {
  return /^zh[-_](?:Hant|TW|HK|MO)(?:[-_]|$)/iu.test(locale) ? message.replace('博文简记', '博文簡記') : message
}
export interface Schema {
  type?: string
  properties?: Record<string, Schema>
  required?: string[]
  default?: unknown
  enum?: (string | number)[]
  minimum?: number
  maximum?: number
  minItems?: number
  maxItems?: number
  items?: Schema
  'x-docwen-resource-kind'?: string
  'x-docwen-resource-target'?: string
}

export function parsePages(text: string, spec: Schema, t: Text): { value?: number[]; error: string } {
  const trimmed = text.trim()
  if (!trimmed) return { error: '' }
  const parts = trimmed.split(/[,，\s]+/)
  if (spec.maxItems !== undefined && parts.length > spec.maxItems)
    return { error: t(`Select at most ${spec.maxItems} pages.`, `最多选择 ${spec.maxItems} 页。`) }
  if (spec.minItems !== undefined && parts.length < spec.minItems)
    return { error: t(`Select at least ${spec.minItems} pages.`, `至少选择 ${spec.minItems} 页。`) }
  const numbers = parts.map(Number)
  const maximum = spec.items?.maximum
  if (maximum !== undefined && numbers.some(n => n > maximum))
    return { error: t(`Page numbers must not exceed ${maximum}.`, `页码不能超过 ${maximum}。`) }
  return parts.every(part => /^\d+$/.test(part)) &&
    numbers.every(n => Number.isSafeInteger(n) && n >= (spec.items?.minimum ?? 0)) && new Set(numbers).size === numbers.length
    ? { value: numbers, error: '' }
    : { error: t('Enter whole page numbers with no repeats, for example 1, 3, 4.', '请输入不同的整数页码，例如 1，3，4。') }
}

export interface Capability {
  capability_id: string
  availability: string
  input_shape: { slots: InputSlot[] }
  output_media_types: string[]
  options_schema: Schema
  operation: string
}
/** DSH section drafts and re-export consume CommonMark image references. */
export function workbenchOptions(capability?: Capability): Options {
  if (capability?.capability_id !== IMPORT) return {}
  const spec = capability.options_schema.properties ?? {}
  const options: Options = {}
  if (spec.preserve_resources?.type === 'boolean') options.preserve_resources = true
  if (spec.image_mode?.enum?.includes('file')) options.image_mode = 'file'
  if (spec.image_link_style?.enum?.includes('markdown_embed')) options.image_link_style = 'markdown_embed'
  return options
}
export interface Resource { id: string; name: string; target?: string; is_default?: boolean }
export interface Catalog { version?: string; capabilities: Capability[]; templates: Resource[]; numberingSchemes: Resource[]; optimizations: Resource[] }
export interface Attachment { id: string; name: string; mediaType: string; bytes?: number }
export type Source =
  | { kind: 'upload'; file: File }
  | { kind: 'workspace'; path: string }
  | { kind: 'attachment'; attachmentId: string; attachmentName: string }
  | { kind: 'result'; resultId: string; artifactId: string }
export interface Item { key: string; label: string; media: string; bytes?: number; source: Source; role?: InputRole; resultCreated?: string }
export interface Reply { id: string; label: string }
export type Intent =
  | { action: 'export'; messageIds: string[]; options: Options }
  | { action: 'process'; capabilityId: string; options: Options; inputs: Item[] }
export interface Job { label: string; intent: Intent; status: 'queued' | 'running' | 'done' | 'failed' | 'uncertain' | 'dismissed' | 'cancelled';
  error?: string; taskId?: string; resultId?: string; exportScope?: string }

export { fileMedia } from './media.js'
export function identifier(): string {
  return crypto.randomUUID?.() ?? '10000000-1000-4000-8000-100000000000'.replace(/[018]/g, ch =>
    (Number(ch) ^ (crypto.getRandomValues(new Uint8Array(1))[0] & (15 >> (Number(ch) / 4)))).toString(16))
}
export function attachmentChoices(attachments: Attachment[], t: Text) {
  const counts = new Map<string, number>()
  const positions = new Map<string, number>()
  for (const { name } of attachments) counts.set(name, (counts.get(name) ?? 0) + 1)
  return attachments.map(attachment => {
    const { id, name, bytes } = attachment
    let label = name
    if ((counts.get(name) ?? 0) > 1) {
      const position = (positions.get(name) ?? 0) + 1
      positions.set(name, position)
      const enSize = bytes === undefined ? '' : ', ' + bytes + ' B'
      const zhSize = bytes === undefined ? '' : '，' + bytes + ' 字节'
      label += t(' (#' + position + enSize + ')', '（第 ' + position + ' 个' + zhSize + '）')
    }
    return { ...attachment, value: attachmentKey(id, name), label }
  })
}
export function attachmentItem(attachment: Attachment & { label: string }): Item {
  return { key: identifier(), label: attachment.label, bytes: attachment.bytes, media: attachment.mediaType,
    source: { kind: 'attachment', attachmentId: attachment.id, attachmentName: attachment.name } }
}

export function savedResultTitle(label: string, t: Text): string {
  if (label === 'Conversation reply') return t(label, '会话回复')
  if (label === 'Conversation replies') return t(label, '合编会话回复')
  return label
}

const resultTimeOptions: Intl.DateTimeFormatOptions = {
  year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
  second: '2-digit', fractionalSecondDigits: 3, hourCycle: 'h23',
}
const resultTimeFormats = {
  en: new Intl.DateTimeFormat('en-US', resultTimeOptions),
  zh: new Intl.DateTimeFormat('zh-CN', resultTimeOptions),
}
export function resultTime(created: string | undefined, t: Text): string | undefined {
  if (!created) return
  const date = new Date(created)
  if (Number.isNaN(date.getTime())) return
  return resultTimeFormats[t('en', 'zh') === 'zh' ? 'zh' : 'en'].format(date)
}
function savedFileLabel(path: string, id: string, created: string | undefined, t: Text): string {
  const timestamp = resultTime(created, t) ?? t('Time not recorded', '未记录时间')
  return [path, '#' + id.slice(-8), timestamp].join(' · ')
}
export function savedFileOption(result: Result, file: ResultFile, t: Text) {
  return { value: JSON.stringify([result.id, file.id]), label: savedFileLabel(file.path, result.id, result.created, t) }
}
export function itemLabel(item: Item, t: Text): string {
  return item.source.kind === 'result' ? savedFileLabel(item.label, item.source.resultId, item.resultCreated, t) : item.label
}
export function resultItem(result: Result, file: ResultFile): Item {
  return { key: identifier(), label: file.path, media: file.media, bytes: file.bytes, resultCreated: result.created,
    source: { kind: 'result', resultId: result.id, artifactId: file.id } }
}
export function shifted<T>(values: T[], index: number, delta: number): T[] {
  const to = index + delta
  if (index < 0 || index >= values.length || to < 0 || to >= values.length) return values
  const copy = [...values]
  ;[copy[index], copy[to]] = [copy[to], copy[index]]
  return copy
}
export function sourceSlot(cap: Capability): InputSlot | undefined {
  return cap.input_shape.slots.find(s => s.role === 'source')
}
export function available(cap: Capability): boolean {
  return cap.availability === 'available' || cap.availability === 'limited'
}
export function compatible(cap: Capability, items: Item[]): boolean {
  if (!available(cap) || !sourceSlot(cap)) return false
  const slots = cap.input_shape.slots
  const chosen = matchInputSlots(slots, items)
  return !!chosen && (items.length === 0 || slots.every(slot =>
    slot.role === 'source' || slot.min_items === 0 || chosen.includes(slot)))
}
export function jobsFor(cap: Capability, items: Item[], options: Options): Job[] {
  if (!items.length || !compatible(cap, items)) return []
  const slots = cap.input_shape.slots
  const source = sourceSlot(cap)!
  const chosen = matchInputSlots(slots, items)!
  const sourcesOnly = chosen.every(slot => slot === source)
  const assigned = items.map((item, index) => chosen[index].role === 'source' && !item.role
    ? item : { ...item, role: chosen[index].role as InputRole })
  const independent = source.max_items === 1 && sourcesOnly
  const groups = independent ? assigned.map(item => [item]) : [assigned]
  if (groups.some(group => {
    const assignedSlots = matchInputSlots(slots, group)
    return !assignedSlots || !fitsInputSlots(slots, assignedSlots) ||
      group.length > MAX_FILES_PER_TASK || group.some(item => (item.bytes ?? 0) > MAX_DOCUMENT) ||
      group.reduce((size, item) => size + (item.bytes ?? 0), 0) > MAX_RESULT
  })) return []
  return groups.map(inputs => ({ label: inputs.map(i => i.label).join(', '), status: 'queued',
    intent: { action: 'process', capabilityId: cap.capability_id, options, inputs } }))
}
export function wireIntent(intent: Intent): { body: BodyInit; multipart: boolean } {
  if (intent.action === 'export') return { body: JSON.stringify(intent), multipart: false }
  const form = new FormData()
  let multipart = false
  const sources = intent.inputs.map(({ source, role }, index) => {
    const assignment = role ? { role } : {}
    if (source.kind !== 'upload') return { ...source, ...assignment }
    multipart = true
    const field = 'file' + index
    form.append(field, source.file, field)
    return { kind: 'upload', field, name: source.file.name, ...assignment }
  })
  const value = JSON.stringify({ action: 'process', capabilityId: intent.capabilityId, options: intent.options, sources })
  if (!multipart) return { body: value, multipart: false }
  form.append('intent', value)
  return { body: form, multipart: true }
}
export function api(sessionId: string, action: string, fields: Record<string, string> = {}, upload = false): string {
  return 'api/docwen-dsh' + (upload ? '/upload' : '') + '?' + new URLSearchParams({ ...fields, sessionId, action })
}
export class HttpFailure extends Error {
  constructor(message: string, readonly status: number, readonly code?: string) { super(message) }
}
export async function json<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, init)
  const data = await response.json()
  if (!response.ok) throw new HttpFailure(
    typeof data?.error === 'string' ? data.error : 'DocWen HTTP ' + response.status, response.status,
    typeof data?.code === 'string' ? data.code : undefined,
  )
  return data as T
}

export function capName(cap: Capability, t: Text): string {
  const id = cap.capability_id
  const names: Record<string, [string, string]> = {
    [EXPORT]: ['Markdown → Word','Markdown → Word'], [IMPORT]: ['Word → Markdown','Word → Markdown'],
    'validate.docx': ['Proofread Word (annotated copy)','校对 Word（批注副本）'],
    'validate.markdown': ['Proofread Markdown (report)','校对 Markdown（报告）'],
    'transform.markdown.heading_numbering': ['Change Markdown heading numbering','调整 Markdown 标题编号'],
    'merge.pdf.documents': ['Merge PDFs','合并 PDF'], 'merge.xlsx.tables': ['Merge spreadsheets','合并表格'],
    'merge.images.to_tiff': ['Merge images into TIFF','将多张图片合成 TIFF'],
    'split.pdf.every_page': ['Split PDF by page','逐页拆分 PDF'], 'split.pdf.partition': ['Split selected PDF pages','按页码拆分 PDF'],
    'convert.markdown_tables.to_csv': ['Extract Markdown tables as CSV','将 Markdown 表格提取为 CSV'],
  }
  const label = names[id]
  if (label) return t(...label)
  const opt = /^optimize\.([^.]+)\.([^.]+)\.to_(.+)$/.exec(id)
  if (opt) return (opt[1] === 'gongwen' ? t('Official document', '公文优化') : opt[1]) + ' · ' + opt[2].toUpperCase() + ' → ' + opt[3].toUpperCase()
  const convert = /^(?:convert|render)\.([^.]+)\.to_(.+)$/.exec(id)
  if (convert) return convert[1].toUpperCase() + ' → ' + convert[2].replaceAll('_',' ').toUpperCase()
  return id
}
