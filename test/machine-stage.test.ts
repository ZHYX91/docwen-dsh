import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { link, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { hash, snapshot } from '../src/documents.js'
import { outputStage, recheck, sourceLength } from '../src/machine-stage.js'

const signal = new AbortController().signal

test('a captured handle survives producer changes without following a rewritten locator', async t => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'docwen-private-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  const stage = await outputStage(root)
  await stage.checkEmpty(signal)
  await mkdir(path.join(root, 'media'))
  const file = path.join(root, 'media', 'data.png')
  await writeFile(file, 'first')
  await assert.rejects(stage.checkEmpty(signal), { code: 'file_access_denied' })
  const capture = await stage.capture('media/data.png', 5, signal)
  await writeFile(file, 'later')
  assert.equal(capture.sha256, hash('first'))
  assert.deepEqual(capture.handle, Buffer.from('first'))
  await assert.rejects(stage.capture('media/data.png', 4, signal), { code: 'file_access_denied' })
  await assert.rejects(stage.capture('media/data.png', 5, AbortSignal.abort()))
})

test('staging refuses redirected folders, hard links, aliases and root replacement', async t => {
  const temp = await realpath(await mkdtemp(path.join(os.tmpdir(), 'docwen-stage-')))
  t.after(() => rm(temp, { recursive: true, force: true }))
  const root = path.join(temp, 'output')
  await mkdir(root)
  const stage = await outputStage(root)
  const file = path.join(temp, 'original')
  await writeFile(file, 'test')
  await symlink(temp, path.join(root, 'alias'), process.platform === 'win32' ? 'junction' : 'dir')
  await link(file, path.join(root, 'duplicate'))
  for (const name of ['../original', 'alias/original', 'duplicate', 'CON.txt', 'duplicate:stream']) {
    await assert.rejects(stage.capture(name, 4, signal), { code: 'file_access_denied' })
  }
  await rename(root, path.join(temp, 'previous'))
  await mkdir(root)
  await assert.rejects(stage.checkEmpty(signal), { code: 'file_access_denied' })
})

test('execution verifies the input digest and computes Unicode scalar length including BOM and CRLF', async t => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'docwen-input-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  const bytes = Buffer.from('\ufeffA😀e\u0301\r\nB')
  const input = await snapshot(root, bytes, 'sample.md', 'text/markdown', 'source')
  await recheck([input], signal)
  assert.equal(sourceLength(bytes), 8)
  await writeFile(input.locator.path, Buffer.alloc(bytes.length))
  await assert.rejects(recheck([input], signal), { code: 'file_access_denied' })
  assert.ok(Number.isNaN(sourceLength(Buffer.from([0xff]))))
})


test('vendored contract fixtures retain their exact exported bytes and inventory', async () => {
  const manifest = JSON.parse(await readFile('contracts/snapshot.json', 'utf8'))
  assert.equal(manifest.schema, 'docwen.consumer_contract_snapshot.v1')
  assert.match(manifest.source_commit, /^[0-9a-f]{40}$/u)
  const actual = (await readdir('contracts', { recursive: true, withFileTypes: true }))
    .filter(entry => entry.isFile())
    .map(entry => path.relative('contracts', path.join(entry.parentPath, entry.name)).split(path.sep).join('/'))
  const paths = new Set(actual)
  assert.ok(paths.delete('snapshot.json'))
  for (const file of manifest.files) {
    assert.ok(paths.delete(file.path), file.path)
    const bytes = await readFile(path.join('contracts', file.path))
    assert.equal(bytes.length, file.size_bytes, file.path)
    assert.equal(hash(bytes), file.sha256, file.path)
  }
  assert.equal(paths.size, 0)
})

test('the pinned Machine client archive matches its local receipt and npm lock', async () => {
  const name = '@zhyx91/docwen-machine-client'
  const manifest = JSON.parse(await readFile('package.json', 'utf8'))
  const lock = JSON.parse(await readFile('package-lock.json', 'utf8'))
  const entry = lock.packages['node_modules/' + name]
  const file = 'zhyx91-docwen-machine-client-' + entry.version + '.tgz'
  assert.equal(manifest.devDependencies[name], 'file:vendor/' + file)
  assert.equal(entry.resolved, manifest.devDependencies[name])
  const bytes = await readFile('vendor/' + file)
  assert.equal((await readFile('vendor/SHA256SUMS', 'utf8')).trim(), hash(bytes) + '  ' + file)
  assert.equal(entry.integrity, 'sha512-' + createHash('sha512').update(bytes).digest('base64'))
})
