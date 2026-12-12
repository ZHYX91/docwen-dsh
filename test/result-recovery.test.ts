import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs, { cp, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { test, type TestContext } from 'node:test'
import { itemLabel, resultItem, savedFileOption } from '../src/client-model.js'
import { SessionBinding } from '../src/client-session.js'
import type { Result } from '../src/documents.js'
import { ResultStore } from '../src/result-store.js'

const signal = new AbortController().signal
const session = 'synthetic-conversation'
const idFor = (n: number) => '00000000-0000-4000-8000-' + n.toString().padStart(12, '0')
async function isolated(t: TestContext) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'docwen-result-recovery-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const store = new ResultStore(home)
  const root = await store.root(session, true)
  return { store, home, root }
}

// Public 0.1.0 and 0.1.1 wrote the same unversioned envelope and full artifact graph.
function preview(n: number): Result {
  const id = idFor(n)
  return {
    id, label: 'Reply', primary: 'note', created: new Date(n).toISOString(), warnings: [],
    files: [
      { id: 'note', path: 'reply.md', kind: 'document', suggestedName: 'reply.md', media: 'text/markdown',
        bytes: id.length, sha256: createHash('sha256').update(id).digest('hex') },
      { id: 'picture', path: 'assets/pic.png', kind: 'resource', suggestedName: 'pic.png', media: 'image/png',
        bytes: 3, sha256: createHash('sha256').update('img').digest('hex') },
    ],
    entries: [{ artifact_id: 'note', role: 'primary', ordinal: 0, preferred: true }],
    relations: [{ type: 'resource_of', role: 'image', source_artifact_id: 'picture', target_artifact_id: 'note' }],
  }
}
async function files(folder: string, id: string) {
  await mkdir(path.join(folder, 'files', 'assets'), { recursive: true })
  await writeFile(path.join(folder, 'files', 'reply.md'), id)
  await writeFile(path.join(folder, 'files', 'assets', 'pic.png'), 'img')
}
async function seed(root: string, count: number) {
  for (let i = 1; i <= count; i++) {
    const result = preview(i)
    const folder = path.join(root, result.id)
    await files(folder, result.id)
    await writeFile(path.join(folder, 'result.json'), JSON.stringify(result))
  }
}

test('read-only upgrade, rebuilt pages and rollback retain both preview files and newly saved results', async t => {
  const { home, store, root } = await isolated(t)
  await seed(root, 26)
  const manifest = path.join(root, idFor(1), 'result.json')
  const original = await readFile(manifest)
  await writeFile(manifest, '{')
  const first = await store.list(session, signal)
  assert.equal(first.results[0].id, idFor(26))
  const last = await store.list(session, signal, first.next)
  assert.equal(last.results.at(-1)?.files.length, 0)

  // Repair a damaged manifest without changing membership, then restore the original directory.
  const repaired = JSON.stringify({ ...preview(1), created: new Date(500).toISOString() })
  await writeFile(manifest, repaired)
  assert.equal((await store.list(session, signal)).results[0].id, idFor(1))
  const newer = path.join(home, 'newer')
  await rename(root, newer)
  await cp(newer, root, { recursive: true })
  await writeFile(manifest, original)
  const restored = await store.list(session, signal)
  assert.deepEqual(restored.results, first.results)
  const tail = await new ResultStore(home).list(session, signal, restored.next)
  assert.deepEqual(tail.results, [preview(2), preview(1)])
  assert.equal((await store.read(session, idFor(1), 'picture', signal)).bytes.toString(), 'img')
  assert.deepEqual(await readFile(manifest), original)
  assert.equal(await readFile(path.join(newer, idFor(1), 'result.json'), 'utf8'), repaired)

  const task = await store.staging(session)
  const next = preview(27)
  await files(path.join(task, 'result'), next.id)
  await store.publish(session, path.join(task, 'result'), next, signal)
  const rollback = path.join(home, 'preserved')
  await rename(root, rollback)
  await rename(newer, root)
  assert.equal((await store.list(session, signal)).results[0].id, idFor(1))
  assert.equal(await store.exists(session, next.id), false)
  await rename(root, newer)
  await rename(rollback, root)
  assert.deepEqual((await store.get(session, next.id)).result, next)
  assert.deepEqual(await readFile(manifest), original)
})

test('unrecognized, interrupted and conflicting results never replace the original or leak across sessions', async t => {
  const { store, root } = await isolated(t)
  const result = preview(1)
  await seed(root, 1)
  const original = await readFile(path.join(root, result.id, 'result.json'))
  const conflict = await store.staging(session)
  await files(conflict, result.id)
  await assert.rejects(store.publish(session, conflict, result, signal), { code: 'result_already_saved' })
  assert.deepEqual(await readFile(path.join(root, result.id, 'result.json')), original)
  await assert.rejects(store.publish(session, root, { ...result, id: '../other' }, signal))
  const other = await store.staging('another')
  await files(other, result.id)
  await assert.rejects(store.publish(session, other, preview(2), signal))
  assert.deepEqual(await readdir(other), ['files'])
  for (const bad of [{ created: '' }, { created: 'not a time' }, { primary: 'missing' }]) {
    const staged = await store.staging(session)
    await files(staged, idFor(2))
    await assert.rejects(store.publish(session, staged, { ...preview(2), ...bad }, signal))
  }
  await assert.rejects(store.publish(session, conflict, preview(2), AbortSignal.abort()), { name: 'AbortError' })
  assert.equal(await store.exists(session, idFor(2)), false)
  for (const [index, input] of [
    JSON.stringify({ ...preview(3), schema: 'future' }),
    JSON.stringify(preview(4)).replace('{', '{"created":"",'),
  ].entries()) {
    const id = idFor(index + 3)
    const folder = path.join(root, id)
    await files(folder, id)
    const file = path.join(folder, 'result.json')
    await writeFile(file, input)
    await assert.rejects(store.get(session, id))
    assert.equal(await readFile(file, 'utf8'), input)
  }
  const page = await store.list(session, signal)
  assert.deepEqual(page.results.map(item => [item.id, item.files.length]), [[idFor(1), 2], [idFor(4), 0], [idFor(3), 0]])
  for (const cursor of ['1e2', '01', '-0', '8640000000000001']) {
    await assert.rejects(store.list(session, signal, cursor + ':' + result.id), /cursor/)
  }
})

test('the panel reopens each page by stable ID and preserves selection of undated, same-named files', async t => {
  const { home, root } = await isolated(t)
  await seed(root, 26)
  for (const n of [1, 2]) {
    await writeFile(path.join(root, idFor(n), 'result.json'), JSON.stringify({ ...preview(n), created: undefined }))
  }
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    const query = new URL(url, 'http://test').searchParams
    assert.equal(query.get('action'), 'list')
    return Response.json(await new ResultStore(home).list(session, signal, query.get('before') ?? undefined))
  })
  const binding = new SessionBinding(session)
  assert.equal(await binding.refreshResults(), true)
  assert.equal(await binding.moreResults(), true)
  assert.equal(await binding.refreshResults(), true)
  assert.equal(binding.snapshot().results.length, 26)
  const rows = binding.snapshot().results.slice(-2)
  assert.deepEqual(rows.map(row => row.id), [idFor(2), idFor(1)])
  const zh = (_en: string, translation: string) => translation
  const labels = rows.map(row => savedFileOption(row, row.files[0], zh).label)
  assert.notEqual(labels[0], labels[1])
  assert.ok(labels.every(label => label.includes('未记录时间')))
  assert.deepEqual(rows.map(row => itemLabel(resultItem(row, row.files[0]), zh)), labels)
})

test('a readable undated preview keeps its cached key while damaged manifests are retried', async t => {
  const { store, root } = await isolated(t)
  await seed(root, 26)
  const undated = path.join(root, idFor(1), 'result.json')
  const damaged = path.join(root, idFor(2), 'result.json')
  await writeFile(undated, JSON.stringify({ ...preview(1), created: undefined }))
  await writeFile(damaged, '{')
  await store.list(session, signal)
  const stat = t.mock.method(fs, 'lstat')
  syncBuiltinESMExports()
  try {
    const page = await store.list(session, signal)
    assert.equal(page.results.length, 24)
    assert.ok(stat.mock.calls.some(call => call.arguments[0] === damaged))
    assert.ok(!stat.mock.calls.some(call => call.arguments[0] === undated))
  } finally {
    t.mock.restoreAll()
    syncBuiltinESMExports()
  }
})

test('completed replies merge by creation time and descending UUID even after a delayed delivery', async t => {
  const binding = new SessionBinding(session)
  const ids: string[] = []
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    const id = new URL(url, 'http://test').searchParams.get('taskId')!
    assert.ok(id)
    ids.push(id)
    return Response.json({ ...preview(ids.length > 2 ? 1 : 2), id })
  })
  await binding.submit(['A', 'B', 'C'].map(label => ({
    label, intent: { action: 'export', messageIds: [label], options: {} }, status: 'queued',
  })))
  assert.equal(ids.length, 3)
  assert.deepEqual(binding.snapshot().results.map(row => row.id), [...ids.slice(0, 2).sort().reverse(), ids[2]])
})
