import { isUtf8 } from 'node:buffer'
import { createHash } from 'node:crypto'
import { lstat, open, readdir, realpath } from 'node:fs/promises'
import path from 'node:path'
import type { InputHandle, Stage } from '@zhyx91/docwen-machine-client'
import { MAX_DOCUMENT, MAX_FILES_PER_TASK, MAX_RESULT } from './limits.js'
import { DocWenIssue } from './issues.js'

export function isPortablePath(name: string): boolean {
  return name.length <= 1024 && !name.split('/').some(segment =>
    segment === '' || segment === '.' || segment === '..' || /[\\:\x00-\x1f<>|"*?]/u.test(segment) ||
    /[. ]$/u.test(segment) || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(segment))
}

function identity(stat: { dev: bigint; ino: bigint }) {
  return stat.dev + ':' + stat.ino
}

async function directory(root: string) {
  const stat = await lstat(root, { bigint: true })
  if (!stat.isDirectory() || (await realpath(root)) !== root) throw new DocWenIssue('file_access_denied')
  return identity(stat)
}

// Bind both directory and opened file identities. No second read of a producer-owned
// file is allowed after verification, even if it still has the same locator.
async function copy(file: string, size: number, signal: AbortSignal) {
  signal.throwIfAborted()
  const before = await lstat(file, { bigint: true })
  if (!before.isFile() || before.nlink !== 1n || before.size !== BigInt(size) || await realpath(file) !== file)
    throw new DocWenIssue('file_access_denied')
  const unchanged = (stat: typeof before) => stat.isFile() && identity(stat) === identity(before) &&
    stat.size === before.size && stat.nlink === 1n && stat.ctimeNs === before.ctimeNs && stat.mtimeNs === before.mtimeNs
  const fd = await open(file, 'r')
  try {
    if (!unchanged(await fd.stat({ bigint: true }))) throw new DocWenIssue('file_access_denied')
    const bytes = Buffer.allocUnsafe(size)
    const digest = createHash('sha256')
    let offset = 0
    while (offset < size) {
      signal.throwIfAborted()
      const { bytesRead } = await fd.read(bytes, offset, Math.min(size - offset, 256 * 1024), offset)
      if (!bytesRead) throw new DocWenIssue('file_access_denied')
      digest.update(bytes.subarray(offset, offset + bytesRead))
      offset += bytesRead
    }
    if (!unchanged(await fd.stat({ bigint: true })) || !unchanged(await lstat(file, { bigint: true })) ||
        await realpath(file) !== file) throw new DocWenIssue('file_access_denied')
    signal.throwIfAborted()
    return { identity: identity(before), bytes: size, sha256: digest.digest('hex'), handle: bytes }
  } finally {
    await fd.close()
  }
}

export async function outputStage(root: string): Promise<Stage> {
  const original = await directory(root)
  const check = async (signal: AbortSignal) => {
    signal.throwIfAborted()
    if (original !== await directory(root)) throw new DocWenIssue('file_access_denied')
  }
  return {
    root,
    async checkEmpty(signal) {
      await check(signal)
      if ((await readdir(root)).length) throw new DocWenIssue('file_access_denied')
    },
    async capture(locator, size, signal) {
      if (!isPortablePath(locator)) throw new DocWenIssue('file_access_denied')
      if (!Number.isSafeInteger(size) || size < 0 || size > MAX_RESULT) throw new DocWenIssue('result_too_large')
      await check(signal)
      const parts = locator.split('/')
      const name = parts.pop()!
      let folder = root
      for (const part of parts) {
        folder = path.join(folder, part)
        await directory(folder)
      }
      const capture = await copy(path.join(folder, name), size, signal)
      await check(signal)
      return capture
    },
  }
}

export function sourceLength(bytes: Uint8Array): number {
  if (!isUtf8(bytes)) return NaN
  let count = 0
  for (const byte of bytes) if ((byte & 0xc0) !== 0x80) count++
  return count
}

export async function recheck(inputs: readonly InputHandle[], signal: AbortSignal) {
  if (inputs.length > MAX_FILES_PER_TASK) throw new DocWenIssue('too_many_input_files')
  let total = 0
  for (const input of inputs) {
    total += input.size_bytes
    if (input.size_bytes > MAX_DOCUMENT || total > MAX_RESULT) throw new DocWenIssue('input_too_large')
    const verified = await copy(input.locator.path, input.size_bytes, signal)
    if (verified.sha256 !== input.sha256) throw new DocWenIssue('file_access_denied')
  }
}
