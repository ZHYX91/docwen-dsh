import { isPortablePath } from './machine-stage.js'
import { parseJsonObject, type StagedBundle } from '@zhyx91/docwen-machine-client'
import { createHash, randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { lstat, mkdir, realpath, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fromMarkdown } from 'mdast-util-from-markdown'
import { gfmFootnoteFromMarkdown, gfmFootnoteToMarkdown } from 'mdast-util-gfm-footnote'
import { toMarkdown } from 'mdast-util-to-markdown'
import { gfmFootnote } from 'micromark-extension-gfm-footnote'
import { toString as markdownText } from 'mdast-util-to-string'
import type { FootnoteDefinition, Nodes } from 'mdast'
import { isAlias, isMap, isSeq, parseDocument, visit } from 'yaml'
import { DocWenIssue } from './issues.js'
import { IMAGE_TYPES } from './media.js'
import { DOCX, object, objects, text, type Input } from './machine.js'

export { MAX_DOCUMENT, MAX_RESULT } from './limits.js'
import { MAX_PREVIEW, MAX_RESULT } from './limits.js'
export {IMAGE_TYPES, IMAGE_MEDIA} from './media.js'
export function hash(bytes: Uint8Array | string): string {
  return createHash('sha256').update(bytes).digest('hex')
}

export { isPortablePath }

export function portablePath(value: unknown): string {
  const name = text(value)
  if (!isPortablePath(name)) throw new Error('DocWen returned a nonportable file path.')
  return name
}

function contained(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate)
  return Boolean(relative && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
}

export async function fileWithin(root: string, candidate: string): Promise<string> {
  if (!contained(root, candidate)) throw new Error('The file is outside the allowed directory.')
  const info = await lstat(candidate)
  const resolved = await realpath(candidate)
  if (!info.isFile() || !contained(root, resolved)) throw new Error('The file is not an allowed regular file.')
  return resolved
}

export async function readLimited(file: string, limit: number, signal: AbortSignal): Promise<Buffer> {
  if ((await stat(file)).size > limit) throw new Error('The file exceeds DocWen DSH’s size limit.')
  const chunks: Buffer[] = []
  let bytes = 0
  for await (const chunk of createReadStream(file, { signal })) {
    const data = Buffer.from(chunk)
    bytes += data.length
    if (bytes > limit) throw new Error('The file exceeds DocWen DSH’s size limit.')
    chunks.push(data)
  }
  return Buffer.concat(chunks)
}

export async function snapshot(
  directory: string, bytes: Uint8Array, name: string, media: string, role: Input['role'],
  kind: Input['kind'] = role === 'source' ? 'document' : 'resource',
): Promise<Input> {
  const id = randomUUID()
  const logicalPath = portablePath(name)
  const location = path.join(directory, id + path.posix.extname(logicalPath))
  await writeFile(location, bytes, { flag: 'wx' })
  return {
    input_id: id, locator: { kind: 'local_path', path: location },
    role, kind,
    logical_path: logicalPath, media_type: media, size_bytes: bytes.length, sha256: hash(bytes),
  }
}

type Span = { start: number; end: number }
type ImageTarget = { token: string; url: string }
type ImageReference = Span & { token: string; alt: string; url?: string; dimensions?: string; linkOnly?: boolean }
const inlineImage = /^data:image\/[a-z0-9.+-]+;base64,[a-z0-9+/=]+$/iu
const structuralEscape = /\\([#?%<>\\])/gu
const frontMatterOpening = /^\uFEFF?---[ \t]*(?:\r\n|\n|\r)/u

function isYamlMapping(document: ReturnType<typeof parseDocument>): boolean {
  if (document.errors.length || !isMap(document.contents)) return false
  const anchors = new Set<string>()
  let valid = true
  visit(document, (_key, node) => {
    if (isAlias(node) && !anchors.has(node.source)) valid = false
    if (node && typeof node === 'object' && 'anchor' in node && typeof node.anchor === 'string') {
      if (anchors.has(node.anchor)) valid = false
      anchors.add(node.anchor)
    }
    if (!valid) return visit.BREAK
  })
  return valid
}

function yamlProperties(source: string): boolean {
  try {
    const options = { schema: 'failsafe', uniqueKeys: false, prettyErrors: false }
    const document = parseDocument(source, { ...options, keepSourceTokens: source.includes('![') })
    if (isYamlMapping(document)) return true
    // Core accepts complete bare Markdown images as block property values.
    // Use YAML source tokens to avoid quoting lookalikes in flow collections, text, or comments.
    const images: MarkdownEdit[] = []
    visit(document, (_key, node) => {
      if (!isMap(node) && !isSeq(node)) return
      const block = node.srcToken
      if (block?.type !== 'block-map' && block?.type !== 'block-seq') return
      for (const item of block.items) {
        const tokens = block.type === 'block-map' ? item.sep : item.start
        const indicator = tokens?.find(token => token.type === 'map-value-ind' || token.type === 'seq-item-ind')
        const tag = tokens?.find(token => token.type === 'tag' && token.source === '!')
        if (!indicator || !tag || tag.offset <= indicator.offset ||
            /[^ \t]/u.test(source.slice(indicator.offset + 1, tag.offset))) continue
        const image = /^(!\[\[[^\]\r\n]+\]\]|!\[(?!\[)[^\]\r\n]*\](?:\([^\r\n]*\))?)(?=(?:[ \t]+#[^\r\n]*)?[ \t]*(?:[\r\n]|$))/u
          .exec(source.slice(tag.offset))?.[1]
        if (image) images.push({ start: tag.offset, end: tag.offset + image.length, value: JSON.stringify(image) })
      }
    })
    return images.length > 0 && isYamlMapping(parseDocument(
      projectRange(source, 0, source.length, images.sort((a, b) => a.start - b.start)), options,
    ))
  } catch {
    return false
  }
}

function frontMatterEnd(markdown: string): number {
  const opening = frontMatterOpening.exec(markdown)
  if (!opening) return 0
  const afterOpening = markdown.slice(opening[0].length)
  const closing = /^(?:---|\.\.\.)[ \t]*(?:\r\n|\n|\r|$)/mu.exec(afterOpening)
  if (!closing) return 0
  const properties = afterOpening.slice(0, closing.index)
  const end = opening[0].length + closing.index + closing[0].length
  return !/[^ \t\r\n]/u.test(properties) || yamlProperties(properties) ? end : 0
}

function maskFrontMatter(markdown: string, end: number): string {
  // Markdown AST offsets are UTF-16 indices. Preserve each code unit and line ending.
  return end ? markdown.slice(0, end).replace(/[^\r\n]/g, ' ') + markdown.slice(end) : markdown
}

function imageDestination(token: string, node: { type: 'image' | 'definition'; url: string }): string {
  // CommonMark removes these escapes, so protect their literal URI characters before parsing.
  const protectedToken = token.replace(structuralEscape, (_match, char: string) => encodeURIComponent(char))
  if (protectedToken === token) return node.url
  // The source span begins after its container marker, but continuation lines can retain it.
  const block = fromMarkdown(protectedToken.replace(/(\r\n|\r|\n)(?:[ \t]*>[ \t]?)+/gu, '$1')).children[0]
  const parsed = node.type === 'image' && block?.type === 'paragraph' ? block.children[0] : block
  return parsed?.type === node.type ? parsed.url : node.url
}

// Micromark consumes an initial BOM without counting it. Keep its indentation
// and column rules, but make every offset address the original UTF-16 string.
function sourceTree(markdown: string, options?: typeof noteSyntax) {
  const tree = fromMarkdown(markdown, options)
  if (!markdown.startsWith('\uFEFF')) return tree
  const seen = new Set<object>()
  function restore(node: Nodes) {
    if (node.position) {
      for (const point of [node.position.start, node.position.end]) {
        if (point.offset !== undefined && !seen.has(point)) {
          point.offset++
          seen.add(point)
        }
      }
    }
    if ('children' in node) node.children.forEach(restore)
  }
  restore(tree)
  return tree
}

export function markdownImages(markdown: string, tree = sourceTree(maskFrontMatter(markdown, frontMatterEnd(markdown)), noteSyntax)): ImageReference[] {
  const definitions = new Map<string, string>()
  const images: (ImageReference & { reference?: string })[] = []
  const blocks: (Span & { quotes: number })[] = []
  const excluded: (Span & { inlineHtml?: boolean; label?: Span })[] = []
  function walk(node: Nodes, quotes = 0) {
    const start = node.position?.start.offset
    const end = node.position?.end.offset
    if (start !== undefined && end !== undefined) {
      if (node.type === 'paragraph' || node.type === 'heading') blocks.push({ start, end, quotes })
      if (node.type === 'image' || node.type === 'imageReference') {
        const image = { start, end, token: markdown.slice(start, end), alt: node.alt ?? '' }
        images.push(node.type === 'image' ? { ...image, url: imageDestination(image.token, node) }
          : { ...image, reference: node.identifier })
        excluded.push({ start, end })
      }
      if (node.type === 'link' || node.type === 'linkReference' || node.type === 'inlineCode' || node.type === 'html') {
        const children = 'children' in node ? node.children : []
        const first = children[0]?.position?.start.offset, last = children.at(-1)?.position?.end.offset
        const label = first === undefined || last === undefined ? undefined : { start: first, end: last }
        excluded.push({ start, end, inlineHtml: node.type === 'html', label })
      }
      if (node.type === 'definition' && !definitions.has(node.identifier)) {
        definitions.set(node.identifier, imageDestination(markdown.slice(start, end), node))
      }
    }
    if ('children' in node) {
      if (node.type === 'blockquote') quotes++
      for (const child of node.children) walk(child, quotes)
    }
  }
  walk(tree)

  // Inspect the Core-specific syntax only in authored text, outside code and ordinary links.
  function visibleRange(sizedImage = false) {
    let exclusion = 0
    return (start: number, end: number, blockStart: number) => {
      while (excluded[exclusion]?.end <= start) exclusion++
      for (let i = exclusion; excluded[i]?.start < end; i++) {
        const span = excluded[i]
        if (span.end <= start) continue
        // CommonMark images may be part of a hyperlink's label, never its destination or title.
        if (sizedImage && span.label && start >= span.label.start && end <= span.label.end) continue
        // Until the suffix is masked, an angle destination can look like inline HTML.
        const enclosedHtml = span.inlineHtml && start < span.start && span.end < end
        if (!sizedImage || !enclosedHtml) return false
      }
      let escape = start
      while (escape > blockStart && markdown[escape - 1] === '\\') escape--
      return (start - escape) % 2 === 0
    }
  }
  const wikiVisible = visibleRange()
  const sizedVisible = visibleRange(true)
  for (const block of blocks) {
    const text = markdown.slice(block.start, block.end)
    for (const match of text.matchAll(/(!?)\[\[([^[\]|\x00-\x1f]+)(?:\|([^[\]\x00-\x1f]*))?\]\]/gu)) {
      const [token, embedded, target, label] = match
      const start = block.start + match.index
      const end = start + token.length
      if (!wikiVisible(start, end, block.start)) continue
      if (inlineImage.test(target)) {
        images.push({ start, end, token, alt: label ?? '', url: target, ...(!embedded && { linkOnly: true }) })
        continue
      }
      if (!embedded) continue
      const fields = label?.split('|') ?? []
      const size = /^(\d+)(?:x(\d*))?$/u.exec(fields.at(-1)?.trim() ?? '')
      const relative = target.replace(structuralEscape, '$1').replaceAll('\\', '/')
      if (/^(?:\/|[a-z]:\/|[a-z][a-z\d+.-]*:\/{2})/iu.test(relative)) continue
      if (!Object.hasOwn(IMAGE_TYPES, path.posix.extname(relative).toLowerCase())) continue
      const alt = (size ? fields.slice(0, -1).join('|') : label ?? '').trim()
      images.push({ start, end, token, alt,
        url: relative.split('/').map(segment => encodeURIComponent(segment)).join('/'),
        ...(size && { dimensions: size[1] + 'x' + (size[2] ?? '') }) })
    }
    // Mask only container markers on continuation lines. Keep source offsets
    // and newlines intact so the CommonMark parser still decides block boundaries.
    const sizedText = block.quotes ? text.replace(/(?:\r\n|\r|\n)[ \t>]+/gu, prefix => {
      let depth = 0
      return prefix.replace(/>/gu, marker => ++depth <= block.quotes ? ' ' : marker)
    }) : text
    let opening: number | undefined
    for (const match of sizedText.matchAll(/!\[|[ \t\r\n]+=[ \t\r\n]*(\d*)x(\d*)[ \t\r\n]*\)/gu)) {
      if (match[0] === '![') {
        opening = match.index
        continue
      }
      const candidate = opening
      opening = undefined
      if (candidate === undefined || (!match[1] && !match[2])) continue
      const start = block.start + candidate
      const end = block.start + match.index + match[0].length
      if (!sizedVisible(start, end, block.start)) continue
      // Let CommonMark read the destination and alt after masking the authored size suffix.
      const masked = sizedText.slice(candidate, match.index) + match[0].slice(0, -1).replace(/[^\r\n]/gu, ' ') + ')'
      const paragraph = fromMarkdown(masked).children[0]
      if (paragraph?.type !== 'paragraph' || paragraph.children.length !== 1) continue
      const node = paragraph.children[0]
      if (node.type !== 'image' || node.position?.end.offset !== masked.length) continue
      images.push({ start, end, token: markdown.slice(start, end), alt: node.alt ?? '', url: imageDestination(masked, node),
        dimensions: match[1] + 'x' + match[2] })
    }
  }
  return images.sort((a, b) => a.start - b.start).map(({ reference, ...image }) =>
    reference === undefined ? image : { ...image, url: definitions.get(reference) },
  )
}

export function imageTargets(markdown: string, images = markdownImages(markdown)): ImageTarget[] {
  return images.flatMap(({ token, url, linkOnly }) => {
    if (linkOnly || url === '') return []
    if (url === undefined) throw new Error('An image reference has no destination.')
    return [{ token, url }]
  })
}

export function linkedImageTargets(markdown: string, images = markdownImages(markdown)): ImageTarget[] {
  return imageTargets(markdown, images).filter(({ url }) => !inlineImage.test(url))
}

export function imageDescription(alt: string): string {
  return alt.replace(/[\\\x60*_{}\[\]<>#+.!|()~&=-]/gu, '\\$&')
}

const noteSyntax = { extensions: [gfmFootnote()], mdastExtensions: [gfmFootnoteFromMarkdown()] }
type MarkdownNote = Span & { id: string; prefix: string; definition: boolean; owner?: number }

function markdownNotes(markdown: string, tree: Nodes): MarkdownNote[] {
  const notes: MarkdownNote[] = []
  function add(label: string, start: number, end: number, definition: boolean, owner?: number) {
    const prefix = /^(?:footnote:|endnote:)/iu.exec(label)?.[0] ?? ''
    const id = label.slice(prefix.length).normalize('NFC').toLowerCase()
    if (id) notes.push({ start, end, id, prefix, definition, owner })
  }
  function visit(node: Nodes, owner?: number) {
    const start = node.position?.start.offset
    const end = node.position?.end.offset
    if (start !== undefined && end !== undefined) {
      if (node.type === 'footnoteDefinition' || node.type === 'footnoteReference') {
        const label = /^\[\^([^[\]\\\s]+)\]/u.exec(markdown.slice(start, end))
        if (label) add(label[1], start, node.type === 'footnoteDefinition' ? end : start + label[0].length,
          node.type === 'footnoteDefinition', owner)
      } else if (node.type === 'text') {
        // GFM leaves references with an equivalent Core spelling as text.
        for (const label of markdown.slice(start, end).matchAll(/\[\^([^[\]\\\s]+)\]/gu)) {
          const at = start + label.index
          let before = at
          while (before > start && markdown[before - 1] === '\\') before--
          if ((at - before) % 2 === 0) add(label[1], at, at + label[0].length, false, owner)
        }
      }
    }
    if ('children' in node) node.children.forEach(child => visit(child, node.type === 'footnoteDefinition' ? start : owner))
  }
  visit(tree)
  return notes
}

function openTopLevelFence(markdown: string, block: Nodes | undefined): string | undefined {
  if (block?.type !== 'code') return
  const code = markdown.slice(block.position?.start.offset, block.position?.end.offset)
  const opening = /^(?:\x60{3,}|~{3,})/u.exec(code)?.[0]
  if (!opening) return
  const finalBreak = Math.max(code.lastIndexOf('\n'), code.lastIndexOf('\r'))
  const closing = finalBreak >= 0 ? /^ {0,3}(\x60{3,}|~{3,})[ \t]*$/u.exec(code.slice(finalBreak + 1))?.[1] : undefined
  if (!closing || closing[0] !== opening[0] || closing.length < opening.length) return opening
}

function fenceCloser(markdown: string, marker: string, newline: string) {
  return (/[\r\n]$/u.test(markdown) ? '' : newline) + marker
}

/** Preserve visible labels and definition destinations while giving each reply its own reference IDs. */
export function isolateReplyMarkdown(parts: string[]): string[] {
  if (parts.length < 2) return parts
  const occupied = new Set<string>()
  for (const part of parts) {
    for (const match of part.matchAll(/docwen-ref-(\d+)-/giu)) occupied.add(match[1])
  }
  let namespace = 1
  while (occupied.has(String(namespace))) namespace++

  return parts.map((part, index) => {
    const end = frontMatterEnd(part)
    // A later reply's separator must not turn an ordinary leading rule into metadata.
    if (index === 0 && !end && frontMatterOpening.test(part)) {
      part = part.replace(/^\uFEFF?/u, '$&\n')
    }
    const markdown = index ? part.slice(end) : part
    const tree = sourceTree(index ? markdown : maskFrontMatter(markdown, end), noteSyntax)
    const aliases = new Map<string, string>()
    const edits: (Span & { value: string })[] = []
    function aliasFor(key: string) {
      let alias = aliases.get(key)
      if (!alias) {
        alias = `docwen-ref-${namespace}-${index + 1}-${aliases.size + 1}`
        aliases.set(key, alias)
      }
      return alias
    }
    function visit(node: Nodes) {
      const start = node.position?.start.offset
      const end = node.position?.end.offset
      const reference = node.type === 'linkReference' || node.type === 'imageReference'
      if (start !== undefined && end !== undefined && (reference || node.type === 'definition')) {
        const value = `[${aliasFor('link:' + node.identifier)}]`
        if (reference && node.referenceType === 'shortcut') {
          edits.push({ start: end, end, value })
        } else {
          const token = markdown.slice(start, end)
          const label = reference ? /\[(?:\\.|[^[\]\\])*\]$/su.exec(token) : /^\[(?:\\.|[^[\]\\])+\]/su.exec(token)
          if (label) edits.push({ start: start + label.index, end: start + label.index + label[0].length, value })
        }
      }
      if ('children' in node) node.children.forEach(visit)
    }
    visit(tree)
    const notes = markdownNotes(markdown, tree)
    const definitions = new Set(notes.filter(note => note.definition).map(note => note.id))
    // Retain prefixes for Core's typed and untyped modes while keeping equivalent IDs in the same reply.
    for (const { id, prefix, start, end, definition } of notes) {
      const labelEnd = definition ? start + markdown.slice(start, end).indexOf(']') + 1 : end
      if (definitions.has(id)) edits.push({ start, end: labelEnd, value: `[^${prefix}${aliasFor('note:' + id)}]` })
    }

    // An EOF-terminated top-level code fence is valid alone but needs a closer before another reply.
    const fence = index < parts.length - 1 ? openTopLevelFence(markdown, tree.children.at(-1)) : undefined
    if (fence) edits.push({ start: markdown.length, end: markdown.length, value: fenceCloser(markdown, fence, '\n') })

    let cursor = 0
    const pieces: string[] = []
    for (const { start, end, value } of edits.sort((a, b) => a.start - b.start)) {
      pieces.push(markdown.slice(cursor, start), value)
      cursor = end
    }
    pieces.push(markdown.slice(cursor))
    return pieces.join('')
  })
}

export type DocumentSection = { markdown: string; draftMarkdown?: string } & (
  { title: string } | { label: 'entire' | 'introduction' | 'untitled' }
)

function sectionBody(markdown: string): string {
  const end = frontMatterEnd(markdown)
  return end ? markdown.slice(end).replace(/^(?:[ \t]*(?:\r\n|\n|\r))+/u, '') : markdown
}

type MarkdownEdit = Span & { value: string }
type SectionNote = Span & { sourceOffset: number; relocated: boolean; nested?: FootnoteDefinition }
type LinkOccurrence = Span & { attachedNote?: number }
type SectionLinkDefinition = LinkOccurrence & {
  markdown: string
  dataImage: boolean
  relocated: boolean
  laterRetained: LinkOccurrence[]
}

function* spansBetween<T extends Span>(spans: T[], start: number, end: number) {
  let low = 0
  let high = spans.length
  while (low < high) {
    const middle = Math.floor((low + high) / 2)
    if (spans[middle].start < start) low = middle + 1
    else high = middle
  }
  for (let i = low; i < spans.length && spans[i].start < end; i++) yield spans[i]
}

function projectRange(markdown: string, start: number, end: number, edits: MarkdownEdit[]): string {
  let cursor = start
  const parts: string[] = []
  for (const edit of spansBetween(edits, start, end)) {
    if (edit.start < cursor || edit.end > end) continue
    parts.push(markdown.slice(cursor, edit.start), edit.value)
    cursor = edit.end
  }
  parts.push(markdown.slice(cursor, end))
  return parts.join('')
}

function sectionNoteView(markdown: string, tree: ReturnType<typeof fromMarkdown>) {
  const openings = new Map<number, { lead: string; lastLine: number }>()
  for (const node of tree.children) {
    if (node.type !== 'footnoteDefinition' || !node.position || node.position.start.column > 4) continue
    const { start, end } = node.position
    openings.set(start.line - 1, { lead: ' '.repeat(start.column - 1), lastLine: end.line - 1 })
  }
  const boundaries: MarkdownEdit[] = []
  if (!openings.size) return { markdown, boundaries }
  const newline = /\r\n|\r|\n/u.exec(markdown)?.[0] ?? '\n'
  let marker: string | undefined
  let offset = 0
  let active: { lead: string; lastLine: number } | undefined
  let changed = false
  let blankBefore = false
  const lines = markdown.split(/(?<=\n)|(?<=\r)(?!\n)/u)
  const pieces: string[] = []
  for (const [index, original] of lines.entries()) {
    let line = original
    const blank = !line.trim()
    const opening = openings.get(index)
    let continuation = false
    if (active) {
      const { lead, lastLine } = active
      const body = line.startsWith(lead) ? line.slice(lead.length) : ''
      const indent = /^(?:\t| {2,})/u.exec(body)?.[0]
      continuation = opening === undefined && (blank || indent !== undefined)
      if (continuation) {
        if (!blank && indent && (indent === '\t' || indent.length < 4)) {
          line = lead + '    ' + body.slice(indent.length)
          changed ||= line !== original
        }
      } else {
        if (changed || index <= lastLine) {
          // End the parse-view note before GFM can absorb an ordinary lazy continuation.
          while (!marker || markdown.includes(marker)) marker = '<!--docwen-section-' + randomUUID() + '-->'
          const separator = marker + newline
          boundaries.push({ start: offset, end: offset + separator.length, value: blankBefore ? '' : newline })
          pieces.push(separator)
          offset += separator.length
        }
        changed = false
      }
    }
    if (!continuation) active = opening
    pieces.push(line)
    offset += line.length
    blankBefore = blank
  }
  return { markdown: pieces.join(''), boundaries }
}

export function sections(markdown: string): DocumentSection[] {
  if (Buffer.byteLength(markdown) > MAX_PREVIEW) throw new DocWenIssue('preview_too_large')
  // Shared notes and definitions may appear in every section. Charge the encoded
  // response incrementally, including JSON escapes, optional drafts and commas.
  const output: DocumentSection[] = []
  let remaining = MAX_PREVIEW - 2
  const append = (section: DocumentSection) => {
    remaining -= Buffer.byteLength(JSON.stringify(section)) + (output.length ? 1 : 0)
    if (remaining < 0) throw new DocWenIssue('preview_too_large')
    output.push(section)
  }
  markdown = sectionBody(markdown)
  if (!markdown.trim()) return []
  let tree = sourceTree(markdown, noteSyntax)
  const view = sectionNoteView(markdown, tree)
  // Give Core's extended ATX headings equal-length CommonMark markers for section discovery.
  // The parser still owns block boundaries, and excerpts keep the authored heading markers.
  const parseView = view.markdown.replace(/^( {0,3})(#{7,9})(?=[ \t]|\r?$)/gmu,
    (_match, indent: string, marks: string) => indent + '######' + ' '.repeat(marks.length - 6))
  if (parseView !== markdown) {
    markdown = view.markdown
    tree = sourceTree(parseView, noteSyntax)
    const boundaries = new Set(view.boundaries.map(boundary => boundary.start))
    tree.children = tree.children.filter(node => node.type !== 'html' || !boundaries.has(node.position?.start.offset ?? -1))
  }
  const topLevel = new Set(tree.children.map(node => node.position?.start.offset))
  // Interior definition blocks can delimit lists. Only move the terminal run of definitions per section.
  const relocated = new Set<number>()
  let terminal: number[] = []
  for (const node of tree.children) {
    const offset = node.position?.start.offset
    if ((node.type === 'definition' || node.type === 'footnoteDefinition') && offset !== undefined) terminal.push(offset)
    else {
      if (node.type === 'heading') for (const start of terminal) relocated.add(start)
      terminal = []
    }
  }
  for (const start of terminal) relocated.add(start)
  const images = markdownImages(markdown, tree)
  const media: (Span & { alt: string })[] = [...images]
  const noteNodes = new Map<number, { node: FootnoteDefinition; relocated: boolean }>()
  const links = new Map<string, SectionLinkDefinition>()
  const linkUses: (Span & { id: string; image: boolean; label: string; attachedNote?: number })[] = []
  const omittedLinks: MarkdownEdit[] = []
  const emptiedImageDefinitions: MarkdownEdit[] = []
  function definitionSpan(start: number, end: number) {
    const lineStart = Math.max(markdown.lastIndexOf('\n', start - 1), markdown.lastIndexOf('\r', start - 1)) + 1
    return { start: lineStart, end }
  }
  function omittedBlock({ start, end }: Span): MarkdownEdit {
    const blanks = /^(?:[ \t]*(?:\r\n|\r|\n))*/u.exec(markdown.slice(end))?.[0].length ?? 0
    return { start, end: end + blanks, value: '' }
  }
  function visit(node: Nodes, attachedNote?: number) {
    const start = node.position?.start.offset
    const end = node.position?.end.offset
    if (start !== undefined && end !== undefined) {
      if (node.type === 'footnoteDefinition') {
        const moved = relocated.has(start) || (attachedNote !== undefined && noteNodes.get(attachedNote)?.relocated === true)
        noteNodes.set(start, { node, relocated: moved })
        attachedNote = start
      }
      if (node.type === 'definition') {
        const isRoot = topLevel.has(start)
        const span = isRoot ? definitionSpan(start, end) : { start, end }
        const dataImage = /^data:image\//iu.test(node.url)
        const moved = relocated.has(start)
        if (moved) omittedLinks.push(omittedBlock(span))
        else if (dataImage) {
          const label = /^\[(?:\\.|[^[\]\\])+\](?=:)/su.exec(markdown.slice(start, end))?.[0]
          emptiedImageDefinitions.push({ start, end, value: (label ?? '[' + node.identifier + ']') + ': <>' })
        }
        const first = links.get(node.identifier)
        if (!first) {
          // Nested definitions may have continuation lines with blockquote or list markers.
          const encode = (text: string) => text.replace(/[&<>"\\\x00-\x1f]/gu, char => '&#' + char.charCodeAt(0) + ';')
          const definition = isRoot ? markdown.slice(span.start, span.end)
            : '[' + node.identifier + ']: <' + encode(node.url) + '>' + (node.title == null ? '' : ' "' + encode(node.title) + '"')
          links.set(node.identifier, { ...span, markdown: definition, dataImage, relocated: moved, attachedNote, laterRetained: [] })
        } else if (!moved) first.laterRetained.push({ ...span, attachedNote })
      }
      if (node.type === 'linkReference' || node.type === 'imageReference') {
        linkUses.push({ start, end, id: node.identifier, image: node.type === 'imageReference',
          label: markdownText(node, { includeHtml: false }), attachedNote })
      }
      if (node.type === 'link' && inlineImage.test(node.url)) {
        media.push({ start, end, alt: markdownText(node, { includeHtml: false }) })
      }
      if (node.type === 'html') {
        for (const match of markdown.slice(start, end).matchAll(/<!--[\s\S]*?-->|<img(?=[\s/>])(?:[^"'<>]|"[^"]*"|'[^']*')*>/giu)) {
          const [tag] = match
          if (tag.startsWith('<!--')) continue
          const label = /\s+alt\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/iu.exec(tag)
          const alt = label?.[1] ?? label?.[2] ?? label?.[3] ?? ''
          media.push({ start: start + match.index, end: start + match.index + tag.length, alt })
        }
      }
    }
    if ('children' in node) node.children.forEach(child => visit(child, attachedNote))
  }
  visit(tree)
  for (const use of linkUses) {
    if (!use.image && links.get(use.id)?.dataImage) media.push({ start: use.start, end: use.end, alt: use.label })
  }
  const notes = markdownNotes(markdown, tree)
  const definitions = new Map<string, SectionNote>()
  const omittedNotes: MarkdownEdit[] = []
  const references: MarkdownNote[] = []
  const noteReferences = new Map<number, MarkdownNote[]>()
  for (const note of notes) {
    if (!note.definition) {
      if (note.owner === undefined) references.push(note)
      else {
        const existing = noteReferences.get(note.owner)
        if (existing) existing.push(note)
        else noteReferences.set(note.owner, [note])
      }
      continue
    }
    const original = noteNodes.get(note.start)
    if (!original) continue
    const isRoot = topLevel.has(note.start)
    const span = isRoot ? definitionSpan(note.start, note.end) : { start: note.start, end: note.end }
    if (relocated.has(note.start)) omittedNotes.push(omittedBlock(span))
    const key = note.prefix.toLowerCase() + note.id
    if (!definitions.has(key)) definitions.set(key, { ...span, sourceOffset: note.start, relocated: original.relocated,
      nested: isRoot ? undefined : original.node })
  }
  const order = (left: Span, right: Span) => left.start - right.start || right.end - left.end
  const mediaEdits = [...emptiedImageDefinitions, ...media.map(({ start, end, alt }) => ({ start, end, value: imageDescription(alt) }))]
  const previewEdits = [...view.boundaries, ...omittedNotes, ...omittedLinks].sort(order)
  const draftEdits = [...previewEdits, ...mediaEdits].sort(order)
  const noteDraftEdits = [...omittedLinks, ...mediaEdits].sort(order)
  const newline = /\r\n|\r|\n/u.exec(markdown)?.[0] ?? '\n'
  const lastBlock = tree.children.at(-1)
  const fenceStart = lastBlock?.position?.start.offset
  const fence = openTopLevelFence(markdown, lastBlock)
  const nestedContent = new Map<boolean, { nodes: Map<string, FootnoteDefinition>; restore(text: string): string }>()
  function standaloneNote(note: FootnoteDefinition, imagesVisible: boolean) {
    let cached = nestedContent.get(imagesVisible)
    if (!cached) {
      // Carry Core image syntax and original note spellings through CommonMark serialization unchanged.
      const tokens = [...notes.filter(value => !value.definition),
        ...images.filter(image => image.dimensions !== undefined || image.token.startsWith('![[') || image.token.startsWith('[['))]
      let prefix: string
      do { prefix = 'DocWenInline' + randomUUID().replaceAll('-', '') } while (markdown.includes(prefix))
      const protectedEdits = tokens.map(({ start, end }, i) => ({ start, end, value: prefix + i + 'Z' }))
      const edits = (imagesVisible ? protectedEdits : [...mediaEdits, ...protectedEdits]).sort(order)
      const prepared = projectRange(markdown, 0, markdown.length, edits)
      const nodes = new Map<string, FootnoteDefinition>()
      function collect(node: Nodes) {
        if (node.type === 'footnoteDefinition' && !nodes.has(node.identifier)) nodes.set(node.identifier, node)
        if ('children' in node) node.children.forEach(collect)
      }
      collect(fromMarkdown(prepared, noteSyntax))
      const placeholder = new RegExp(prefix + '(\\d+)Z', 'gu')
      cached = { nodes, restore: text => text.replace(placeholder, (_match, i: string) => {
        const token = tokens[Number(i)]
        return markdown.slice(token.start, token.end)
      }) }
      nestedContent.set(imagesVisible, cached)
    }
    const projected = cached.nodes.get(note.identifier)
    if (!projected) return ''
    return cached.restore(toMarkdown({ type: 'root', children: [projected] }, { extensions: [gfmFootnoteToMarkdown()] })
      .trimEnd()).replaceAll('\n', newline)
  }
  const content = (start: number, end: number) => {
    const within = (span: Span) => span.start >= start && span.end <= end
    const inBody = (definition: LinkOccurrence) => within(definition) &&
      (definition.attachedNote === undefined || noteNodes.get(definition.attachedNote)?.relocated !== true)
    const selected = new Set<SectionNote>()
    function select({ prefix, id }: MarkdownNote) {
      const kind = prefix.toLowerCase()
      const exact = definitions.get(kind + id)
      const alias = kind === 'endnote:' ? undefined : definitions.get((kind ? '' : 'footnote:') + id)
      const definition = exact ?? alias
      if (definition) selected.add(definition)
    }
    for (const reference of spansBetween(references, start, end)) select(reference)
    for (const note of selected) for (const reference of noteReferences.get(note.sourceOffset) ?? []) select(reference)
    const attachments: SectionNote[] = []
    for (const note of [...selected].sort(order)) {
      if (!note.relocated && within(note)) continue
      if ((attachments.at(-1)?.end ?? -1) < note.end) attachments.push(note)
    }
    const uses = [...spansBetween(linkUses, start, end)].filter(inBody)
    for (const note of attachments) {
      for (const use of spansBetween(linkUses, note.start, note.end)) uses.push(use)
    }
    const assemble = (body: string, noteEdits: MarkdownEdit[], images: boolean) => {
      const ids = new Set(uses.filter(use => images || (!use.image && !links.get(use.id)?.dataImage)).map(use => use.id))
      const included = (definition: LinkOccurrence) => inBody(definition) ||
        (definition.attachedNote !== undefined &&
          attachments.some(note => definition.start >= note.start && definition.end <= note.end))
      const leading: string[] = []
      const trailing: string[] = []
      const linked = Array.from(ids, id => links.get(id)).filter(definition => definition !== undefined).sort(order)
      for (const definition of linked) {
        const retained = !definition.relocated && included(definition)
        // Appending a note or a terminal definition can let a later definition in the body take priority.
        const shadowed = definition.laterRetained.some(other => included(other) &&
          (!retained || (!inBody(definition) && inBody(other))))
        if (shadowed) leading.push(definition.markdown)
        else if (!retained) trailing.push(definition.markdown)
      }
      const separator = newline + newline
      const prefix = leading.length ? leading.join(separator) + separator : ''
      if (!attachments.length && !trailing.length) return prefix + body
      const text = fence && fenceStart !== undefined && fenceStart >= start && fenceStart < end
        ? body + fenceCloser(body, fence, newline) : body.replace(/(?:\r\n|\r|\n)[ \t\r\n]*$/u, '')
      const notes = attachments.map(note => note.nested ? standaloneNote(note.nested, images)
        : projectRange(markdown, note.start, note.end, noteEdits))
      return prefix + [text, ...notes, ...trailing].join(separator)
    }
    const preview = assemble(projectRange(markdown, start, end, previewEdits), omittedLinks, true)
    if (!mediaEdits.length) return { markdown: preview }
    const draft = assemble(projectRange(markdown, start, end, draftEdits), noteDraftEdits, false)
    return draft === preview ? { markdown: preview } : { markdown: preview, draftMarkdown: draft }
  }
  const headings = tree.children.flatMap(node => {
    if (node.type !== 'heading' || node.position?.start.offset === undefined) return []
    const { offset, column } = node.position.start
    const title = markdownText(node, { includeHtml: false }).trim()
    return [{ offset: offset - column + 1, title }]
  })
  if (!headings.length) {
    const entire = content(0, markdown.length)
    if (entire.markdown.trim()) append({ label: 'entire', ...entire })
    return output
  }
  const intro = content(0, headings[0].offset)
  if (intro.markdown.trim()) append({ label: 'introduction', ...intro })
  for (const [index, item] of headings.entries()) {
    append({
      ...(item.title ? { title: item.title } : { label: 'untitled' as const }),
      ...content(item.offset, headings[index + 1]?.offset ?? markdown.length),
    })
  }
  return output
}

type Json = Record<string, unknown>
type ArtifactKind = 'document' | 'fragment' | 'resource'

export interface ResultFile {
  id: string
  path: string
  media: string
  sha256: string
  bytes: number
  kind?: ArtifactKind
  suggestedName?: string
}

export interface ResultEntry {
  artifact_id: string
  role: string
  ordinal: number
  preferred: boolean
}

export interface ResultRelation extends Json {
  type: string
  role: string
  source_artifact_id: string
  target_artifact_id: string
}

export interface Result {
  id: string
  label: string
  created: string
  primary: string
  files: ResultFile[]
  warnings: string[]
  entries?: ResultEntry[]
  relations?: ResultRelation[]
}

export interface ResultPage {
  results: Result[]
  next?: string
}

const MAX_FILES = 1024
const MAX_METADATA = 4 * 1024 * 1024
const ENTRY_ROLES = new Set(['primary', 'supplementary', 'ocr_page', 'section', 'worksheet', 'image', 'original'])
const RELATION_ROLES: Record<string, readonly string[]> = {
  attachment_of: ['attachment'], fragment_of: ['ocr_page', 'ocr_text', 'section', 'worksheet'],
  resource_of: ['image', 'original', 'preview', 'worksheet', 'manifest'], derived_from: ['source', 'original'],
}

function identifier(value: unknown): string {
  if (typeof value !== 'string' || !/^[a-z\d][a-z\d._:-]{0,127}$/iu.test(value)) throw new Error('Invalid artifact identifier.')
  return value
}

function describeFile(id: unknown, relative: unknown, media: unknown, digest: unknown, bytes: unknown,
                      kind: unknown, suggested: unknown): ResultFile {
  if (typeof media !== 'string' || media.length > 255 || /[\x00-\x1f\x7f]/u.test(media) ||
      !/^[a-z\d!#$&^_.+-]+\/[a-z\d!#$&^_.+-]+(?:;.*)?$/iu.test(media) ||
      typeof digest !== 'string' || !/^[a-f0-9]{64}$/u.test(digest) ||
      typeof bytes !== 'number' || !Number.isSafeInteger(bytes) || bytes < 0 ||
      (kind !== undefined && kind !== 'document' && kind !== 'fragment' && kind !== 'resource')) {
    throw new Error('Invalid artifact type, digest or size.')
  }
  const suggestedName = suggested === undefined ? undefined : text(suggested)
  if (suggestedName !== undefined && (suggestedName === '.' || suggestedName === '..' || suggestedName.length > 255 ||
      /[\x00-\x1f\\/]/u.test(suggestedName))) throw new Error('Invalid artifact filename.')
  return { id: identifier(id), path: portablePath(relative), media, sha256: digest, bytes,
    ...(kind === undefined ? {} : { kind }), ...(suggestedName === undefined ? {} : { suggestedName }) }
}

function verifyPaths(paths: string[]): void {
  const files = new Set<string>()
  const directories = new Set<string>()
  for (const name of paths) {
    const parts = name.normalize('NFC').toLowerCase().split('/')
    const key = parts.join('/')
    if (files.has(key) || directories.has(key)) throw new Error('Conflicting artifact paths.')
    files.add(key)
    parts.pop()
    while (parts.length) {
      const directory = parts.join('/')
      if (files.has(directory)) throw new Error('Conflicting artifact directory.')
      directories.add(directory)
      parts.pop()
    }
  }
}

function verifyFiles(files: ResultFile[]): void {
  if (!files.length || files.length > MAX_FILES || new Set(files.map(file => file.id)).size !== files.length) {
    throw new Error('Invalid result group.')
  }
  verifyPaths(files.map(file => file.path))
}

function verifyResultSize(files: ResultFile[]): void {
  let total = 0
  for (const { bytes } of files) {
    total += bytes
    if (total > MAX_RESULT) throw new DocWenIssue('result_too_large')
  }
}

function graph(files: ResultFile[], rawEntries: unknown, rawRelations: unknown) {
  const byId = new Map(files.map(file => [file.id, file]))
  const ids = new Set(byId.keys())
  const entries = objects(rawEntries).map(item => {
    const id = identifier(item.artifact_id)
    if (!ids.has(id) || typeof item.ordinal !== 'number' || !Number.isSafeInteger(item.ordinal) || item.ordinal < 0 ||
        typeof item.preferred !== 'boolean' || typeof item.role !== 'string' || !ENTRY_ROLES.has(item.role)) {
      throw new Error('Invalid bundle entry.')
    }
    const kind = byId.get(id)?.kind
    if ((item.role === 'ocr_page' && kind !== 'fragment') ||
        (item.role === 'image' && kind !== 'resource') ||
        (item.role === 'section' && kind !== 'document' && kind !== 'fragment')) throw new Error('Invalid entry kind.')
    return { artifact_id: id, ordinal: item.ordinal, preferred: item.preferred, role: item.role }
  }).sort((a, b) => a.ordinal - b.ordinal)
  const entryIds = new Set(entries.map(entry => entry.artifact_id))
  if (!entries.length || entryIds.size !== entries.length || new Set(entries.map(e => e.ordinal)).size !== entries.length ||
      entries.filter(e => e.preferred).length > 1) throw new Error('Invalid bundle entry order or preference.')

  const edges = new Map<string, string[]>()
  const neighbors = new Map<string, string[]>()
  for (const id of ids) { edges.set(id, []); neighbors.set(id, []) }
  const owners = new Set<string>()
  const relations = objects(rawRelations).map(item => {
    const source = identifier(item.source_artifact_id)
    const target = identifier(item.target_artifact_id)
    const type = text(item.type)
    const role = text(item.role)
    if (!ids.has(source) || !ids.has(target) || source === target || !Object.hasOwn(RELATION_ROLES, type) ||
        !RELATION_ROLES[type].includes(role)) throw new Error('Invalid artifact relationship.')
    const from = byId.get(source)!
    const to = byId.get(target)!
    const manifest = role === 'manifest' && from.media === 'application/vnd.docwen.document-node+json' &&
      from.suggestedName === 'docwen-node.json' && to.kind === 'resource' &&
      entries.some(entry => entry.artifact_id === target && entry.preferred)
    if ((type === 'attachment_of' && (from.kind !== 'document' || to.kind !== 'document')) ||
        (type === 'fragment_of' && (from.kind !== 'fragment' || to.kind !== 'document')) ||
        (type === 'resource_of' && (from.kind !== 'resource' || (to.kind !== 'document' && to.kind !== 'fragment' && !manifest)))) {
      throw new Error('Artifact kinds differ from their relationship.')
    }
    if (type === 'fragment_of' || type === 'attachment_of' || item.ordinal !== undefined) {
      if (typeof item.ordinal !== 'number' || !Number.isSafeInteger(item.ordinal) || item.ordinal < 0) {
        throw new Error('Invalid artifact relationship order.')
      }
    }
    if (type !== 'derived_from') {
      if (owners.has(source) || entryIds.has(source)) throw new Error('Inconsistent artifact ownership.')
      owners.add(source)
    }
    edges.get(source)!.push(target)
    neighbors.get(source)!.push(target)
    neighbors.get(target)!.push(source)
    return { ...item, type, role, source_artifact_id: source, target_artifact_id: target }
  })
  const visited = new Set<string>()
  const active = new Set<string>()
  function visit(id: string) {
    if (active.has(id)) throw new Error('Cyclic artifact relationship.')
    if (visited.has(id)) return
    active.add(id)
    for (const target of edges.get(id)!) visit(target)
    active.delete(id)
    visited.add(id)
  }
  for (const id of ids) visit(id)
  const reachable = new Set(entryIds)
  for (const id of reachable) for (const target of neighbors.get(id)!) reachable.add(target)
  if (reachable.size !== ids.size) throw new Error('An artifact is disconnected from the result entries.')
  const primary = (entries.find(entry => entry.preferred) ?? entries[0]).artifact_id
  return { entries, relations, primary }
}

export async function collectBundle(
  { bundle, captures }: StagedBundle, destination: string, expectedMedia: string | undefined, signal: AbortSignal,
): Promise<Pick<Result, 'files' | 'primary'> & { entries: ResultEntry[]; relations: ResultRelation[] }> {
  signal.throwIfAborted()
  const files = bundle.artifacts.map(a => describeFile(a.artifact_id, a.logical_path, a.media_type, a.sha256, a.size_bytes,
    a.kind, a.suggested_name))
  // The client checked the wire graph. Apply DSH's portable saved-file rules before any write.
  verifyFiles(files)
  verifyResultSize(files)
  const resultGraph = graph(files, bundle.entries, bundle.relations)
  const first = files.find(file => file.id === resultGraph.primary)!
  if (expectedMedia && (first.media !== expectedMedia || first.kind !== 'document' ||
      !resultGraph.entries.some(entry => entry.artifact_id === first.id && entry.preferred && entry.role === 'primary') ||
      (expectedMedia === DOCX && files.length !== 1))) {
    throw new Error('DocWen did not return the expected primary document.')
  }
  const destRoot = await realpath(destination)
  if (destRoot !== destination || !(await lstat(destination)).isDirectory())
    throw new Error('The result directory has been redirected.')
  for (const file of files) {
    signal.throwIfAborted()
    const data = captures.get(file.id)?.handle
    if (!Buffer.isBuffer(data) || data.length !== file.bytes || hash(data) !== file.sha256)
      throw new Error('An output does not match its verified digest.')
    let directory = destRoot
    const parts = file.path.split('/')
    const name = parts.pop()!
    for (const part of parts) {
      directory = path.join(directory, part)
      try { await mkdir(directory, { mode: 0o700 }) } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      }
      if (!(await lstat(directory)).isDirectory() || await realpath(directory) !== directory) {
        throw new Error('The result directory has been redirected.')
      }
    }
    await writeFile(path.join(directory, name), data, { flag: 'wx', mode: 0o600, signal })
  }
  signal.throwIfAborted()
  return { files, ...resultGraph }
}

export async function readResultFile(
  root: string, file: ResultFile, signal: AbortSignal, inputLimit?: number,
): Promise<Buffer> {
  if (inputLimit !== undefined && file.bytes > inputLimit) throw new DocWenIssue('input_too_large')
  const physicalRoot = await realpath(root)
  const locator = await fileWithin(physicalRoot, path.resolve(physicalRoot, portablePath(file.path)))
  const bytes = await readLimited(locator, file.bytes, signal)
  if (bytes.length !== file.bytes || hash(bytes) !== file.sha256) throw new Error('The saved file has changed or is incomplete.')
  return bytes
}

// Both published previews used this unversioned envelope. Reopen it read-only:
// do not rewrite unknown or ambiguous manifests during discovery or recovery.
const resultFields = new Set(['id', 'label', 'created', 'primary', 'files', 'warnings', 'entries', 'relations'])

async function resultMetadata(file: string, signal: AbortSignal) {
  signal.throwIfAborted()
  if (!(await lstat(file)).isFile()) throw new Error('Invalid DocWen result index.')
  const data = await readLimited(file, MAX_METADATA, signal)
  const row = parseJsonObject(data)
  if (Object.keys(row).some(key => !resultFields.has(key))) throw new Error('Unsupported DocWen result manifest.')
  const id = text(row.id)
  // Both public previews used toISOString(). Never infer a date from the host locale or file times.
  const created = row.created === undefined || row.created === '' ? '' : text(row.created)
  const time = created ? Date.parse(created) : Number.MIN_SAFE_INTEGER
  if (!/^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/iu.test(id) ||
      (created && (!Number.isFinite(time) || new Date(time).toISOString() !== created)))
    throw new Error('Invalid DocWen result index.')
  return { row, id, created, time }
}

export async function resultTimeKey(file: string, expected: string, signal: AbortSignal): Promise<number> {
  const { id, time } = await resultMetadata(file, signal)
  if (id !== expected) throw new Error('The saved result has an unexpected identity.')
  return time
}

export async function readResult(file: string, signal?: AbortSignal): Promise<Result & { entries: ResultEntry[]; relations: ResultRelation[] }> {
  const timeout = AbortSignal.timeout(15_000)
  const { row, id, created } = await resultMetadata(file, signal ? AbortSignal.any([signal, timeout]) : timeout)
  const label = text(row.label)
  const warnings = row.warnings
  if (!Array.isArray(warnings) || !warnings.every(w => typeof w === 'string')) throw new Error('Invalid DocWen result index.')
  const files = objects(row.files).map(f => describeFile(f.id, f.path, f.media, f.sha256, f.bytes, f.kind, f.suggestedName))
  verifyFiles(files)
  const primary = identifier(row.primary)
  if (!files.some(f => f.id === primary)) throw new Error('Missing primary result file.')
  const savedGraph = graph(files, row.entries, row.relations)
  if (primary !== savedGraph.primary) throw new Error('Inconsistent primary result file.')
  verifyResultSize(files)
  return { id, label, created, warnings, files, ...savedGraph }
}
