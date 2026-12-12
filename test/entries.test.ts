import assert from 'node:assert/strict'
import { test } from 'node:test'
import { registerEntries, type EntryApi, type EntryHost } from '../src/entries.js'
import type { Result } from '../src/documents.js'
import { readWorkspaceFile, type WorkspaceFiles } from '../src/history.js'

const signal = new AbortController().signal
const file = { id: 'word', path: 'Report.docx', sha256: 'f'.repeat(64), media: 'application/test', bytes: 50 }
const result = { id: 'result-1', label: 'Report', created: '', primary: file.id, files: [file], warnings: [] as string[] }
const session = (id: string) => ({
  id, appended: [] as unknown[], append(event: string, data: unknown) { this.appended.push({ event, data }) },
})

function mount(saved: Result = result) {
  type Command = Parameters<NonNullable<EntryHost['commands']>['register']>[0]
  type Tool = Parameters<NonNullable<EntryHost['tools']>['register']>[0]
  let command!: Command
  let tool!: Tool
  let notify!: Parameters<EntryHost['on']>[1]
  const calls: Parameters<EntryApi['run']>[] = []
  const ctx: EntryHost = {
    inject(_services, callback) { callback(ctx) },
    commands: { register(value) { command = value } }, tools: { register(value) { tool = value } },
    agents: { turnBoundaryOf: () => ({ openTurnStartSeq: 2, lastTurn: 8 }) },
    on(_event, listener) { notify = listener },
  }
  const api: EntryApi = {
    async list() { return { results: [saved] } },
    async catalog() { return { capabilities: [], templates: [], numberingSchemes: [], optimizations: [] } },
    async run(...input) { calls.push(input); return saved },
    async active(sessionId) { return sessionId === 'active' ? { id: 'task-1', progress: 43 } : null },
    cancel() { return true },
    async delivery() { return [{ path: '/private/task/result/Report.docx' }] },
  }
  registerEntries(ctx, api)
  return { command, tool, calls, notify, api }
}

test('slash command processes only DSH-admitted files in submission order, outside a turn', async () => {
  const { command, calls } = mount()
  const own = session('cold-session')
  const attachments = ['second.pdf', 'first.pdf'].map(name => ({ type: 'file' as const,
    attachment: { attachmentId: 'same-content', bytes: 123, name } }))
  const invoke = (rawInput: string) => command.handler({ agent: { session: own }, signal, attachments, rawInput })
  assert.equal(command.recordInput, false)
  assert.equal(command.input.attachments, true)
  assert.equal((await invoke(' process merge.pdf.documents')).kind, 'success')
  assert.deepEqual(calls[0], [own.id, {
    action: 'process', capabilityId: 'merge.pdf.documents', sources: [
      { kind: 'attachment', attachmentId: 'same-content', attachmentName: 'second.pdf' },
      { kind: 'attachment', attachmentId: 'same-content', attachmentName: 'first.pdf' },
    ], options: {},
  }, signal, attachments])
  assert.equal((await invoke(' results')).kind, 'error')
  assert.equal(calls.length, 1)
  assert.deepEqual(own.appended, [])
})

test('workspace misses use the same user-facing diagnostic in the command and tool', async () => {
  const { api, command, tool } = mount()
  const agent = { session: session('workspace') }
  api.run = async () => {
    throw Object.assign(new Error('no entry at /private/workspace/report.docx'), { code: 'workspace-file/not-found' })
  }
  const args = { action: 'process', capabilityId: 'validate.docx', sources: [{ kind: 'workspace', path: 'report.docx' }] }
  const outcome = await command.handler({ agent, signal, attachments: [], rawInput: 'run ' + JSON.stringify(args) })
  assert.deepEqual(outcome, { kind: 'error', text: 'The selected file or saved result could not be found.' })
  await assert.rejects(tool.execute(args, { agent, signal, callId: 'missing' }), { code: 'file_not_found' })
})

test('model reports opaque result identity; the host presents only after authoritative success', async () => {
  const { tool, calls, notify } = mount()
  const own = session('actor')
  const exec = { agent: { session: own }, callId: 'call-1', signal }
  const args = { action: 'export', messageIds: ['reply-2', 'reply-1'], options: { proofread: {} } }
  const response = await tool.execute(args, exec)
  assert.deepEqual(calls[0], [own.id, args, signal, undefined])
  assert.doesNotMatch(JSON.stringify(response), /private\/task|downloadNotice/u)
  assert.deepEqual(own.appended, [])
  notify(exec, { isError: true })
  notify(exec, {})
  assert.deepEqual(own.appended, [])
  const success = { ...exec, callId: 'call-2' }
  await tool.execute(args, success)
  notify(success, {})
  notify(success, {})
  assert.deepEqual(own.appended, [{ event: 'deliverables/presented', data: {
    turn: 8, callId: 'call-2', files: [{ path: '/private/task/result/Report.docx' }],
  } }])
})

test('model output tells users how to download Markdown and its linked image together', async () => {
  const markdown = { ...file, id: 'note', path: 'report.md', media: 'text/markdown' }
  const image = { ...file, id: 'image', path: 'media/figure.png', media: 'image/png' }
  const { tool } = mount({
    ...result, primary: markdown.id, files: [markdown, image],
    relations: [{ type: 'resource_of', role: 'image', source_artifact_id: image.id, target_artifact_id: markdown.id }],
  })
  const response = await tool.execute({ action: 'process', capabilityId: 'convert.docx.to_markdown',
    sources: [{ kind: 'workspace', path: 'report.docx' }],
  }, { agent: { session: session('linked-markdown') }, callId: 'convert', signal })
  assert.match(JSON.stringify(response), /"downloadNotice":"This Markdown result includes other files\..*Saved results in the DocWen panel, select Download all files \(ZIP\) next to the Markdown filename/u)
  assert.match(JSON.stringify(response), /"name":"media\/figure\.png"/u)
  assert.doesNotMatch(JSON.stringify(response), /private\/task/u)
})

test('registered model tools preserve an exact attachment filename and reject path spellings', async () => {
  const { tool, calls } = mount()
  const exec = { agent: { session: session('actor') }, callId: 'alias', signal }
  const source = { kind: 'attachment', attachmentId: 'stored', attachmentName: '封面.png' }
  const request = { action: 'process', capabilityId: 'convert.image.to_pdf', sources: [source], options: {} }
  await tool.execute(request, exec)
  assert.deepEqual(calls[0][1], request)
  await assert.rejects(tool.execute({ ...request, sources: [{ ...source, attachmentName: 'images/cover.png' }] }, exec),
    { code: 'invalid_request' })
  assert.equal(calls.length, 1)
})

test('reports skipped proofreading on both entry points without exposing unknown diagnostics', async () => {
  const { command, tool } = mount({ ...result, warnings: ['proofread_skipped', '/private/core detail'] })
  const agent = { session: session('warning') }
  const commandResult = await command.handler({ agent, signal, attachments: [], rawInput: ' export reply' })
  assert.equal(commandResult.kind, 'success')
  assert.match(commandResult.text, /could not run the requested proofreading checks/u)
  assert.doesNotMatch(commandResult.text, /private/u)
  for (const args of [{ action: 'export', messageIds: ['reply'] }, { action: 'results' }]) {
    const output = JSON.stringify(await tool.execute(args, { agent, signal, callId: 'warning' }))
    assert.match(output, /"code":"proofread_skipped"/u)
    assert.doesNotMatch(output, /private/u)
  }
})

test('command and model can look up a task ID for cancellation only in their own conversation', async () => {
  const { command, tool } = mount()
  const agent = { session: session('active') }
  const output = await command.handler({ agent, signal, attachments: [], rawInput: ' status' })
  assert.deepEqual(JSON.parse(output.text), { active: { id: 'task-1', progress: 43 } })
  assert.deepEqual(await tool.execute({ action: 'status' }, { agent, signal, callId: 'status' }),
    { active: { id: 'task-1', progress: 43 } })
  assert.deepEqual(await tool.execute({ action: 'status' }, { agent: { session: session('other') }, signal, callId: 'status' }),
    { active: null })
})

test('model arguments cannot choose another session, supply host references, or name files outside the workspace', async () => {
  const { tool, calls } = mount()
  const exec = { agent: { session: session('s') }, callId: 'c', signal }
  const args = { action: 'process', capabilityId: 'validate.docx' }
  await assert.rejects(tool.execute({ ...args, sessionId: 'foreign' }, exec), /Unsupported/)
  for (const bad of [{ kind: 'workspace', path: 'C:\\other.docx' }, { kind: 'workspace', path: '../outside.docx' },
    { kind: 'workspace', path: '/private/a.docx' }, { kind: 'attachment', attachmentId: 'valid', ref: { name: 'spoof' } }]) {
    await assert.rejects(tool.execute({ ...args, sources: [bad] }, exec))
  }
  await assert.rejects(tool.execute({ action: 'results' }, { callId: 'c', signal }), /conversation/)
  assert.deepEqual(calls, [])
  await tool.execute({ ...args, sources: [{ kind: 'workspace', path: 'notes/accepted.docx' }] }, exec)
  assert.equal(calls.length, 1)
})

test('workspace snapshot checks canonical containment before content and rejects incomplete or changed reads', async () => {
  const scope = { sessionId: 's', workspaceRoot: '/a/work' }
  const stat = { absolutePath: '/a/work/good', bytes: 1, version: 'v' }
  let reads = 0
  const snapshot = { ...stat, offset: 0, eof: true, data: new Uint8Array(1) }
  const files: WorkspaceFiles = {
    scopeOf: async () => scope,
    stat: async () => stat,
    readBytes: async () => { reads++; return snapshot },
  }
  await assert.rejects(readWorkspaceFile(files, scope, '../outside', 1, signal))
  await assert.rejects(readWorkspaceFile({ ...files, stat: async () => ({ ...stat, absolutePath: '/outside' }) }, scope, 'link/child', 1, signal))
  await assert.rejects(readWorkspaceFile({ ...files, stat: async () => ({ ...stat, bytes: 2 }) }, scope, 'good', 1, signal),
    { code: 'input_too_large' })
  assert.equal(reads, 0)
  const snapshotFile = await readWorkspaceFile(files, scope, './good', 1, signal)
  assert.deepEqual(snapshotFile, { bytes: Uint8Array.of(0), identity: '/a/work/good' })
  for (const reply of [{ version: 'new' }, { eof: false }, { offset: 1 }, { data: new Uint8Array(0) }]) {
    const adapter = { ...files, readBytes: async () => ({ ...snapshot, ...reply }) }
    await assert.rejects(readWorkspaceFile(adapter, scope, 'good', 1, signal), /changed or could not be read completely/)
  }
})

test('workspace lookup interprets drive syntax according to the native workspace root', async () => {
  const linux = { sessionId: 's', workspaceRoot: '/workspace' }
  const windows = { sessionId: 's', workspaceRoot: 'C:\\workspace' }
  const stat = { absolutePath: '/workspace/C:2026.pdf', bytes: 1, version: 'v' }
  const files: WorkspaceFiles = {
    scopeOf: async () => linux,
    stat: async (scope, filename) => {
      assert.equal(scope, linux)
      assert.equal(filename, stat.absolutePath)
      return stat
    },
    readBytes: async () => ({ ...stat, offset: 0, eof: true, data: Uint8Array.of(1) }),
  }
  assert.deepEqual((await readWorkspaceFile(files, linux, 'C:2026.pdf', 1, signal)).bytes, Uint8Array.of(1))
  for (const [scope, filename] of [
    [windows, 'C:2026.pdf'],
    [windows, 'D:\\invoice.pdf'],
    [linux, stat.absolutePath],
    [linux, 'https://example.test/invoice.pdf'],
  ] as const) {
    await assert.rejects(readWorkspaceFile(files, scope, filename, 1, signal), { code: 'invalid_request' })
  }
})

test('registered commands and tools accept 64 ordered inputs and reject 65 before dispatch', async () => {
  const { command, tool, calls } = mount()
  const own = session('bounded-inputs')
  const ids = Array.from({ length: 65 }, (_, i) => 'item-' + (65 - i))
  const attachments = ids.slice(0, 64).map(attachmentId => ({ type: 'file' as const,
    attachment: { attachmentId, bytes: 123, name: attachmentId + '.pdf' } }))
  const processed = await command.handler({ agent: { session: own }, signal, attachments,
    rawInput: 'process merge.pdf.documents' })
  assert.equal(processed.kind, 'success', processed.text)
  assert.deepEqual(calls[0][1], { action: 'process', capabilityId: 'merge.pdf.documents',
    sources: ids.slice(0, 64).map(attachmentId => ({ kind: 'attachment', attachmentId,
      attachmentName: attachmentId + '.pdf' })), options: {} })
  const exported = await command.handler({ agent: { session: own }, signal, attachments: [],
    rawInput: 'export ' + ids.slice(0, 64).join(' ') })
  assert.equal(exported.kind, 'success', exported.text)
  assert.deepEqual(calls[1][1], { action: 'export', messageIds: ids.slice(0, 64), options: {} })
  const exec = { agent: { session: own }, callId: 'bounded-tool', signal }
  const sources = ids.map(id => ({ kind: 'workspace', path: id + '.pdf' }))
  await tool.execute({ action: 'process', capabilityId: 'merge.pdf.documents', sources: sources.slice(0, 64) }, exec)
  assert.deepEqual(calls[2][1], { action: 'process', capabilityId: 'merge.pdf.documents', sources: sources.slice(0, 64), options: {} })
  await tool.execute({ action: 'export', messageIds: ids.slice(0, 64) }, exec)
  assert.deepEqual(calls[3][1], { action: 'export', messageIds: ids.slice(0, 64), options: {} })
  for (const args of [{ action: 'process', capabilityId: 'merge.pdf.documents', sources },
    { action: 'export', messageIds: ids }]) {
    await assert.rejects(tool.execute(args, exec), /between 1 and 64 items/)
  }
  const overflow = await command.handler({ agent: { session: own }, signal, attachments: [],
    rawInput: 'export ' + ids.join(' ') })
  assert.equal(overflow.kind, 'error')
  assert.equal(calls.length, 4)
})

test('command and tool preserve IDs, missing dates and the exact next-page cursor for saved results', async () => {
  const { api, command, tool } = mount()
  const agent = { session: session('history') }
  const created = '2026-12-12T00:00:00.003Z'
  const latest = { ...result, id: '00000000-0000-4000-8000-000000000002', created }
  const cursor = Date.parse(created) + ':' + latest.id
  const inputs: (string | undefined)[] = []
  api.list = async (sessionId, _, before) => {
    assert.equal(sessionId, 'history')
    inputs.push(before)
    return before ? { results: [result] } : { results: [latest], next: cursor }
  }
  const invoke = async (rawInput: string) => {
    const reply = await command.handler({ agent, rawInput, signal, attachments: [] })
    assert.equal(reply.kind, 'success')
    return JSON.parse(reply.text)
  }
  const head = await invoke(' results')
  assert.equal(head.results[0].id, latest.id)
  assert.equal(head.results[0].created, created)
  assert.equal(head.next, cursor)
  const tail = await invoke(' results ' + head.next)
  assert.equal(tail.results[0].id, result.id)
  assert.equal(tail.results[0].created, null)
  const toolTail = await tool.execute({ action: 'results', before: cursor }, { agent, callId: 'list', signal })
  assert.deepEqual(toolTail.results, tail.results)
  assert.equal(toolTail.next, undefined)
  assert.deepEqual(inputs, [undefined, cursor, cursor])
})
