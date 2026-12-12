import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { createHash, randomUUID } from 'node:crypto'
import path from 'node:path'
import os from 'node:os'
import { ResultStore } from '../src/result-store.js'

test('warm history reads metadata only for opened pages and new results', async (t) => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'docwen-result-index-'))
  const store = new ResultStore(home)
  const other = new ResultStore(home)
  const signal = new AbortController().signal
  try {
    const root = await store.root('s', true)
    const add = async (writer: ResultStore, time: number) => {
      const id = randomUUID(), staged = await writer.staging('s')
      await fs.mkdir(path.join(staged, 'files'))
      await fs.writeFile(path.join(staged, 'files', 'note.md'), id)
      await writer.publish('s', staged, {
        id, label: 'Note', primary: 'note', created: new Date(time * 1000).toISOString(), warnings: [],
        files: [{ id: 'note', path: 'note.md', media: 'text/markdown', kind: 'document',
          bytes: id.length, sha256: createHash('sha256').update(id).digest('hex') }],
        entries: [{ artifact_id: 'note', role: 'primary', ordinal: 0, preferred: true }], relations: [],
      }, signal)
      await fs.utimes(path.join(root, id), 1800000000, 1800000000 - (time - 1700000000))
      return id
    }
    const ids: string[] = []
    for (let i = 0; i < 96; i++) ids.push(await add(store, 1700000000 + i))
    // Two independent hosts may publish and remove within the same filesystem timestamp tick.
    const diskStat = fs.lstat
    const stat = t.mock.method(fs, 'lstat', async (...args: Parameters<typeof fs.lstat>) => {
      const result = await diskStat(...args)
      if (args[0] === root && 'ctimeNs' in result) Object.assign(result, { ctimeNs: 1n, mtimeNs: 1n })
      return result
    })
    const read = t.mock.method(fs, 'readdir')
    syncBuiltinESMExports()
    const first = await store.list('s', signal)
    assert.deepEqual(first.results.map(r => r.id), ids.slice(-24).reverse())

    stat.mock.resetCalls()
    read.mock.resetCalls()
    const second = await store.list('s', signal, first.next)
    const opened = new Set(second.results.map(r => path.join(root, r.id)))
    assert.deepEqual(second.results.map(r => r.id), ids.slice(-48, -24).reverse())
    assert.equal(read.mock.calls.filter(c => c.arguments[0] === root).length, 0)
    assert.ok(stat.mock.calls.every(c => typeof c.arguments[0] !== 'string' ||
      path.dirname(c.arguments[0]) !== root || opened.has(c.arguments[0])))

    await other.remove('s', ids[47])
    const id = await add(other, 1700000100)
    const continued = await store.list('s', signal, second.next)
    assert.deepEqual(continued.results.map(r => r.id), ids.slice(23, 47).reverse())
    stat.mock.resetCalls()
    const refreshed = await store.list('s', signal)
    assert.ok(!stat.mock.calls.some(c => c.arguments[0] === path.join(root, ids[0], 'result.json')))
    assert.equal(refreshed.results[0].id, id)
    const third = await store.list('s', signal, second.next)
    assert.deepEqual(third.results.map(r => r.id), ids.slice(23, 47).reverse())
    assert.deepEqual((await new ResultStore(home).list('s', signal, second.next)).results, third.results)
    await assert.rejects(store.list('s', AbortSignal.abort(), third.next))
  } finally {
    t.mock.restoreAll()
    syncBuiltinESMExports()
    await fs.rm(home, { recursive: true, force: true })
  }
})

test('preview manifests survive restore, timestamp ties and a restart across each cursor', async t => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'docwen-restore-'))
  t.after(() => fs.rm(home, { recursive: true, force: true }))
  const root = path.join(home, 'docwen-dsh', createHash('sha256').update('s').digest('hex'))
  const signal = new AbortController().signal
  const ids: string[] = []
  const manifests = new Map<string, string>()
  // Both 0.1.x writers saved the complete artifact graph alongside the UUID and ISO timestamp.
  for (let i = 0; i < 51; i++) {
    const id = randomUUID()
    ids.push(id)
    const folder = path.join(root, id)
    await fs.mkdir(path.join(folder, 'files'), { recursive: true })
    await fs.writeFile(path.join(folder, 'files', 'note.md'), id)
    const manifest = JSON.stringify({
      files: [{ id: 'note', path: 'note.md', media: 'text/markdown', kind: 'document', suggestedName: 'note.md',
        bytes: id.length, sha256: createHash('sha256').update(id).digest('hex') }],
      primary: 'note', entries: [{ artifact_id: 'note', role: 'primary', ordinal: 0, preferred: true }],
      relations: [], id, label: 'Preview', warnings: [],
      ...(i < 25 ? { created: '2026-01-02T03:04:05.006Z' } : {}),
    })
    manifests.set(id, manifest)
    await fs.writeFile(path.join(folder, 'result.json'), manifest)
  }
  const expected = [...ids.slice(0, 25).sort().reverse(), ...ids.slice(25).sort().reverse()]
  const first = await new ResultStore(home).list('s', signal)
  for (const id of ids) await fs.utimes(path.join(root, id), 1800000000, 1800000000)
  const second = await new ResultStore(home).list('s', signal, first.next)
  const last = await new ResultStore(home).list('s', signal, second.next)
  assert.deepEqual([...first.results, ...second.results, ...last.results].map(r => r.id), expected)
  assert.equal(last.next, undefined)
  const reopened = new ResultStore(home)
  for (const id of [expected[0], expected[50]]) {
    assert.equal((await reopened.read('s', id, 'note', signal)).bytes.toString(), id)
    assert.equal(await fs.readFile(path.join(root, id, 'result.json'), 'utf8'), manifests.get(id))
    await assert.rejects(reopened.read('other', id, 'note', signal))
  }
  assert.equal(last.results[0].created, '')
  const bad = path.join(root, expected[0], 'result.json')
  await fs.writeFile(bad, manifests.get(expected[0])!.replace('2026-01-02T03:04:05.006Z', 'invalid'))
  await assert.rejects(reopened.read('s', expected[0], 'note', signal), /Invalid DocWen result index/)
})
