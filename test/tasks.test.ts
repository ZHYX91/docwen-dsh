import { MachineError } from '@zhyx91/docwen-machine-client'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import nodeFs, { readFileSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import fs, { mkdtemp, mkdir, realpath, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PassThrough, Readable } from 'node:stream'
import { test } from 'node:test'
import type { Nodes } from 'mdast'
import { fromMarkdown } from 'mdast-util-from-markdown'
import { toString as markdownText } from 'mdast-util-to-string'
import { gfmFootnoteFromMarkdown } from 'mdast-util-gfm-footnote'
import { gfmFootnote } from 'micromark-extension-gfm-footnote'
import { hello, plan, metrics, collectFixture } from './machine-fixture.js'
import { hash } from '../src/documents.js'
import { SessionBinding } from '../src/client-session.js'
import peerSplit from './fixtures/artifact-bundle.pdf-split.json' with { type: 'json' }
import { assignInputs, bindImagePaths } from '../src/inputs.js'
import { MAX_DOCUMENT, MAX_FILES_PER_TASK, MAX_PREVIEW } from '../src/limits.js'
import { DOCX, EXPORT, MARKDOWN } from '../src/machine.js'
import { hasMarkdownCompanionFiles } from '../src/result-links.js'
import { ResultStore } from '../src/result-store.js'
import { DocumentTasks, type TaskPorts } from '../src/tasks.js'
import { receiveUploads } from '../src/uploads.js'

const PDF = 'application/pdf'
const slot = (m: string[], many = false) => ({
  role: 'source',
  kind: 'resource',
  media_types: m,
  min_items: many ? 2 : 1,
  ...(many ? {} : { max_items: 1 }),
})
const cap = (id: string, sources: string[], many = false) => ({
  capability_id: id,
  operation: many ? 'merge' : 'convert',
  input_shape: { undeclared_roles: 'reject', slots: [slot(sources, many)] },
  availability: 'available',
  output_media_types: [PDF],
  output_shape: { cardinality: 'one', artifact_kinds: ['document'], relation_types: [], atomic_bundle: true },
  options_schema: { type: 'object', properties: {}, additionalProperties: false, required: [] },
})
const merge = cap('merge.pdf.documents', [PDF], true),
  pictures = {
    ...cap('merge.images.to_tiff', ['image/png', 'image/jpeg', 'image/gif', 'image/bmp', 'image/webp', 'image/tiff'], true),
    output_media_types: ['image/tiff'],
    output_shape: { ...merge.output_shape, artifact_kinds: ['resource'] },
  },
  exportWord = {
    ...cap(EXPORT, [MARKDOWN]),
    input_shape: { undeclared_roles: 'reject', slots: [
      { ...slot([MARKDOWN]), kind: 'document' },
      { role: 'linked_resource', kind: 'resource', media_types: ['image/png', 'image/jpeg', 'image/gif', 'image/bmp', 'image/webp'], min_items: 0 },
    ] },
    output_media_types: [DOCX],
    options_schema: { type: 'object', additionalProperties: false, properties: {
      markdown_resource_bindings: { type: 'object', additionalProperties: false, properties: {
        authored_sha256: { type: 'string' }, images: { type: 'array', items: {
          type: 'object', additionalProperties: false,
          properties: { authored_token: { type: 'string' }, logical_path: { type: 'string' } },
        } },
      } },
    }, required: [] },
  }

test('PDF merging never accepts an unsupported mixed layout input', () => {
  assert.throws(() => assignInputs(merge, [
    { name: 'a.pdf', media: PDF, bytes: Buffer.from('a') },
    { name: 'b.ofd', media: 'application/vnd.ofd', bytes: Buffer.from('b') },
  ]), { code: 'invalid_request' })
})

test('binds referenced images without rewriting code, ordinary links or visible alt text', () => {
  const md = '![Photo][p]\n\n[p]: a.png\n\n`![Photo][p]`\n\n[Photo][p]'
  const actual = bindImagePaths(md, new Map([['![Photo][p]', 'images/a.png']]))
  assert.equal(actual.markdown, md.replace('![Photo][p]', '![Photo](images/a.png)'))
  assert.deepEqual(actual.images, [
    { authored_token: '![Photo](images/a.png)', logical_path: 'images/a.png' },
  ])
})

function harness(root: string, mode: 'ok' | 'fail' | 'cancel' | 'awaiting-exit') {
  const planned: string[] = []
  const plannedInputNames: string[][] = []
  const plannedOptions: Record<string, unknown>[] = []
  let cancel = () => {}
  let exitConfirmed = mode !== 'awaiting-exit'
  let launches = 0
  const process = () => {
    launches++
    const stdin = new PassThrough(),
      stdout = new PassThrough()
    const done = new Promise<{ exitCode: number }>((resolve) =>
      stdin.on('end', () => {
        stdout.end()
        resolve({ exitCode: 0 })
      }),
    )
    let task: {
      capability_id: string
      options: Record<string, unknown>
      inputs: { locator: { path: string }; logical_path: string }[]
      output: { staging_root: { path: string } }
    }
    const send = (frame: object) => {
      const body = JSON.stringify({ jsonrpc: '2.0', ...frame })
      stdout.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`)
    }
    stdin.on('data', (chunk: Buffer) => {
      const r = JSON.parse(chunk.toString().split('\r\n\r\n')[1]),
        reply = (result: object) => send({ id: r.id, result })
      switch (r.method) {
        case 'initialize':
          return reply(hello)
        case 'capability/list':
          return reply({ capabilities: [merge, pictures, exportWord] })
        case 'resource/list':
          return reply({ kind: r.params.kind, resources: [] })
        case 'task/plan':
          task = r.params
          planned.push(task.capability_id)
          plannedInputNames.push(task.inputs.map(input => input.logical_path))
          plannedOptions.push(task.options)
          return reply({
            ...plan(task.capability_id, task.options, 'p' + planned.length),
            output_shape: task.capability_id === pictures.capability_id ? pictures.output_shape : merge.output_shape,
          })
        case 'task/cancel':
          reply({ task_id: r.params.task_id, state: 'cancellation_requested' })
          return send({ method: 'task/cancelled', params: { task_id: r.params.task_id, sequence: 1, reason: 'cancel', diagnostics: [] } })
        case 'task/execute': {
          const task_id = 't' + planned.length
          reply({ state: 'accepted', task_id })
          const base = { task_id, sequence: 1 }
          if (task.capability_id === merge.capability_id) {
            if (mode === 'fail')
              return send({
                method: 'task/failed',
                params: { ...base, diagnostics: [], error: { category: 'conversion_failed', code: 'merge_failed', retryable: false, message: 'PDF merge failed' } },
              })
            if (mode === 'cancel') {
              setImmediate(() => cancel())
              return
            }
          }
          const data = Buffer.concat(task.inputs.map((i) => readFileSync(i.locator.path)))
          const isWord = task.capability_id === EXPORT
          const isImage = task.capability_id === pictures.capability_id
          const name = isWord ? 'document.docx' : isImage ? 'document.tiff' : 'document.pdf'
          writeFileSync(path.join(task.output.staging_root.path, name), data)
          return send({
            method: 'task/completed',
            params: {
              ...base, metrics,
              diagnostics: [],
              bundle: {
                schema: 'docwen.artifact_bundle.v3',
                layout_schema: 'docwen.artifact_layout.v1',
                task_id,
                bundle_id: 'bundle.t',
                producer: {
                  name: 'DocWen',
                  machine_protocol: 'docwen.machine.v2',
                  product_version: hello.server.version,
                },
                artifacts: [
                  {
                    artifact_id: 'out',
                    kind: isImage ? 'resource' : 'document',
                    suggested_name: name,
                    logical_path: name,
                    locator: name,
                    size_bytes: data.length,
                    sha256: hash(data),
                    media_type: isWord ? DOCX : isImage ? 'image/tiff' : PDF,
                  },
                ],
                entries: [{ artifact_id: 'out', preferred: true, ordinal: 0, role: isImage ? 'image' : 'primary' }],
                relations: [],
              },
            },
          })
        }
        default:
          throw new Error('Unexpected request ' + r.method)
      }
    })
    return {
      stdin,
      stdout, stderr: Readable.from([]),
      done,
      terminate() {
        stdin.end()
      },
      async waitForExit() {
        await done
        return exitConfirmed
      },
    }
  }
  const ports: TaskPorts = {
    workspaceFiles: {
      scopeOf: async (sessionId) => ({ sessionId, workspaceRoot: root }),
      stat: async () => {
        throw Error()
      },
      readBytes: async () => {
        throw Error()
      },
    },
    sessionQuery: { readSession: async () => ({ events: [] }) },
    attachments: {
      readFileStream() {
        throw Error()
      },
      readImage() {
        throw Error()
      },
      imageHostPath: () => undefined,
    },
    subprocess: { resolveExecutable: async () => '/docwen', spawn: process },
  }
  const service = new DocumentTasks(ports, new ResultStore(root), 'docwen')
  cancel = () => service.closeSession('s')
  return { service, planned, plannedInputNames, plannedOptions, launches: () => launches, confirmExit: () => { exitConfirmed = true } }
}

test('connection classifies executable permissions and separates its deadline from caller cancellation', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'docwen-connection-'))
  const { service } = harness(root, 'ok')
  const { routeHandler } = await import('../src/host.js')
  const dispatch = routeHandler(service)
  const check = (signal?: AbortSignal) =>
    dispatch(new Request('http://test/api/docwen-dsh?sessionId=s&action=catalog', { signal }))
  const resolveExecutable = service.ports.subprocess.resolveExecutable
  try {
    service.ports.subprocess.resolveExecutable = async () => {
      throw Object.assign(new Error('private path'), { code: 'EACCES' })
    }
    let response = await check()
    assert.equal(response.status, 403)
    assert.equal((await response.json()).code, 'docwen_permission_denied')
    service.ports.subprocess.resolveExecutable = resolveExecutable
    service.ports.subprocess.spawn = () => {
      throw Object.assign(new Error('private process'), { code: 'EPERM' })
    }
    response = await check()
    assert.equal(response.status, 403)
    assert.equal((await response.json()).code, 'docwen_permission_denied')

    service.ports.subprocess.spawn = () => ({
      stdin: new PassThrough(),
      stdout: Readable.from([]), stderr: Readable.from([]),
      done: Promise.reject(Object.assign(new Error('private process'), { code: 'EACCES' })),
      terminate() {},
      async waitForExit() { return true },
    })
    response = await check()
    assert.equal(response.status, 403)
    assert.equal((await response.json()).code, 'docwen_permission_denied')

    const timeout = AbortSignal.timeout.bind(AbortSignal)
    const deadline = new AbortController()
    t.mock.method(AbortSignal, 'timeout', (ms: number) => ms === 60_000 ? deadline.signal : timeout(ms))
    service.ports.subprocess.resolveExecutable = async (_command, _env, signal) => {
      deadline.abort(new DOMException('Deadline reached', 'TimeoutError'))
      signal.throwIfAborted()
      return 'docwen'
    }
    response = await check()
    assert.equal(response.status, 504)
    assert.equal((await response.json()).code, 'docwen_connection_timeout')
    const caller = new AbortController()
    caller.abort(new DOMException('Caller timed out', 'TimeoutError'))
    response = await check(caller.signal)
    assert.equal(response.status, 499)
    assert.equal((await response.json()).code, 'request_cancelled')
  } finally {
    await service.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

test('an executable that exits before initialization invalidates a previously ready UI connection', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'docwen-exits-during-initialize-'))
  const { service, plannedInputNames } = harness(root, 'ok')
  const { routeHandler } = await import('../src/host.js')
  const dispatch = routeHandler(service)
  const spawn = service.ports.subprocess.spawn
  const responses: { action: string | null; status: number; taskId: string | null }[] = []
  const input = { absolutePath: path.join(root, 'note.md'), version: 'one', bytes: 6 }
  service.ports.workspaceFiles.stat = async () => input
  service.ports.workspaceFiles.readBytes = async () => ({ ...input, offset: 0, eof: true, data: Buffer.from('Test.\n') })
  let exitsAtStartup = false
  service.ports.subprocess.spawn = spec => {
    if (!exitsAtStartup) return spawn(spec)
    const stdin = new PassThrough(), stdout = new PassThrough()
    stdout.end()
    return { stdin, stdout, stderr: Readable.from([]), done: Promise.resolve({ exitCode: 1 }), terminate() {}, waitForExit: async () => true }
  }
  t.mock.method(globalThis, 'fetch', async (address: string, init: RequestInit) => {
    const url = new URL(address, 'http://test')
    const response = await dispatch(new Request(url, init))
    responses.push({ action: url.searchParams.get('action'), status: response.status, taskId: url.searchParams.get('taskId') })
    return response
  })
  const binding = new SessionBinding('s')
  try {
    await binding.refreshCatalog()
    assert.equal(binding.snapshot().connection.status, 'ready')
    exitsAtStartup = true
    await binding.submit([{ label: 'note.md', status: 'queued', intent: { action: 'process', capabilityId: EXPORT,
      options: {}, inputs: [{ key: 'note', label: 'note.md', media: MARKDOWN, source: { kind: 'workspace', path: 'note.md' } }],
    } }])
    const failed = binding.snapshot().jobs[0]
    assert.equal(failed.status, 'failed')
    assert.equal(failed.error, 'docwen_unavailable')
    assert.deepEqual(binding.snapshot().connection, { status: 'failed', code: 'docwen_unavailable' })
    assert.deepEqual(responses.map(({ action, status }) => [action, status]), [['catalog', 200], ['run', 503], ['result', 404]])
    assert.deepEqual(plannedInputNames, [])

    exitsAtStartup = false
    await binding.refreshCatalog(true)
    await binding.retry()
    assert.equal(binding.snapshot().connection.status, 'ready')
    assert.equal(binding.snapshot().jobs[0].resultId, failed.taskId)
    assert.deepEqual(responses.filter(row => row.action === 'run').map(row => row.taskId), [failed.taskId, failed.taskId])
    assert.deepEqual(plannedInputNames, [['note.md']])
  } finally {
    binding.dispose()
    await service.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

test('changing workspace after planning prevents execution and publication', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'docwen-recheck-'))
  const { service, planned } = harness(root, 'ok')
  const bytes = Buffer.from('note')
  const info = { absolutePath: path.join(root, 'note.md'), version: 'one', bytes: bytes.length }
  service.ports.workspaceFiles.scopeOf = async sessionId => ({ sessionId, workspaceRoot: planned.length ? root + '-new' : root })
  service.ports.workspaceFiles.stat = async () => info
  service.ports.workspaceFiles.readBytes = async () => ({ ...info, offset: 0, eof: true, data: bytes })
  try {
    await assert.rejects(service.run('s', { action: 'process', capabilityId: EXPORT,
      sources: [{ kind: 'workspace', path: 'note.md' }] }, AbortSignal.timeout(3000)), { code: 'session_unavailable' })
    assert.deepEqual(planned, [EXPORT])
    assert.equal((await service.store.list('s', AbortSignal.timeout(3000))).results.length, 0)
  } finally {
    await service.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

test('oversized workspace files report the preview limit before reading bytes', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'docwen-preview-limit-'))
  const { service } = harness(root, 'ok')
  const signal = new AbortController().signal
  const source = path.join(root, 'large.md')
  try {
    service.ports.workspaceFiles.scopeOf = async sessionId => ({ sessionId, workspaceRoot: root })
    service.ports.workspaceFiles.stat = async () => ({ absolutePath: source, version: 'fixture', bytes: 3 * 1024 * 1024 })
    service.ports.workspaceFiles.readBytes = async () => { throw new Error('Should respect the size before reading bytes') }
    await assert.rejects(service.previewSource('s', { kind: 'workspace', path: 'large.md' }, signal), { code: 'preview_too_large' })
  } finally {
    await service.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

test('workspace misses distinguish a selected file from an automatically loaded image', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'docwen-missing-workspace-file-'))
  const { service, plannedInputNames } = harness(root, 'ok')
  const { routeHandler } = await import('../src/host.js')
  const dispatch = routeHandler(service)
  const endpoint = 'http://test/api/docwen-dsh?sessionId=s&action='
  let stats = 0
  service.ports.workspaceFiles.stat = async () => {
    stats++
    throw Object.assign(new Error('no entry at /private/workspace/missing.md'), { code: 'workspace-file/not-found' })
  }
  service.ports.workspaceFiles.readBytes = async () => assert.fail('A missing file cannot be read.')
  try {
    const requests = [
      new Request(endpoint + 'source-preview&kind=workspace&path=missing.md'),
      new Request(endpoint + 'run', { method: 'POST',
        headers: { 'content-type': 'application/json', 'x-docwen-dsh': '1' },
        body: JSON.stringify({ action: 'process', capabilityId: EXPORT, sources: [{ kind: 'workspace', path: 'missing.md' }] }),
      }),
    ]
    for (const request of requests) {
      const response = await dispatch(request)
      assert.equal(response.status, 404)
      const issue = await response.json()
      assert.equal(issue.code, 'file_not_found')
      assert.doesNotMatch(issue.error, /private\/workspace/)
    }
    assert.equal(stats, 2)
    const markdown = Buffer.from('![Figure](figures/missing.png)')
    const note = '/workspace/note.md'
    const missingImage = '/workspace/figures/missing.png'
    const probed: string[] = []
    service.ports.workspaceFiles.scopeOf = async sessionId => ({ sessionId, workspaceRoot: '/workspace' })
    service.ports.workspaceFiles.stat = async (_scope, file) => {
      probed.push(file)
      if (file === note) return { absolutePath: file, version: 'fixture', bytes: markdown.byteLength }
      throw Object.assign(new Error('private missing image path'), { code: 'workspace-file/not-found' })
    }
    service.ports.workspaceFiles.readBytes = async (_scope, file) => {
      assert.equal(file, note)
      return { absolutePath: file, version: 'fixture', data: markdown, offset: 0, eof: true }
    }
    const missingReference = await dispatch(new Request(endpoint + 'run', { method: 'POST',
      headers: { 'content-type': 'application/json', 'x-docwen-dsh': '1' },
      body: JSON.stringify({ action: 'process', capabilityId: EXPORT, sources: [{ kind: 'workspace', path: 'note.md' }] }),
    }))
    assert.equal(missingReference.status, 422)
    const imageIssue = await missingReference.json()
    assert.equal(imageIssue.code, 'markdown_image_missing')
    assert.doesNotMatch(imageIssue.error, /private missing image path/)
    assert.deepEqual(probed, [note, missingImage])
    assert.deepEqual(plannedInputNames, [])
  } finally {
    await service.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

test('preview and run disambiguate attachment filenames within the current conversation', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'docwen-attachment-alias-'))
  const { service, plannedInputNames } = harness(root, 'ok')
  const { routeHandler } = await import('../src/host.js')
  const dispatch = routeHandler(service)
  const signal = new AbortController().signal
  const chapter = 'Chapter 1: Draft.txt'
  const names = ['one.txt', chapter]
  const bytes = Buffer.from('shared contents')
  const record = (name: string) => ({ type: 'file' as const, attachment: { attachmentId: 'stored', name, bytes: bytes.length } })
  const reads: unknown[] = []
  service.ports.sessionQuery.readSession = async (id) => ({ events: id === 's' ? [{
    type: 'user/message', surfaceOp: 'append', data: { source: { kind: 'user' }, content: names.map(record) },
  }] : [] })
  service.ports.attachments.readFileStream = async function* (ref) {
    reads.push(ref.name)
    yield bytes
  }
  const preview = (sessionId: string, attachmentName?: string) => dispatch(new Request('http://test/api/docwen-dsh?' +
    new URLSearchParams({ action: 'source-preview', kind: 'attachment', sessionId, attachmentId: 'stored',
      ...(attachmentName ? { attachmentName } : {}) })))
  try {
    assert.deepEqual((await service.attachments('s', signal)).map(({ id, name, bytes }) => [id, name, bytes]),
      names.map(name => ['stored', name, bytes.length]))
    const ambiguous = await preview('s')
    assert.equal(ambiguous.status, 422)
    assert.equal((await ambiguous.json()).code, 'attachment_ambiguous')
    assert.equal((await preview('other', chapter)).status, 404)
    assert.equal((await preview('s', 'another.txt')).status, 404)
    assert.deepEqual(reads, [])
    assert.equal((await preview('s', 'one.txt')).status, 200)
    const exact = await preview('s', chapter)
    assert.equal(exact.status, 200)
    assert.equal(await exact.text(), bytes.toString())
    assert.deepEqual(reads, ['one.txt', chapter])

    await assert.rejects(service.run('s', { action: 'process', capabilityId: merge.capability_id,
      sources: [{ kind: 'attachment', attachmentId: 'stored' }] }, signal), { code: 'attachment_ambiguous' })
    assert.deepEqual(reads, ['one.txt', chapter])
    const source = (attachmentName: string) => ({ kind: 'attachment', attachmentId: 'stored', attachmentName })
    const pdf = 'Chapter 1: Draft.pdf'
    const request = { action: 'process', capabilityId: merge.capability_id, sources: [source(pdf), source('new.pdf')] }
    const current = [pdf, 'new.pdf'].map(record)
    const saved = await service.run('other', request, signal, current)
    assert.equal(saved.label, pdf + ' (+1)')
    assert.deepEqual(reads, ['one.txt', chapter, pdf, 'new.pdf'])
    assert.deepEqual(plannedInputNames, [['Chapter 1_ Draft.pdf', 'new.pdf']])
    await assert.rejects(service.run('other', request, signal), { code: 'file_not_found' })
  } finally {
    await service.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

test('normalized session image MIME controls preview and the staged extension without changing Markdown lookup', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'docwen-attachment-media-type-'))
  const { service, plannedInputNames } = harness(root, 'ok')
  const { routeHandler } = await import('../src/host.js')
  const dispatch = routeHandler(service)
  const signal = new AbortController().signal
  const bytes = Buffer.from([255, 216, 255, 217])
  const markdown = Buffer.from('![Scan](scan.png)')
  const photo = { attachmentId: 'image', name: 'scan.png', mediaType: 'image/jpeg', bytes: bytes.length }
  const note = { attachmentId: 'note', name: 'note.md', mediaType: 'application/pdf', bytes: markdown.length }
  const unknown = { attachmentId: 'unknown', name: 'untitled', mediaType: 'image/jpeg', bytes: 0 }
  service.ports.sessionQuery.readSession = async () => ({ events: [{
    type: 'user/message', surfaceOp: 'append', data: { source: { kind: 'user' }, content: [
      { type: 'image', attachment: photo }, { type: 'file', attachment: note }, { type: 'file', attachment: unknown },
    ] },
  }] })
  service.ports.attachments.readImage = async ref => {
    assert.equal(ref.attachmentId, photo.attachmentId)
    return { data: bytes }
  }
  service.ports.attachments.readFileStream = async function* (ref) {
    assert.equal(ref.attachmentId, note.attachmentId)
    yield markdown
  }
  const endpoint = 'http://test/api/docwen-dsh?sessionId=s&action='
  const source = (attachment: typeof photo) => ({
    kind: 'attachment', attachmentId: attachment.attachmentId, attachmentName: attachment.name,
  })
  try {
    const listed = await dispatch(new Request(endpoint + 'attachments'))
    assert.deepEqual((await listed.json()).map(({ name, mediaType }: { name: string; mediaType: string }) => [name, mediaType]), [
      ['scan.png', 'image/jpeg'], ['note.md', MARKDOWN], ['untitled', 'application/octet-stream'],
    ])
    const preview = await dispatch(new Request(endpoint + 'source-preview&' + new URLSearchParams(source(photo))))
    assert.equal(preview.status, 200)
    assert.equal(preview.headers.get('Content-Type'), 'image/jpeg')
    assert.match(preview.headers.get('Content-Disposition') ?? '', /scan\.png$/u)
    assert.deepEqual(Buffer.from(await preview.arrayBuffer()), bytes)

    const converted = await service.run('s', { action: 'process', capabilityId: pictures.capability_id,
      sources: [source(photo), { ...source(photo), logicalPath: 'chosen/scan.png' }] }, signal)
    assert.equal(converted.label, photo.name + ' (+1)')
    await service.run('s', { action: 'process', capabilityId: EXPORT, sources: [source(note), source(photo)] }, signal)
    assert.deepEqual(plannedInputNames, [['scan.jpeg', 'chosen/scan.png'], ['note.md', 'images/asset-2.jpeg']])
  } finally {
    await service.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

test('only implicit basenames can be mapped to a portable logical path', () => {
  const input = (name: string, logicalPath?: string) => ({ name, logicalPath, media: PDF, bytes: new Uint8Array() })
  assert.deepEqual(assignInputs(merge, [
    input('Chapter 1: Draft.pdf'), input('Chapter 1? Draft.pdf'), input('report.pdf', 'chapter 1_ draft.pdf/peer.pdf'),
    input('NUL.pdf'), input('Rough draft.pdf. '), input('clean.pdf'),
  ]).map(item => item.name), [
    'Chapter 1_ Draft-2.pdf', 'Chapter 1_ Draft-3.pdf', 'chapter 1_ draft.pdf/peer.pdf',
    '_NUL.pdf', 'Rough draft.pdf', 'clean.pdf',
  ])
  assert.throws(() => assignInputs(merge, [input('chapter.pdf', 'Chapter 1: Draft.pdf'), input('report.pdf')]), /nonportable/)
  assert.throws(() => assignInputs(merge, [input('../Chapter 1: Draft.pdf'), input('report.pdf')]), /nonportable/)
})

test('workspace and multipart names reach Machine under portable aliases without changing filenames', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'docwen-native-basenames-'))
  const { service, plannedInputNames } = harness(root, 'ok')
  const { routeHandler } = await import('../src/host.js')
  const dispatch = routeHandler(service)
  const names = ['Invoice:2026.pdf', 'Chapter 2: Upload.pdf']
  const actual = '/workspace/' + names[0]
  const data = new Uint8Array([1, 2, 3])
  service.ports.workspaceFiles.scopeOf = async (sessionId) => ({ sessionId, workspaceRoot: '/workspace' })
  const stat = { absolutePath: actual, version: 'fixture', bytes: data.byteLength }
  service.ports.workspaceFiles.stat = async (_scope, file) => { assert.equal(file, actual); return stat }
  service.ports.workspaceFiles.readBytes = async (_scope, file) => {
    assert.equal(file, actual)
    return { ...stat, data, offset: 0, eof: true }
  }
  const makeRequest = (name: string, logicalPath?: string, partName = 'file0', field = 'file0') => {
    const form = new FormData()
    form.append('file0', new File([data], name), partName)
    form.append('intent', JSON.stringify({ action: 'process', capabilityId: merge.capability_id,
      sources: [{ kind: 'workspace', path: names[0] }, { kind: 'upload', field, name, logicalPath }] }))
    return new Request('http://test/api/docwen-dsh/upload?sessionId=s&action=run', {
      method: 'POST', body: form, headers: { 'x-docwen-dsh': '1' },
    })
  }
  try {
    const reply = await dispatch(makeRequest(names[1]))
    assert.equal(reply.status, 200)
    assert.equal((await reply.json()).label, names[0] + ' (+1)')
    assert.deepEqual(plannedInputNames, [['Invoice_2026.pdf', 'Chapter 2_ Upload.pdf']])
    for (const request of [
      makeRequest('folder/' + names[1]),
      makeRequest(names[1], 'unsafe: Logical.pdf'),
      makeRequest(names[1], undefined, 'folder/file0'),
      makeRequest(names[1], undefined, 'file0', 'file1'),
    ]) {
      const rejected = await dispatch(request)
      assert.equal(rejected.status, 400)
      assert.equal((await rejected.json()).code, 'invalid_request')
    }
    assert.equal(plannedInputNames.length, 1)
  } finally {
    await service.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

test('Markdown reuses selected workspace images by path when their basenames match', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'docwen-workspace-linked-images-'))
  const { service, plannedInputNames } = harness(root, 'ok')
  const { routeHandler } = await import('../src/host.js')
  const dispatch = routeHandler(service)
  const signal = new AbortController().signal
  const note = 'docs/note.md'
  const coverA = 'docs/a/cover.png'
  const coverB = 'docs/b/cover.png'
  const contents = new Map([
    [note, '![A](a/cover.png)\n![B](b/cover.png)'],
    [coverA, 'from A'],
    [coverB, 'from B'],
  ].map(([name, contents]) => ['/workspace/' + name, Buffer.from(contents)]))
  const stats: string[] = []
  const reads: string[] = []
  service.ports.workspaceFiles.scopeOf = async sessionId => ({ sessionId, workspaceRoot: '/workspace' })
  service.ports.workspaceFiles.stat = async (scope, file) => {
    assert.equal(scope.workspaceRoot, '/workspace')
    stats.push(file)
    return { absolutePath: file, version: 'fixture', bytes: contents.get(file)!.byteLength }
  }
  service.ports.workspaceFiles.readBytes = async (scope, file) => {
    assert.equal(scope.workspaceRoot, '/workspace')
    reads.push(file)
    const data = contents.get(file)!
    return { absolutePath: file, version: 'fixture', bytes: data.byteLength, data, offset: 0, eof: true }
  }
  try {
    const response = await dispatch(new Request('http://test/api/docwen-dsh?sessionId=s&action=run', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-docwen-dsh': '1' },
      body: JSON.stringify({ action: 'process', capabilityId: EXPORT,
        sources: [note, './docs/b/cover.png', coverA].map(path => ({ kind: 'workspace', path })) }),
    }))
    const result = await response.json()
    assert.equal(response.status, 200, JSON.stringify(result))
    const selected = [note, coverB, coverA].map(name => '/workspace/' + name)
    assert.deepEqual(stats, selected)
    assert.deepEqual(reads, selected)
    assert.deepEqual(plannedInputNames, [['note.md', 'images/asset-2.png', 'images/asset-3.png']])
    const word = await service.store.read('s', result.id, result.primary, signal)
    assert.equal(word.bytes.toString(), '![A](images/asset-3.png)\n![B](images/asset-2.png)from Bfrom A')
  } finally {
    await service.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

test('automatic Markdown images count against the 64 staged input files rather than by reference', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'docwen-markdown-input-count-'))
  const { service, launches, plannedInputNames } = harness(root, 'ok')
  const { routeHandler } = await import('../src/host.js')
  const dispatch = routeHandler(service)
  const note = '/workspace/note.md'
  const imagePath = (i: number) => 'assets/' + i + '.png'
  const maximumImages = MAX_FILES_PER_TASK - 1
  const loaded = [note, ...Array.from({ length: maximumImages }, (_, i) => '/workspace/' + imagePath(i))]
  const stats: string[] = []
  const reads: string[] = []
  let markdown = Buffer.alloc(0)
  const image = Buffer.from('raster')
  const data = (file: string) => file === note ? markdown : image
  service.ports.workspaceFiles.scopeOf = async sessionId => ({ sessionId, workspaceRoot: '/workspace' })
  service.ports.workspaceFiles.stat = async (_scope, file) => {
    stats.push(file)
    return { absolutePath: file, version: 'fixture', bytes: data(file).byteLength }
  }
  service.ports.workspaceFiles.readBytes = async (_scope, file) => {
    reads.push(file)
    return { absolutePath: file, version: 'fixture', data: data(file), offset: 0, eof: true }
  }

  function convert(unique: number) {
    const distinct = Array.from({ length: unique }, (_, i) => '![](' + imagePath(i) + ')')
    const repeated = Array.from({ length: MAX_FILES_PER_TASK }, (_, i) => '![Repeat ' + i + '](' + imagePath(0) + ')')
    markdown = Buffer.from([...distinct, ...repeated].join('\n'))
    return dispatch(new Request('http://test/api/docwen-dsh?sessionId=s&action=run', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-docwen-dsh': '1' },
      body: JSON.stringify({ action: 'process', capabilityId: EXPORT, sources: [{ kind: 'workspace', path: 'note.md' }] }),
    }))
  }

  try {
    const atLimit = await convert(maximumImages)
    assert.equal(atLimit.status, 200, await atLimit.text())
    assert.deepEqual(stats.splice(0), loaded)
    assert.deepEqual(reads.splice(0), loaded)
    assert.deepEqual(plannedInputNames, [['note.md', ...Array.from({ length: maximumImages }, (_, i) => 'images/asset-' + (i + 2) + '.png')]])

    const priorLaunches = launches()
    const overLimit = await convert(MAX_FILES_PER_TASK)
    assert.equal(overLimit.status, 413)
    assert.equal((await overLimit.json()).code, 'too_many_input_files')
    assert.deepEqual(stats, loaded)
    assert.deepEqual(reads, loaded)
    assert.equal(launches(), priorLaunches)
    assert.equal(plannedInputNames.length, 1)
  } finally {
    await service.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

test('an attached Markdown file matches only selected workspace paths and uses a unique upload by basename', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'docwen-mixed-linked-images-'))
  const { service, plannedInputNames } = harness(root, 'ok')
  const { routeHandler } = await import('../src/host.js')
  const dispatch = routeHandler(service)
  const signal = new AbortController().signal
  const left = 'left/logo.png'
  const right = 'right/logo.png'
  const noteBytes = Buffer.from('![L](left/logo.png)\n![R](right/logo.png)\n![Icon](assets/icon.png)')
  const attachment = { attachmentId: 'note', name: '报告.md', bytes: noteBytes.length }
  service.ports.sessionQuery.readSession = async () => ({ events: [{
    type: 'user/message', surfaceOp: 'append',
    data: { source: { kind: 'user' }, content: [{ type: 'file', attachment }] },
  }] })
  service.ports.attachments.readFileStream = async function* () { yield noteBytes }
  const workspace = new Map([
    ['/workspace/' + left, Buffer.from('LEFT')],
    ['/workspace/' + right, Buffer.from('RIGHT')],
  ])
  const stats: string[] = []
  const reads: string[] = []
  service.ports.workspaceFiles.scopeOf = async sessionId => ({ sessionId, workspaceRoot: '/workspace' })
  service.ports.workspaceFiles.stat = async (scope, file) => {
    assert.equal(scope.workspaceRoot, '/workspace')
    stats.push(file)
    return { absolutePath: file, version: 'fixture', bytes: workspace.get(file)!.byteLength }
  }
  service.ports.workspaceFiles.readBytes = async (scope, file) => {
    assert.equal(scope.workspaceRoot, '/workspace')
    reads.push(file)
    const data = workspace.get(file)!
    return { absolutePath: file, version: 'fixture', bytes: data.byteLength, data, offset: 0, eof: true }
  }
  function request(selected: string[]) {
    const form = new FormData()
    form.set('file0', new File(['UPLOAD'], 'icon.png'), 'file0')
    form.set('intent', JSON.stringify({ action: 'process', capabilityId: EXPORT, sources: [
      { kind: 'attachment', attachmentId: attachment.attachmentId, attachmentName: attachment.name },
      ...selected.map(path => ({ kind: 'workspace', path })),
      { kind: 'upload', field: 'file0', name: 'icon.png' },
    ] }))
    return new Request('http://test/api/docwen-dsh/upload?sessionId=s&action=run', {
      method: 'POST', body: form, headers: { 'x-docwen-dsh': '1' },
    })
  }
  try {
    const converted = await dispatch(request(['./' + right, left]))
    const result = await converted.json()
    assert.equal(converted.status, 200, JSON.stringify(result))
    const selected = ['/workspace/' + right, '/workspace/' + left]
    assert.deepEqual(stats.splice(0), selected)
    assert.deepEqual(reads.splice(0), selected)
    assert.deepEqual(plannedInputNames, [['报告.md', 'images/asset-2.png', 'images/asset-3.png', 'images/asset-4.png']])
    const word = await service.store.read('s', result.id, result.primary, signal)
    assert.equal(word.bytes.toString(), '![L](images/asset-3.png)\n![R](images/asset-2.png)\n![Icon](images/asset-4.png)RIGHTLEFTUPLOAD')

    const missing = await dispatch(request([left]))
    assert.equal(missing.status, 422)
    assert.equal((await missing.json()).code, 'markdown_image_missing')
    assert.deepEqual(stats, ['/workspace/' + left])
    assert.deepEqual(reads, stats)
  } finally {
    await service.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

test('multipart basenames remain distinct in Markdown and support standard escaped resource paths', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'docwen-markdown-names-'))
  const { service, plannedInputNames } = harness(root, 'ok')
  const { routeHandler } = await import('../src/host.js')
  const dispatch = routeHandler(service)
  const signal = new AbortController().signal
  const links = [
    '![Quote](Progress%22.png)',
    '![Literal](Progress%2522.png)',
    '![Colon](Invoice%3A2026.png)',
    '![Bare percent](<Progress 100%.png>)',
    '![Escaped percent](Progress%20100%25.png)',
    '![[Progress%22.png]]',
  ]
  const resources = [
    ['Progress%22.png', 'literal'],
    ['Progress".png', 'quote'],
    ['Invoice:2026.png', 'colon'],
    ['Progress 100%.png', 'percent'],
  ]
  function request(markdown: string, images = resources) {
    const form = new FormData()
    const sources = [['note.md', markdown], ...images].map(([name, content], i) => {
      const field = 'file' + i
      form.append(field, new File([content], name), field)
      return { kind: 'upload', name, field }
    })
    form.set('intent', JSON.stringify({ action: 'process', capabilityId: EXPORT, sources }))
    return new Request('http://test/api/docwen-dsh/upload?sessionId=s&action=run', {
      method: 'POST', body: form, headers: { 'x-docwen-dsh': '1' },
    })
  }
  try {
    const reply = await dispatch(request(links.join('\n')))
    const result = await reply.json()
    assert.equal(reply.status, 200, JSON.stringify(result))
    const saved = await service.store.read('s', result.id, result.primary, signal)
    assert.deepEqual(plannedInputNames, [[
      'note.md', 'images/asset-2.png', 'images/asset-3.png', 'images/asset-4.png', 'images/asset-5.png',
    ]])
    assert.equal(saved.bytes.toString(), [
      '![Quote](images/asset-3.png)',
      '![Literal](images/asset-2.png)',
      '![Colon](images/asset-4.png)',
      '![Bare percent](images/asset-5.png)',
      '![Escaped percent](images/asset-5.png)',
      '![](images/asset-2.png)',
    ].join('\n') + 'literalquotecolonpercent')

    for (const url of ['https://example.test/cover.png', '%2Fcover.png', '%2e%2e/cover.png', 'cover%00.png']) {
      const rejected = await dispatch(request('![Cover](' + url + ')'))
      assert.equal(rejected.status, 422)
      assert.equal((await rejected.json()).code, 'linked_image_unavailable')
    }
    const missing = await dispatch(request('![[not-provided.png]]', []))
    assert.equal(missing.status, 422)
    assert.equal((await missing.json()).code, 'markdown_image_missing')
    assert.equal(plannedInputNames.length, 1)

    const carrier = 'Figure: Chart ^fig-sample\n\n![image omitted]()\n\nSee @[[#^fig-sample]].'
    const omitted = await dispatch(request(carrier, []))
    const omittedResult = await omitted.json()
    assert.equal(omitted.status, 200, JSON.stringify(omittedResult))
    assert.deepEqual(plannedInputNames.at(-1), ['note.md'])
    assert.equal((await service.store.read('s', omittedResult.id, omittedResult.primary, signal)).bytes.toString(), carrier)
  } finally {
    await service.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

test('reply and Markdown conversions preserve image sizes and escaped filenames with real URI decorations', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'docwen-markdown-uri-paths-'))
  const { service, plannedInputNames } = harness(root, 'ok')
  const { routeHandler } = await import('../src/host.js')
  const dispatch = routeHandler(service)
  const signal = new AbortController().signal
  const note = '/workspace/note.md'
  const images = new Map([
    ['/workspace/images/cover#details.png', Buffer.from('cover')],
    ['/workspace/images/chart.png', Buffer.from('chart')],
    ['/workspace/images/Scan#Q?.png', Buffer.from('escaped')],
    ['/workspace/images/Wiki #?.png', Buffer.from('wiki')],
    ['/workspace/images/Reference#Q?%23.png', Buffer.from('reference')],
  ])
  const definition = '[photo]: <images/Reference\\#Q\\?\\%23.png?cache=1> "Image title"'
  const header = "\uFEFF---\r\nsummary: 'Example ![Cover](missing.png)'\r\ncover: ![[another-missing.png]]\r\n...\r\n"
  let markdown = Buffer.from(header + [
    '![Center](images/cover\\#details.png#center =30x15)',
    '![Width](images/chart.png?width=640#caption)',
    '![Literal](images/Scan%23Q%3F.png?cache=1)',
    '![[images/Wiki \\#\\?.png|Wiki alt|20x10]]',
    '![Reference][photo]',
    '',
    definition,
  ].join('\n'))
  const reads: string[] = []
  const stat = (file: string) => {
    const data = file === note ? markdown : images.get(file)
    assert.ok(data, 'Unexpected workspace request: ' + file)
    return { absolutePath: file, version: 'fixture', bytes: data.byteLength, data }
  }
  service.ports.workspaceFiles.scopeOf = async sessionId => ({ sessionId, workspaceRoot: '/workspace' })
  service.ports.workspaceFiles.stat = async (_scope, file) => stat(file)
  service.ports.workspaceFiles.readBytes = async (_scope, file) => {
    reads.push(file)
    return { ...stat(file), offset: 0, eof: true }
  }
  service.ports.sessionQuery.readSession = async () => ({ events: [
    { type: 'turn/start' },
    { type: 'assistant/message', surfaceOp: 'append',
      data: { message: { id: 'reply', content: [{ type: 'text', text: markdown.toString() }] } } },
    { type: 'turn/end', data: { reason: { kind: 'completed' } } },
  ] })
  function convert(action: 'export' | 'process') {
    const body = action === 'export' ? { action, messageIds: ['reply'] } : {
      action, capabilityId: EXPORT, sources: [{ kind: 'workspace', path: 'note.md' }],
    }
    return dispatch(new Request('http://test/api/docwen-dsh?sessionId=s&action=run', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-docwen-dsh': '1' },
      body: JSON.stringify(body),
    }))
  }
  try {
    for (const action of ['process', 'export'] as const) {
      const response = await convert(action)
      const result = await response.json()
      assert.equal(response.status, 200, JSON.stringify(result))
      assert.deepEqual(reads.splice(0), [...(action === 'process' ? [note] : []), ...images.keys()])
      const assets = Array.from({ length: images.size }, (_, i) => action === 'process'
        ? 'images/asset-' + (i + 2) + '.png' : 'images/image-' + (i + 1) + '.png')
      assert.deepEqual(plannedInputNames.at(-1), [action === 'process' ? 'note.md' : 'Conversation.md', ...assets])
      const word = await service.store.read('s', result.id, result.primary, signal)
      const sizes = [' =30x15', '', '', ' =20x10', '']
      const rendered = ['Center', 'Width', 'Literal', 'Wiki alt', 'Reference']
        .map((alt, i) => '![' + alt + '](' + assets[i] + sizes[i] + ')').join('\n')
      assert.equal(word.bytes.toString(), header + rendered + '\n\n' + definition + 'coverchartescapedwikireference')
    }

    const linked = '[See ![Diagram](images/chart.png =20x10) details](https://example.invalid/diagram)'
    const quote = '> ![Figure](images/chart.png\n> =20x10)'
    const footnote = 'a[^1]\n\n[^1]: ![](images/chart.png)'
    const carrier = 'Figure: Chart ^fig-sample\n\n![image omitted]()\n\nSee @[[#^fig-sample]].'
    markdown = Buffer.from([linked, quote, footnote, carrier].join('\n\n'))
    for (const action of ['process', 'export'] as const) {
      const response = await convert(action)
      const result = await response.json()
      assert.equal(response.status, 200, JSON.stringify(result))
      const file = await service.store.read('s', result.id, result.primary, signal)
      const target = action === 'process' ? 'images/asset-2.png' : 'images/image-1.png'
      assert.equal(file.bytes.toString(), markdown.toString().replaceAll('images/chart.png', target)
        .replace('\n> =20x10)', ' =20x10)') + 'chart')
      assert.deepEqual(reads.splice(0), [...(action === 'process' ? [note] : []), '/workspace/images/chart.png'])
    }

    markdown = Buffer.from('\uFEFF前文🗺️![图](images/chart.png)🍵正文')
    for (const action of ['process', 'export'] as const) {
      const response = await convert(action)
      const result = await response.json()
      assert.equal(response.status, 200, JSON.stringify(result))
      const file = await service.store.read('s', result.id, result.primary, signal)
      const target = action === 'process' ? 'asset-2' : 'image-1'
      assert.equal(file.bytes.toString(), '\uFEFF前文🗺️![图](images/' + target + '.png)🍵正文chart')
      assert.deepEqual(reads.splice(0), [...(action === 'process' ? [note] : []), '/workspace/images/chart.png'])
    }

    for (const url of ['?width=640', '%2Foutside.png?width=640', '%2e%2e/outside.png#center', 'https://example.test/cover.png#center']) {
      markdown = Buffer.from('![](' + url + ')')
      for (const action of ['process', 'export'] as const) {
        const rejected = await convert(action)
        assert.equal(rejected.status, 422)
        assert.equal((await rejected.json()).code, 'linked_image_unavailable')
        assert.deepEqual(reads.splice(0), action === 'process' ? [note] : [])
      }
    }
    assert.equal(plannedInputNames.length, 6)
  } finally {
    await service.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

test('a cancellation received before task registration rejects the later run for that conversation and ID', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'docwen-cancel-early-'))
  const { service } = harness(root, 'ok')
  const taskId = randomUUID()
  const caller = new AbortController().signal
  try {
    assert.equal(service.cancel('s', taskId), false)
    assert.equal(service.cancel('s', taskId.toUpperCase(), true), true)
    let opened = false
    const open = async () => { opened = true; return { intent: {} } }
    await assert.rejects(service.submit('s', taskId, caller, open), { code: 'request_cancelled' })
    assert.equal(opened, false)
    await assert.rejects(service.submit('other', taskId, caller, open), { code: 'invalid_request' })
    assert.equal(opened, true)
    assert.equal(await service.active('s'), null)
  } finally {
    await service.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

test('the task deadline reports a timeout and releases the session without publishing', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'docwen-deadline-'))
  const { service } = harness(root, 'ok')
  const deadline = new AbortController()
  const timeout = AbortSignal.timeout.bind(AbortSignal)
  t.mock.method(AbortSignal, 'timeout', (ms: number) => ms === 300_000 ? deadline.signal : timeout(ms))
  const caller = new AbortController().signal
  try {
    await assert.rejects(service.submit('s', randomUUID(), caller, async signal => {
      deadline.abort(new DOMException('Deadline reached', 'TimeoutError'))
      signal.throwIfAborted()
      return { intent: {} }
    }), { code: 'task_timeout' })
    assert.equal(await service.active('s'), null)
    assert.deepEqual((await service.store.list('s', caller)).results, [])
  } finally {
    await service.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

test('a completed reply beyond the preview limit can export alone or in a combined document', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'docwen-large-reply-'))
  const { service } = harness(root, 'ok')
  const { routeHandler } = await import('../src/host.js')
  const dispatch = routeHandler(service)
  const large = '# Large reply\n\n' + 'Word '.repeat(Math.ceil(MAX_PREVIEW / 5))
  const small = 'Another reply'
  const message = (id: string, value: string) => ({
    type: 'assistant/message', surfaceOp: 'append',
    data: { message: { id, content: [{ type: 'text', text: value }] } },
  })
  service.ports.sessionQuery.readSession = async (id) => ({ events: id === 's' ? [
    { type: 'turn/start' }, message('large', large), message('small', small),
    { type: 'turn/end', data: { reason: { kind: 'completed' } } },
    { type: 'turn/start' }, message('unfinished', small),
  ] : [] })
  const endpoint = (action: string, id = 's') => 'http://test/api/docwen-dsh?sessionId=' + id + '&action=' + action
  const exportReplies = (messageIds: string[]) => dispatch(new Request(endpoint('run'), {
    method: 'POST', headers: { 'x-docwen-dsh': '1', 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'export', messageIds }),
  }))
  try {
    const reply = await dispatch(new Request(endpoint('reply') + '&messageId=large'))
    assert.equal(reply.status, 200)
    assert.deepEqual(await reply.json(), { label: '# Large reply', previewAvailable: false })
    const preview = await dispatch(new Request(endpoint('preview') + '&messageId=large'))
    assert.equal(preview.status, 413)
    assert.equal((await preview.json()).code, 'reply_preview_too_large')

    const other = await dispatch(new Request(endpoint('reply', 'other') + '&messageId=large'))
    const unfinished = await dispatch(new Request(endpoint('reply') + '&messageId=unfinished'))
    const refusedExport = await exportReplies(['unfinished'])
    for (const response of [other, unfinished, refusedExport]) {
      assert.equal(response.status, 404)
      assert.equal((await response.json()).code, 'reply_unavailable')
    }
    for (const { ids, expected } of [
      { ids: ['large'], expected: large },
      { ids: ['large', 'small'], expected: large + '\n\n---\n\n' + small },
    ]) {
      const response = await exportReplies(ids)
      const result = await response.json()
      assert.equal(response.status, 200, JSON.stringify(result))
      const download = await dispatch(new Request(endpoint('file') + '&resultId=' + result.id))
      assert.equal(download.headers.get('content-type'), DOCX)
      // The test subprocess copies its staging input into the synthetic output.
      assert.equal(hash(Buffer.from(await download.arrayBuffer())), hash(Buffer.from(expected)))
    }
  } finally {
    await service.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

test('combined export keeps references, notes and an EOF fence local to their reply', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'docwen-combined-markdown-'))
  const { service, plannedInputNames, plannedOptions } = harness(root, 'ok')
  const { routeHandler } = await import('../src/host.js')
  const dispatch = routeHandler(service)
  const signal = new AbortController().signal
  const firstMetadata = "\uFEFF---\r\ntitle: '🗺 First'\r\nsummary: 'Example ![Cover](missing.png)'\r\n...\r\n"
  const secondMetadata = "---\ntitle: Later reply metadata\ncover: ![[another-missing.png]]\n---\n"
  const first = firstMetadata + [
    '# First', '',
    '[**First link**][ref], [ref][], [ref], [Escaped][bracket\\[] and [docwen-ref-1-1-1].', '',
    'Plain[^1], typed[^footnote:2], end[^endnote:1]. Literal `[^1]` and \\[^1].', '',
    '![Shared image][photo]', '',
    '[ref]: <https://one.test/path?v=1> "Title one"',
    '[bracket\\[]: https://one.test/escaped "Escaped title"',
    '[photo]: photo.png',
    '[^footnote:1]: First plain note.',
    '[^2]: First typed note.',
    '[^endnote:1]: First endnote.', '',
    '~~~~js', 'Code example [ref] and [^1]', '~~~',
  ].join('\n')
  const second = secondMetadata + [
    '# Second', '',
    '[**Second link**][ref]. Plain[^footnote:1], typed[^2], end[^endnote:1].', '',
    '[ref]: <https://two.test/path?v=2> "Title two"',
    '[^1]: Second plain note.',
    '[^footnote:2]: Second typed note.',
    '[^endnote:1]: Second endnote.',
  ].join('\n')
  service.ports.sessionQuery.readSession = async () => ({ events: [
    { type: 'turn/start' },
    ...[first, second].map((text, i) => ({ type: 'assistant/message', surfaceOp: 'append',
      data: { message: { id: 'reply-' + i, content: [{ type: 'text', text }] } } })),
    { type: 'turn/end', data: { reason: { kind: 'completed' } } },
  ] })
  const image = Buffer.from('fixture image bytes')
  const photo = { absolutePath: '/workspace/photo.png', version: 'v', bytes: image.byteLength }
  service.ports.workspaceFiles.scopeOf = async sessionId => ({ sessionId, workspaceRoot: '/workspace' })
  service.ports.workspaceFiles.stat = async (_scope, path) => { assert.equal(path, photo.absolutePath); return photo }
  service.ports.workspaceFiles.readBytes = async () => ({ ...photo, offset: 0, eof: true, data: image })
  try {
    const response = await dispatch(new Request('http://test/api/docwen-dsh?sessionId=s&action=run', {
      method: 'POST', headers: { 'x-docwen-dsh': '1', 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'export', messageIds: ['reply-0', 'reply-1'] }),
    }))
    const result = await response.json()
    assert.equal(response.status, 200, JSON.stringify(result))
    assert.deepEqual(plannedInputNames, [['Conversation.md', 'images/image-1.png']])
    const { bytes } = await service.store.read('s', result.id, result.primary, signal)
    assert.deepEqual(bytes.subarray(-image.byteLength), image)
    const source = bytes.subarray(0, -image.byteLength).toString()
    assert.ok(source.startsWith(firstMetadata))
    assert.ok(!source.includes(secondMetadata))
    assert.deepEqual(plannedOptions[0].markdown_resource_bindings, {
      authored_sha256: hash(source), images: [{ authored_token: '![Shared image](images/image-1.png)', logical_path: 'images/image-1.png' }],
    })
    assert.match(source, /\[\*\*First link\*\*\]\[docwen-ref-2-/u)
    assert.match(source, /\[docwen-ref-1-1-1\]\./u)
    assert.ok(source.includes('Literal `[^1]` and \\[^1].'))
    assert.ok(source.includes('Code example [ref] and [^1]\n~~~\n~~~~\n\n---\n\n# Second'))

    assert.match(source, /Plain\[\^docwen-ref-2-1-\d+\], typed\[\^footnote:docwen-ref-2-1-\d+\], end\[\^endnote:docwen-ref-2-1-\d+\]/u)
    assert.match(source, /Plain\[\^footnote:docwen-ref-2-2-\d+\], typed\[\^docwen-ref-2-2-\d+\], end\[\^endnote:docwen-ref-2-2-\d+\]/u)
    const asTypedNotes = source.replace(/\[\^footnote:/giu, '[^')
    const tree = fromMarkdown(asTypedNotes, { extensions: [gfmFootnote()], mdastExtensions: [gfmFootnoteFromMarkdown()] })
    const definitions = new Map<string, [string, string | null | undefined]>()
    const notes = new Map<string, string>()
    const links: string[] = []
    const noteRefs: string[] = []
    function walk(node: Nodes) {
      if (node.type === 'definition') definitions.set(node.identifier, [node.url, node.title])
      if (node.type === 'linkReference') links.push(node.identifier)
      if (node.type === 'footnoteDefinition') notes.set(node.identifier, markdownText(node))
      if (node.type === 'footnoteReference') noteRefs.push(node.identifier)
      if ('children' in node) node.children.forEach(walk)
    }
    walk(tree)
    assert.deepEqual(tree.children.filter(node => node.type === 'heading').map(node => markdownText(node)), ['First', 'Second'])
    assert.deepEqual(links.map(id => definitions.get(id)), [
      ...Array.from({ length: 3 }, () => ['https://one.test/path?v=1', 'Title one']),
      ['https://one.test/escaped', 'Escaped title'],
      ['https://two.test/path?v=2', 'Title two'],
    ])
    assert.deepEqual(noteRefs.map(id => notes.get(id)), [
      'First plain note.', 'First typed note.', 'First endnote.',
      'Second plain note.', 'Second typed note.', 'Second endnote.',
    ])
    assert.equal(new Set(noteRefs).size, 6)
    assert.ok(noteRefs[2].startsWith('endnote:') && noteRefs[5].startsWith('endnote:'))
  } finally {
    await service.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

test('reply exports reserve the whole body and enforce one image budget across replies', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'docwen-reply-input-budget-'))
  const { service, plannedInputNames } = harness(root, 'ok')
  const { routeHandler } = await import('../src/host.js')
  const dispatch = routeHandler(service)
  const data = new Uint8Array(MAX_DOCUMENT)
  const ref = { attachmentId: 'stored', mediaType: 'image/png', bytes: data.byteLength }
  const ids = ['first', 'second', 'third']
  let reads = 0
  service.ports.attachments.readImage = async () => { reads++; return { data } }
  service.ports.sessionQuery.readSession = async () => ({ events: [
    { type: 'turn/start' },
    { type: 'user/message', surfaceOp: 'append',
      data: { source: { kind: 'user' }, content: [{ type: 'image', attachment: ref }] } },
    ...ids.map(id => ({ type: 'assistant/message', surfaceOp: 'append',
      data: { message: { id, content: [{ type: 'text', text: '![Diagram](dsh-attachment:stored)' }] } } })),
    { type: 'turn/end', data: { reason: { kind: 'completed' } } },
  ] })
  try {
    const response = await dispatch(new Request('http://test/api/docwen-dsh?sessionId=s&action=run', {
      method: 'POST', headers: { 'x-docwen-dsh': '1', 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'export', messageIds: ids }),
    }))
    assert.equal(response.status, 413)
    assert.equal((await response.json()).code, 'input_too_large')
    assert.equal(reads, 2)
    assert.deepEqual(plannedInputNames, [])
  } finally {
    await service.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

for (const [name, markdown] of [
  ['large saved Markdown', Buffer.alloc(MAX_PREVIEW + 1, 'm')],
  ['repeated shared notes', Buffer.from('# Title\n\nSee[^n]\n\n'.repeat(160) + '[^n]: ' + 'x'.repeat(20_000))],
  ['JSON string escaping', Buffer.from('a"'.repeat(750_000))],
] as const) test(name + ' skips oversized section preview and remains downloadable', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'docwen-large-sections-'))
  const { service } = harness(root, 'ok')
  try {
    const { routeHandler } = await import('../src/host.js')
    const dispatch = routeHandler(service)
    const id = randomUUID(), staged = await service.store.staging('s')
    await mkdir(path.join(staged, 'files'), { recursive: true })
    await writeFile(path.join(staged, 'files', 'note.md'), markdown)
    await service.store.publish('s', staged, {
      id, label: 'Large Markdown', primary: 'note', created: new Date().toISOString(), warnings: [],
      files: [{ id: 'note', path: 'note.md', media: MARKDOWN, kind: 'document', bytes: markdown.length, sha256: hash(markdown) }],
      entries: [{ artifact_id: 'note', role: 'primary', ordinal: 0, preferred: true }], relations: [],
    }, new AbortController().signal)
    const endpoint = 'http://test/api/docwen-dsh?sessionId=s&resultId=' + id
    const sections = await dispatch(new Request(endpoint + '&action=sections'))
    assert.equal(sections.status, 413)
    assert.equal((await sections.json()).code, 'preview_too_large')
    const download = await dispatch(new Request(endpoint + '&action=file'))
    assert.equal(download.status, 200)
    assert.equal(hash(Buffer.from(await download.arrayBuffer())), hash(markdown))
  } finally {
    await service.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

test('a same-ID cancel during a real staged file read returns 499 to the still-connected caller', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'docwen-cancel-read-'))
  const { service, planned } = harness(root, 'ok')
  const { routeHandler } = await import('../src/host.js')
  const dispatch = routeHandler(service)
  const taskId = randomUUID()
  const endpoint = 'http://test/api/docwen-dsh'
  const original = nodeFs.createReadStream
  let cancellation: Promise<Response> | undefined, streamError: string | undefined
  const monitor = t.mock.method(nodeFs, 'createReadStream', (...args: Parameters<typeof original>) => {
    const stream = original(...args)
    if (path.basename(String(args[0])) === 'file0') {
      stream.once('error', error => { streamError = error.name })
      stream.once('data', () => {
        cancellation = dispatch(new Request(endpoint + '?sessionId=s&action=cancel', {
          method: 'POST', headers: { 'x-docwen-dsh': '1', 'content-type': 'application/json' },
          body: JSON.stringify({ taskId }),
        }))
      })
    }
    return stream
  })
  syncBuiltinESMExports()
  try {
    const body = new FormData()
    body.set('file0', new File([Buffer.alloc(512 * 1024)], 'a.pdf'), 'file0')
    body.set('file1', new File(['b'], 'b.pdf'), 'file1')
    body.set('intent', JSON.stringify({ action: 'process', capabilityId: merge.capability_id, sources: [
      { kind: 'upload', field: 'file0', name: 'a.pdf' }, { kind: 'upload', field: 'file1', name: 'b.pdf' },
    ] }))
    const request = new Request(endpoint + '/upload?sessionId=s&action=run&taskId=' + taskId, {
      method: 'POST', headers: { 'x-docwen-dsh': '1' }, body,
    })
    const response = await dispatch(request)
    assert.ok(cancellation)
    assert.deepEqual(await (await cancellation).json(), { ok: true })
    assert.equal(request.signal.aborted, false)
    assert.equal(streamError, 'AbortError')
    assert.equal(response.status, 499)
    assert.equal((await response.json()).code, 'request_cancelled')
    assert.deepEqual(planned, [])
    assert.equal(await service.active('s'), null)
    assert.deepEqual(await readdir(await service.store.root('s')), [])
  } finally {
    monitor.mock.restore()
    syncBuiltinESMExports()
    await service.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

for (const mode of ['ok', 'awaiting-exit'] as const) {
  test('a late cancellation preserves the settled outcome: ' + mode, async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'docwen-late-cancel-'))
    const { service, confirmExit } = harness(root, mode)
    const id = randomUUID(), signal = new AbortController().signal
    let cancelled = false
    const store = service.store
    const record = store.record.bind(store), publish = store.publish.bind(store)
    store.record = async (...args) => {
      if (args[3] === 'awaiting_exit') cancelled = service.cancel('s', id)
      await record(...args)
    }
    store.publish = async (...args) => {
      await publish(...args)
      cancelled = service.cancel('s', id)
    }
    try {
      const input = path.join(root, 'demo.pdf')
      await writeFile(input, 'x')
      const pending = service.submit('s', id, signal, async () => ({
        intent: { action: 'process', capabilityId: merge.capability_id,
          sources: ['file0', 'file1'].map(field => ({ kind: 'upload', field, name: field + '.pdf' })) },
        uploads: new Map(['file0', 'file1'].map(field => [field, { path: input, size: 1 }])),
      }))
      if (mode === 'ok') {
        assert.equal((await pending).id, id)
        assert.equal((await store.get('s', id)).result.id, id)
      } else {
        await assert.rejects(pending, { code: 'process_exit_unconfirmed' })
        assert.deepEqual(await service.active('s'), { id, phase: 'awaiting_exit' })
      }
      assert.equal(cancelled, true)
    } finally {
      confirmExit()
      await service.dispose()
      await rm(root, { recursive: true, force: true })
    }
  })
}

test('streams multipart files into the task directory under server-assigned paths', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'docwen-upload-'))
  const signal = new AbortController().signal
  const form = new FormData()
  form.set('file0', new File(['document'], '会议纪要.docx'), 'file0')
  form.set('intent', '{"action":"process"}')
  const request = new Request('http://test/upload', { method: 'POST', body: form })
  try {
    const received = await receiveUploads(request, request.headers.get('content-type')!, root, signal)
    assert.equal(received.intent, '{"action":"process"}')
    assert.deepEqual(received.uploads.get('file0'), { path: path.join(root, 'file0'), size: 8 })
    assert.equal(await readFile(path.join(root, 'file0'), 'utf8'), 'document')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('paginates result metadata without duplicating entries after a newer publication', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'docwen-pages-'))
  const store = new ResultStore(root)
  const signal = new AbortController().signal
  // Unreadable manifests share the undated bucket and page by ID.
  const add = async (i: number) => {
    const id = '00000000-0000-4000-8000-' + String(i).padStart(12, '0')
    const folder = path.join(await store.root('s', true), id)
    await mkdir(path.join(folder, 'files'), { recursive: true })
    await writeFile(path.join(folder, 'result.json'), '{')
    return id
  }
  try {
    const ids = []
    for (let index = 0; index < 26; index++) ids.push(await add(index))
    const first = await store.list('s', signal)
    assert.deepEqual(first.results.map(result => result.id), ids.slice(2).reverse())
    assert.ok(first.next)
    const nextId = await add(26)
    const older = await store.list('s', signal, first.next)
    assert.deepEqual(older.results.map(result => result.id), ids.slice(0, 2).reverse())
    assert.equal(older.next, undefined)
    assert.equal((await store.list('s', signal)).results[0].id, nextId)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('holds a session until the original Core process is confirmed stopped', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'docwen-exit-'))
  const { service, confirmExit } = harness(root, 'awaiting-exit')
  const { routeHandler } = await import('../src/host.js')
  const dispatch = routeHandler(service)
  const taskId = randomUUID()
  const run = () => dispatch(new Request(`http://test/api/docwen-dsh?sessionId=s&action=run&taskId=${taskId}`, {
    method: 'POST', headers: { 'x-docwen-dsh': '1', 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'process', capabilityId: merge.capability_id, sources: [{ kind: 'workspace', path: 'demo.pdf' }] }),
  }))
  try {
    const first = await run()
    assert.equal(first.status, 409)
    assert.equal((await first.json()).code, 'process_exit_unconfirmed')
    assert.deepEqual(await service.active('s'), { id: taskId, phase: 'awaiting_exit' })
    assert.equal((await run()).status, 409)
    confirmExit()
    assert.equal(await service.active('s'), null)
    assert.equal((await run()).status, 422)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('a catalog probe keeps its process ownership until the original exit is confirmed', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'docwen-probe-exit-'))
  const { service, confirmExit, launches } = harness(root, 'awaiting-exit')
  const signal = new AbortController().signal
  try {
    await assert.rejects(service.catalog('s', signal), { code: 'process_exit_unconfirmed' })
    assert.equal(launches(), 1)
    await assert.rejects(service.catalog('s', signal), { code: 'process_exit_unconfirmed' })
    assert.equal(launches(), 1, 'retrying the probe must not create another child')
    await assert.rejects(service.submit('s', randomUUID(), signal, async () => ({ intent: {} })), { code: 'process_exit_unconfirmed' })
    assert.equal(launches(), 1, 'a second child must not start for a session with an unconfirmed exit')
    assert.equal((await service.active('s'))?.phase, 'awaiting_exit')
    for (const session of ['s2', 's3', 's4']) {
      await assert.rejects(service.catalog(session, signal), { code: 'process_exit_unconfirmed' })
    }
    await assert.rejects(service.catalog('s5', signal), /checking other installations/)
    assert.equal(launches(), 4)
    confirmExit()
    assert.equal(await service.active('s'), null)
    const catalog = await service.catalog('s', signal)
    assert.equal(catalog.capabilities[0].capability_id, merge.capability_id)
    assert.equal(launches(), 5)
    assert.deepEqual(await readdir(await service.store.root('s')), [])
  } finally {
    await service.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

test('closing a live session aborts its catalog probe before the child is launched', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'docwen-close-probe-'))
  const { service, launches } = harness(root, 'ok')
  let started!: () => void
  const resolving = new Promise<void>(resolve => { started = resolve })
  service.ports.subprocess.resolveExecutable = async (_name, _cwd, signal) => {
    started()
    return new Promise<string>((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
  }
  try {
    const probe = service.catalog('s', AbortSignal.timeout(2000))
    await resolving
    service.closeSession('s')
    await assert.rejects(probe, /conversation was closed/)
    assert.equal(launches(), 0)
  } finally {
    await service.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

test('unloading removes private task staging if its previously uncertain exit is now confirmed', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'docwen-final-exit-'))
  const { service, confirmExit } = harness(root, 'awaiting-exit')
  try {
    await assert.rejects(service.submit('s', randomUUID(), new AbortController().signal, async () =>
      ({ intent: { action: 'process', capabilityId: merge.capability_id, sources: [{ kind: 'workspace', path: 'demo.pdf' }] } })), { code: 'process_exit_unconfirmed' })
    const storage = await service.store.root('s')
    assert.equal((await readdir(storage)).length, 1)
    confirmExit()
    await service.dispose()
    assert.deepEqual(await readdir(storage), [])
  } finally {
    await service.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

for (const mode of ['ok', 'fail', 'cancel'] as const)
  test('ordered PDF merge: ' + mode, async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'docwen-layout-'))
    const { service, planned, launches } = harness(root, mode),
      signal = new AbortController().signal,
      id = randomUUID()
    try {
      const names = ['z.pdf', 'b.pdf', 'a.pdf']
      const uploads = new Map()
      for (const [i] of names.entries()) {
        const field = 'file' + i
        const locator = path.join(root, field)
        await writeFile(locator, String.fromCharCode(90 - i))
        uploads.set(field, { path: locator, size: 1 })
      }
      const input = {
        intent: {
          action: 'process',
          capabilityId: merge.capability_id,
          sources: names.map((name, i) => ({ kind: 'upload', field: 'file' + i, name })),
          options: {},
        },
        uploads,
      }
      const result = service.submit('s', id, signal, async () => input)
      await assert.rejects(
        service.submit('s', randomUUID(), signal, async () => input),
        /already has a running/,
      )
      assert.equal(service.cancel('another-session', id), false)
      assert.equal((await service.active('s'))?.id, id)
      if (mode === 'ok') {
        const group = await result
        assert.equal(group.id, id)
        assert.deepEqual(planned, [merge.capability_id])
        assert.equal(launches(), 2, 'one catalog probe and one execution session')
        assert.deepEqual(
          group.files.map((f) => f.path),
          ['document.pdf'],
        )
        assert.equal((await service.store.read('s', id, group.primary, signal)).bytes.toString(), 'ZYX')
        await assert.rejects(
          service.submit('s', id, signal, async () => input),
          /already has a saved/,
        )
        assert.deepEqual(await service.list('other', signal), { results: [] })
        assert.deepEqual(await readdir(await service.store.root('s')), [id])
        const bad = randomUUID(),
          badDir = path.join(await service.store.root('s'), bad)
        await mkdir(badDir)
        await writeFile(path.join(badDir, 'result.json'), '{')
        const { results: reopened } = await service.list('s', signal)
        assert.deepEqual(
          new Set(reopened.map((g) => g.id)),
          new Set([id, bad]),
        )
        await service.store.remove('s', bad)
        await service.store.remove('s', id)
      } else {
        if (mode === 'fail') await assert.rejects(result, (error: Error) =>
          error.cause instanceof MachineError && error.cause.code === 'merge_failed' && error.cause.terminal === 'failed')
        else await assert.rejects(result, /conversation was closed/)
        assert.deepEqual(planned, [merge.capability_id])
      }
      assert.deepEqual(await readdir(await service.store.root('s')), [])
      assert.equal(await service.active('s'), null)
    } finally {
      await service.dispose()
      await rm(root, { recursive: true, force: true })
    }
  })

test('archives verified members under their original relative names, with no successful partial ZIP', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'docwen-archive-'))
  const { service, plannedInputNames } = harness(root, 'ok')
  try {
    const { unzipSync } = await import('fflate')
    const { routeHandler } = await import('../src/host.js')
    const dispatch = routeHandler(service)
    const id = randomUUID(), staged = await service.store.staging('s')
    const md = Buffer.from('![[assets/图 100%25.png]]\n')
    const image = Buffer.from('synthetic asset bytes')
    const members = [
      { id: 'note', path: 'note.md', media: 'text/markdown', data: md },
      { id: 'image', path: 'assets/图 100%25.png', media: 'image/png', data: image },
    ]
    const files = path.join(staged, 'files')
    await mkdir(path.join(files, 'assets'), { recursive: true })
    for (const member of members) await writeFile(path.join(files, member.path), member.data)
    await service.store.publish('s', staged, {
      id, label: 'Synthetic archive', primary: 'note', created: new Date().toISOString(), warnings: [],
      files: members.map(({ data, ...member }) => ({ ...member, kind: member.id === 'note' ? 'document' : 'resource',
        bytes: data.length, sha256: hash(data) })),
      entries: [{ artifact_id: 'note', role: 'primary', ordinal: 0, preferred: true }],
      relations: [{ type: 'resource_of', role: 'image', source_artifact_id: 'image', target_artifact_id: 'note' }],
    }, new AbortController().signal)
    const endpoint = 'http://dsh.internal/api/docwen-dsh?sessionId=s&action=archive&resultId=' + id
    const response = await dispatch(new Request(endpoint))
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('Content-Type'), 'application/zip')
    const zip = new Uint8Array(await response.arrayBuffer())
    assert.equal(response.headers.get('Content-Length'), String(zip.length))
    const entries = unzipSync(zip)
    assert.deepEqual(Object.keys(entries), members.map(m => m.path))
    for (const m of members) assert.deepEqual(Buffer.from(entries[m.path]), m.data)
    const signal = new AbortController().signal
    const native = await service.delivery('s', id, signal)
    assert.deepEqual(native.map(file => path.basename(file.path)), ['note.md'])
    assert.match(native[0].description, /Markdown result includes other files.*Saved results in the DocWen panel, select Download all files \(ZIP\) next to the Markdown filename/u)
    const converted = await service.run('s', { action: 'process', capabilityId: EXPORT,
      sources: [{ kind: 'result', resultId: id, artifactId: 'note' }] }, signal)
    assert.deepEqual(plannedInputNames, [['note.md', 'images/asset-2.png']])
    assert.equal((await service.store.read('s', converted.id, converted.primary, signal)).bytes.toString(),
      '![](images/asset-2.png)\n' + image.toString())
    const openDownload = await dispatch(new Request(endpoint))
    const reader = openDownload.body!.getReader()
    assert.equal((await reader.read()).done, false)
    await reader.cancel()
    const published = await service.store.get('s', id)
    await writeFile(path.join(published.files, members[1].path), Buffer.alloc(image.length))
    const corrupt = await dispatch(new Request(endpoint))
    assert.equal(corrupt.status, 422)
    assert.equal((await corrupt.json()).code, 'operation_failed')
    const controller = new AbortController()
    controller.abort()
    assert.equal((await dispatch(new Request(endpoint, { signal: controller.signal }))).status, 499)
  } finally {
    await service.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

test('an OCR Markdown result includes its related fragment and image in the complete download', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'docwen-ocr-markdown-archive-'))
  const { service } = harness(root, 'ok')
  const { routeHandler } = await import('../src/host.js')
  const { unzipSync, strFromU8 } = await import('fflate')
  const dispatch = routeHandler(service)
  const signal = new AbortController().signal
  try {
    const id = randomUUID()
    const staged = await service.store.staging('s')
    const folder = path.join(staged, 'files')
    const main = { id: 'main', path: 'report.md', kind: 'document' as const, media: MARKDOWN, data: '[Page 1](pages/page-01.md)' }
    const page = { id: 'page', path: 'pages/page-01.md', kind: 'fragment' as const, media: MARKDOWN, data: '![Scan](images/page-01.png)' }
    const image = { id: 'image', path: 'pages/images/page-01.png', kind: 'resource' as const, media: 'image/png', data: 'scan bytes' }
    const members = [main, page, image]
    await mkdir(path.join(folder, 'pages', 'images'), { recursive: true })
    for (const member of members) await writeFile(path.join(folder, member.path), member.data)
    await service.store.publish('s', staged, {
      id, primary: main.id, label: 'OCR Report', created: new Date().toISOString(), warnings: [],
      files: members.map(({ data, ...file }) => ({ ...file, bytes: Buffer.byteLength(data), sha256: hash(data) })),
      entries: [{ artifact_id: main.id, role: 'primary', ordinal: 0, preferred: true }],
      relations: [
        { type: 'fragment_of', role: 'ocr_page', source_artifact_id: page.id, target_artifact_id: main.id, ordinal: 0,
          page_fragment: { fragment_kind: 'page', page_index: 1, page_count: 1, ocr_status: 'success' } },
        { type: 'resource_of', role: 'image', source_artifact_id: image.id, target_artifact_id: page.id,
          page_resource: { source_page: 1 } },
      ],
    }, signal)
    const saved = (await service.store.get('s', id)).result
    assert.ok(hasMarkdownCompanionFiles(saved))
    assert.ok(!hasMarkdownCompanionFiles({ ...saved, files: saved.files.slice(0, 1), relations: [] }))
    assert.ok(!hasMarkdownCompanionFiles({ ...saved, relations: [
      { type: 'derived_from', role: 'original', source_artifact_id: page.id, target_artifact_id: main.id },
    ] }))

    const delivered = await service.delivery('s', id, signal)
    assert.deepEqual(delivered.map(file => path.basename(file.path)), [main.path])
    assert.match(delivered[0].description, /Markdown result includes other files.*Download all files \(ZIP\)/u)
    const archive = await dispatch(new Request('http://test/api/docwen-dsh?sessionId=s&action=archive&resultId=' + id))
    assert.equal(archive.status, 200)
    const entries = unzipSync(new Uint8Array(await archive.arrayBuffer()))
    assert.deepEqual(Object.keys(entries), members.map(member => member.path))
    for (const member of members) assert.equal(strFromU8(entries[member.path]), member.data)
  } finally {
    await service.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

test('handles the DSH web bridge origin and requires an explicit same-host mutation', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'docwen-bridge-'))
  const { service } = harness(root, 'ok')
  try {
    const { routeHandler } = await import('../src/host.js')
    const dispatch = routeHandler(service)
    const request = (origin: string, marker = '1') =>
      new Request('http://dsh.internal/api/docwen-dsh?sessionId=s&action=cancel', {
        method: 'POST',
        headers: { host: '127.0.0.1:4180', origin, 'x-docwen-dsh': marker },
        body: JSON.stringify({ taskId: randomUUID() }),
      })
    const accepted = await dispatch(request('http://127.0.0.1:4180'))
    assert.equal(accepted.status, 200)
    assert.deepEqual(await accepted.json(), { ok: true })
    assert.equal((await dispatch(request('http://localhost:4190'))).status, 403)
    assert.equal((await dispatch(request('http://127.0.0.1:4180', ''))).status, 403)
  } finally {
    await service.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

for (const [extension, media, kind, role, preferred] of [
  ['pdf', 'application/pdf', 'document', 'primary', false],
  ['pdf', 'application/pdf', 'document', 'primary', true],
  ['csv', 'text/csv', 'resource', 'supplementary', true],
  ['png', 'image/png', 'resource', 'image', false],
] as const) {
  test(`native delivery includes ordered ${extension} peers (preferred second: ${preferred})`, async () => {
    const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'docwen-peer-delivery-')))
    const { service } = harness(root, 'ok')
    const signal = new AbortController().signal
    try {
      const staging = await service.store.staging('s')
      const outputs = path.join(staging, 'files')
      const producer = path.join(root, 'producer')
      await Promise.all([mkdir(outputs), mkdir(path.join(producer, 'parts'), { recursive: true })])
      const ids = peerSplit.entries.map(entry => entry.artifact_id)
      const expected = peerSplit.entries.map((_, index) => Buffer.from(`%PDF-1.7
% section ${index + 1}
`))
      const artifacts: typeof peerSplit.artifacts = await Promise.all(peerSplit.artifacts.map(async (item, index) => {
        await writeFile(path.join(producer, item.locator), expected[index])
        return { ...item, kind, media_type: media, logical_path: item.logical_path.replace(/\.pdf$/u, '.' + extension),
          size_bytes: expected[index].length, sha256: hash(expected[index]) }
      }))
      const entries: typeof peerSplit.entries = peerSplit.entries.map((entry, index) => ({ ...entry, role, preferred: preferred && index === 1 }))
      if (extension === 'csv') {
        const audit = Buffer.from('{"fixture":true}')
        await writeFile(path.join(producer, 'audit.json'), audit)
        artifacts.push({ ...artifacts[0], artifact_id: 'audit', kind: 'resource', media_type: 'application/json',
          locator: 'audit.json', logical_path: 'audit.json', size_bytes: audit.length, sha256: hash(audit) })
        entries.push({ artifact_id: 'audit', role: 'supplementary', ordinal: 2, preferred: false })
      }
      const bundle = { ...peerSplit, artifacts: artifacts.reverse(), entries: entries.reverse() }
      const collection = await collectFixture(bundle, producer, outputs, undefined, signal)
      assert.equal(collection.primary, ids[preferred ? 1 : 0])
      const result = { ...collection, id: randomUUID(), label: 'Split PDF', created: new Date().toISOString(), warnings: [] }
      await service.store.publish('s', staging, result, signal)
      const files = await service.delivery('s', result.id, signal)
      assert.deepEqual(files.map(f => path.basename(f.path)), ['part-001.' + extension, 'part-002.' + extension])
      assert.deepEqual(await Promise.all(files.map(f => readFile(f.path))), expected)
      assert.deepEqual(await Promise.all(peerSplit.artifacts.map(f => readFile(path.join(producer, f.locator)))), expected)

      await writeFile(files[1].path, 'Invalid second file')
      await assert.rejects(service.delivery('s', result.id, signal), /changed|integrity/i)
      assert.equal((await service.store.get('s', result.id)).result.files.length, extension === 'csv' ? 3 : 2)
    } finally {
      await service.dispose()
      await rm(root, { recursive: true, force: true })
    }
  })
}

for (const reason of ['cancel', 'deadline', 'close', 'dispose', 'attachments']) {
  test('pending history reads release the operation on ' + reason, async t => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'docwen-events-'))
    const { service } = harness(root, 'ok')
    const deadline = new AbortController(), caller = new AbortController()
    const timeout = AbortSignal.timeout.bind(AbortSignal)
    t.mock.method(AbortSignal, 'timeout', (ms: number) => ms === 300_000 ? deadline.signal : timeout(ms))
    let start!: () => void, late!: (e: Error) => void
    const started = new Promise<void>(resolve => { start = resolve })
    service.ports.sessionQuery.readSession = () => new Promise<never>((_, reject) => { late = reject; start() })
    const id = randomUUID()
    try {
      const outcome = assert.rejects(reason === 'attachments' ? service.attachments('s', caller.signal)
        : service.submit('s', id, caller.signal, async () => ({ intent: { action: 'export', messageIds: ['reply'] } })),
      reason === 'cancel' ? { code: 'request_cancelled' } : reason === 'deadline' ? { code: 'task_timeout' }
        : reason === 'dispose' ? /stopped/ : reason === 'close' ? /closed/ : /aborted/i)
      await Promise.race([started, outcome])
      if (reason === 'cancel') assert.equal(service.cancel('s', id), true)
      if (reason === 'deadline') deadline.abort(new DOMException('Timeout', 'TimeoutError'))
      if (reason === 'close') service.closeSession('s')
      if (reason === 'attachments') caller.abort()
      const disposal = reason === 'dispose' ? service.dispose() : undefined
      await Promise.race([Promise.all([outcome, disposal]), new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('Blocked on history')), 1500).unref())])
      assert.equal(await service.active('s'), null)
      assert.deepEqual(await readdir(await service.store.root('s', true)), [])
    } finally {
      late?.(new Error('History eventually failed'))
      await service.dispose()
      await rm(root, { recursive: true, force: true })
    }
  })
}

test('embedded PNGs in saved Markdown and replies never require a linked file', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'docwen-embedded-'))
  const { service, plannedInputNames, plannedOptions } = harness(root, 'ok')
  const signal = new AbortController().signal
  try {
    const uri = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAYAAAAGCAIAAABvrngfAAAAFElEQVR4nGNkYPjPgAqYGDAANYUAca8BC7fe9+IAAAAASUVORK5CYII='
    const markdown = '![Chart](' + uri + ')\n\n![[' + uri + '|Map]]'
    const id = randomUUID(), staged = await service.store.staging('s')
    await mkdir(path.join(staged, 'files'))
    await writeFile(path.join(staged, 'files', 'note.md'), markdown)
    await service.store.publish('s', staged, {
      id, label: 'Embedded images', primary: 'note', created: new Date().toISOString(), warnings: [],
      files: [{ id: 'note', path: 'note.md', media: MARKDOWN, kind: 'document', bytes: markdown.length, sha256: hash(Buffer.from(markdown)) }],
      entries: [{ artifact_id: 'note', role: 'primary', ordinal: 0, preferred: true }], relations: [],
    }, signal)
    service.ports.sessionQuery.readSession = async () => ({ events: [
      { type: 'turn/start' },
      { type: 'assistant/message', surfaceOp: 'append',
        data: { message: { id: 'reply', content: [{ type: 'text', text: markdown }] } } },
      { type: 'turn/end', data: { reason: { kind: 'completed' } } },
    ] })
    assert.equal((await service.preview('s', 'reply', signal)).imageCount, 2)
    for (const intent of [
      { action: 'process', capabilityId: EXPORT, sources: [{ kind: 'result', resultId: id, artifactId: 'note' }] },
      { action: 'export', messageIds: ['reply'] },
    ]) {
      const result = await service.run('s', intent, signal)
      const { bytes } = await service.store.read('s', result.id, result.primary, signal)
      assert.equal(bytes.toString().trim(), markdown)
    }
    assert.deepEqual(plannedInputNames, [['note.md'], ['Conversation.md']])
    for (const options of plannedOptions) assert.equal(options.markdown_resource_bindings, undefined)
  } finally {
    await service.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

test('busy cleanup keeps work and upload receipts without changing committed results or deletion', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'docwen-busy-'))
  const { service } = harness(root, 'ok')
  const { routeHandler } = await import('../src/host.js')
  const dispatch = routeHandler(service)
  const signal = new AbortController().signal
  const id = randomUUID()
  const session = await service.store.root('s', true)
  const original = fs.rm
  const busy = t.mock.method(fs, 'rm', async (...args: Parameters<typeof original>) => {
    if (path.dirname(String(args[0])) === session) throw Object.assign(new Error('busy'), { code: 'EBUSY' })
    return original(...args)
  })
  syncBuiltinESMExports()
  try {
    const result = await service.submit('s', id, signal, async (_, stage) => {
      const upload = await stage()
      const sources = [{ kind: 'upload', field: 'file0', name: 'a.pdf' }, { kind: 'upload', field: 'file1', name: 'b.pdf' }]
      const uploads = new Map()
      for (const { field } of sources) {
        const file = path.join(upload, field)
        await writeFile(file, field === 'file0' ? 'a' : 'b')
        uploads.set(field, { path: file, size: 1 })
      }
      return { intent: { action: 'process', capabilityId: merge.capability_id, sources }, uploads }
    })
    assert.ok(result.warnings.includes('cleanup_pending'))
    assert.equal((await service.store.get('s', id)).result.warnings.includes('cleanup_pending'), false)
    assert.equal((await service.store.read('s', id, result.primary, signal)).bytes.toString(), 'ab')
    assert.equal((await new ResultStore(root).status('s')).cleanupPending, true)
    const url = 'http://test/api/docwen-dsh?sessionId=s&action='
    const remove = () => dispatch(new Request(url + 'delete', {
      method: 'POST', headers: { 'x-docwen-dsh': '1', 'content-type': 'application/json' },
      body: JSON.stringify({ resultId: id }),
    }))
    const response = await remove()
    assert.equal(response.status, 200)
    assert.deepEqual(await response.json(), { ok: true, warning: 'cleanup_pending' })
    assert.deepEqual((await service.list('s', signal)).results, [])
    assert.notEqual((await remove()).status, 200)
    const status = await (await dispatch(new Request(url + 'status'))).json()
    assert.equal(status.cleanupPending, true)
    assert.equal((await service.store.status('other')).cleanupPending, false)
    const files = await readdir(session)
    const receipts = files.filter(name => name.startsWith('.cleanup-'))
    assert.equal(receipts.length, 3)
    const paths = new Set<string>()
    for (const name of receipts) {
      const row = JSON.parse(await readFile(path.join(session, name), 'utf8'))
      assert.equal(row.state, 'cleanup_pending')
      assert.equal(row.id, id)
      assert.equal(row.code, 'EBUSY')
      assert.ok(files.includes(row.directory))
      assert.ok(row.identity)
      paths.add(row.directory)
    }
    assert.equal(paths.size, 3)
  } finally {
    busy.mock.restore()
    syncBuiltinESMExports()
    await service.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

test('unconfirmed children retain both directories, ownership and capacity across plugin replacement', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'docwen-held-'))
  const { service, confirmExit } = harness(root, 'awaiting-exit')
  const replacement = harness(root, 'ok')
  const signal = new AbortController().signal
  const id = randomUUID()
  try {
    await assert.rejects(service.submit('s', id, signal, async (_, stage) => {
      await stage()
      return { intent: { action: 'process', capabilityId: merge.capability_id, sources: [{ kind: 'workspace', path: 'demo.pdf' }] } }
    }), { code: 'process_exit_unconfirmed' })
    for (const key of ['b', 'c', 'd']) await assert.rejects(service.catalog(key, signal), { code: 'process_exit_unconfirmed' })
    await service.dispose()
    const storage = await service.store.root('s')
    const folders = await readdir(storage)
    assert.equal(folders.length, 2)
    for (const name of folders) {
      const record = JSON.parse(await readFile(path.join(storage, name, '.awaiting-exit.json'), 'utf8'))
      assert.equal(record.id, id)
      assert.equal(record.state, 'awaiting_exit')
      assert.equal(record.directory, name)
    }
    assert.deepEqual(await replacement.service.active('s'), { id, phase: 'awaiting_exit' })
    await assert.rejects(replacement.service.catalog('s', signal), { code: 'process_exit_unconfirmed' })
    await assert.rejects(replacement.service.catalog('e', signal), /checking other installations/)
    assert.equal(replacement.launches(), 0)
    confirmExit()
    assert.equal(await replacement.service.active('s'), null)
    assert.deepEqual(await readdir(storage), [])
    await replacement.service.catalog('e', signal)
    assert.equal(replacement.launches(), 1)
  } finally {
    confirmExit()
    await service.dispose()
    await replacement.service.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

test('an exchanged staging directory is never removed by a stale cleanup handle', async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'docwen-stale-'))
  try {
    const store = new ResultStore(home)
    const id = randomUUID(), folder = await store.reserve('s', id)
    await fs.rename(folder.path, folder.path + '-old')
    await mkdir(folder.path)
    const other = path.join(folder.path, 'keep')
    await writeFile(other, 'keep')
    assert.equal(await store.release('s', id, folder), false)
    assert.equal(await readFile(other, 'utf8'), 'keep')
    assert.equal((await store.status('s')).cleanupPending, true)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})
