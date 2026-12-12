// Optional installed-release UI test. Install Playwright and a Chromium browser in the test environment.
import assert from 'node:assert/strict'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import path from 'node:path'
import { createRequire } from 'node:module'
import { unzipSync, strFromU8 } from 'fflate'
import { assertImportedImages, twoPagePdf, withInstalledHost } from './host-smoke.mjs'
import { checkOptionRefresh } from './browser-option-refresh.mjs'

const { chromium } = createRequire(import.meta.url)('playwright')
const CORE_RESPONSE_TIMEOUT = 305000
const evidenceDirectory = process.env.DOCWEN_DSH_BROWSER_EVIDENCE
const captures = []
const artifacts = []
let optionRefresh

async function capture(page, label) {
  if (!evidenceDirectory) return
  await mkdir(evidenceDirectory, { recursive: true })
  await page.screenshot({ path: path.join(evidenceDirectory, label + '.png'), fullPage: false, animations: 'disabled' })
  captures.push({ label, viewport: page.viewportSize(),
    focus: await page.evaluate(() => document.activeElement?.getAttribute('aria-label') ?? document.activeElement?.tagName) })
}

async function openFixture(page, sessionId) {
  const row = page.locator('[data-row-key="session:' + sessionId + '"]')
  const folded = page.locator('[data-row-key^="workspace:"][aria-expanded="false"]').first()
  await row.or(folded).first().waitFor()
  if (!await row.isVisible() && await folded.isVisible()) await folded.click()
  await row.click()
  await page.getByRole('button', { name: 'Export Word…', exact: true }).waitFor({ state: 'attached' })
}

async function openPanel(page) {
  const toggle = page.locator('[data-session-panel-toggle]:visible')
  if (await toggle.getAttribute('aria-expanded') !== 'true') await toggle.click()
  await page.getByRole('heading', { name: 'DocWen', exact: true }).waitFor()
  await page.locator('[data-docwen-connection="ready"]').waitFor({ state: 'visible' })
  await page.getByLabel('Local files').waitFor({ state: 'visible' })
}

async function showMoreOptions(container) {
  const summary = container.locator('summary').filter({ hasText: /^More options$/ }).first()
  if (!(await summary.evaluate(button => button.parentElement.open))) await summary.click()
}

async function assertPanelFieldsFit(page) {
  const geometry = await page.getByLabel('Local files').evaluate(input => {
    const fieldset = input.closest('fieldset')
    const root = fieldset.parentElement
    const bounds = root.getBoundingClientRect()
    const clipped = [fieldset, ...fieldset.querySelectorAll('input, select, button')].flatMap(control => {
      const rect = control.getBoundingClientRect()
      return rect.width > 0 && (rect.left < bounds.left - 1 || rect.right > bounds.right + 1)
        ? [{ tag: control.tagName, label: control.getAttribute('aria-label') ?? control.textContent.slice(0, 80), width: rect.width }]
        : []
    })
    return { width: root.clientWidth, scrollWidth: root.scrollWidth, clipped }
  })
  assert.ok(geometry.width > 0 && geometry.scrollWidth <= geometry.width + 1 && geometry.clipped.length === 0,
    'File controls must fit their real host panel: ' + JSON.stringify(geometry))
}

function isRun(request, sessionId) {
  const url = new URL(request.url())
  return request.method() === 'POST' && /^\/api\/docwen-dsh(?:\/upload)?$/.test(url.pathname)
    && url.searchParams.get('action') === 'run' && url.searchParams.get('sessionId') === sessionId
}

async function runFromButton(page, sessionId, button) {
  const matches = request => isRun(request, sessionId)
  // The UI should dispatch promptly; Core gets its own five-minute task deadline.
  const [, response] = await Promise.all([
    page.waitForRequest(matches),
    page.waitForResponse(response => matches(response.request()), { timeout: CORE_RESPONSE_TIMEOUT }),
    button.click(),
  ])
  const result = await response.json()
  assert.ok(response.ok(), 'DocWen run returned HTTP ' + response.status() + ': ' + String(result.error ?? '').slice(0, 500))
  assert.match(result.id, /^[a-zA-Z0-9_-]+$/, 'A completed task must return its saved result ID')
  return result.id
}

async function downloadZip(page, link, evidenceName) {
  const [download] = await Promise.all([page.waitForEvent('download'), link.click()])
  assert.equal(await download.failure(), null, 'Browser download failed')
  const bytes = await readFile(await download.path())
  if (evidenceDirectory) {
    await mkdir(evidenceDirectory, { recursive: true })
    await writeFile(path.join(evidenceDirectory, evidenceName), bytes)
    artifacts.push({ name: evidenceName, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') })
  }
  return unzipSync(new Uint8Array(bytes))
}

async function checkBrowser(host) {
  const browser = await chromium.launch({ headless: true,
    ...(process.env.CHROMIUM_EXECUTABLE_PATH && { executablePath: process.env.CHROMIUM_EXECUTABLE_PATH }),
    ...(process.env.CHROMIUM_ARGS_JSON && { args: JSON.parse(process.env.CHROMIUM_ARGS_JSON) }) })
  let step = 'connecting to the installed DSH'
  let page
  try {
    page = await browser.newPage({ locale: 'en-US', viewport: { width: 1600, height: 1000 } })
    page.setDefaultTimeout(30000)
    const notice = page.getByRole('button', { name: 'Continue', exact: true })
    await page.addLocatorHandler(notice, () => notice.click())
    const later = page.getByRole('button', { name: 'Configure later', exact: true })
    await page.addLocatorHandler(later, () => later.click())
    const signIn = page.getByRole('dialog').filter({ has: page.getByText('Get started', { exact: true }) })
    await page.addLocatorHandler(signIn, () => signIn.getByRole('button', { name: 'Close', exact: true }).click())
    const catalogRoute = url => url.pathname === '/api/docwen-dsh' && url.searchParams.get('action') === 'catalog'
    const missingCore = route => route.fulfill({
      status: 404, json: { error: 'synthetic private process detail', code: 'docwen_not_found' },
    })
    await page.route(catalogRoute, missingCore)
    try {
      await page.goto(host.entryUrl)
      await openFixture(page, host.sessionId)
      await capture(page, 'historical-reply')
      step = 'recovering an unavailable DocWen connection'
      const toggle = page.locator('[data-session-panel-toggle]:visible')
      if (await toggle.getAttribute('aria-expanded') !== 'true') await toggle.click()
      const failure = page.locator('[data-docwen-connection="failed"]')
      await failure.waitFor()
      assert.match(await failure.innerText(), /not found on the computer running Harness/)
      assert.doesNotMatch(await failure.innerText(), /synthetic private process detail/)
      await capture(page, 'connection-needs-setup')
    } finally { await page.unroute(catalogRoute, missingCore) }
    await page.getByRole('button', { name: 'Check again', exact: true }).click()
    await openPanel(page)
    await capture(page, 'connection-ready')
    step = 'converting CommonMark and Wiki image embeds with identical session image bytes'
    const fileProcessing = page.getByRole('group', { name: 'File processing', exact: true })
    const attached = fileProcessing.getByRole('combobox', { name: 'Session attachment', exact: true })
    const operation = fileProcessing.getByRole('combobox', { name: 'Operation', exact: true })
    const runFile = fileProcessing.getByRole('button', { name: 'Run', exact: true })
    await attached.selectOption({ label: 'linked-note.md' })
    await attached.selectOption({ label: 'session.png' })
    await attached.selectOption({ label: 'Chapter 1: Draft.png' })
    const coverItem = fileProcessing.getByRole('listitem').filter({ hasText: 'Chapter 1: Draft.png' })
    const [coverPreview] = await Promise.all([
      page.waitForResponse(response => {
        const url = new URL(response.url())
        return url.pathname === '/api/docwen-dsh' && url.searchParams.get('action') === 'source-preview'
          && url.searchParams.get('sessionId') === host.sessionId && url.searchParams.get('attachmentName') === 'Chapter 1: Draft.png'
      }),
      coverItem.getByRole('button', { name: 'Preview', exact: true }).click(),
    ])
    assert.ok(coverPreview.ok(), 'The selected image preview returned HTTP ' + coverPreview.status())
    assert.match(coverPreview.headers()['content-type'] ?? '', /^image\/png\b/u)
    const expectedPicture = await coverItem.getByRole('img', { name: 'Chapter 1: Draft.png', exact: true }).evaluate(async image => {
      await image.decode()
      const canvas = document.createElement('canvas')
      canvas.width = image.naturalWidth
      canvas.height = image.naturalHeight
      const context = canvas.getContext('2d')
      if (!context) throw new Error('The browser could not create a 2D canvas.')
      context.drawImage(image, 0, 0)
      return { width: canvas.width, height: canvas.height,
        pixels: Array.from(context.getImageData(0, 0, canvas.width, canvas.height).data) }
    })
    assert.deepEqual([expectedPicture.width, expectedPicture.height], [6, 6])
    await operation.selectOption('convert.markdown_source.to_docx')
    const attachedId = await runFromButton(page, host.sessionId, runFile)
    const attachedResponse = await host.request(host.uri('file', { resultId: attachedId }))
    assert.ok(attachedResponse.ok)
    const attachedDocx = unzipSync(new Uint8Array(await attachedResponse.arrayBuffer()))
    const attachmentDocument = strFromU8(attachedDocx['word/document.xml'])
    assert.match(attachmentDocument, /Attached note/u)
    assert.equal([...attachmentDocument.matchAll(/<w:drawing(?:\s|>)/gu)].length, 2)
    const media = Object.entries(attachedDocx).filter(([name]) => name.startsWith('word/media/'))
    const imageCheck = await page.evaluate(async ({ expected, media }) => {
      async function decode(bytes) {
        const bitmap = await createImageBitmap(new Blob([Uint8Array.from(bytes)]))
        try {
          const { width, height } = bitmap
          const canvas = document.createElement('canvas')
          canvas.width = width
          canvas.height = height
          const context = canvas.getContext('2d')
          if (!context) throw new Error('The browser could not create a 2D canvas.')
          context.drawImage(bitmap, 0, 0)
          return { width, height, pixels: context.getImageData(0, 0, width, height).data }
        } finally { bitmap.close() }
      }
      const pictures = await Promise.all(media.map(async ([name, bytes]) => {
        try {
          const { width, height, pixels } = await decode(bytes)
          const match = width === expected.width && height === expected.height &&
            pixels.every((component, index) => component === expected.pixels[index])
          return { name, width, height, match }
        } catch (error) { return { name, error: String(error) } }
      }))
      return { source: { width: expected.width, height: expected.height }, pictures }
    }, { expected: expectedPicture, media: media.map(([name, bytes]) => [name, Array.from(bytes)]) })
    assert.ok(imageCheck.pictures.some(image => image.match),
      'No Word media matched the source preview dimensions and pixels. ' + JSON.stringify(imageCheck))
    const removeFile = fileProcessing.getByRole('button', { name: 'Remove', exact: true })
    while (await removeFile.count()) await removeFile.first().click()

    step = 'rejecting one image reused for two different relative paths'
    await attached.selectOption({ label: 'ambiguous-note.md' })
    await attached.selectOption({ label: 'session.png' })
    await operation.selectOption('convert.markdown_source.to_docx')
    const [ambiguous] = await Promise.all([
      page.waitForResponse(response => isRun(response.request(), host.sessionId)),
      runFile.click(),
    ])
    assert.equal(ambiguous.status(), 422)
    assert.equal((await ambiguous.json()).code, 'markdown_image_ambiguous')
    await page.getByText(/Some image paths match the same filename/).waitFor()
    while (await removeFile.count()) await removeFile.first().click()
    step = 'retaining unfinished page numbers when the host remounts the panel'
    await page.getByLabel('Local files').setInputFiles({ name: 'page-draft.pdf', mimeType: 'application/pdf', buffer: twoPagePdf() })
    const partition = host.catalog.capabilities.find(cap => cap.options_schema.properties?.pages && cap.options_schema.required?.includes('pages'))
    assert.ok(partition, 'The installed Core must expose a page-selection operation')
    await page.getByRole('combobox', { name: /^Operation/ }).selectOption(partition.capability_id)
    const pages = page.getByLabel('Page numbers', { exact: true })
    const pageLimit = partition.options_schema.properties.pages.items.maximum
    if (pageLimit !== undefined) {
      await pages.fill(String(pageLimit + 1))
      assert.ok(await pages.evaluate(input => input.validity.customError && !input.form.checkValidity()))
      await pages.fill(String(pageLimit))
      assert.ok(await pages.evaluate(input => input.validity.valid))
    }
    await pages.fill('2, 2')
    assert.equal(await pages.evaluate(input => input.validity.customError), true)
    await pages.scrollIntoViewIfNeeded()
    await capture(page, 'unfinished-page-numbers')
    try {
      await page.setViewportSize({ width: 900, height: 780 })
      await openPanel(page)
      await pages.waitFor({ state: 'visible' })
      assert.equal(await pages.inputValue(), '2, 2', 'An unfinished page selection must survive responsive panel remounts')
      assert.equal(await pages.evaluate(input => input.validity.customError), true,
        'Remounting must preserve invalid page feedback instead of accepting an empty or older value')
      assert.equal(await pages.evaluate(input => input.form.checkValidity()), false)
      await pages.scrollIntoViewIfNeeded()
      await capture(page, 'unfinished-page-numbers-restored')
      await pages.fill('2, 1')
      assert.equal(await pages.evaluate(input => input.validity.valid), true)
    } finally { await page.setViewportSize({ width: 1600, height: 1000 }) }
    await openPanel(page)
    assert.equal(await pages.inputValue(), '2, 1', 'Valid page order must remain as entered after restoring the panel')
    await page.getByRole('button', { name: 'Remove', exact: true }).click()
    console.log('Browser: unfinished page numbers and native validation survive responsive panel remounts; corrections preserve order.')
    step = 'retaining unfinished numeric options and their constraints across panel remounts'
    await page.getByLabel('Local files').setInputFiles({ name: 'numeric-draft.pdf', mimeType: 'application/pdf', buffer: twoPagePdf() })
    await page.getByRole('combobox', { name: /^Operation/ }).selectOption('convert.pdf.to_markdown')
    await showMoreOptions(page.locator('[data-docwen-workbench]'))
    const dpi = page.getByLabel('Render resolution (DPI)', { exact: true })
    await dpi.fill('200')
    await dpi.selectText()
    await dpi.pressSequentially('2e')
    await dpi.scrollIntoViewIfNeeded()
    await capture(page, 'unfinished-number')
    try {
      await page.setViewportSize({ width: 900, height: 780 })
      await openPanel(page)
      await dpi.waitFor({ state: 'visible' })
      assert.equal(await dpi.inputValue(), '2e', 'The literal unfinished exponent must survive a panel remount')
      assert.equal(await dpi.evaluate(input => input.form.checkValidity()), false)
      await dpi.scrollIntoViewIfNeeded()
      await capture(page, 'unfinished-number-restored')
      await dpi.fill('-')
    } finally { await page.setViewportSize({ width: 1600, height: 1000 }) }
    await openPanel(page)
    assert.equal(await dpi.inputValue(), '-', 'An unfinished sign must also remain a draft')
    assert.equal(await dpi.evaluate(input => input.form.checkValidity()), false)
    // Empty is an intentional default. Whitespace and unfinished signs/exponents
    // remain invalid; an invalid edit must not become a valid empty field.
    for (const [text, valid] of [['', true], [' ', false], ['+2', false], ['2e', false], ['-', false],
      ['71', false], ['601', false], ['200.5', false], ['72', true], ['600', true], ['2e2', true]]) {
      await dpi.fill(text)
      assert.equal(await dpi.evaluate(input => input.validity.valid), valid, 'Numeric validation for ' + JSON.stringify(text))
    }
    for (const [text, key, expected] of [['', 'ArrowUp', '72'], ['200', 'ArrowUp', '201'],
      ['200', 'ArrowDown', '199'], ['200.5', 'ArrowUp', '201'], ['200.5', 'ArrowDown', '200'],
      ['70', 'ArrowUp', '72'], ['70', 'ArrowDown', '70'], ['601', 'ArrowUp', '601'], ['601', 'ArrowDown', '600']]) {
      await dpi.fill(text)
      await dpi.press(key)
      assert.equal(await dpi.inputValue(), expected, 'Native-equivalent numeric stepping for ' + text + ' ' + key)
    }
    await dpi.fill('2e2')
    await dpi.press('Control+ArrowUp')
    assert.equal(await dpi.inputValue(), '2e2', 'Modified arrows must remain available to the host')
    await dpi.fill('')
    assert.equal(await dpi.evaluate(input => input.validity.valid), true, 'Deliberately clearing an optional number restores the default')
    await dpi.fill('2e2')
    await page.getByLabel('Recognize text (OCR)', { exact: true }).selectOption('false')
    await runFromButton(page, host.sessionId, page.getByRole('button', { name: 'Run', exact: true }))
    await page.getByRole('button', { name: 'Remove', exact: true }).click()
    console.log('Browser: numeric raw drafts, invalid states, deliberate defaults, bounds and integer stepping remain intact; corrected exponent completed a real Core conversion.')
    step = 'exporting the historical reply with a discovered template'
    const action = page.getByRole('button', { name: 'Export Word…', exact: true })
    await action.click()
    const dialog = page.getByRole('dialog', { name: 'Export reply to Word' })
    await dialog.waitFor()
    await page.keyboard.press('Escape')
    await dialog.waitFor({ state: 'hidden' })
    assert.ok(await action.evaluate(element => document.activeElement === element), 'Escape must return focus to the reply action')
    const replyInfoRoute = url => url.pathname === '/api/docwen-dsh' && url.searchParams.get('action') === 'reply'
    const oversizedReply = async route => {
      const response = await route.fetch()
      const reply = await response.json()
      await route.fulfill({ response, json: { ...reply, previewAvailable: false } })
    }
    await page.route(replyInfoRoute, oversizedReply)
    try {
      await action.click()
      await dialog.getByText('This reply is too large to preview.', { exact: false }).waitFor()
      const combined = dialog.getByRole('checkbox', { name: 'Include in combined export in the DocWen panel' })
      await combined.check()
      assert.ok(await combined.isChecked())
      await combined.uncheck()
      assert.ok(await dialog.getByRole('button', { name: 'Export Word', exact: true }).isEnabled())
      await dialog.getByRole('button', { name: 'Close', exact: true }).click()
      await dialog.waitFor({ state: 'hidden' })
    } finally { await page.unroute(replyInfoRoute, oversizedReply) }
    await action.click()
    await dialog.getByText('Preview reply', { exact: true }).click()
    assert.match(await dialog.locator('pre').innerText(), /historic reply/i)
    await dialog.getByText('2 images referenced in this reply', { exact: true }).waitFor()
    await showMoreOptions(dialog)
    await dialog.getByLabel('Template', { exact: true }).selectOption({ index: 1 })
    await capture(page, 'export-source-and-template')
    const exportButton = dialog.getByRole('button', { name: 'Export Word', exact: true })
    const exportPosts = []
    let exportReads = 0
    let listRefreshes = 0
    const exportRecoveryRoute = url => url.pathname === '/api/docwen-dsh' && url.searchParams.get('sessionId') === host.sessionId
    const dropExportResponse = async route => {
      const request = route.request()
      const query = new URL(request.url()).searchParams
      if (isRun(request, host.sessionId)) {
        exportPosts.push(query.get('taskId'))
        if (exportPosts.length !== 1) return route.fulfill({ status: 422, json: { code: 'invalid_request' } })
        const response = await route.fetch({ timeout: CORE_RESPONSE_TIMEOUT })
        assert.ok(response.ok(), 'Real Core must save the reply before its browser response is dropped')
        assert.equal((await response.json()).id, exportPosts[0])
        return route.abort('failed')
      }
      if (query.get('action') === 'result' && query.get('resultId') === exportPosts[0]) {
        exportReads++
        if (exportReads === 1) return route.fulfill({ status: 503, json: { error: 'Unavailable during the test' } })
      }
      if (query.get('action') === 'list' && exportReads) listRefreshes++
      return route.continue()
    }
    await page.route(exportRecoveryRoute, dropExportResponse)
    let exportId
    try {
      // The status watcher can reconcile the saved ID before a retry button is actionable.
      const [attempt] = await Promise.all([
        page.waitForEvent('requestfailed', {
          predicate: request => isRun(request, host.sessionId), timeout: CORE_RESPONSE_TIMEOUT,
        }),
        exportButton.click(),
      ])
      assert.equal(await attempt.response(), null, 'The saved export response must be dropped')
      exportId = exportPosts[0]
      await dialog.locator('[role=status] a[download][href*="resultId=' + exportId + '"]').waitFor()
      await dialog.getByRole('status').filter({ hasText: /Completed/ }).waitFor()
      assert.ok(listRefreshes > 0, 'The results list must recover the saved reply automatically')
      assert.equal(await dialog.getByRole('button', { name: 'Check and retry this task', exact: true }).count(), 0)
      assert.ok(await exportButton.isEnabled())
      assert.equal(exportPosts.length, 1, 'Automatic recovery must not post a second export')
      assert.equal(exportReads, 1)
    } finally { await page.unroute(exportRecoveryRoute, dropExportResponse) }
    const exported = dialog.locator('[role=status] a[download][href*="resultId=' + exportId + '"]').filter({ hasText: /\.docx$/i })
    const docx = await downloadZip(page, exported, 'historical-reply.docx')
    assert.equal(Object.keys(docx).filter(p => p.startsWith('word/media/')).length, 2)
    assert.match(strFromU8(docx['word/document.xml']), /historic reply/i)
    await capture(page, 'export-completed')
    if (await dialog.isVisible()) await dialog.getByRole('button', { name: 'Close', exact: true }).click()
    console.log('Browser: historical reply and two images exported through a discovered template.')

    step = 'keeping combined exports separate from the single-reply dialog'
    const replyForCombined = page.getByRole('button', { name: 'Export Word…', exact: true })
    await replyForCombined.click()
    const includeInCombined = dialog.getByRole('checkbox', { name: 'Include in combined export in the DocWen panel' })
    await includeInCombined.check()
    await dialog.getByRole('button', { name: 'Close', exact: true }).click()
    await openPanel(page)
    const combinedForm = page.getByRole('group', { name: 'Selected replies', exact: true })
    const combinedResultId = await runFromButton(page, host.sessionId, combinedForm.getByRole('button', { name: 'Export combined Word document', exact: true }))
    await replyForCombined.click()
    await dialog.getByRole('button', { name: 'Export Word', exact: true }).waitFor()
    assert.equal(await dialog.locator('a[download][href*="resultId=' + combinedResultId + '"]').count(), 0,
      'The single-reply dialog must not report a combined export as its own')
    await includeInCombined.uncheck()
    step = 'showing a proofreading warning beside the saved export'
    await showMoreOptions(dialog)
    for (const label of ['Check paired symbols', 'Check symbol usage', 'Check common typos', 'Check sensitive words']) {
      await dialog.getByLabel(label, { exact: true }).selectOption('false')
    }
    const skippedProofread = await runFromButton(page, host.sessionId, dialog.getByRole('button', { name: 'Export Word', exact: true }))
    await dialog.locator('a[download][href*="resultId=' + skippedProofread + '"]').waitFor()
    await dialog.getByText('The file was saved without proofreading.', { exact: false }).waitFor()
    await dialog.getByRole('button', { name: 'Close', exact: true }).click()

    step = 'executing /docwen without a model'
    const editor = page.locator('[contenteditable=true][role=textbox]:visible')
    await editor.fill('/docwen help')
    await editor.press('End')
    await editor.press('Enter')
    await page.getByText(/discover operations, options and templates/).first().waitFor({ state: 'visible' })
    console.log('Browser: /docwen help returned the command help in the conversation.')

    step = 'importing DOCX from the session panel'
    await openPanel(page)
    await page.getByLabel('Local files').setInputFiles(host.docxPath)
    await page.getByRole('combobox', { name: /^Operation/ }).selectOption('convert.docx.to_markdown')
    const workspacePath = page.getByLabel('Workspace file', { exact: true })
    await workspacePath.fill('unfinished/待处理.md')
    await assertPanelFieldsFit(page)
    await capture(page, 'file-workbench')
    try {
      await page.setViewportSize({ width: 900, height: 780 })
      await openPanel(page)
      await page.getByRole('combobox', { name: /^Operation/ }).waitFor({ state: 'visible' })
      assert.equal(await page.getByRole('combobox', { name: /^Operation/ }).inputValue(), 'convert.docx.to_markdown',
        'Narrow docking must retain the selected file operation')
      assert.equal(await workspacePath.inputValue(), 'unfinished/待处理.md', 'A presentation change must retain unfinished path input')
      await assertPanelFieldsFit(page)
      await capture(page, 'narrow-file-workbench')
      await page.getByRole('combobox', { name: /^Operation/ }).scrollIntoViewIfNeeded()
      await capture(page, 'narrow-file-operation')
    } finally { await page.setViewportSize({ width: 1600, height: 1000 }) }
    await openPanel(page)
    assert.equal(await page.getByRole('combobox', { name: /^Operation/ }).inputValue(), 'convert.docx.to_markdown')
    assert.equal(await workspacePath.inputValue(), 'unfinished/待处理.md')
    await assertPanelFieldsFit(page)
    step = 'retaining an unfinished upload while another conversation is open'
    const other = await host.rpc('session/fork', { request: { sessionId: host.sessionId } })
    await openFixture(page, other.sessionId)
    const heap = await page.context().newCDPSession(page)
    await heap.send('HeapProfiler.collectGarbage')
    await heap.detach()
    await openFixture(page, host.sessionId)
    await openPanel(page)
    assert.equal(await page.getByRole('combobox', { name: /^Operation/ }).inputValue(), 'convert.docx.to_markdown',
      'Switching conversations must retain the unsent upload and selected operation after garbage collection')
    assert.equal(await workspacePath.inputValue(), 'unfinished/待处理.md')
    await capture(page, 'draft-restored-after-conversation-switch')
    const importId = await runFromButton(page, host.sessionId, page.getByRole('button', { name: 'Run', exact: true }))
    const resultArchive = page.locator('a[download][href*="resultId=' + importId + '"][href*="action=archive"]')
    const result = page.locator('[data-docwen-panel] li').filter({ has: resultArchive }).first()
    const zipLink = result.getByRole('link', { name: 'Download all files (ZIP)', exact: true })
    const openResult = result.getByRole('button', { name: 'Open result' })
    await zipLink.waitFor()
    assert.equal(await openResult.getAttribute('aria-expanded'), 'false')
    assert.equal(await resultArchive.count(), 1, 'The collapsed result should have one ZIP link')
    assert.ok(await result.evaluate(row => row.scrollWidth <= row.clientWidth + 1),
      'The saved logical path and result controls must fit the session panel')
    assert.equal(await result.locator('a[download][href*="action=file"]').count(), 0,
      'The collapsed result should offer the complete ZIP')
    const archive = await downloadZip(page, zipLink, 'imported-document.zip')
    const mdPath = Object.keys(archive).find(p => /\.md$/i.test(p))
    assert.ok(mdPath, 'Bundle is missing the Markdown')
    assert.match(strFromU8(archive[mdPath]), /^\uFEFF?---[ \t]*\r?\n(?:aliases|别名):/u,
      'The archive should retain the source YAML metadata')
    assertImportedImages(archive, mdPath)
    assert.ok((await result.textContent()).includes(mdPath), 'The collapsed row should show the Markdown filename')
    await openResult.click()
    assert.equal(await resultArchive.count(), 1, 'Opening the result must retain a single ZIP link')
    const markdownOnly = result.getByRole('link', { name: 'Download Markdown only', exact: true })
    const [plainDownload] = await Promise.all([page.waitForEvent('download'), markdownOnly.click()])
    assert.equal(await plainDownload.failure(), null)
    assert.deepEqual(await readFile(await plainDownload.path()), Buffer.from(archive[mdPath]))
    await capture(page, 'imported-document')
    console.log('Browser: DOCX import and ZIP download contain Markdown and both referenced images.')

    step = 'reopening the session and selecting a single section'
    await page.reload()
    await openFixture(page, host.sessionId)
    await openPanel(page)
    await result.getByRole('button', { name: 'Open result' }).click()
    const sections = result.getByRole('combobox', { name: /^Section/ })
    const preview = result.locator('pre')
    await preview.waitFor()
    const metadataKeys = /(?:^|\r?\n)(?:aliases|title|subtitle|别名|标题|副标题):/imu
    assert.doesNotMatch(await preview.textContent(), metadataKeys, 'The first section preview must exclude YAML metadata')
    assert.equal(await sections.getByRole('option', { name: 'Introduction', exact: true }).count(), 0,
      'The metadata must not create an introduction for this document')
    const chosen = sections.locator('option').filter({ hasText: /Follow-up/i }).first()
    await sections.selectOption(await chosen.getAttribute('value'))
    assert.match(await preview.textContent(), /second section/i)
    assert.doesNotMatch(await preview.textContent(), /historic reply/i)
    assert.doesNotMatch(await editor.innerText(), /second section/i)
    await preview.scrollIntoViewIfNeeded()
    await capture(page, 'selected-section')
    try {
      await page.setViewportSize({ width: 900, height: 780 })
      await openPanel(page)
      await result.waitFor({ state: 'visible' })
      await preview.waitFor({ state: 'visible' })
      assert.match(await preview.textContent(), /second section/i, 'Narrow docking must preserve the selected section')
      assert.doesNotMatch(await preview.textContent(), /historic reply/i)
      await assertPanelFieldsFit(page)
      assert.ok(await result.evaluate(row => row.clientWidth > 0 && row.scrollWidth <= row.clientWidth + 1),
        'The reopened result controls must fit the narrower session panel')
      await preview.scrollIntoViewIfNeeded()
      await capture(page, 'narrow-selected-section')
    } finally { await page.setViewportSize({ width: 1600, height: 1000 }) }
    await preview.waitFor({ state: 'visible' })
    assert.match(await preview.textContent(), /second section/i, 'Restoring the docked panel must preserve the selected section')
    assert.doesNotMatch(await preview.textContent(), /historic reply/i)
    await result.getByRole('button', { name: 'Add section to draft' }).click()
    await result.getByText('Added to the conversation draft.').waitFor()
    assert.match(await editor.innerText(), /second section/i)
    assert.doesNotMatch(await editor.innerText(), /historic reply/i)
    await capture(page, 'draft-added')
    step = 'adding the text of an illustrated section to the draft'
    const illustrated = sections.locator('option').filter({ hasText: /Release review/i }).first()
    await sections.selectOption(await illustrated.getAttribute('value'))
    assert.match(await preview.textContent(), /!\[/u)
    await result.getByText(/Only the section text is added to the draft/).waitFor()
    await result.getByRole('button', { name: 'Add section to draft' }).click()
    await result.getByText('Added to the conversation draft.').waitFor()
    assert.match(await editor.innerText(), /historic reply/i)
    assert.doesNotMatch(await editor.innerText(), /!\[/u)
    assert.doesNotMatch(await editor.innerText(), metadataKeys, 'The conversation draft must exclude YAML metadata')
    await capture(page, 'illustrated-section-draft')
    step = 'recovering a converted batch row after a lost response'
    const original = await readFile(host.docxPath)
    await page.getByLabel('Local files').setInputFiles([
      {name: 'lost-reply.docx', mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', buffer: original},
      {name: 'normal-reply.docx', mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', buffer: original},
    ])
    await page.getByRole('combobox', { name: /^Operation/ }).selectOption('convert.docx.to_markdown')
    const posts = []
    let reads = 0
    let normalRequest
    const routePattern = url => /^\/api\/docwen-dsh(?:\/upload)?$/.test(url.pathname)
      && url.searchParams.get('sessionId') === host.sessionId
    const intercept = async route => {
      const url = new URL(route.request().url())
      const action = url.searchParams.get('action')
      if (action === 'run' && route.request().method() === 'POST') {
        const taskId = url.searchParams.get('taskId')
        posts.push(taskId)
        if (posts.length === 1) {
          const response = await route.fetch({ timeout: 120000 })
          assert.ok(response.ok(), 'Real Core must complete before the response is dropped')
          assert.equal((await response.json()).id, taskId)
          const { results: durable } = await (await host.request(host.uri('list'))).json()
          assert.ok(durable.some(item => item.id === taskId))
          return route.abort('failed')
        }
        if (posts.length === 2) normalRequest = route.request()
      }
      if (action === 'result' && url.searchParams.get('resultId') === posts[0]) {
        reads++
        // The first read is unavailable too; the manual retry must recover the exact result.
        if (reads === 1) return route.fulfill({ status: 503, json: { error: 'Unavailable during the test' } })
      }
      // Keep the first row absent from background snapshots until the manual lookup.
      // Otherwise the revision watcher legitimately finishes it while we check the UI.
      if (action === 'list' && posts.length && reads < 2) {
        const response = await route.fetch()
        assert.ok(response.ok())
        const snapshot = await response.json()
        snapshot.results = snapshot.results.filter(row => row.id !== posts[0])
        return route.fulfill({ response, json: snapshot })
      }
      return route.continue()
    }
    const lost = page.getByRole('listitem').filter({ hasText: /lost-reply\.docx · / })
    const normal = page.getByRole('listitem').filter({ hasText: /normal-reply\.docx · / })
    await page.route(routePattern, intercept)
    try {
      const matches = request => isRun(request, host.sessionId)
      const [first] = await Promise.all([
        page.waitForRequest(matches),
        page.getByRole('button', { name: 'Run batch', exact: true }).click(),
      ])
      // The host may still be converting. Start each UI assertion after its network outcome.
      assert.equal(await first.response(), null, 'The first run response must be dropped')
      await lost.getByText(/Result not confirmed/).waitFor()
      const second = normalRequest ?? await page.waitForRequest(matches)
      const response = second.existingResponse() ?? await page.waitForResponse(
        response => response.request() === second, { timeout: CORE_RESPONSE_TIMEOUT })
      assert.ok(response.ok(), 'The other batch row must receive its result')
      await normal.getByText(/Completed/).waitFor()
      assert.equal(await page.getByRole('button', { name: 'Run batch', exact: true }).isDisabled(), true)
      const replyAction = page.getByRole('button', { name: 'Export Word…', exact: true })
      const replyDialog = page.getByRole('dialog', { name: 'Export reply to Word' })
      await replyAction.click()
      await replyDialog.getByRole('checkbox', { name: 'Include in combined export in the DocWen panel' }).check()
      await replyDialog.getByRole('button', { name: 'Check and retry this task', exact: true }).waitFor()
      assert.ok(await replyDialog.getByRole('button', { name: 'Export Word', exact: true }).isDisabled(),
        'Ordinary export cannot replace the unconfirmed attempt')
      await replyDialog.getByRole('button', { name: 'Close', exact: true }).click()
      const combined = page.getByRole('group', { name: 'Selected replies', exact: true })
      assert.equal(await combined.getByRole('button', { name: 'Export combined Word document', exact: true }).isDisabled(), true)
      await combined.getByRole('button', { name: 'Remove', exact: true }).click()
      await capture(page, 'batch-partial-failure')
      await page.getByRole('button', { name: 'Check and retry unfinished items', exact: true }).click()
      await lost.getByText(/Completed/).waitFor()
      assert.equal(posts.length, 2, 'No second POST for the recovered row or the already completed row')
      assert.equal(reads, 2)
      const { results: durable } = await (await host.request(host.uri('list'))).json()
      assert.equal(durable.filter(item => posts.includes(item.id)).length, 2)
      const exact = await host.request(host.uri('result', {resultId: posts[0]}))
      assert.equal((await exact.json()).id, posts[0])
      await capture(page, 'batch-recovered')
    } finally { await page.unroute(routePattern, intercept) }
    console.log('Browser: mixed batch recovered the exact saved result after reply loss without submitting another job.')
    const history = await host.rpc('session/events', { request: { address: { kind: 'session', sessionId: host.sessionId }, maxMessages: 40 } })
    assert.equal(history.hasMore, false)
    const events = history.records.map(record => record.event)
    const invocation = events.find(event => event.type === 'command/run' && event.data.name === 'docwen')
    assert.ok(invocation, 'No native /docwen command was recorded')
    assert.ok(events.some(event => event.type === 'command/done' && event.data.commandId === invocation.data.commandId && event.data.kind === 'success'))
    assert.equal(events.filter(event => event.type === 'turn/start').length, 1, 'The fixture must remain the only model turn')
    console.log('Browser: saved result reopened; only the selected section was added to the draft; no further turn started.')
    step = 'discovering a saved result created outside the open panel'
    const response = await host.request(host.uri('run'), {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-docwen-dsh': '1' },
      body: JSON.stringify({ action: 'export', messageIds: [host.messageId], options: {} }),
      signal: AbortSignal.timeout(CORE_RESPONSE_TIMEOUT),
    })
    assert.ok(response.ok, 'External export failed with HTTP ' + response.status)
    const external = await response.json()
    await page.locator('[data-docwen-panel] a[download][href*="resultId=' + external.id + '"]').first().waitFor()
    step = 'clearing a finished external task from the reply export window with the panel closed'
    const statusRoute = url => url.pathname === '/api/docwen-dsh'
      && url.searchParams.get('sessionId') === host.sessionId && url.searchParams.get('action') === 'status'
    let externalActive = { id: external.id, progress: 50 }
    const projectStatus = async route => {
      const response = await route.fetch()
      const value = await response.json()
      await route.fulfill({ response, json: { ...value, active: externalActive } })
    }
    await page.route(statusRoute, projectStatus)
    try {
      const panel = page.locator('[data-docwen-panel]')
      await panel.getByRole('button', { name: 'Cancel', exact: true }).waitFor()
      await page.locator('[data-session-panel-toggle]:visible').click()
      await panel.waitFor({ state: 'detached' })
      externalActive = null
      await action.click()
      await dialog.getByRole('button', { name: 'Export Word', exact: true }).and(dialog.locator('button:enabled')).waitFor()
      await dialog.getByRole('button', { name: 'Close', exact: true }).click()
    } finally { await page.unroute(statusRoute, projectStatus) }
    console.log('Browser: the reply export window recovered from a stale external task with the panel closed.')
    step = 'preserving unavailable options after catalog refresh'
    optionRefresh = await checkOptionRefresh(host, page, { openPanel, capture, runFromButton })
    console.log('Browser: removed/restored templates, explicit default recovery and stale schema selections passed.')
    step = 'opening a Host session with no assistant replies'
    const { sessionId: blankSessionId } = await host.rpc('session/create', { request: { cwd: host.workspace } })
    assert.notEqual(blankSessionId, host.sessionId)
    const seed = await host.request('/api/docwen-smoke-seed?' + new URLSearchParams({ draftSessionId: blankSessionId }), { method: 'POST' })
    assert.ok(seed.ok, 'The Host must commit the user-only fixture before opening the panel')
    assert.equal((await seed.json()).sessionId, blankSessionId)
    const blankHistory = await host.rpc('session/events', {
      request: { address: { kind: 'session', sessionId: blankSessionId }, maxMessages: 40 },
    })
    assert.equal(blankHistory.hasMore, false)
    assert.equal(blankHistory.records.filter(({ event }) => event.type === 'user/message').length, 1)
    assert.ok(blankHistory.records.some(({ event }) => event.type === 'turn/end' && event.data.reason.kind === 'completed'))
    assert.ok(blankHistory.records.every(({ event }) => event.type !== 'assistant/message'))

    // Materialized sessions with no committed messages still render a Hero without
    // a chat view or panel. Load the committed user-only session from the real sidebar.
    await page.reload()
    const draftRow = page.locator('[data-row-key="session:' + blankSessionId + '"]')
    const foldedGroup = page.locator('[data-row-key^="workspace:"][aria-expanded="false"]').first()
    await draftRow.or(foldedGroup).first().waitFor()
    if (!await draftRow.isVisible() && await foldedGroup.isVisible()) await foldedGroup.click()
    await draftRow.click()
    await page.getByText('Test session with no assistant replies.', { exact: true }).waitFor()
    assert.equal(await action.count(), 0, 'The loaded session must not retain a reply action')

    step = 'retaining a local upload and unfinished options before the first reply'
    await openPanel(page)
    const blankPanel = page.locator('[data-docwen-panel]')
    await Promise.all([
      page.waitForRequest(request => {
        const query = new URL(request.url()).searchParams
        return query.get('sessionId') === blankSessionId && query.get('action') === 'attachments'
      }),
      blankPanel.getByRole('button', { name: 'Refresh attachments', exact: true }).click(),
    ])
    const draftFilename = 'unfinished-before-reply.md'
    const draftText = 'Unsent browser-local file in a conversation with no replies.'
    await blankPanel.getByLabel('Local files').setInputFiles({
      name: draftFilename, mimeType: 'text/markdown', buffer: Buffer.from(draftText),
    })
    const blankOperation = blankPanel.getByRole('combobox', { name: 'Operation', exact: true })
    await blankOperation.selectOption('convert.markdown_source.to_docx')
    await blankPanel.getByLabel('Workspace file', { exact: true }).fill('unfinished/path.md')
    await showMoreOptions(blankPanel)
    const removeNumbering = blankPanel.getByLabel('Remove heading numbering', { exact: true })
    await removeNumbering.selectOption('false')
    await page.locator('[data-session-panel-toggle]:visible').click()
    await blankPanel.waitFor({ state: 'detached' })
    const blankHeap = await page.context().newCDPSession(page)
    try { await blankHeap.send('HeapProfiler.collectGarbage') } finally { await blankHeap.detach() }
    await openPanel(page)
    assert.equal(await blankOperation.inputValue(), 'convert.markdown_source.to_docx')
    assert.equal(await blankPanel.getByLabel('Workspace file', { exact: true }).inputValue(), 'unfinished/path.md')
    await showMoreOptions(blankPanel)
    assert.equal(await removeNumbering.inputValue(), 'false')
    const retainedFile = blankPanel.getByRole('listitem').filter({ hasText: draftFilename })
    await retainedFile.getByRole('button', { name: 'Preview', exact: true }).click()
    await retainedFile.locator('pre').filter({ hasText: draftText }).waitFor()
    assert.equal(await retainedFile.locator('pre').innerText(), draftText)
    console.log('Browser: the session without assistant replies kept its exact local file and draft options through unmounting and GC.')
  } catch (error) {
    if (page) await capture(page, 'failure').catch(() => {})
    const alerts = page ? await page.locator('[role=alert]:visible').allTextContents().catch(() => []) : []
    if (alerts.length) console.error('Visible DSH errors:', alerts.join(' / ').slice(0, 500))
    if (page && step === 'connecting to the installed DSH') {
      const count = await page.locator('[data-row-key]').count().catch(() => 0)
      const main = await page.locator('body').innerText({ timeout: 2000 }).catch(() => '')
      const visible = main.replace(/((?:token|key|ticket|code)=)[^\s&#]+/gi, '$1[redacted]')
      console.error('DSH startup view:', { rows: count, visible: visible.slice(0, 500) })
    }
    throw new Error('Browser acceptance failed while ' + step + ': ' + String(error?.message ?? error)
      .replace(/((?:token|key|ticket|code)=)[^\s&#]+/gi, '$1[redacted]'))
  } finally {
    try {
      if (evidenceDirectory) {
        await mkdir(evidenceDirectory, { recursive: true })
        await writeFile(path.join(evidenceDirectory, 'evidence.json'), JSON.stringify({ captures, artifacts, optionRefresh,
          scope: 'Synthetic historical session; installed DSH and immutable Core; English Chromium at 1600x1000 and selected result at 900x780. No extra model turn.' }, null, 2) + '\n')
      }
    } finally { await browser.close() }
  }
}

await withInstalledHost({}, checkBrowser)
