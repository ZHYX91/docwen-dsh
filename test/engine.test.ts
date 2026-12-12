import { MachineError } from '@zhyx91/docwen-machine-client'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, realpath, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PassThrough, Readable } from 'node:stream'
import { spawn } from 'node:child_process'
import { test } from 'node:test'

import { collectBundle, hash, readResult, readResultFile, snapshot } from '../src/documents.js'
import { hello, plan, capability, completed, runFixture, collectFixture } from './machine-fixture.js'
import { discoverMachine, type ManagedProcess } from '../src/machine.js'
import { fileMedia, jobsFor, wireIntent, workbenchOptions } from '../src/client-model.js'
import { parseTaskRequest } from '../src/task-request.js'
import { DocWenIssue } from '../src/issues.js'
import { MAX_DOCUMENT, MAX_RESULT } from '../src/limits.js'

type Json = Record<string, unknown>
const signal = new AbortController().signal

function machineFailure(code: string, terminal?: string) {
  return (error: unknown) => error instanceof DocWenIssue && error.cause instanceof MachineError &&
    error.cause.code === code && error.cause.terminal === terminal && error.cause.close?.stopped === true
}

function peer(reply: (request: Json, send: (message: Json) => void) => void): ManagedProcess {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const done = new Promise<{ exitCode: number }>(resolve => {
    stdin.once('end', () => { stdout.end(); resolve({ exitCode: 0 }) })
  })
  const send = (message: Json) => {
    const body = Buffer.from(JSON.stringify({ jsonrpc: '2.0', ...message }))
    const header = Buffer.from(`Content-Length: ${body.length}\r\n\r\n`)
    // Header and payload independently cross transport boundaries.
    for (const piece of [header.subarray(0, 3), header.subarray(3), body.subarray(0, 7), body.subarray(7)]) stdout.write(piece)
  }
  stdin.on('data', (chunk: Buffer) => {
    const request = JSON.parse(chunk.subarray(chunk.indexOf('\r\n\r\n') + 4).toString())
    if (request.method === 'initialize') {
      return send({ id: request.id, result: hello })
    }
    reply(request, send)
  })
  return { stdin, stdout, stderr: Readable.from([]), done, terminate: () => { stdin.end() }, waitForExit: async () => { await done; return true } }
}

test('accepts only the canonical Machine v2 header and BOM-free UTF-8 payload', async (t) => {
  const payload = Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: '1', error: { code: -32602, message: 'ordinary rejection' } }))
  const bom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), payload])
  for (const [name, header, body, expected] of [
    ['canonical rejection', `Content-Length: ${payload.length}`, payload, 'rpc_error'],
    ['lowercase header', `content-length: ${payload.length}`, payload, 'invalid_frame_header'],
    ['overlong header', 'X'.repeat(65), payload, 'frame_header_too_large'],
    ['oversized response', 'Content-Length: 16777217', payload, 'frame_too_large'],
    ['UTF-8 BOM', `Content-Length: ${bom.length}`, bom, 'invalid_frame_payload'],
  ] as const) {
    await t.test(name, async () => {
      const stdin = new PassThrough(), stdout = new PassThrough()
      const done = new Promise<{ exitCode: number }>(resolve => {
        stdin.once('end', () => { stdout.end(); resolve({ exitCode: 0 }) })
      })
      stdin.once('data', () => {
        stdout.write(Buffer.from(`${header}\r\n\r\n`))
        stdout.write(body)
      })
      const child = { stdin, stdout, done, terminate: () => stdin.end(), waitForExit: async () => { await done; return true } }
      await assert.rejects(discoverMachine(() => ({ ...child, stderr: Readable.from([]) }), signal, performance.now() + 3000), (error: unknown) => {
        assert.ok(error instanceof DocWenIssue)
        assert.equal((error.cause as { code: string }).code, expected)
        return true
      })
    })
  }
})

test('reports the same 16 MiB limit before sending an oversized task plan', async () => {
  const seen: unknown[] = []
  const child = peer(({ id, method }, send) => {
    seen.push(method)
    send({ id, result: { capabilities: [{ ...capability('merge.pdf.documents'), options_schema: { type: 'object', additionalProperties: false, properties: { label: { type: 'string' } } } }] } })
  })
  await assert.rejects(runFixture(child, 'merge.pdf.documents', [], { label: 'x'.repeat(16 * 1024 * 1024) }, signal), machineFailure('frame_too_large'))
  assert.deepEqual(seen, ['capability/list'])
})

test('discovers all resource catalogs through a negotiated session', async () => {
  const seen: string[] = []
  const catalog = await discoverMachine(() => peer(({ id, method, params }, send) => {
    if (method === 'capability/list') return send({ id, result: { capabilities: [
      ...['validate.docx', 'convert.markdown.to_docx', 'convert.markdown_source.to_docx', 'convert.ofd.to_pdf'].map(capability),
      { ...capability('merge.pdf.documents'), operation: 'convert' },
    ] } })
    assert.equal(method, 'resource/list')
    const { kind } = params as { kind: string }
    seen.push(kind)
    send({ id, result: { kind, resources: [] } })
  }), signal, performance.now() + 3000)
  assert.deepEqual(seen, ['templates', 'numbering-schemes', 'optimizations'])
  assert.deepEqual(catalog.capabilities.map(c => c.capability_id), ['validate.docx', 'convert.markdown_source.to_docx'])
  assert.equal(catalog.version, hello.server.version)
  assert.deepEqual([catalog.templates, catalog.numberingSchemes, catalog.optimizations], [[], [], []])
})

test('discovery hides unsupported defaults and page relationships without losing other operations', async () => {
  const source = capability('convert.markdown_source.to_docx')
  const validate = capability('validate.docx')
  const catalog = await discoverMachine(() => peer(({ id, method, params }, send) => {
    if (method === 'capability/list') return send({ id, result: { capabilities: [
      { ...source, options_schema: { ...source.options_schema, properties: { locale: { type: 'string', default: 'zh_CN' } } } },
      { ...validate, output_shape: { ...validate.output_shape, relation_payloads: ['page_resource'] } },
      capability('merge.pdf.documents'),
    ] } })
    assert.equal(method, 'resource/list')
    send({ id, result: { kind: (params as Json).kind, resources: [] } })
  }), signal, performance.now() + 3000)
  assert.deepEqual(catalog.capabilities.map(c => c.capability_id), ['merge.pdf.documents'])
})

test('runs a discovered limited capability and preserves input order, public options and progress', async () => {
  const tmp = await realpath(await mkdtemp(path.join(os.tmpdir(), 'docwen-snap-')))
  try {
    const pdfs = await Promise.all(['z.pdf', 'a.pdf'].map(name => snapshot(tmp, Buffer.from(name), name, 'application/pdf', 'source', 'resource')))
    const progress: number[] = []
    const seen: string[] = []
    const id = 'merge.pdf.documents'
    let stage = ''
    const terminal = await runFixture(peer((request, send) => {
      const method = request.method as string
      seen.push(method)
      const respond = (result: Json) => send({ id: request.id, result })
      if (method === 'capability/list') return respond({ capabilities: [{ ...capability(id), availability: 'limited' }] })
      if (method === 'task/plan') {
        const params = request.params as Json
        assert.deepEqual(params.inputs, pdfs)
        assert.deepEqual(pdfs.map(f => [f.logical_path, f.kind]), [['z.pdf', 'resource'], ['a.pdf', 'resource']])
        assert.deepEqual(params.options, {})
        stage = (params.output as { staging_root: { path: string } }).staging_root.path
        return respond(plan(id))
      }
      assert.equal(method, 'task/execute')
      respond({ state: 'accepted', task_id: 'task.1' })
      send({ method: 'task/progress', params: { task_id: 'task.1', sequence: 1, completed: 37, total: 100, unit: 'percent', phase: 'conversion' } })
      send(completed(stage))
    }), id, pdfs, {}, signal, p => progress.push(p))
    assert.equal(terminal.task_id, 'task.1')
    assert.deepEqual(seen, ['capability/list', 'task/plan', 'task/execute'])
    assert.deepEqual(progress, [37])
  } finally { await rm(tmp, { recursive: true, force: true }) }
})

for (const ext of ['html', 'enex', 'xlsx']) {
  test(ext + ' keeps OCR defaults implicit from workbench through Machine planning', async () => {
    const tmp = await realpath(await mkdtemp(path.join(os.tmpdir(), 'docwen-ocr-')))
    try {
      const route = 'convert.' + ext + '.to_markdown'
      const name = 'source.' + ext, media = fileMedia(name)
      const input = await snapshot(tmp, Buffer.from('x'), name, media, 'source', 'resource')
      const ocr = ext === 'xlsx' ? 'to_md_enable_ocr' : 'recognize_text'
      const cap = {
        ...capability(route), output_media_types: ['text/markdown'],
        output_shape: { ...capability(route).output_shape, cardinality: 'many' },
        input_shape: { undeclared_roles: 'reject', slots: [
          { role: 'source', kind: 'resource', media_types: [media], min_items: 1, max_items: 1 },
        ] },
        options_schema: { type: 'object', additionalProperties: false, properties: {
          image_mode: { type: 'string', default: 'file', enum: ['file', 'base64'] },
          ocr_placement: { type: 'string', default: 'image_md', enum: ['image_md', 'main_md'] },
          [ocr]: { type: 'boolean', default: false },
          recognize_tables: { type: 'boolean' },
        } },
      }
      function requestOptions(options: Json) {
        const [job] = jobsFor(cap, [{ key: name, label: name, media, source: { kind: 'workspace', path: name } }],
          { ...workbenchOptions(cap), image_mode: 'base64', ...options })
        return parseTaskRequest(JSON.parse(String(wireIntent(job.intent).body))).options
      }
      assert.throws(() => requestOptions({ ocr_placement: 'image_md' }), { code: 'invalid_request' })
      assert.throws(() => requestOptions({ recognize_tables: true }), { code: 'invalid_request' })
      assert.throws(() => requestOptions({ [ocr]: false, recognize_tables: true }), { code: 'invalid_request' })
      for (const settings of [{}, { [ocr]: false }, { [ocr]: true, recognize_tables: true }]) {
        const expected = { image_mode: 'base64', ...settings }
        let stage = ''
        const terminal = await runFixture(peer(({ id, method, params }, send) => {
          if (method === 'capability/list') return send({ id, result: { capabilities: [cap] } })
          if (method === 'task/plan') {
            assert.deepEqual((params as Json).options, expected)
            stage = (params as { output: { staging_root: { path: string } } }).output.staging_root.path
            return send({ id, result: { ...plan(route, { [ocr]: false, ...expected, ocr_placement: 'main_md' }),
              output_shape: cap.output_shape } })
          }
          assert.equal(method, 'task/execute')
          send({ id, result: { state: 'accepted', task_id: 'task.1' } })
          const done = completed(stage, 'text/markdown')
          done.params.sequence = 1
          send(done)
        }), route, [input], requestOptions(settings), signal)
        assert.equal(terminal.task_id, 'task.1')
      }
    } finally { await rm(tmp, { recursive: true, force: true }) }
  })
}

test('does not dispatch a capability that became unavailable after earlier discovery', async () => {
  const ids: unknown[] = []
  await assert.rejects(runFixture(peer(({ id, method }, send) => {
    ids.push(method)
    send({ id, result: { capabilities: [{ ...capability('validate.docx'), availability: 'unavailable' }] } })
  }), 'validate.docx', [], {}, signal), { code: 'unsupported_operation' })
  assert.deepEqual(ids, ['capability/list'])
})

test('does not accept duplicate or truncated output after the completed task', async (t) => {
  for (const kind of ['duplicate', 'truncated'] as const) {
    await t.test(kind, async () => {
      let stage = ''
      const child = peer(({ id, method, params }, send) => {
        if (method === 'capability/list') return send({ id, result: { capabilities: [
          capability('merge.pdf.documents'),
        ] } })
        if (method === 'task/plan') {
          stage = (params as { output: { staging_root: { path: string } } }).output.staging_root.path
          return send({ id, result: plan('merge.pdf.documents') })
        }
        send({ id, result: { state: 'accepted', task_id: 'task.1' } })
        const finish = completed(stage)
        send(finish)
        if (kind === 'duplicate') send({ ...finish, params: { ...finish.params, sequence: 3 } })
        else (child.stdout as PassThrough).write('Content-Length: 25\r\n\r\n{"jsonrpc":')
      })
      await assert.rejects(runFixture(child, 'merge.pdf.documents', [], {}, signal),
        machineFailure(kind === 'duplicate' ? 'unexpected_notification' : 'frame_length_mismatch', 'completed'))
      assert.equal(await child.waitForExit(), true)
    })
  }
})

test('waits for the actual process pipe to close before accepting a terminal result', { timeout: 15_000 }, async (t) => {
  for (const mode of ['valid', 'duplicate', 'truncated']) {
    await t.test(mode, async () => {
      const temp = await mkdtemp(path.join(os.tmpdir(), 'docwen-tail-'))
      const fixture = JSON.stringify({ hello, cap: capability('merge.pdf.documents'), plan: plan('merge.pdf.documents'), finish: completed(temp) })
      await rm(temp, { recursive: true, force: true })
      const child = spawn(process.execPath, [path.resolve('test/fixtures/machine-terminal-tail.mjs'), mode, fixture], {
        stdio: ['pipe', 'pipe', 'pipe'],
      })
      const done = new Promise<{ exitCode: number | null }>((resolve, reject) => {
        child.once('error', reject)
        child.once('close', exitCode => resolve({ exitCode }))
      })
      const managed: ManagedProcess = { stdin: child.stdin, stdout: child.stdout, stderr: child.stderr, done,
        terminate: () => { child.kill() }, waitForExit: async () => { await done; return true } }
      try {
        const result = runFixture(managed, 'merge.pdf.documents', [], {}, signal)
        if (mode === 'valid') assert.equal((await result).task_id, 'task.1')
        else await assert.rejects(result, machineFailure(mode === 'duplicate' ? 'unexpected_notification' : 'frame_length_mismatch', 'completed'))
        assert.equal((await done).exitCode, 0)
      } finally { child.kill() }
    })
  }
})

test('rejects a plan for a different capability before submitting it', async () => {
  const methods: unknown[] = []
  await assert.rejects(runFixture(peer(({ id, method }, send) => {
    methods.push(method)
    if (method === 'capability/list') {
      return send({ id, result: { capabilities: [
        capability('validate.docx'),
      ] } })
    }
    assert.equal(method, 'task/plan')
    send({ id, result: plan('convert.docx.to_markdown') })
  }), 'validate.docx', [], {}, signal), { code: 'docwen_incompatible' })
  assert.deepEqual(methods, ['capability/list', 'task/plan'])
})

test('validates the 96 MiB output budget independently of the 32 MiB input limit', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'docwen-output-budget-'))
  const metadata = path.join(root, 'result.json')
  const staging = path.join(root, 'absent-engine')
  const destination = path.join(root, 'absent-output')
  const bytes33 = MAX_DOCUMENT + 1024 * 1024

  function result(sizes: number[]) {
    const files = sizes.map((bytes, i) => ({
      id: 'pdf-' + i, path: 'document-' + i + '.pdf', kind: 'document', media: 'application/pdf',
      bytes, sha256: hash('metadata only'),
    }))
    const entries = files.map(({ id }, ordinal) => ({
      artifact_id: id, ordinal, role: 'primary', preferred: ordinal === 0,
    }))
    return { id: 'de200000-0000-4000-8000-000000000000', label: 'Merged PDF', created: '2026-12-09T08:07:06.123Z',
      warnings: [], primary: files[0].id, files, entries, relations: [] }
  }

  async function collect(sizes: number[]) {
    const { files, entries, relations } = result(sizes)
    const artifacts = files.map(({ id, path, kind, media, bytes, sha256 }) => ({
      artifact_id: id, logical_path: path, suggested_name: path, locator: path, kind,
      media_type: media, size_bytes: bytes, sha256,
    }))
    return collectBundle({ bundle: {
      task_id: 'merge.1', bundle_id: 'bundle.1', schema: 'docwen.artifact_bundle.v3', layout_schema: 'docwen.artifact_layout.v1',
      producer: { name: 'DocWen', machine_protocol: 'docwen.machine.v2', product_version: 'fixture' },
      artifacts, entries, relations,
    } as import('@zhyx91/docwen-machine-client').Bundle, captures: new Map(), diagnostics: [],
      metrics: { duration_ms: 0, input_bytes: 0, output_bytes: 0 } }, destination, 'application/pdf', signal)
  }

  try {
    await writeFile(metadata, JSON.stringify(result([bytes33, MAX_RESULT - bytes33])))
    const saved = await readResult(metadata)
    assert.deepEqual(saved.files.map(file => file.bytes), [bytes33, MAX_RESULT - bytes33])
    await assert.rejects(readResultFile(staging, saved.files[0], signal, MAX_DOCUMENT), { code: 'input_too_large' })
    await assert.rejects(collect([bytes33]), { code: 'ENOENT' })

    for (const sizes of [[MAX_RESULT + 1], [bytes33, MAX_RESULT - bytes33 + 1]]) {
      await assert.rejects(collect(sizes), { code: 'result_too_large' })
      await writeFile(metadata, JSON.stringify(result(sizes)))
      await assert.rejects(readResult(metadata), { code: 'result_too_large' })
    }
    await assert.rejects(collect([-1]), /Invalid artifact type, digest or size/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('preserves every ordered resource entry, physical-page relation and nested file even without a preferred entry', async () => {
  const tmp = await realpath(await mkdtemp(path.join(os.tmpdir(), 'docwen-graph-')))
  try {
    const staging = path.join(tmp, 'engine')
    const output = path.join(tmp, 'files')
    await Promise.all([mkdir(staging), mkdir(output)])
    const contents = [['z', 'z.md', 'document', 'text/markdown'], ['a', 'pages/1.md', 'fragment', 'text/markdown'],
      ['i', 'pages/media/1.png', 'resource', 'image/png'], ['table', 'tables/2.csv', 'resource', 'text/csv']]
    const artifacts = await Promise.all(contents.map(async ([id, name, kind, media]) => {
      const payload = Buffer.from(name)
      await writeFile(path.join(staging, id), payload)
      return { artifact_id: id, logical_path: name, suggested_name: path.basename(name), locator: id,
        size_bytes: payload.length, sha256: hash(payload), kind, media_type: media }
    }))
    const entries = [{ artifact_id: 'table', role: 'worksheet', ordinal: 1, preferred: false },
      { artifact_id: 'z', role: 'primary', ordinal: 0, preferred: false }]
    const page = { fragment_kind: 'page', page_index: 1, page_count: 1, source_page: 1, ocr_status: 'success' }
    const relations = [
      { type: 'fragment_of', role: 'ocr_page', source_artifact_id: 'a', target_artifact_id: 'z', ordinal: 0, page_fragment: page },
      { type: 'resource_of', role: 'image', source_artifact_id: 'i', target_artifact_id: 'a', page_resource: { source_page: 1 } },
    ]
    const bundle = { bundle_id: 'bundle.1', task_id: 'task.1', schema: 'docwen.artifact_bundle.v3',
      layout_schema: 'docwen.artifact_layout.v1', producer: { name: 'DocWen', product_version: 'v', machine_protocol: 'docwen.machine.v2' },
      artifacts, entries, relations }
    await assert.rejects(collectFixture({ ...bundle, entries: entries.map(e => ({ ...e, preferred: true })) }, staging, output, undefined, signal), /preference/)
    assert.deepEqual(await readdir(output), [])
    await assert.rejects(collectFixture({ ...bundle, relations: [] }, staging, output, undefined, signal), /disconnected/)
    const collected = await collectFixture(bundle, staging, output, undefined, signal)
    assert.equal(collected.primary, 'z')
    assert.deepEqual(collected.entries.map(e => e.artifact_id), ['z', 'table'])
    assert.deepEqual(collected.relations, relations)
    for (const file of collected.files) assert.equal(await readFile(path.join(output, file.path), 'utf8'), file.path)
    const metadata = path.join(tmp, 'result.json')
    const saved = { ...collected, id: 'de200000-0000-4000-8000-000000000000', label: 'Review', warnings: [], created: new Date().toISOString() }
    await writeFile(metadata, JSON.stringify(saved))
    assert.deepEqual(await readResult(metadata), saved)
    const legacy = { id: saved.id, label: saved.label, warnings: [], created: saved.created, primary: 'z',
      files: [{ id: 'z', path: 'z.md', media: 'text/markdown', sha256: artifacts[0].sha256, bytes: 4 }] }
    await writeFile(metadata, JSON.stringify(legacy))
    await assert.rejects(readResult(metadata), /array/)
    await writeFile(metadata, JSON.stringify({ ...saved, files: [{ ...legacy.files[0], path: '../outside' }] }))
    await assert.rejects(readResult(metadata), /nonportable/)
  } finally { await rm(tmp, { recursive: true, force: true }) }
})
