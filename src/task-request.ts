import { DocWenIssue } from './issues.js'
import { MAX_FILES_PER_TASK } from './limits.js'

type Json = Record<string, unknown>
export const INPUT_ROLES = ['source', 'linked_resource', 'bibliography', 'citation_style', 'neutral_document',
  'numbering_export_plan'] as const
export type InputRole = (typeof INPUT_ROLES)[number]
type InputPlacement = { role?: InputRole; logicalPath?: string }
export type RemoteSource = (
  | { kind: 'workspace'; path: string }
  | { kind: 'result'; resultId: string; artifactId: string }
  | { kind: 'attachment'; attachmentId: string; attachmentName?: string }) & InputPlacement
type UploadSource = { kind: 'upload'; field: string; name: string } & InputPlacement
export type TaskRequest<S = RemoteSource | UploadSource> =
  | { action: 'export'; messageIds: string[]; options: Json }
  | { action: 'process'; capabilityId: string; sources: S[]; options: Json }

function invalid(message: string): never {
  throw new DocWenIssue('invalid_request', message)
}

export function record(value: unknown, name: string): Json {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) invalid('Expected an object for ' + name + '.')
  return value as Json
}
export function keys(obj: Json, allowed: readonly string[]) {
  if (Object.keys(obj).some(key => !allowed.includes(key))) invalid('Unsupported DocWen argument.')
}
export function identifier(value: unknown): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9._:-]{1,180}$/u.test(value)) invalid('Invalid DocWen identifier.')
  return value
}
function bounded<T>(value: unknown, parse: (item: unknown) => T): T[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > MAX_FILES_PER_TASK)
    invalid('Choose between 1 and ' + MAX_FILES_PER_TASK + ' items.')
  return value.map(parse)
}
export function isRelativeWorkspacePath(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 1024 && !/[\x00-\x1f]/u.test(value) &&
    !/^(?:[\\/]|[a-z]:[\\/]|[a-z][a-z\d+.\-]*:[\\/]{2})/iu.test(value) && !value.split(/[\\/]/u).includes('..')
}

function relativePath(value: unknown): string {
  if (!isRelativeWorkspacePath(value)) invalid('Choose a relative file path within the workspace.')
  return value
}

export function isUploadField(value: unknown): value is string {
  return typeof value === 'string' && /^file\d{1,2}$/u.test(value)
}

export function attachmentKey(id: string, name?: string): string {
  return JSON.stringify([id, name])
}

export function isInputFilename(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 1024 && !/[\\/\x00-\x1f]/u.test(value) &&
    value !== '.' && value !== '..'
}

function attachmentFilename(value: unknown): string {
  if (!isInputFilename(value)) invalid('Choose the attachment by its filename.')
  return value
}

function placement(s: Json): InputPlacement {
  const value: InputPlacement = {}
  if (s.role !== undefined) {
    if (!INPUT_ROLES.some(role => role === s.role)) invalid('The selected file has an unsupported role.')
    value.role = s.role as InputRole
  }
  if (s.logicalPath !== undefined) value.logicalPath = relativePath(s.logicalPath)
  return value
}
function source(value: unknown, uploadsAllowed: boolean): RemoteSource | UploadSource {
  const s = record(value, 'source')
  const common = ['kind', 'role', 'logicalPath']
  switch (s.kind) {
    case 'workspace':
      keys(s, [...common, 'path'])
      return { kind: 'workspace', path: relativePath(s.path), ...placement(s) }
    case 'result':
      keys(s, [...common, 'resultId', 'artifactId'])
      return { kind: 'result', resultId: identifier(s.resultId), artifactId: identifier(s.artifactId), ...placement(s) }
    case 'attachment':
      keys(s, [...common, 'attachmentId', 'attachmentName'])
      return { kind: 'attachment', attachmentId: identifier(s.attachmentId),
        ...(s.attachmentName === undefined ? {} : { attachmentName: attachmentFilename(s.attachmentName) }),
        ...placement(s) }
    case 'upload':
      if (!uploadsAllowed) invalid('Choose an existing file or attachment for this operation.')
      keys(s, [...common, 'field', 'name'])
      if (!isUploadField(s.field) || !isInputFilename(s.name))
        invalid('Choose an uploaded file by its basename.')
      return { kind: 'upload', field: s.field, name: s.name, ...placement(s) }
    default: invalid('Unsupported DocWen source.')
  }
}

// Keep default choices absent on the wire. Core resolves inherited OCR placement
// for inline images. The spreadsheet route uses a different OCR switch.
export function allowedOcrChoice(options: Json, name: string, value: unknown): boolean {
  if (name === 'ocr_placement' && value === 'image_md') return options.image_mode !== 'base64'
  if (name === 'recognize_tables' && value === true) return (options.recognize_text ?? options.to_md_enable_ocr) === true
  return true
}

export function parseTaskRequest(value: unknown, uploadsAllowed?: false): TaskRequest<RemoteSource>
export function parseTaskRequest(value: unknown, uploadsAllowed: boolean): TaskRequest
export function parseTaskRequest(value: unknown, uploadsAllowed = false): TaskRequest {
  const args = record(value, 'task request')
  const options = args.options === undefined ? {} : record(args.options, 'options')
  if (args.action === 'export') {
    keys(args, ['action', 'messageIds', 'options'])
    return { action: 'export', messageIds: bounded(args.messageIds, identifier), options }
  }
  if (args.action === 'process') {
    keys(args, ['action', 'capabilityId', 'sources', 'options'])
    if (Object.entries(options).some(([key, value]) => !allowedOcrChoice(options, key, value)))
      invalid('Check OCR settings for the selected image output and text recognition mode.')
    return { action: 'process', capabilityId: identifier(args.capabilityId),
      sources: bounded(args.sources, item => source(item, uploadsAllowed)), options }
  }
  return invalid('Unknown DocWen action.')
}
