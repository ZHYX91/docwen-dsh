import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { PassThrough } from 'node:stream'
import { collectBundle, hash, imageTargets, portablePath, readResultFile, sections } from '../src/documents.js'
import { completedReply, replyImages } from '../src/history.js'
import { IMPORT, MARKDOWN, runMachine } from '../src/machine.js'

test('finds only the selected completed reply and the attachments already available when it was written', () => {
  const old = { attachmentId: 'stored', mediaType: 'image/png', bytes: 4 }
  const events = [
    { type: 'turn/start' },
    { type: 'user/message', surfaceOp: 'append', data: { source: { kind: 'user' }, content: [{ type: 'image', attachment: old }] } },
    { type: 'assistant/message', surfaceOp: 'append', data: { message: {
      id: 'reply1', content: [{ type: 'reasoning', text: 'private' }, { type: 'text', text: '## Original reply' }],
    } } },
    { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
    { type: 'turn/start' },
    { type: 'assistant/message', surfaceOp: 'append', data: { message: {
      id: 'reply2', content: [{ type: 'text', text: 'Incomplete reply' }],
    } } },
  ]
  assert.deepEqual(completedReply(events, 'reply1'), { markdown: '## Original reply', refs: [old] })
  assert.throws(() => completedReply(events, 'reply2'), /not a completed message/)
  assert.throws(() => completedReply(events, 'other-session'), /not a completed message/)
})

test('selects inline and reference-style images but leaves code and ordinary links alone', () => {
  const markdown = '![Photo](<a b.png>)\n\n![Other][photo]\n\n[photo]: refs/image.png\n\n`![Code](hidden.png)`\n[Link](something.png)'
  assert.deepEqual(imageTargets(markdown), [
    { token: '![Photo](<a b.png>)', url: 'a b.png' },
    { token: '![Other][photo]', url: 'refs/image.png' },
  ])
})

test('selects an immutable conversation image and a bounded workspace image independently', async () => {
  const scope = { workspaceRoot: '/projects/current', sessionId: 'session' }
  const signal = new AbortController().signal
  const store = {
    imageHostPath: () => '/attachments/example.png',
    readImage: async () => ({ data: Buffer.from('stored') }),
  }
  const bytes = Buffer.from('workspace')
  const stat = { absolutePath: '/projects/current/workspace.png', version: 'one', bytes: bytes.length }
  const files = {
    scopeOf: async () => scope,
    stat: async (_scope: typeof scope, file: string) => { assert.equal(file, stat.absolutePath); return stat },
    readBytes: async () => ({ ...stat, offset: 0, eof: true, data: bytes }),
  }
  const refs = [{ attachmentId: 'stored', mediaType: 'image/png', bytes: 6 }]
  const actual = await replyImages('![Stored](dsh-attachment:stored)\n![Workspace](workspace.png)', refs, store, files, scope, signal)
  assert.deepEqual(actual.map(image => Buffer.from(image.bytes).toString()), ['stored', 'workspace'])
  await assert.rejects(replyImages('![](../other.png)', refs, store, files, scope, signal), /Cannot read/)
  await assert.rejects(replyImages('![](https://example.com/remote.png)', refs, store, files, scope, signal), /not an available/)
})

test('collects a Markdown bundle with relative media and detects tampering before serving it', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'docwen-bundle-'))
  const signal = new AbortController().signal
  const staging = path.join(root, 'engine')
  const output = path.join(root, 'result')
  const source = '# First\n\nKeep image ![](images/file.png)\n\n# **Next [steps](https://example.org)**\n\nPick only this.'
  try {
    await mkdir(staging)
    await mkdir(output)
    await writeFile(path.join(staging, 'main.md'), source)
    await writeFile(path.join(staging, 'photo.png'), 'png')
    const artifacts = [
      { artifact_id: 'main', kind: 'document', suggested_name: 'main.md', locator: 'main.md', logical_path: 'main.md',
        media_type: MARKDOWN, size_bytes: Buffer.byteLength(source), sha256: hash(source) },
      { artifact_id: 'img', kind: 'resource', suggested_name: 'file.png', locator: 'photo.png', logical_path: 'images/file.png',
        media_type: 'image/png', size_bytes: 3, sha256: hash('png') },
    ]
    const bundle = {
      bundle_id: 'bundle.test', task_id: 'task', schema: 'docwen.artifact_bundle.v3', layout_schema: 'docwen.artifact_layout.v1',
      producer: { name: 'DocWen', product_version: '0.23.2', machine_protocol: 'docwen.machine.v2' }, artifacts,
      entries: [{ artifact_id: 'main', role: 'primary', ordinal: 0, preferred: true }],
      relations: [{ type: 'resource_of', role: 'image', source_artifact_id: 'img', target_artifact_id: 'main' }],
    }
    const result = await collectBundle(bundle, 'task', staging, output, MARKDOWN, signal)
    assert.equal(result.primary, 'main')
    const bytes = await readResultFile(output, result.files[0], signal)
    const linkedOutput = path.join(root, 'linked-result')
    await symlink(output, linkedOutput, process.platform === 'win32' ? 'junction' : 'dir')
    assert.deepEqual(await readResultFile(linkedOutput, result.files[0], signal), bytes)
    assert.deepEqual(sections(bytes.toString()).map(section => 'title' in section && section.title), ['First', 'Next steps'])
    assert.equal(sections(bytes.toString())[1].markdown, '# **Next [steps](https://example.org)**\n\nPick only this.')
    await writeFile(path.join(output, 'images', 'file.png'), 'bad')
    await assert.rejects(readResultFile(output, result.files[1], signal), /changed/)
    assert.throws(() => portablePath('a/../main.md'))
    assert.throws(() => portablePath('nul.png'))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('marks generated labels for localization and preserves identically named user headings', () => {
  assert.deepEqual(sections('Body.'), [{ label: 'entire', markdown: 'Body.' }])
  assert.deepEqual(sections('Intro.\n\n# Introduction\n\n##\n'), [
    { label: 'introduction', markdown: 'Intro.\n\n' },
    { title: 'Introduction', markdown: '# Introduction\n\n' },
    { label: 'untitled', markdown: '##\n' },
  ])
})

test('cancels the accepted task and waits for the process range before returning', async () => {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const controller = new AbortController()
  const calls: string[] = []
  let exited = false
  let waited = false
  const done = new Promise<{ exitCode: number }>(resolve => {
    stdin.once('end', () => { stdout.end(); exited = true; resolve({ exitCode: 0 }) })
  })
  const send = (fields: Record<string, unknown>) => {
    const body = JSON.stringify({ jsonrpc: '2.0', ...fields })
    stdout.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`)
  }
  stdin.on('data', (buffer: Buffer) => {
    const request = JSON.parse(buffer.toString().split('\r\n\r\n')[1])
    calls.push(request.method)
    const reply = (result: unknown) => send({ id: request.id, result })
    switch (request.method) {
      case 'initialize':
        reply({ protocol: { name: 'docwen.machine', major: 2, minor: 0 }, server: { name: 'DocWen' },
          artifact_bundle_schema: 'docwen.artifact_bundle.v3' })
        break
      case 'capability/list':
        reply({ capabilities: [{ capability_id: IMPORT, availability: 'available', options_schema: { properties: {} } }] })
        break
      case 'task/plan':
        reply({ plan_id: 'plan' })
        break
      case 'task/execute':
        reply({ task_id: 'task', state: 'accepted' })
        setImmediate(() => controller.abort(new Error('Cancelled by test')))
        break
      case 'task/cancel':
        assert.equal(request.params.task_id, 'task')
        reply({})
        send({ method: 'task/cancelled', params: { task_id: 'task', sequence: 1 } })
        break
      default:
        throw new Error('Unexpected Machine call')
    }
  })
  await assert.rejects(runMachine({
    stdin, stdout, done,
    terminate: () => { stdin.end() },
    waitForExit: async () => { await done; waited = true; return exited },
  }, IMPORT, [], 'stage', {}, controller.signal), /Cancelled by test/)
  assert.deepEqual(calls, ['initialize', 'capability/list', 'task/plan', 'task/execute', 'task/cancel'])
  assert.equal(waited, true)
})
