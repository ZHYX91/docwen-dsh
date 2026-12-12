import type { Bundle, Capture } from '@zhyx91/docwen-machine-client'
import { Readable } from 'node:stream'
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { DOCX, EXPORT, IMPORT, MARKDOWN, runMachine, type Input, type ManagedProcess } from '../src/machine.js'
import { collectBundle, hash, snapshot } from '../src/documents.js'
import { outputStage } from '../src/machine-stage.js'

const { result } = JSON.parse(readFileSync('contracts/fixtures/valid/machine.initialize.response.json', 'utf8'))
export const hello = { ...result, server: { name: 'DocWen', version: '0.24.2' } }
const shape = { cardinality: 'one', artifact_kinds: ['document'], relation_types: [], atomic_bundle: true }
export const capability = (id: string) => ({
  capability_id: id, operation: id === 'merge.pdf.documents' ? 'merge' : id === 'validate.docx' ? 'validate' : 'convert', availability: 'available',
  input_shape: { undeclared_roles: 'reject', slots: id === 'convert.markdown.to_docx' ? [
    { kind: 'document', role: 'neutral_document', media_types: ['application/vnd.docwen.resolved-document+json'], min_items: 1, max_items: 1 },
    { kind: 'resource', role: 'numbering_export_plan', media_types: ['application/vnd.docwen.numbering-export-plan+json'], min_items: 1, max_items: 1 },
  ] : id === EXPORT ? [
    { kind: 'document', role: 'source', media_types: [MARKDOWN], min_items: 1, max_items: 1 },
    { kind: 'resource', role: 'linked_resource', media_types: ['image/png', 'image/jpeg', 'image/gif', 'image/bmp', 'image/webp'], min_items: 0 },
  ] : id === IMPORT || id === 'validate.docx' ? [{ kind: 'document', role: 'source', media_types: [DOCX], min_items: 1, max_items: 1 }]
    : [{ kind: 'resource', role: 'source', media_types: ['application/pdf'], min_items: id === 'merge.pdf.documents' ? 2 : 1 }] },
  output_media_types: ['application/pdf'], output_shape: shape,
  options_schema: { type: 'object', properties: {}, additionalProperties: false },
})
export const plan = (id: string, options: unknown = {}, plan_id = 'p') => ({
  plan_id, capability_id: id, requires_confirmation: false, effective_options: options,
  output_shape: shape, warnings: [], limitations: [],
})
export const metrics = { duration_ms: 1, input_bytes: 1, output_bytes: 1 }
export function completed(root: string, media = 'application/pdf') {
  const name = media === MARKDOWN ? 'result.md' : 'result.pdf'
  writeFileSync(path.join(root, name), 'x')
  return { method: 'task/completed', params: { task_id: 'task.1', sequence: 2, metrics, diagnostics: [], bundle: {
    schema: 'docwen.artifact_bundle.v3', layout_schema: 'docwen.artifact_layout.v1',
    task_id: 'task.1', bundle_id: 'bundle.1', producer: { name: 'DocWen', product_version: hello.server.version, machine_protocol: 'docwen.machine.v2' },
    artifacts: [{ artifact_id: 'out', kind: 'document', suggested_name: name, locator: name,
      logical_path: name, size_bytes: 1, sha256: hash('x'), media_type: media }],
    entries: [{ artifact_id: 'out', role: 'primary', ordinal: 0, preferred: true }], relations: [],
  } } }
}

export async function runFixture(child: ManagedProcess, id: string, inputs: Input[],
  options: Record<string, unknown>, signal: AbortSignal, progress?: (n: number) => void) {
  const temporary = await realpath(await mkdtemp(path.join(os.tmpdir(), 'docwen-peer-')))
  try {
    const root = await mkdtemp(path.join(temporary, 'engine-'))
    if (!inputs.length) {
      if (id === IMPORT || id === 'validate.docx') inputs = [await snapshot(temporary, Buffer.from('x'), 'x.docx', DOCX, 'source', 'document')]
      else inputs = await Promise.all(['x.pdf', 'y.pdf'].map(name =>
        snapshot(temporary, Buffer.from(name), name, 'application/pdf', 'source', 'resource')))
    }
    const result = await runMachine(() => ({ stderr: Readable.from([]), ...child }), signal, performance.now() + 8000, async () => {},
      run => run(id, inputs, root, options, [], progress))
    return result.bundle
  } finally { await rm(temporary, { recursive: true, force: true }) }
}

// Saved-result fixtures exercise DSH's local format independently of Machine negotiation.
export async function collectFixture(data: unknown, producer: string, destination: string, media: string | undefined, signal: AbortSignal) {
  const bundle = data as Bundle
  const captures = new Map<string, Capture>()
  const stage = await outputStage(producer)
  for (const item of bundle.artifacts) captures.set(item.artifact_id, await stage.capture(item.locator, item.size_bytes, signal))
  return collectBundle({ bundle, captures, metrics, diagnostics: [] }, destination, media, signal)
}
