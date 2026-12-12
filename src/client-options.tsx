import { useId, useState, type ChangeEvent } from 'react'
import { allowedOcrChoice } from './task-request.js'
import type { Catalog, OptionDrafts, Options, Schema, Text } from './client-model.js'

const labels: Record<string, [string, string]> = {
  template_name: ['Template', '模板'], proofread: ['Proofread the generated Word document', '校对生成的 Word 文档'],
  enable_symbol_pairing: ['Check paired symbols', '检查符号配对'], enable_symbol_correction: ['Check symbol usage', '检查符号用法'],
  enable_typos_rule: ['Check common typos', '检查错别字'], enable_sensitive_word: ['Check sensitive words', '检查敏感词'],
  numbering_scheme: ['Numbering scheme', '编号方案'], add_numbering: ['Add heading numbering', '添加标题编号'],
  remove_numbering: ['Remove heading numbering', '清理标题编号'], pages: ['Page numbers', '页码'],
  recognize_text: ['Recognize text (OCR)', '识别文字（OCR）'], recognize_tables: ['Recognize tables', '识别表格'],
  preserve_resources: ['Keep images and resources', '保留图片和资源'], locale: ['Document language', '文档语言'],
  ocr_language: ['OCR language', 'OCR 语言'], render_dpi: ['Render resolution (DPI)', '页面清晰度（DPI）'],
  merge_mode: ['Merge mode', '合并方式'], offset_range: ['Offset range', '偏移范围'], heading_merge_mode: ['Heading merge', '标题合并方式'],
  image_mode: ['Image output', '图片输出方式'], image_link_style: ['Image links', '图片链接格式'], markdown_extensions: ['Markdown extensions', 'Markdown 扩展'],
  table_merge_strategy: ['Table merge strategy', '表格合并策略'], skip_code_blocks: ['Skip code blocks', '跳过代码块'],
  skip_quote_blocks: ['Skip quotes', '跳过引用块'], ocr_placement: ['OCR text placement', 'OCR 文字位置'],
  structural_tables: ['Structural tables', '结构化表格'], captions_references: ['Captions and references', '题注和引用'],
  extended_headings: ['Extended headings', '扩展标题'], typed_endnotes: ['Typed endnotes', '分类尾注'],
  input: ['Input', '输入'], output: ['Output', '输出'], wiki_links: ['Wiki link mappings (JSON)', 'Wiki 链接映射（JSON）'],
  keep_alpha: ['Keep transparency', '保留透明度'], mode: ['Mode', '模式'], heading_numbering_render_mode: ['Heading numbering format', '标题编号格式'],
  export_numbering_markers: ['Export numbering markers', '导出编号标记'], to_md_enable_ocr: ['Recognize text (OCR)', '识别文字（OCR）'],
  to_md_keep_images: ['Keep images', '保留图片'],
}
function fieldName(key: string, t: Text) { return Object.hasOwn(labels, key) ? t(...labels[key]) : key.replaceAll('_', ' ') }
function optionLabel(value: string | number, t: Text): string {
  const names: Record<string, [string, string]> = {
    row: ['Rows','按行'], col: ['Columns','按列'], cell: ['Cells','按单元格'],
    punct_required: ['After punctuation','标点后合并'], never: ['Never','从不'], always: ['Always','始终'],
    text: ['Plain text','纯文本'], word_native: ['Word numbering','Word 原生编号'],
    file: ['Separate file','独立文件'], base64: ['Inline (Base64)','内嵌（Base64）'], embed: ['Embed','嵌入'], omit: ['Omit','忽略'],
    image_md: ['Image Markdown','图片 Markdown'], main_md: ['Main Markdown','主 Markdown'],
    fill: ['Fill','填充'], empty: ['Leave blank','留空'], marker: ['Add marker','添加标记'],
    wiki_embed: ['Wiki embed','Wiki 嵌入'], wiki_link: ['Wiki link','Wiki 链接'],
    markdown_link: ['Markdown link','Markdown 链接'], markdown_embed: ['Markdown embed','Markdown 嵌入'],
    smart: ['Automatic','自动'], auto: ['Auto','自动'], chinese: ['Simplified Chinese','简体中文'],
    chinese_cht: ['Traditional Chinese','繁体中文'], english: ['English','英语'], japanese: ['Japanese','日语'],
    korean: ['Korean','韩语'], latin: ['Latin','拉丁文字'], cyrillic: ['Cyrillic','西里尔文字'],
  }
  const key = String(value)
  if (names[key]) return t(...names[key])
  if (/^[a-z]{2}_[A-Z]{2}$/.test(key)) {
    try { return new Intl.DisplayNames([t('en','zh')], { type: 'language' }).of(key.replace('_','-')) ?? key } catch { return key }
  }
  return key
}
function update<Value>(options: Record<string, Value>, key: string, value: Value | undefined): Record<string, Value> {
  const next = { ...options }
  if (value === undefined) delete next[key]
  else next[key] = value
  return next
}

interface Props {
  schema: Schema; options: Options; setOptions(next: Options): void; catalog: Catalog; t: Text
  drafts: OptionDrafts; setDrafts(next: OptionDrafts): void
}
interface Availability {
  unavailable: string[][]
  clearedOptions: Options
  clearedDrafts: OptionDrafts
}
export function checkOptionAvailability(schema: Schema, options: Options, drafts: OptionDrafts): Availability {
  const fields = schema.properties ?? {}
  const unavailable: string[][] = []
  const clearedOptions = { ...options }
  const clearedDrafts = { ...drafts }
  for (const key of new Set([...Object.keys(options), ...Object.keys(drafts)])) {
    const field = Object.hasOwn(fields, key) ? fields[key] : undefined
    if (!field || key === 'markdown_resource_bindings' || !allowedOcrChoice(options, key, options[key])) {
      unavailable.push([key])
      delete clearedOptions[key]
      delete clearedDrafts[key]
    } else if (field.type === 'object') {
      const value = options[key]
      const draft = drafts[key]
      const nestedOptions = value && typeof value === 'object' && !Array.isArray(value) ? value as Options : {}
      const nested = checkOptionAvailability(field, nestedOptions, typeof draft === 'object' ? draft : {})
      if (nested.unavailable.length) {
        for (const path of nested.unavailable) unavailable.push([key, ...path])
        if (value !== undefined) clearedOptions[key] = nested.clearedOptions
        if (Object.keys(nested.clearedDrafts).length) clearedDrafts[key] = nested.clearedDrafts
        else delete clearedDrafts[key]
      }
    }
  }
  return { unavailable, clearedOptions, clearedDrafts }
}

export function OperationOptions(props: Props & { availability: Availability }) {
  const { schema, drafts, t, availability } = props
  const fields = Object.entries(schema.properties ?? {}).filter(([key]) => key !== 'markdown_resource_bindings')
  const required = (key: string) => schema.required?.includes(key) === true
  const basic = fields.filter(([key]) => required(key))
  const optional = fields.filter(([key]) => !required(key))
  const [expanded, setExpanded] = useState(() => optional.some(([key]) => Object.hasOwn(drafts, key)))
  return <>
    {availability.unavailable.length > 0 && <div>
      <p role="alert">{t('These options are no longer available. Clear them to continue.',
        '以下选项已不可用。请先清除它们，再继续。')}</p>
      <ul>{availability.unavailable.map(path => <li key={JSON.stringify(path)}>{path.map(key => fieldName(key, t)).join(' › ')}</li>)}</ul>
      <button type="button" onClick={event => {
        const form = event.currentTarget.form
        props.setOptions(availability.clearedOptions)
        props.setDrafts(availability.clearedDrafts)
        requestAnimationFrame(() => form?.querySelector<HTMLButtonElement>('button[type="submit"]:enabled')?.focus())
      }}>{t('Clear unavailable options', '清除不可用选项')}</button>
    </div>}
    {basic.length > 0 && <OptionFields {...props} schema={{ ...schema, properties: Object.fromEntries(basic) }}/>}
    {optional.length > 0 && <details open={expanded} onToggle={e => setExpanded(e.currentTarget.open)}
      onInvalidCapture={e => {
        e.currentTarget.open = true
        setExpanded(true)
      }}>
      <summary>{t('More options', '更多选项')}</summary>
      <OptionFields {...props} schema={{ ...schema, properties: Object.fromEntries(optional) }}/>
    </details>}
  </>
}
function OptionFields({ schema, options, setOptions, catalog, t, drafts, setDrafts }: Props) {
  const fields = Object.entries(schema.properties ?? {}).filter(([key]) => key !== 'markdown_resource_bindings')
  return <>{fields.map(([key, spec]) => <Field key={key} name={key} spec={spec} required={schema.required?.includes(key)}
    options={options} value={options[key]} setValue={value => setOptions(update(options, key, value))}
    draft={drafts[key]} setDraft={value => setDrafts(update(drafts, key, value))} catalog={catalog} t={t} />)}</>
}
function Field({ name, spec, options, value, setValue, catalog, required, t, draft, setDraft }: {
  name: string; spec: Schema; options: Options; value: unknown; setValue(next: unknown): void; catalog: Catalog; required?: boolean; t: Text
  draft?: string | OptionDrafts; setDraft(next: string | OptionDrafts | undefined): void
}) {
  const id = useId()
  const label = fieldName(name, t)
  const automatic = t('DocWen default', '使用博文简记默认设置')
  if (spec.type === 'object') {
    return <fieldset><legend><label><input type="checkbox" checked={value !== undefined}
      onChange={e => { setDraft(undefined); setValue(e.target.checked ? {} : undefined) }} /> {label}</label></legend>
      {value !== undefined && <OptionFields schema={spec} options={value as Options} setOptions={setValue} catalog={catalog} t={t}
        drafts={typeof draft === 'object' ? draft : {}} setDrafts={setDraft} />}
    </fieldset>
  }
  let control
  let feedback
  const resources = spec['x-docwen-resource-kind'] === 'templates'
    ? catalog.templates.filter(r => r.target === spec['x-docwen-resource-target'])
    : spec['x-docwen-resource-kind'] === 'numbering-schemes' ? catalog.numberingSchemes : undefined
  if (resources || spec.enum || spec.type === 'boolean') {
    const offered = resources?.map(r => ({ value: r.id, label: r.name })) ?? spec.enum?.map(v => ({ value: v, label: optionLabel(v,t) }))
      ?? [{ value: true, label: t('On', '开启') }, { value: false, label: t('Off', '关闭') }]
    const choices = offered.filter(choice => allowedOcrChoice(options, name, choice.value))
    const defaultLabel = choices.find(choice => choice.value === spec.default)?.label
    const unavailable = value !== undefined && !choices.some(choice => choice.value === value)
    const message = unavailable ? t('The selected option is unavailable. Choose an available option or DocWen default.',
      '已选项不可用。请选择可用选项或使用博文简记默认设置。') : ''
    control = <select id={id} required={required} value={value === undefined ? '' : String(value)}
      aria-invalid={unavailable} aria-describedby={unavailable ? id + '-unavailable' : undefined}
      ref={select => { select?.setCustomValidity(message) }}
      onChange={e => setValue(choices.find(choice => String(choice.value) === e.target.value)?.value)}>
      <option value="">{automatic}{defaultLabel ? ' (' + defaultLabel + ')' : ''}</option>
      {unavailable && <option value={String(value)}>{t('Unavailable selection', '已选项不可用')}: {String(value)}</option>}
      {choices.map(c => <option key={String(c.value)} value={String(c.value)}>{c.label}</option>)}
    </select>
    if (unavailable) feedback = <p id={id + '-unavailable'} role="status">{message}</p>
    else if (name === 'recognize_tables' && choices.length < offered.length)
      feedback = <p>{t('Turn on text recognition to recognize tables.', '请先开启文字识别，再开启表格识别。')}</p>
    else if (name === 'ocr_placement' && choices.length < offered.length)
      feedback = <p>{t('Inline images use the main Markdown file for OCR text.', '内嵌图片的 OCR 文字写入主 Markdown 文件。')}</p>
  } else if (spec.type === 'array') {
    const integers = spec.items?.type === 'integer'
    const raw = typeof draft === 'string' ? draft : value === undefined ? ''
      : integers && Array.isArray(value) ? value.join(', ') : JSON.stringify(value)
    const message = integers ? t('Enter whole page numbers with no repeats, for example 1, 3, 4.', '请输入不同的整数页码，例如 1，3，4。')
      : t('Enter a JSON array.', '请输入有效的 JSON 数组。')
    function parse(text: string): { value?: unknown[]; error: string } {
      const trimmed = text.trim()
      if (!trimmed) return { error: '' }
      if (integers) {
        const parts = trimmed.split(/[,，\s]+/)
        const numbers = parts.map(Number)
        return parts.every(part => /^\d+$/.test(part)) &&
          numbers.every(n => Number.isSafeInteger(n) && n >= (spec.items?.minimum ?? 0)) && new Set(numbers).size === numbers.length
          ? { value: numbers, error: '' } : { error: message }
      }
      try {
        const list: unknown = JSON.parse(trimmed)
        if (Array.isArray(list)) return { value: list, error: '' }
      } catch { /* Keep incomplete JSON as a draft until the user corrects it. */ }
      return { error: message }
    }
    const attributes = { id, required, value: raw,
      ref: (element: HTMLInputElement | HTMLTextAreaElement | null) => { element?.setCustomValidity(parse(raw).error) },
      onChange: (event: ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => {
        const text = event.currentTarget.value
        const parsed = parse(text)
        event.currentTarget.setCustomValidity(parsed.error)
        setDraft(text)
        setValue(parsed.value)
      } }
    control = integers ? <input {...attributes} type="text" placeholder={t('e.g. 1, 3, 4', '例如 1, 3, 4')}/>
      : <textarea {...attributes}/>
  } else if (spec.type === 'number' || spec.type === 'integer') {
    const raw = typeof draft === 'string' ? draft : typeof value === 'number' ? String(value) : ''
    // A native number input exposes an empty value for visible drafts such as
    // "2e". Keep the authored text, but use the browser's number implementation
    // for syntax, bounds, integer steps and keyboard stepping.
    function numericInput(text: string) {
      const input = document.createElement('input')
      input.type = 'number'
      input.required = required ?? false
      if (spec.minimum !== undefined) input.min = String(spec.minimum)
      if (spec.maximum !== undefined) input.max = String(spec.maximum)
      input.step = spec.type === 'integer' ? '1' : 'any'
      input.value = text
      return input
    }
    function parsedNumber(text: string) {
      const input = numericInput(text)
      const error = text !== '' && input.value === '' ? t('Enter a valid number.', '请输入有效的数字。') : input.validationMessage
      return { value: error || !Number.isFinite(input.valueAsNumber) ? undefined : input.valueAsNumber, error }
    }
    const parsed = parsedNumber(raw)
    const changeNumber = (input: HTMLInputElement, text: string) => {
      const next = parsedNumber(text)
      input.setCustomValidity(next.error)
      setDraft(text)
      setValue(next.value)
    }
    control = <input id={id} type="text" role="spinbutton" inputMode={spec.type === 'integer' ? 'numeric' : 'decimal'}
      required={required} value={raw} placeholder={String(spec.default ?? '')}
      aria-valuemin={spec.minimum} aria-valuemax={spec.maximum} aria-valuenow={parsed.value} aria-invalid={!!parsed.error}
      ref={input => { input?.setCustomValidity(parsed.error) }}
      onChange={e => changeNumber(e.currentTarget, e.currentTarget.value)}
      onKeyDown={e => {
        if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey || !['ArrowUp', 'ArrowDown'].includes(e.key)) return
        const input = numericInput(raw)
        const up = e.key === 'ArrowUp'
        if (spec.type === 'number' && Number.isFinite(input.valueAsNumber)) {
          // Native step="any" accepts decimals; its keyboard changes by one
          // without snapping away the fractional part. stepUp itself rejects any.
          const current = input.valueAsNumber
          const minimum = spec.minimum ?? -Infinity
          const maximum = spec.maximum ?? Infinity
          const next = up ? current >= maximum ? current : Math.max(minimum, Math.min(maximum, current + 1))
            : current <= minimum ? current : Math.min(maximum, Math.max(minimum, current - 1))
          input.value = String(next)
        } else {
          input.step = '1'
          if (up) input.stepUp()
          else input.stepDown()
        }
        e.preventDefault()
        changeNumber(e.currentTarget, input.value)
      }} />
  } else {
    control = <input id={id} required={required} type="text" value={String(value ?? '')} placeholder={String(spec.default ?? '')}
      onChange={e => setValue(e.target.value || undefined)} />
  }
  return <div><label htmlFor={id}>{label} </label>{control}{feedback}</div>
}
