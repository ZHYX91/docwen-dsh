import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { access, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { setTimeout as delay } from 'node:timers/promises'
import { unzipSync, strFromU8 } from 'fflate'
import { fromMarkdown } from 'mdast-util-from-markdown'

const exec = promisify(execFile)
const project = fileURLToPath(new URL('..', import.meta.url))
const bluePng =
  'iVBORw0KGgoAAAANSUhEUgAAAAYAAAAGCAIAAABvrngfAAAAFElEQVR4nGNkYPjPgAqYGDAANYUAca8BC7fe9+IAAAAASUVORK5CYII='
const greenPng =
  'iVBORw0KGgoAAAANSUhEUgAAAAYAAAAGCAIAAABvrngfAAAAE0lEQVR4nGNk+M+ABpjQBagrBAByrgELM2WLhgAAAABJRU5ErkJggg=='
const docxMedia = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'

export function twoPagePdf(offset = 0) {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>',
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${300 + offset} ${400 + offset}] /Resources << >> >>`,
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${500 + offset} ${600 + offset}] /Resources << >> >>`,
  ]
  let text = '%PDF-1.4\n'
  const offsets = objects.map((object, index) => {
    const offset = Buffer.byteLength(text)
    text += `${index + 1} 0 obj\n${object}\nendobj\n`
    return offset
  })
  const xref = Buffer.byteLength(text)
  text += 'xref\n0 5\n0000000000 65535 f \n'
  for (const offset of offsets) text += String(offset).padStart(10, '0') + ' 00000 n \n'
  return Buffer.from(text + `trailer\n<< /Size 5 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`)
}

async function npmCli() {
  const candidates = [process.env.npm_execpath]
  for (const directory of (process.env.PATH ?? '').split(path.delimiter)) {
    if (process.platform === 'win32') candidates.push(path.join(directory, 'node_modules/npm/bin/npm-cli.js'))
    else candidates.push(path.join(directory, 'npm'))
  }
  for (const candidate of candidates.filter(Boolean)) {
    try {
      return await realpath(candidate)
    } catch {
      /* Continue searching PATH. */
    }
  }
  throw Error('An npm installation is required.')
}

async function pack(source, destination, npm) {
  const { stdout } = await exec(
    process.execPath,
    [npm, 'pack', '--ignore-scripts', '--json', '--pack-destination', destination],
    { cwd: source },
  )
  return path.join(destination, JSON.parse(stdout)[0].filename)
}

async function boot(bin, cwd, env) {
  const child = spawn(
    process.execPath,
    [bin, '--profile', 'web', '--no-open', '--host', '127.0.0.1', '--port', '0'],
    {
      cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    },
  )
  const closed = once(child, 'close')
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(Error('DSH did not become ready.')), 90000)
  const stop = async () => {
    if (child.exitCode !== null || child.signalCode !== null) return
    child.kill()
    const force = setTimeout(() => child.kill('SIGKILL'), 3000)
    try {
      await closed
    } finally {
      clearTimeout(force)
    }
  }
  try {
    const entryUrl = await new Promise((resolve, reject) => {
      let output = ''
      controller.signal.addEventListener('abort', () => reject(controller.signal.reason), { once: true })
      child.once('error', reject)
      child.once('exit', (code) => reject(Error('DSH exited before startup (' + code + ').')))
      for (const stream of [child.stdout, child.stderr])
        stream.on('data', (chunk) => {
          output = (output + chunk.toString()).slice(-16384)
          const url = output.match(/http:\/\/127\.0\.0\.1:\d+\/\?[^\s\x1b]+/u)
          if (url) resolve(url[0])
        })
    })
    const login = await fetch(entryUrl, { redirect: 'manual' })
    assert.equal(login.status, 303, 'DSH local browser sign-in')
    const cookie = login.headers
      .getSetCookie()
      .map((value) => value.split(';')[0])
      .join('; ')
    assert.ok(cookie)
    const origin = new URL(entryUrl).origin
    function request(route, init = {}) {
      const headers = new Headers(init.headers)
      headers.set('cookie', cookie)
      headers.set('origin', origin)
      headers.set('x-docwen-dsh', '1')
      return fetch(new URL(route, origin), {
        ...init,
        headers,
        signal: init.signal ?? AbortSignal.timeout(120000),
        redirect: 'manual',
      })
    }
    return { entryUrl, request, stop }
  } catch (error) {
    await stop()
    throw error
  } finally {
    clearTimeout(timeout)
  }
}

async function checked(response) {
  if (!response.ok)
    throw Error(
      'HTTP ' +
        response.status +
        ' on ' +
        new URL(response.url).pathname +
        ': ' +
        (await response.text()).slice(0, 700),
    )
  return response
}

export async function withInstalledHost(options, callback) {
  const packageDir = options.packageDir ?? project
  const root = await mkdtemp(path.join(os.tmpdir(), 'docwen-host-'))
  const workspace = path.join(root, 'workspace')
  const sessionId = 'session-' + randomUUID()
  let host
  try {
    const binary = options.dshBin ?? process.env.DSH_BIN
    const docwen = options.docwen ?? process.env.DOCWEN_DSH_EXECUTABLE
    assert.ok(
      binary && docwen,
      'Set DSH_BIN to the installed DSH JS executable and DOCWEN_DSH_EXECUTABLE to DocWen.',
    )
    const bin = binary.endsWith('.cmd')
      ? path.resolve(path.dirname(binary), '../@deepseek-ai/dsh/lib/bin.js')
      : await realpath(binary)
    await access(docwen)
    await mkdir(workspace)
    for (const name of ['figure.png', 'figure#notes.png', 'a chart.png']) {
      await writeFile(path.join(workspace, name), Buffer.from(bluePng, 'base64'))
    }
    const npm = await npmCli()
    const tarball = options.tarball ?? process.env.DOCWEN_DSH_TEST_PACKAGE ?? (await pack(packageDir, root, npm))
    const fixture = await pack(path.join(packageDir, 'test/fixtures/session-history'), root, npm)
    const env = {
      ...process.env,
      DSH_HOME: path.join(root, 'home'),
      DOCWEN_SMOKE_SESSION: sessionId,
      DOCWEN_DSH_EXECUTABLE: path.resolve(docwen),
      DOCWEN_DATA_DIR: path.join(root, 'docwen-data'),
      DOCWEN_CONFIG_DIR: path.join(root, 'docwen-config'),
      DOCWEN_RUNTIME_ROOT: path.join(root, 'runtime'),
    }
    await exec(process.execPath, [bin, 'plugin', '--profile', 'web', 'add', tarball, fixture], {
      cwd: workspace,
      // Adding or removing another profile's hardlink changes ctime and triggers DSH client HMR.
      env: { ...env, pnpm_config_package_import_method: 'copy' },
      timeout: 180000,
    })
    host = await boot(bin, workspace, env)
    const { request, entryUrl } = host
    async function rpc(method, args) {
      const response = await checked(
        await request('/api/' + method, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ type: 'client-request', rpcId: randomUUID(), method, payload: { args } }),
        }),
      )
      const { result } = await response.json()
      assert.ok(result.ok, method + ' failed: ' + JSON.stringify(result.error))
      return result.value
    }
    const session = await rpc('session/create', { request: { sessionId, cwd: workspace } })
    assert.equal(session.sessionId, sessionId)
    const { messageId } = await (
      await checked(await request('/api/docwen-smoke-seed', { method: 'POST' }))
    ).json()
    const uri = (action, fields = {}, upload = false) =>
      '/api/docwen-dsh' +
      (upload ? '/upload' : '') +
      '?' +
      new URLSearchParams({ action, sessionId, ...fields })
    const getJSON = async (action, fields) => (await checked(await request(uri(action, fields)))).json()
    const post = async (action, fields, body) =>
      (
        await checked(
          await request(uri(action, fields), {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body),
          }),
        )
      ).json()
    const catalog = await getJSON('catalog')
    assert.ok(catalog.capabilities.some((cap) => cap.capability_id === 'convert.markdown_source.to_docx'))
    const preview = await getJSON('preview', { messageId })
    assert.match(preview.markdown, /historic reply/u)
    assert.equal(preview.imageCount, 2)
    const reply = await getJSON('reply', { messageId })
    assert.equal(reply.previewAvailable, true)
    const template =
      catalog.templates.find((it) => it.target === 'docx' && it.is_default === true) ??
      catalog.templates.find((it) => it.target === 'docx')
    assert.ok(template, 'Discover an installed DOCX template.')
    const result = await post(
      'run',
      {},
      { action: 'export', messageIds: [messageId], options: { template_name: template.id } },
    )
    const docx = new Uint8Array(
      await (await checked(await request(uri('file', { resultId: result.id })))).arrayBuffer(),
    )
    const archive = unzipSync(docx)
    assert.match(strFromU8(archive['word/document.xml']), /historic reply/u)
    assert.equal(
      Object.keys(archive).filter((p) => p.startsWith('word/media/')).length,
      2,
      'Distinct attachment and workspace images',
    )
    const docxPath = path.join(workspace, 'historic-reply.docx')
    await writeFile(docxPath, docx)
    await callback({
      entryUrl,
      request,
      rpc,
      root,
      coreDataDir: env.DOCWEN_DATA_DIR,
      workspace,
      sessionId,
      messageId,
      docxPath,
      exported: result,
      catalog,
      uri,
    })
  } finally {
    try {
      if (host) await host.stop()
    } finally {
      await rm(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 150 })
    }
  }
}

// Inspect what a Markdown reader can open after extracting this two-image fixture.
export function assertImportedImages(archive, markdownPath) {
  assert.ok(Object.hasOwn(archive, markdownPath), 'The archive must contain the imported Markdown.')
  const linked = new Set()
  function visit(node) {
    if (node.type === 'image') {
      const target = path.posix.join(path.posix.dirname(markdownPath), decodeURIComponent(node.url))
      assert.ok(Object.hasOwn(archive, target), 'Missing bundled image: ' + target)
      linked.add(target)
    }
    for (const child of node.children ?? []) visit(child)
  }
  visit(fromMarkdown(strFromU8(archive[markdownPath])))
  assert.equal(linked.size, 2, 'The imported Markdown must link to both fixture images.')
  return linked
}

async function cancelPendingUpload(request, uri) {
  const taskId = randomUUID()
  const transport = new AbortController()
  const boundary = 'docwen-' + randomUUID()
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(`--${boundary}\r\n` +
        'Content-Disposition: form-data; name="file0"; filename="file0"\r\n' +
        `Content-Type: ${docxMedia}\r\n\r\nPK`))
    },
  })
  const upload = request(uri('run', { taskId }, true), {
    method: 'POST',
    headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
    body,
    duplex: 'half',
    signal: transport.signal,
  }).then(
    (response) => response.status,
    () => null,
  )
  async function waitActive(predicate) {
    const deadline = AbortSignal.timeout(15000)
    for (;;) {
      deadline.throwIfAborted()
      const { active } = await (await checked(await request(uri('status'), { signal: deadline }))).json()
      if (predicate(active)) return
      await delay(30, undefined, { signal: deadline })
    }
  }
  try {
    await waitActive((active) => active?.id === taskId)
    const cancelled = await (
      await checked(
        await request(uri('cancel'), {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ taskId }),
        }),
      )
    ).json()
    assert.equal(cancelled.ok, true)
    // The server must release the slot before the client closes the incomplete upload.
    await waitActive((active) => active === null)
    const { results } = await (await checked(await request(uri('list')))).json()
    assert.ok(results.every((result) => result.id !== taskId))
  } finally {
    transport.abort()
    assert.ok((await upload) !== 200)
  }
}

async function verifyHost({
  request,
  rpc,
  sessionId,
  messageId,
  workspace,
  docxPath,
  uri,
  exported,
  catalog,
}) {
  const docx = await readFile(docxPath)
  const template =
    catalog.templates.find((it) => it.target === 'docx' && it.is_default === true) ??
    catalog.templates.find((it) => it.target === 'docx')
  const exportReply = () => request(uri('run'), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'export', messageIds: [messageId], options: { template_name: template.id } }),
  })
  const savedFile = async (id) =>
    Buffer.from(await (await checked(await request(uri('file', { resultId: id })))).arrayBuffer())
  const mediaDigests = (bytes) =>
    Object.entries(unzipSync(bytes)).filter(([name]) => name.startsWith('word/media/'))
      .map(([, image]) => createHash('sha256').update(image).digest('hex'))
  const fixtureImage = path.join(workspace, 'figure.png')
  const oldImage = await readFile(fixtureImage)
  const thirdImage = Buffer.from(greenPng, 'base64')
  const digest = (bytes) => createHash('sha256').update(bytes).digest('hex')
  const oldMedia = mediaDigests(docx)
  const attachments = oldMedia.filter((sha) => sha !== digest(oldImage))
  assert.equal(attachments.length, 1, 'identify the original independent session attachment')
  try {
    await writeFile(fixtureImage, thirdImage)
    const fresh = await (await checked(await exportReply())).json()
    assert.notEqual(fresh.id, exported.id)
    assert.deepEqual(mediaDigests(await savedFile(fresh.id)).sort(), [...attachments, digest(thirdImage)].sort())
    assert.deepEqual(await savedFile(exported.id), docx, 'saved bytes do not follow workspace edits')
    const listIds = async () =>
      (await (await checked(await request(uri('list')))).json()).results.map((row) => row.id).sort()
    const ids = await listIds()
    await rm(fixtureImage)
    const failed = await exportReply()
    assert.equal(failed.status, 422, 'missing required image cannot generate a new export')
    const issue = await failed.json()
    assert.equal(issue.code, 'linked_image_unavailable')
    assert.match(issue.error, /conversation or its workspace/u)
    assert.doesNotMatch(issue.error, /figure\.png/u)
    assert.deepEqual(await listIds(), ids, 'failure does not publish any result')
    assert.deepEqual(await savedFile(exported.id), docx, 'old saved bytes remain downloadable without the image')
  } finally {
    await writeFile(fixtureImage, oldImage)
  }
  console.log('Saved Word bytes survive changes and deletion; re-export checks the current workspace image.')

  const combinedSessionId = 'combined-' + randomUUID()
  await rpc('session/create', { request: { sessionId: combinedSessionId, cwd: workspace } })
  const { messageIds } = await (await checked(await request('/api/docwen-smoke-seed?' +
    new URLSearchParams({ combinedSessionId }), { method: 'POST' }))).json()
  const combined = await (await checked(await request(uri('run', { sessionId: combinedSessionId }), {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      action: 'export', messageIds,
      options: { template_name: template.id, markdown_extensions: { input: { typed_endnotes: true, extended_headings: true } } },
    }),
  }))).json()
  const combinedBytes = await (await checked(await request(uri('file', {
    sessionId: combinedSessionId, resultId: combined.id,
  })))).arrayBuffer()
  const combinedWord = unzipSync(new Uint8Array(combinedBytes))
  const combinedDocument = strFromU8(combinedWord['word/document.xml'])
  assert.match(combinedDocument, /First combined reply[\s\S]*Second combined reply/u)
  assert.doesNotMatch(combinedDocument, /Second reply metadata only|missing-second-cover\.png/u)
  const drawingSizes = [...combinedDocument.matchAll(/<wp:extent\b[^>]*\bcx="(\d+)"[^>]*\bcy="(\d+)"/gu)]
    .map(([, width, height]) => [Number(width) / 9525, Number(height) / 9525])
  assert.deepEqual(drawingSizes, [[30, 15], [20, 10], [26, 13]], 'Keep each authored image size')
  assert.match(combinedDocument, /descr="Markdown chart"/u)
  assert.match(combinedDocument, /descr="Wiki chart"/u)
  assert.match(combinedDocument, /descr="Angle chart"/u)
  const combinedLinks = strFromU8(combinedWord['word/_rels/document.xml.rels'])
  assert.match(combinedLinks, /example\.invalid\/docwen-first/u)
  assert.match(combinedLinks, /example\.invalid\/docwen-second/u)
  const combinedNotes = strFromU8(combinedWord['word/footnotes.xml'])
  assert.match(combinedNotes, /First reply note\./u)
  assert.match(combinedNotes, /Second reply note\./u)
  console.log('Combined Word kept each reply’s own links and footnotes, and ended the first code block before the next reply.')

  const combinedImport = new FormData()
  const combinedFilename = 'combined-replies.docx'
  combinedImport.set('file0', new File([combinedBytes], combinedFilename, { type: docxMedia }), 'file0')
  combinedImport.set('intent', JSON.stringify({
    action: 'process', capabilityId: 'convert.docx.to_markdown',
    sources: [{ kind: 'upload', field: 'file0', name: combinedFilename }],
    options: { markdown_extensions: { output: { extended_headings: true } } },
  }))
  const importedCombined = await (await checked(await request(uri('run', { sessionId: combinedSessionId }, true), {
    method: 'POST', body: combinedImport,
  }))).json()
  const combinedResult = { sessionId: combinedSessionId, resultId: importedCombined.id }
  const combinedSections = await (await checked(await request(uri('sections', combinedResult)))).json()
  const firstSection = combinedSections.find(section => section.title?.includes('First combined reply'))
  const secondSection = combinedSections.find(section => section.title?.includes('Second combined reply'))
  assert.ok(firstSection && secondSection)
  assert.match(secondSection.markdown, /^#{7}[ \t]+.*Second combined reply/u)
  const firstDraft = firstSection.draftMarkdown ?? firstSection.markdown
  const secondDraft = secondSection.draftMarkdown ?? secondSection.markdown
  assert.match(firstDraft, /First reply note\./u)
  assert.doesNotMatch(firstDraft, /Second reply note\./u)
  assert.match(secondDraft, /Second reply note\./u)
  assert.doesNotMatch(secondDraft, /First reply note\./u)
  const completeMarkdown = await (await checked(await request(uri('file', combinedResult)))).text()
  assert.match(completeMarkdown, /First reply note\./u)
  assert.match(completeMarkdown, /Second reply note\./u)
  console.log('Draft sections kept their own footnotes, and the saved Markdown retained both definitions.')

  const authored = [
    '# 1. Scope', '', 'Read [the report][target] for this note.[^1]', '',
    '# 2. Findings', '', 'These details have no link.', '',
    '[^1]: Scope note first paragraph.', '', '  Scope note continuation with [the source][target].', '',
    '[target]: https://example.invalid/report',
  ].join('\n')
  const numbering = new FormData()
  numbering.set('file0', new File([authored], 'reference-link.md', { type: 'text/markdown' }), 'file0')
  numbering.set('intent', JSON.stringify({
    action: 'process', capabilityId: 'transform.markdown.heading_numbering',
    sources: [{ kind: 'upload', field: 'file0', name: 'reference-link.md' }],
    options: { remove_numbering: true, add_numbering: false },
  }))
  const numbered = await (await checked(await request(uri('run', { sessionId: combinedSessionId }, true), {
    method: 'POST', body: numbering,
  }))).json()
  const numberedSections = await (await checked(await request(uri('sections', {
    sessionId: combinedSessionId, resultId: numbered.id,
  })))).json()
  const scope = numberedSections.find(section => section.title?.includes('Scope'))
  const findings = numberedSections.find(section => section.title?.includes('Findings'))
  assert.ok(scope && findings)
  assert.match(scope.draftMarkdown ?? scope.markdown, /\[the report\]\[target\][\s\S]*\[target\]: https:\/\/example\.invalid\/report/u)
  assert.match(scope.draftMarkdown ?? scope.markdown, /Scope note continuation with \[the source\]\[target\]/u)
  assert.doesNotMatch(findings.draftMarkdown ?? findings.markdown, /example\.invalid\/report|Scope note continuation/u)
  console.log('A selected section kept its reference-style link after changing Markdown heading numbering.')
  const missingImageForm = new FormData()
  missingImageForm.set('file0', new File(['![A figure](selected-image.png)'], 'with-image.md', { type: 'text/markdown' }), 'file0')
  missingImageForm.set('intent', JSON.stringify({
    action: 'process', capabilityId: 'convert.markdown_source.to_docx', sources: [{ kind: 'upload', field: 'file0', name: 'with-image.md' }],
  }))
  const missingImage = await request(uri('run', {}, true), { method: 'POST', body: missingImageForm })
  assert.equal(missingImage.status, 422)
  const missingImageIssue = await missingImage.json()
  assert.equal(missingImageIssue.code, 'markdown_image_missing')
  assert.doesNotMatch(missingImageIssue.error, /selected-image\.png/u)

  const importForm = new FormData()
  importForm.set('file0', new File([docx], 'historic-reply.docx', { type: docxMedia }), 'file0')
  importForm.set('intent', JSON.stringify({
    action: 'process', capabilityId: 'convert.docx.to_markdown', sources: [{ kind: 'upload', field: 'file0', name: 'historic-reply.docx' }],
    options: { preserve_resources: true, image_mode: 'file', image_link_style: 'markdown_embed', recognize_text: false },
  }))
  const imported = await (
    await checked(
      await request(uri('run', {}, true), {
        method: 'POST',
        body: importForm,
      }),
    )
  ).json()
  const url = (action, fields = {}) => uri(action, { resultId: imported.id, ...fields })
  const sections = await (await checked(await request(url('sections')))).json()
  assert.ok(sections.some((section) => section.markdown.includes('second section')))
  const group = unzipSync(new Uint8Array(await (await checked(await request(url('archive')))).arrayBuffer()))
  for (const file of imported.files) assert.ok(Object.hasOwn(group, file.path))
  const linked = assertImportedImages(group, imported.files.find((it) => it.id === imported.primary).path)
  assert.deepEqual(linked, new Set(imported.files.filter(file => file.media.startsWith('image/')).map(file => file.path)))
  const { results: reopened } = await (await checked(await request(uri('list')))).json()
  assert.ok(reopened.some((item) => item.id === imported.id))
  assert.ok(reopened.some((item) => item.id === exported.id))
  const proofread = catalog.capabilities.find((cap) => cap.capability_id === 'validate.docx')
  const canProofread = proofread && ['available', 'limited'].includes(proofread.availability)
  if (process.env.DOCWEN_DSH_EXPECT_PROOFREAD !== undefined) {
    assert.equal(canProofread ? 'available' : 'unavailable', process.env.DOCWEN_DSH_EXPECT_PROOFREAD,
      'The installed host must advertise the proofreading capability expected from the pinned Core release.')
  }
  if (canProofread) {
    const source = { kind: 'workspace', path: path.basename(docxPath) }
    const intent = {
      action: 'process',
      capabilityId: 'validate.docx',
      sources: [source],
      options: { enable_symbol_pairing: true },
    }
    const proof = await (
      await checked(
        await request(uri('run'), {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(intent),
        }),
      )
    ).json()
    assert.equal(proof.files.length, 1)
    assert.equal(proof.files[0].media, docxMedia)
    const copy = unzipSync(
      new Uint8Array(await (await checked(await request(uri('file', { resultId: proof.id })))).arrayBuffer()),
    )
    const original = unzipSync(docx)
    assert.ok(!original['word/comments.xml'], 'The input fixture must start without review comments.')
    const document = strFromU8(copy['word/document.xml'])
    assert.match(document, /historic reply/u)
    assert.match(document, /Pairing witness/u)
    assert.ok(copy['word/comments.xml'], 'The reviewed copy must contain a Word comment for the unmatched parenthesis.')
    assert.ok(strFromU8(copy['word/comments.xml']).includes('（'), 'The comment must describe the fixture issue.')
    assert.match(document, /<(?:[\w.-]+:)?commentReference(?=[\s/>])/u, 'A comment must be anchored in the delivered document.')
    assert.deepEqual(await readFile(docxPath), docx)
    console.log('validate.docx returned a Word comment for the unmatched parenthesis and preserved the original.')
    const noRules = await request(uri('run'), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...intent, options: {
        enable_symbol_pairing: false, enable_symbol_correction: false,
        enable_typos_rule: false, enable_sensitive_word: false,
      } }),
    })
    assert.equal(noRules.status, 422)
    assert.equal((await noRules.json()).code, 'proofread_no_rules_enabled')
  } else {
    console.log('This Core does not advertise runnable validate.docx.')
  }
  const command = await rpc('commands/execute', {
    agentId: sessionId,
    line: '/docwen results',
    submittedAttachments: [],
  })
  assert.equal(command.result.kind, 'success', command.result.text)
  assert.ok(JSON.parse(command.result.text).results.some((item) => item.id === imported.id))
  // The workbench and engine already accept 64 inputs. Exercise the same boundary
  // through the registered command, including real Core output and byte order.
  const orderedSources = []
  const pageBoxes = []
  const originalPdfs = []
  for (let index = 63; index >= 0; index--) {
    const name = `ordered-${String(index).padStart(2, '0')}.pdf`
    const bytes = twoPagePdf(index)
    await writeFile(path.join(workspace, name), bytes)
    originalPdfs.push({ name, bytes })
    orderedSources.push({ kind: 'workspace', path: name })
    pageBoxes.push([0, 0, 300 + index, 400 + index], [0, 0, 500 + index, 600 + index])
  }
  const mergeCommand = await rpc('commands/execute', {
    agentId: sessionId,
    line: '/docwen run ' + JSON.stringify({ action: 'process', capabilityId: 'merge.pdf.documents',
      sources: orderedSources, options: {} }),
    submittedAttachments: [],
  })
  assert.equal(mergeCommand.result.kind, 'success', mergeCommand.result.text)
  const mergedResults = await (await checked(await request(uri('list')))).json()
  const mergedResult = mergedResults.results.find(item => mergeCommand.result.text.includes(item.id))
  assert.ok(mergedResult, 'The registered command must save its actual 64-input result.')
  const mergedPdf = Buffer.from(await (await checked(await request(uri('file', { resultId: mergedResult.id })))).arrayBuffer())
  assert.equal(mergedPdf.subarray(0, 5).toString(), '%PDF-')
  const actualBoxes = [...mergedPdf.toString('latin1').matchAll(/\/MediaBox\s*\[([^\]]+)\]/gu)]
    .map(match => match[1].trim().split(/\s+/u).map(Number))
  assert.deepEqual(actualBoxes, pageBoxes, 'All 128 pages retain the explicit input order.')
  for (const { name, bytes } of originalPdfs) assert.deepEqual(await readFile(path.join(workspace, name)), bytes)
  const tooMany = await rpc('commands/execute', {
    agentId: sessionId,
    line: '/docwen run ' + JSON.stringify({ action: 'process', capabilityId: 'merge.pdf.documents',
      sources: [...orderedSources, orderedSources[0]], options: {} }),
    submittedAttachments: [],
  })
  assert.equal(tooMany.result.kind, 'error')
  assert.match(tooMany.result.text, /between 1 and 64 items/u)
  assert.deepEqual((await (await checked(await request(uri('list')))).json()).results.map(item => item.id),
    mergedResults.results.map(item => item.id), 'Rejected overflow must not create a result.')
  console.log('The registered command merged 64 real PDFs into 128 ordered pages and rejected a 65th input without changing sources.')
  const fork = await rpc('session/fork', { request: { sessionId } })
  assert.notEqual(fork.sessionId, sessionId)
  const forkPreview = await (
    await checked(await request(uri('preview', { sessionId: fork.sessionId, messageId })))
  ).json()
  assert.match(forkPreview.markdown, /historic reply/u)
  assert.equal(forkPreview.imageCount, 2)
  await cancelPendingUpload(request, uri)
  const other = await rpc('session/create', { request: { cwd: workspace } })
  assert.notEqual(other.sessionId, sessionId)
  assert.equal(
    (await request(uri('file', { sessionId: other.sessionId, resultId: imported.id }))).status,
    404,
  )
  const tool = await (await checked(await request('/api/docwen-smoke-tool', { method: 'POST' }))).json()
  assert.deepEqual(tool, { successful: true, deliveries: [{ turn: 2, count: 1 }] })
  console.log('The installed DSH tool executor presented one native deliverable in an open turn.')
  const inputPdf = twoPagePdf()
  const inputPdfPath = path.join(workspace, 'two-pages.pdf')
  await writeFile(inputPdfPath, inputPdf)
  const rejectedSplit = await request(uri('run'), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      action: 'process', capabilityId: 'split.pdf.partition',
      sources: [{ kind: 'workspace', path: 'two-pages.pdf' }], options: { pages: [1, 2] },
    }),
  })
  assert.equal(rejectedSplit.status, 422)
  assert.equal((await rejectedSplit.json()).code, 'pdf_split_invalid_pages')
  const split = await (await checked(await request('/api/docwen-smoke-tool?case=split', { method: 'POST' }))).json()
  assert.equal(split.successful, true)
  assert.equal(split.deliveries.length, 1)
  const [delivery] = split.deliveries
  assert.equal(delivery.turn, 3)
  assert.equal(delivery.count, 2)
  await writeFile(path.join(workspace, 'two-tables.md'), [
    '# Tables', '', '| Key | Value |', '| --- | --- |', '| first | one |', '', 'Separate tables', '',
    '| Key | Value |', '| --- | --- |', '| second | two |', '',
  ].join('\n'))
  const tables = await (await checked(await request('/api/docwen-smoke-tool?case=tables', { method: 'POST' }))).json()
  assert.equal(tables.successful, true)
  assert.equal(tables.deliveries.length, 1)
  assert.equal(tables.deliveries[0].count, 2, 'Model delivery includes both independent CSV tables.')
  const { results } = await (await checked(await request(uri('list')))).json()
  const tableResult = results.find(item => item.files.length === 2 && item.files.every(file => file.media === 'text/csv'))
  assert.ok(tableResult, 'the two CSV tables remain in Saved Results')
  assert.deepEqual(tables.deliveries[0].files, tableResult.entries.map(entry => {
    const file = tableResult.files.find(item => item.id === entry.artifact_id)
    return { name: path.posix.basename(file.path), sha256: file.sha256 }
  }))
  const splitResult = results.find((item) => item.files.length === 2 && item.files.every((file) => file.media === 'application/pdf'))
  assert.ok(splitResult, 'the complete split remains in Saved Results')
  const splitFiles = splitResult.entries.map((entry) => splitResult.files.find((file) => file.id === entry.artifact_id))
  const expected = []
  for (const file of splitFiles) {
    const download = await checked(await request(uri('file', { resultId: splitResult.id, artifactId: file.id })))
    const bytes = Buffer.from(await download.arrayBuffer())
    assert.equal(bytes.subarray(0, 5).toString(), '%PDF-')
    assert.equal(createHash('sha256').update(bytes).digest('hex'), file.sha256)
    expected.push({ name: path.posix.basename(file.path), sha256: file.sha256 })
  }
  assert.notEqual(expected[0].sha256, expected[1].sha256)
  assert.deepEqual(delivery.files, expected)
  assert.deepEqual(await readFile(inputPdfPath), inputPdf)
  console.log('One native DSH delivery contains both verified Core PDF parts, in producer order.')
  console.log(
    'Real DSH profile, completed reply, two image sources, templated DOCX, Markdown group, sections, slash command, forked history, upload cancellation and session isolation passed.',
  )
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  await withInstalledHost({}, verifyHost)
}
