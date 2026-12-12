import { fitsInputSlots, matchInputSlots, type InputSlot } from './input-assignment.js'
import { DocWenIssue } from './issues.js'
import path from 'node:path'
import { fileMedia } from './media.js'
import { object, objects, text, type Input } from './machine.js'
import { imageDescription, isPortablePath, markdownImages, portablePath } from './documents.js'
import { isInputFilename } from './task-request.js'

export type Json = Record<string, unknown>
export function mediaFor(name: string): string {
  const media = fileMedia(name)
  if (!media) throw new Error('This file type is not supported by the document workbench.')
  return media
}

export interface Source {
  name: string
  logicalPath?: string
  stagingName?: string
  workspaceIdentity?: string
  media: string
  bytes: Uint8Array
  role?: string
}
export function available(item: Json): boolean {
  return item.availability === 'available' || item.availability === 'limited'
}

export function inputSlots(capability: Json): Json[] {
  return objects(object(capability.input_shape).slots)
}

export function assignInputs(
  capability: Json,
  sources: Source[],
): { name: string; role: Input['role']; kind: Input['kind'] }[] {
  const slots = inputSlots(capability) as (Json & InputSlot)[]
  const chosen = matchInputSlots(slots, sources)
  if (!chosen || !fitsInputSlots(slots, chosen))
    throw new DocWenIssue('invalid_request', 'The selected files do not match the operation.')
  const names = new Set<string>()
  const reservedRoots = new Set(sources.flatMap(source => {
    const name = source.logicalPath ?? source.stagingName ?? source.name
    return isPortablePath(name) ? [name.split('/')[0].toLowerCase()] : []
  }))
  return sources.map((source, index) => {
    const slot = chosen[index]
    if (slot.kind !== 'document' && slot.kind !== 'resource')
      throw new DocWenIssue('unsupported_operation')
    const role = text(slot.role) as Input['role']
    let name = source.logicalPath ?? source.stagingName ?? source.name
    if (source.logicalPath === undefined && isInputFilename(name) && !isPortablePath(name)) {
      const safe = name.replace(/[:<>|"*?]/gu, '_').replace(/[. ]+$/u, '')
      const extension = path.posix.extname(safe)
      let stem = safe.slice(0, safe.length - extension.length).replace(/[. ]+$/u, '') || 'source'
      if (!isPortablePath(stem + extension)) stem = '_' + stem
      let attempt = 0
      do {
        const suffix = attempt === 0 ? '' : '-' + (attempt + 1)
        name = stem.slice(0, 1024 - extension.length - suffix.length) + suffix + extension
        attempt++
      } while (reservedRoots.has(name.toLowerCase()) || names.has(name.toLowerCase()))
    }
    name = portablePath(name)
    // Independent inputs may have identical basenames. Linked resource paths are part of authored Markdown.
    if (names.has(name.toLowerCase()) && role === 'source') name = `inputs/${index + 1}/${name}`
    if (names.has(name.toLowerCase())) throw new Error('Two selected resources have the same logical path.')
    names.add(name.toLowerCase())
    return { name, role, kind: slot.kind as Input['kind'] }
  })
}

/** Canonical inline destinations are interpreted by every supported Core. Preserve visible alt text,
 * including for reference-style images; never substitute inside code or ordinary links. */
export function bindImagePaths(markdown: string, paths: Map<string, string>, images = markdownImages(markdown)) {
  const bindings = new Map<string, string>()

  const edits: [number, number, string][] = []
  for (const image of images) {
    // Core uses this exact resource-less token to carry a Figure or image ID.
    if (image.linkOnly || image.token === '![image omitted]()') continue
    if (image.url === '') {
      edits.push([image.start, image.end, imageDescription(image.alt)])
      continue
    }
    const logical = paths.get(image.token)
    if (!logical) continue
    const alt = image.alt.replace(/[\\\[\]]/gu, value => '\\' + value)
    const size = image.dimensions ? ' =' + image.dimensions : ''
    const next = `![${alt}](${logical}${size})`
    edits.push([image.start, image.end, next])
    bindings.set(next, logical)
  }
  let offset = 0
  const pieces: string[] = []
  for (const [start, end, replacement] of edits) {
    pieces.push(markdown.slice(offset, start), replacement)
    offset = end
  }
  pieces.push(markdown.slice(offset))
  return {
    markdown: pieces.join(''),
    images: [...bindings].map(([authored_token, logical_path]) => ({ authored_token, logical_path })),
  }
}
