import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { createHash, randomUUID } from 'node:crypto'
import path from 'node:path'
import os from 'node:os'
import { ResultStore } from '../src/result-store.js'

test('browsing an unchanged history reads metadata only for the page being opened', async (t) => {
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
      await fs.utimes(path.join(root, id), time, time)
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
    const refreshed = await store.list('s', signal)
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
