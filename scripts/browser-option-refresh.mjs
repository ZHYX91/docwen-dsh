import assert from 'node:assert/strict'
import { copyFile, mkdir, readFile, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { unzipSync, strFromU8 } from 'fflate'

// The template cases use real Core discovery and files in the disposable profile.
// The final schema projections are browser-component checks only: they never
// submit fabricated capabilities/options to Core or claim backend compatibility.
export async function checkOptionRefresh(host, page, { openPanel, capture, runFromButton }) {
  await openPanel(page)
  const workbench = page.getByLabel('Local files').locator('xpath=ancestor::fieldset[1]')
  while (await workbench.getByRole('button', { name: 'Remove', exact: true }).count()) {
    await workbench.getByRole('button', { name: 'Remove', exact: true }).first().click()
  }
  const source = 'option-refresh.md'
  const sourceText = '# Option refresh witness\n\nKeep the selected template and exact body.\n'
  await writeFile(path.join(host.workspace, source), sourceText)
  const userTemplates = path.join(host.coreDataDir, 'templates')
  await mkdir(userTemplates, { recursive: true })
  const custom = path.join(userTemplates, 'Removable browser template.docx')
  const original = await readFile(host.docxPath)
  await copyFile(host.docxPath, custom)
  const report = { checks: [], syntheticSchemaChecks: [], coreWrites: [] }
  const paint = () => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
  async function refresh() {
    const pending = page.waitForResponse(r => new URL(r.url()).searchParams.get('action') === 'catalog')
    await page.getByRole('button', { name: 'Refresh', exact: true }).click()
    const response = await pending
    assert.ok(response.ok())
    const catalog = await response.json()
    await paint()
    return catalog
  }
  const catalog = await refresh()
  const selected = catalog.templates.find(t => t.name === 'Removable browser template')
  assert.ok(selected, 'The real Core must discover the temporary custom template')
  await workbench.getByLabel('Workspace file', { exact: true }).fill(source)
  await workbench.getByRole('button', { name: 'Add', exact: true }).click()
  const capId = 'convert.markdown_source.to_docx'
  await workbench.getByRole('combobox', { name: /^Operation/ }).selectOption(capId)
  const more = workbench.locator('summary').filter({ hasText: /^More options$/ }).first()
  if (!(await more.evaluate(button => button.parentElement.open))) await more.click()
  const template = workbench.getByLabel('Template', { exact: true })
  await template.selectOption(selected.id)
  const run = workbench.getByRole('button', { name: 'Run', exact: true })
  const requests = []
  const record = request => {
    if (new URL(request.url()).searchParams.get('action') === 'run' && request.method() === 'POST') requests.push(request.postDataJSON())
  }
  page.on('request', record)
  async function assertUnavailable(field, raw, expected = true) {
    assert.equal(await field.inputValue(), String(raw), 'A missing selection must keep its exact value, not display the default')
    const state = await field.evaluate(select => ({ valid: select.validity.valid, customError: select.validity.customError,
      ariaInvalid: select.getAttribute('aria-invalid'), label: select.selectedOptions[0]?.textContent,
      description: select.ownerDocument.getElementById(select.getAttribute('aria-describedby'))?.textContent }))
    assert.equal(state.valid, !expected)
    assert.equal(state.customError, expected)
    assert.equal(state.ariaInvalid, String(expected))
    if (expected) {
      assert.match(state.label, /^Unavailable selection:/)
      assert.match(state.description, /Choose an available option or DocWen default/)
    }
    return state
  }
  try {
    await unlink(custom)
    const removed = await refresh()
    assert.ok(!removed.templates.some(t => t.id === selected.id))
    report.missingTemplate = await assertUnavailable(template, selected.id)
    const before = requests.length
    await run.click()
    await paint()
    assert.equal(requests.length, before, 'Native validation must prevent a request for a visibly unavailable template')
    assert.ok(await template.evaluate(select => select.ownerDocument.activeElement === select))
    await capture(page, 'unavailable-template')
    report.checks.push('A real removed template stays selected and invalid; clicking Run does not dispatch')

    await copyFile(host.docxPath, custom)
    const restored = await refresh()
    assert.ok(restored.templates.some(t => t.id === selected.id))
    await assertUnavailable(template, selected.id, false)
    const restoredId = await runFromButton(page, host.sessionId, run)
    assert.equal(requests.at(-1).options.template_name, selected.id)
    report.coreWrites.push({ resultId: restoredId, template: selected.id })
    report.checks.push('A returning template recovers the same explicit selection and actually exports')

    await unlink(custom)
    await refresh()
    await assertUnavailable(template, selected.id)
    await template.focus()
    await template.press('Home')
    await template.press('Enter')
    await assertUnavailable(template, '', false)
    assert.ok(await template.evaluate(select => select.ownerDocument.activeElement === select), 'Recovery must not replace the focused select')
    const defaultId = await runFromButton(page, host.sessionId, run)
    assert.equal(Object.hasOwn(requests.at(-1).options, 'template_name'), false)
    const saved = await (await host.request(host.uri('result', { resultId: defaultId }))).json()
    const file = await host.request(host.uri('file', { resultId: defaultId, artifactId: saved.primary }))
    assert.ok(file.ok)
    const bytes = new Uint8Array(await file.arrayBuffer())
    const zip = unzipSync(bytes)
    assert.match(strFromU8(zip['word/document.xml']), /Keep the selected template and exact body/)
    assert.equal(await readFile(path.join(host.workspace, source), 'utf8'), sourceText)
    assert.deepEqual(await readFile(host.docxPath), original)
    report.coreWrites.push({ resultId: defaultId, template: 'default', docxBytes: bytes.length, sourceUnchanged: true })
    report.checks.push('One keyboard choice of default clears the stale value, retains focus and exports the exact source')
    await capture(page, 'unavailable-template-recovered')

    // A previous/later schema may omit a selected enum or scheme. Project only
    // catalog responses, then exercise the installed production controls. No Run.
    let omitZero = false
    let omitScheme = false
    const scheme = catalog.numberingSchemes[0]
    assert.ok(scheme)
    const projection = async route => {
      if (new URL(route.request().url()).searchParams.get('action') !== 'catalog') return route.continue()
      const response = await route.fetch()
      const value = await response.json()
      const cap = value.capabilities.find(c => c.capability_id === capId)
      cap.options_schema.properties.zero_choice = { type: 'integer', enum: omitZero ? [1] : [0, 1] }
      if (omitScheme) value.numberingSchemes = value.numberingSchemes.filter(s => s.id !== scheme.id)
      await route.fulfill({ response, json: value })
    }
    await page.route('**/api/docwen-dsh?*', projection)
    try {
      await refresh()
      const zero = workbench.getByLabel('zero choice', { exact: true })
      await zero.selectOption('0')
      await assertUnavailable(zero, 0, false)
      const off = workbench.getByLabel('Remove heading numbering', { exact: true })
      await off.selectOption('false')
      await assertUnavailable(off, false, false)
      const numbering = workbench.getByLabel('Numbering scheme', { exact: true })
      await numbering.selectOption(scheme.id)
      omitZero = true; omitScheme = true
      await refresh()
      await assertUnavailable(zero, 0)
      await assertUnavailable(numbering, scheme.id)
      await assertUnavailable(off, false, false)
      report.syntheticSchemaChecks.push('Unavailable numeric enum0 and numbering scheme keep exact selections; booleanfalse remains valid')
      omitZero = false; omitScheme = false
      await refresh()
      await assertUnavailable(zero, 0, false)
      await assertUnavailable(numbering, scheme.id, false)
      await assertUnavailable(off, false, false)
      report.syntheticSchemaChecks.push('Returning enum and scheme restore validity without rewriting their values')
      assert.equal(requests.length, before + 2, 'Synthetic schema checks must not dispatch a Core operation')
    } finally { await page.unroute('**/api/docwen-dsh?*', projection) }
    return report
  } finally { page.off('request', record) }
}
