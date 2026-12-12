import assert from 'node:assert/strict'
import { mkdtemp, mkdir, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { PassThrough } from 'node:stream'
import { fromMarkdown } from 'mdast-util-from-markdown'
import { gfmFootnoteFromMarkdown } from 'mdast-util-gfm-footnote'
import { gfmFootnote } from 'micromark-extension-gfm-footnote'
import { hello, plan, capability, runFixture, collectFixture } from './machine-fixture.js'
import { hash, imageTargets, isolateReplyMarkdown, markdownImages, portablePath, readResultFile, sections } from '../src/documents.js'
import { replyImages } from '../src/history.js'
import { MAX_DOCUMENT, MAX_FILES_PER_TASK, MAX_RESULT } from '../src/limits.js'
import { bindImagePaths } from '../src/inputs.js'
import { IMPORT, MARKDOWN } from '../src/machine.js'

test('selects inline and reference-style images but leaves code and ordinary links alone', () => {
  const markdown = '![Photo](<a b.png>)\n\n![Other][photo]\n\n[photo]: refs/image.png\n\n`![Code](hidden.png)`\n[Link](something.png)'
  assert.deepEqual(imageTargets(markdown), [
    { token: '![Photo](<a b.png>)', url: 'a b.png' },
    { token: '![Other][photo]', url: 'refs/image.png' },
  ])
})

test('quoted multiline reference labels bind through the DSH 2.0 image path without analysis fields', () => {
  const reference = '![图][A\r\n> B]'
  const source = '> ' + reference + '\r\n\r\n> [a\r\n> b]: chart.png'
  assert.deepEqual(imageTargets(source), [{ token: reference, url: 'chart.png' }])
  const token = '![图](images/image-1.png)'
  assert.deepEqual(bindImagePaths(source, new Map([[reference, 'images/image-1.png']])), {
    markdown: '> ' + token + '\r\n\r\n> [a\r\n> b]: chart.png',
    images: [{ authored_token: token, logical_path: 'images/image-1.png' }],
  })
})

test('image spans use the original UTF-16 string including a BOM without YAML', () => {
  for (const [before, after] of [['前文', '正文'], ['🪷', '🗺️'], ['', '']]) {
    const token = '![图](foo.png)'
    const prefix = '\uFEFF' + before
    const markdown = prefix + token + after
    const images = markdownImages(markdown)
    assert.deepEqual(images.map(image => [image.start, image.end, image.token]),
      [[prefix.length, prefix.length + token.length, token]])
    assert.equal(bindImagePaths(markdown, new Map([[token, 'images/image-1.png']]), images).markdown,
      prefix + '![图](images/image-1.png)' + after)
  }
  const markdown = '\uFEFF   🧭![[a.png|图]]🌕\n\n    ![code](b.png)'
  assert.deepEqual(imageTargets(markdown), [{ token: '![[a.png|图]]', url: 'a.png' }])
  assert.equal(bindImagePaths(markdown, new Map([['![[a.png|图]]', 'images/a.png']])).markdown,
    '\uFEFF   🧭![图](images/a.png)🌕\n\n    ![code](b.png)')
})

test('reply isolation preserves BOM, adjacent emoji and complete link and note labels', () => {
  const part = '\uFEFF🍵[link][ref]🗺️![图][ref]🌏[^n]尾\r\n\r\n[ref]: foo.png\r\n[^n]: Note.'
  assert.deepEqual(isolateReplyMarkdown([part, part]), [1, 2].map(i => {
    const prefix = 'docwen-ref-1-' + i + '-'
    return '\uFEFF🍵[link][' + prefix + '1]🗺️![图][' + prefix + '1]🌏[^' + prefix +
      '2]尾\r\n\r\n[' + prefix + '1]: foo.png\r\n[^' + prefix + '2]: Note.'
  }))
})

test('combined replies rename references inside lazy prose and nested notes with their own definitions', () => {
  const first = 'Body[^1].\n\n[^1]: first\nOrdinary prose[^2].\n\n[^2]: second'
  const second = 'Body[^1].\n\n[^1]: parent[^2].\n\n    Again[^2]. ' +
    'Literal `[^2]` and \\[^2].\n\n[^2]: child'
  const [one, two] = isolateReplyMarkdown([first, second])
  assert.equal(one, 'Body[^docwen-ref-1-1-1].\n\n[^docwen-ref-1-1-1]: first\n' +
    'Ordinary prose[^docwen-ref-1-1-2].\n\n[^docwen-ref-1-1-2]: second')
  assert.equal(two, 'Body[^docwen-ref-1-2-1].\n\n[^docwen-ref-1-2-1]: parent[^docwen-ref-1-2-2].\n\n' +
    '    Again[^docwen-ref-1-2-2]. Literal `[^2]` and \\[^2].\n\n[^docwen-ref-1-2-2]: child')
  assert.equal(isolateReplyMarkdown(['\uFEFFSee [one].\n\n[one]: https://first', 'Next'])[0],
    '\uFEFFSee [one][docwen-ref-1-1-1].\n\n[docwen-ref-1-1-1]: https://first')
})

test('omits an inline Wiki image from quoted text without changing the source', () => {
  const markdown = 'Cover text.\n\n![[data:image/png;base64,AQID]]'
  assert.deepEqual(sections(markdown), [{ label: 'entire', markdown, draftMarkdown: 'Cover text.\n\n' }])
  assert.deepEqual(imageTargets(markdown), [{ token: '![[data:image/png;base64,AQID]]', url: 'data:image/png;base64,AQID' }])
})

test('draft quotes remove HTML images and inline image definitions', () => {
  const markdown = '# Heading\n\n![Logo][local] and <img src="cover.png" alt="Cover">\n\n' +
    '`<img src="sample.png">`\n\n[local]: data:image/png;base64,AA==\n\n[link]: https://example.org'
  assert.deepEqual(sections(markdown), [{ title: 'Heading', markdown: markdown.slice(0, markdown.lastIndexOf('\n\n[link]')),
    draftMarkdown: '# Heading\n\nLogo and Cover\n\n`<img src="sample.png">`\n\n' }])
})

test('draft quotes keep labels from inline image links without carrying image bytes', () => {
  const markdown = '# Report\n\n[Chart](data:image/png;base64,AA==) and [[data:image/jpeg;base64,AB==|Photo]]'
  assert.deepEqual(sections(markdown), [{ title: 'Report', markdown, draftMarkdown: '# Report\n\nChart and Photo' }])
  assert.deepEqual(imageTargets(markdown), [])
  assert.deepEqual(bindImagePaths(markdown, new Map()), { markdown, images: [] })
})

test('recognizes literal relative Wiki image paths alongside CommonMark images', () => {
  const wiki = '![[images/_Progress_ 100%25.PNG]]'
  const markdown = [
    '![Standard](figure.png)',
    wiki,
    '![[reference.md]] ![[reference.md|image.png]] [[plain.png]] ![[vector.svg]]',
    '\\![[escaped.png]] AND \\\\![[even.png]]',
    '`![[inline.png]]` [![[label.png]]](destination) [Link](<![[destination.png]]>)',
    '<!-- ![[comment.png]] -->',
    '```md',
    '![[fenced.png]]',
    '```',
    '![[https://example.test/remote.png]] ![[/outside.png]]',
  ].join('\n\n')
  assert.deepEqual(imageTargets(markdown), [
    { token: '![Standard](figure.png)', url: 'figure.png' },
    { token: wiki, url: 'images/_Progress_%20100%2525.PNG' },
    { token: '![[even.png]]', url: 'even.png' },
  ])
})

test('footnote images, linked sized images and quoted continuations share source-aligned bindings', () => {
  const note = '![](one.png)'
  const linked = '![Diagram](active.png =20x10)'
  const quote = '![Figure](active.png\n> =20x10)'
  const nested = '![Nested](active.png\r\n> > =20x10)'
  const markdown = 'a[^1]\n\n[^1]: ' + note + '\n\n[See ' + linked + ' details](https://example.invalid/diagram)' +
    '\n\n> ' + quote + '\n\n> > ' + nested
  assert.deepEqual(imageTargets(markdown), [note, linked, quote, nested].map(token =>
    ({ token, url: token === note ? 'one.png' : 'active.png' })))
  const paths = new Map([note, linked, quote, nested].map(token => [token, 'images/' + (token === note ? 'one.png' : 'active.png')]))
  assert.equal(bindImagePaths(markdown, paths).markdown, 'a[^1]\n\n[^1]: ![](images/one.png)\n\n' +
    '[See ![Diagram](images/active.png =20x10) details](https://example.invalid/diagram)\n\n' +
    '> ![Figure](images/active.png =20x10)\n\n> > ![Nested](images/active.png =20x10)')
  assert.deepEqual(imageTargets('[Label](target "![Title](ignored.png =20x10)")'), [])
  assert.deepEqual(imageTargets('[Label `' + linked + '`](target)'), [])
})

test('drafts remove linked and quoted sized image bytes while preserving surrounding prose', () => {
  for (const target of ['active.png', 'data:image/png;base64,AQID']) {
    const linked = '[See ![Diagram](' + target + ' =20x10) details](https://example.invalid/diagram)'
    const quote = '> ![Figure](' + target + '\n> =20x10)'
    assert.deepEqual(sections(linked), [{ label: 'entire', markdown: linked,
      draftMarkdown: '[See Diagram details](https://example.invalid/diagram)' }])
    assert.deepEqual(sections(quote), [{ label: 'entire', markdown: quote, draftMarkdown: '> Figure' }])
  }
})

test('only the authenticated resource-less image spelling survives export verbatim', () => {
  const token = '![image omitted]()'
  const markdown = 'Figure: Chart ^fig-sample\n\n' + token + '\n\nSee @[[#^fig-sample]].\n\n' + token + ' ^image-system'
  assert.deepEqual(imageTargets(markdown), [])
  assert.deepEqual(bindImagePaths(markdown, new Map()), { markdown, images: [] })
  assert.equal(bindImagePaths('![Image omitted]()', new Map()).markdown, 'Image omitted')
  assert.equal(sections(markdown)[0].draftMarkdown, markdown.replaceAll(token, 'image omitted'))
})

test('recognizes sized angle destinations without processing literal HTML or inline code', () => {
  const angle = '![Chart](<a chart.png> =20x10)'
  const literal = '<span title="' + angle + '">Literal HTML</span>'
  const inlineCode = '`' + angle + '`'
  const markdown = [angle, literal, inlineCode].join('\n\n')
  assert.deepEqual(imageTargets(markdown), [{ token: angle, url: 'a chart.png' }])
  const aliases = new Map([[angle, 'images/chart.png']])
  const rendered = bindImagePaths(markdown, aliases)
  assert.equal(rendered.markdown, ['![Chart](images/chart.png =20x10)', literal, inlineCode].join('\n\n'))
  assert.equal(sections(markdown)[0].draftMarkdown, ['Chart', literal, inlineCode].join('\n\n'))
})

test('keeps image dimensions on an authored continuation line', () => {
  const first = '![Before](first.png\r\n =120x80)'
  const second = '![After](second.png =\n120x80)'
  const third = '![Closing](third.png =120x80\n)'
  const separate = '![Separate](unlinked.png\n\n =120x80)'
  const tokens = [first, second, third]
  const markdown = [...tokens, separate].join('\n\n')
  const names = ['first.png', 'second.png', 'third.png']
  assert.deepEqual(imageTargets(markdown), tokens.map((token, index) => ({ token, url: names[index] })))
  const bound = bindImagePaths(markdown, new Map(tokens.map((token, index) => [token, 'images/' + names[index]])))
  assert.deepEqual(bound.images.map(image => image.authored_token), [
    '![Before](images/first.png =120x80)', '![After](images/second.png =120x80)', '![Closing](images/third.png =120x80)',
  ])
  assert.equal(sections(markdown)[0].draftMarkdown, ['Before', 'After', 'Closing', separate].join('\n\n'))
})

test('retains supported image dimensions and text when binding or quoting a section', () => {
  const wiki = '![[images/Chart 100%.png|Chart|20x10]]'
  const width = '![[plot.png|12x]]'
  const caption = '![[caption.png|Label|details]]'
  const sized = '![Reading](<figures/a b.png> =30x15)'
  const height = '![Tall](tall.png =x9)'
  const literals = ['`![Code](hidden.png =2x9)`', '\\![Escaped](hidden.png =2x9)',
    '[Ordinary](hidden.png =2x9)', '<!-- ![[hidden.png|2x9]] -->',
    '```md\n![[hidden.png|2x9]]\n```']
  const markdown = [wiki, width, sized, height, caption, ...literals].join('\n\n')
  assert.deepEqual(imageTargets(markdown), [
    { token: wiki, url: 'images/Chart%20100%25.png' }, { token: width, url: 'plot.png' },
    { token: sized, url: 'figures/a b.png' }, { token: height, url: 'tall.png' },
    { token: caption, url: 'caption.png' },
  ])
  const aliases = [wiki, width, sized, height, caption].map((token, index) => [token, 'images/' + index + '.png'] as const)
  const rendered = ['![Chart](images/0.png =20x10)', '![](images/1.png =12x)',
    '![Reading](images/2.png =30x15)', '![Tall](images/3.png =x9)', '![Label|details](images/4.png)']
  assert.deepEqual(bindImagePaths(markdown, new Map(aliases)), {
    markdown: [...rendered, ...literals].join('\n\n'),
    images: rendered.map((authored_token, index) => ({ authored_token, logical_path: 'images/' + index + '.png' })),
  })
  assert.deepEqual(sections(markdown), [{ label: 'entire', markdown,
    draftMarkdown: ['Chart', '', 'Reading', 'Tall', 'Label\\|details', ...literals].join('\n\n') }])
})

test('image destinations protect escaped URI punctuation and leave real decorations intact', () => {
  const inline = '![Label \\#1](images/my\\#file.png#center)'
  const even = '![Even](images/dir\\\\#caption)'
  const reference = '![Detail][photo]'
  const sized = '![Size](<images/scan\\<draft\\>.png?size=original> =10x)'
  const wiki = '![[\\#my\\?file\\%23.png]]'
  const definition = '[photo]: <images/my\\%23\\?file.png?max=10#end> "My picture"'
  const markdown = [inline, even, reference, sized, wiki, definition].join('\n\n')
  assert.deepEqual(imageTargets(markdown), [
    { token: inline, url: 'images/my%23file.png#center' },
    { token: even, url: 'images/dir%5C#caption' },
    { token: reference, url: 'images/my%2523%3Ffile.png?max=10#end' },
    { token: sized, url: 'images/scan%3Cdraft%3E.png?size=original' },
    { token: wiki, url: '%23my%3Ffile%2523.png' },
  ])
  const bound = bindImagePaths(markdown, new Map([[inline, 'images/asset.png']]))
  assert.ok(bound.markdown.startsWith('![Label #1](images/asset.png)'))
  const nested = '> ![Detail][photo]\n>\n> [photo]:\n>   <images/my\\#file.png>\n>   "My picture"'
  assert.deepEqual(imageTargets(nested), [{ token: reference, url: 'images/my%23file.png' }])
})

test('selects an immutable conversation image and a bounded workspace image independently', async () => {
  const scope = { workspaceRoot: '/projects/current', sessionId: 'session' }
  const signal = new AbortController().signal
  const budget = { images: MAX_FILES_PER_TASK - 1, bytes: MAX_RESULT }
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
  const actual = await replyImages('![Stored](dsh-attachment:stored)\n![Workspace](workspace.png)', refs, store, files, scope, budget, signal)
  assert.deepEqual(actual.map(image => Buffer.from(image.bytes).toString()), ['stored', 'workspace'])
  await assert.rejects(replyImages('![](../other.png)', refs, store, files, scope, budget, signal), { code: 'linked_image_unavailable' })
  await assert.rejects(replyImages('![](https://example.com/remote.png)', refs, store, files, scope, budget, signal), { code: 'linked_image_unavailable' })
})

test('decodes absolute Markdown image URLs within the reply workspace on either platform', async () => {
  const signal = new AbortController().signal
  const budget = { images: MAX_FILES_PER_TASK - 1, bytes: MAX_RESULT }
  const data = Buffer.from('chart')
  const store = { imageHostPath: () => undefined, readImage: async () => ({ data }) }
  for (const [workspaceRoot, urlRoot, absolutePath, outside] of [
    ['/projects/current', '/projects/current', '/projects/current/images/Q4 chart#1.png', '/projects/outside.png'],
    ['C:\\project', 'C:/project', 'C:\\project\\images\\Q4 chart#1.png', 'C:/outside.png'],
  ]) {
    const scope = { workspaceRoot, sessionId: 'session' }
    const stat = { absolutePath, version: 'one', bytes: data.length }
    const reads: string[] = []
    const files = {
      scopeOf: async () => scope,
      stat: async (_scope: typeof scope, file: string) => { reads.push(file); return stat },
      readBytes: async () => ({ ...stat, offset: 0, eof: true, data }),
    }
    const imageUrl = urlRoot + '/images/Q4%20chart%231.png?cache=2#center'
    const authored = ['![Direct](' + imageUrl + ')', '![Scoped](dsh-resource://file/session/session/' + imageUrl + ')']
    const loaded = await replyImages(authored.join('\n'), [], store, files, scope, budget, signal)
    assert.deepEqual(loaded.map(image => image.bytes), [data, data])
    assert.deepEqual(reads, [absolutePath, absolutePath])
    for (const invalid of [outside, urlRoot + '/%2e%2e/outside.png', '%2Foutside.png']) {
      await assert.rejects(replyImages('![](' + invalid + ')', [], store, files, scope, budget, signal),
        { code: 'linked_image_unavailable' })
    }
    assert.deepEqual(reads, [absolutePath, absolutePath])
  }
})

test('reply images use the shared input limits for metadata, aggregate bytes and selected file count', async () => {
  const scope = { workspaceRoot: '/workspace', sessionId: 's' }
  const signal = new AbortController().signal
  const data = new Uint8Array(20 * 1024 * 1024)
  let attachmentReads = 0
  let workspaceReads = 0
  let workspaceBytes = data.byteLength
  const store = {
    imageHostPath: () => undefined,
    readImage: async () => { attachmentReads++; return { data } },
  }
  const files = {
    scopeOf: async () => scope,
    stat: async (_scope: typeof scope, file: string) => ({ absolutePath: file, version: 'v', bytes: workspaceBytes }),
    readBytes: async (_scope: typeof scope, file: string) => {
      workspaceReads++
      return { absolutePath: file, version: 'v', offset: 0, eof: true, data }
    },
  }
  const ref = { attachmentId: 'stored', mediaType: 'image/png', bytes: data.byteLength }
  const native = '![](dsh-attachment:stored)'
  const workspace = '![](figure.png)'
  const budget = { images: MAX_FILES_PER_TASK - 1, bytes: MAX_RESULT }

  const anotherLabel = '![Another caption](dsh-attachment:stored)'
  const accepted = await replyImages([native, workspace, native, anotherLabel].join('\n'), [ref], store, files, scope,
    { ...budget, images: 2 }, signal)
  assert.deepEqual(accepted.map(image => image.bytes.byteLength), [data.byteLength, data.byteLength])
  assert.deepEqual(accepted[0].tokens, [native, anotherLabel])
  assert.equal(attachmentReads, 1)
  assert.equal(workspaceReads, 1)

  await assert.rejects(replyImages(native, [{ ...ref, bytes: MAX_DOCUMENT + 1 }], store, files, scope, budget, signal),
    { code: 'input_too_large' })
  workspaceBytes = MAX_DOCUMENT + 1
  await assert.rejects(replyImages(workspace, [], store, files, scope, budget, signal),
    { code: 'input_too_large' })
  await assert.rejects(replyImages(native, [ref], store, files, scope, { ...budget, images: 0 }, signal),
    { code: 'too_many_input_files' })
  assert.equal(attachmentReads, 1)
  assert.equal(workspaceReads, 1)

  workspaceBytes = data.byteLength
  await assert.rejects(replyImages(native + '\n' + workspace, [ref], store, files, scope,
    { ...budget, bytes: 2 * data.byteLength - 1 }, signal), { code: 'input_too_large' })
  assert.equal(attachmentReads, 2)
  assert.equal(workspaceReads, 1)
  await assert.rejects(replyImages(native, [], store, files, scope, budget, signal), { code: 'linked_image_unavailable' })
})

test('collects a Markdown bundle with relative media and detects tampering before serving it', async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'docwen-bundle-')))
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
    const result = await collectFixture(bundle, staging, output, MARKDOWN, signal)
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

test('selects top-level Core headings through level nine and keeps their authored markup', () => {
  const newline = '\r\n'
  const intro = 'Prelude.' + newline + newline
  const standard = ['# Standard', '', 'Body preceding the next heading.', ''].join(newline)
  const seven = ['  ####### **Seven** ###', '', '> ####### Quoted title', '> Quoted text.', ''].join(newline)
  const eight = ['######## Eight', '', '<pre>', '######## HTML example', '</pre>', '', '~~~md',
    '######### Fenced example', '~~~', '', '    ####### Indented example', '', '########## Ten is ordinary text.',
    '#######No separator', '', ''].join(newline)
  const nine = ['######### Nine', '', '![Chart](plot.png)'].join(newline)
  const markdown = intro + standard + seven + eight + nine
  assert.deepEqual(sections(markdown), [
    { label: 'introduction', markdown: intro },
    { title: 'Standard', markdown: standard },
    { title: 'Seven', markdown: seven },
    { title: 'Eight', markdown: eight },
    { title: 'Nine', markdown: nine, draftMarkdown: '######### Nine\r\n\r\nChart' },
  ])
})

test('an extended heading inside a Core footnote stays with the selected note', () => {
  const first = '####### Findings\n\nClaim.[^audit]\n\n'
  const later = '######## Sources\n\nMore.'
  const note = '[^audit]: Supporting detail.\n\n  ####### Heading inside the note\n\n  More support.'
  assert.deepEqual(sections(first + later + '\n\n' + note), [
    { title: 'Findings', markdown: first + '[^audit]: Supporting detail.\n\n    ####### Heading inside the note\n\n    More support.' },
    { title: 'Sources', markdown: later + '\n\n' },
  ])
})

test('keeps leading YAML metadata out of sections without dropping body text or horizontal rules', () => {
  const metadata = '---\naliases:\n  - Report\ntitle: Report\nsubtitle: \n---\n\n'
  const chapter = '# Chapter\n\nBody.\n\n---\n\nMore.'
  const whole = 'Only body text.\n\n![Figure](image.png)'
  const introduction = 'Author introduction.\n\n'
  assert.deepEqual(sections(metadata + chapter), [{ title: 'Chapter', markdown: chapter }])
  assert.deepEqual(sections(metadata + introduction + chapter), [
    { label: 'introduction', markdown: introduction },
    { title: 'Chapter', markdown: chapter },
  ])
  assert.deepEqual(sections(metadata + whole), [{
    label: 'entire', markdown: whole, draftMarkdown: 'Only body text.\n\nFigure',
  }])
  assert.deepEqual(sections('\uFEFF---\r\n别名:\r\n- Report\r\n标题: 报告\r\n---\r\n\r\n' + whole), sections(whole))
  assert.deepEqual(sections(metadata), [])
  assert.deepEqual(sections('---\n\n---\n\n' + chapter), sections(chapter))

  for (const prefix of [
    '---\nhttps://example.test\n\n---\n\n',
    '---\ntitle: This is ordinary text\n\nAn ordinary paragraph.\n\n---\n\n',
    '---\ntitle: No closure.\n\n',
    'Start of the body.\n\n' + metadata,
  ]) {
    const items = sections(prefix + chapter)
    assert.equal(items.map(item => item.markdown).join(''), prefix + chapter)
  }
})

test('uses the same front matter boundary for images, references, and section selection', () => {
  const header = [
    '\uFEFF---', "title: '🗺 Report'", "summary: 'Example ![Cover](missing.png)'",
    'notes: |', '  [unused]: missing.png', '  ```markdown',
    'cover: ![[照片.png]]', 'gallery:', '  - ![Preview](also-missing.png) # Optional cover',
    'base: &defaults {one: a}', 'copy: *defaults', '...', '',
  ].join('\r\n')
  const body = '# Chapter\r\n\r\n![Chart](photo.png)\r\n'
  const markdown = header + body
  assert.deepEqual(imageTargets(markdown), [{ token: '![Chart](photo.png)', url: 'photo.png' }])
  assert.deepEqual(bindImagePaths(markdown, new Map([['![Chart](photo.png)', 'images/staged.png']])), {
    markdown: header + '# Chapter\r\n\r\n![Chart](images/staged.png)\r\n',
    images: [{ authored_token: '![Chart](images/staged.png)', logical_path: 'images/staged.png' }],
  })
  assert.deepEqual(sections(markdown), [{ title: 'Chapter', markdown: body, draftMarkdown: '# Chapter\r\n\r\nChart\r\n' }])
  assert.deepEqual(sections('---\n...\n' + body), sections(body))
})

test('an invalid or nonmapping leading block retains its ordinary Markdown images', () => {
  const image = '![Cover](note.png)'
  for (const content of [
    '- "' + image + '"',
    'summary: "' + image + '"\nunterminated: {',
    'summary: "' + image + '"\nreference: *undefined',
    'summary: "' + image + '"\ncover: ![[unfinished.png',
    'summary: "' + image + '"\nflow: {\n  cover: ![[ordinary.png]]\n}',
    'Only prose ' + image,
  ]) {
    assert.ok(imageTargets('---\n' + content + '\n---\n# Body').some(target => target.token === image), content)
  }
})

test('combined replies retain the first metadata prefix verbatim and omit later headers', () => {
  const header = "\uFEFF---\r\nsummary: 'Example [ref] ![Ignored](missing.png)'\r\nnotes: |\r\n  ```\r\n...  \r\n"
  const later = '---\ntitle: Later metadata\ncover: ![[ignored.png]]\n---\n'
  const first = 'One [ref].\r\n\r\n[ref]: https://example.test/one'
  const second = 'Two [ref].\n\n[ref]: https://example.test/two'
  assert.deepEqual(isolateReplyMarkdown([header + first, later + second]), [
    header + 'One [ref][docwen-ref-1-1-1].\r\n\r\n[docwen-ref-1-1-1]: https://example.test/one',
    'Two [ref][docwen-ref-1-2-1].\n\n[docwen-ref-1-2-1]: https://example.test/two',
  ])
  assert.deepEqual(isolateReplyMarkdown([later + second]), [later + second])
  const ordinary = '\uFEFF---\ntitle: An ordinary paragraph with no closing line.'
  assert.deepEqual(isolateReplyMarkdown([ordinary, later + 'Next.']),
    ['\uFEFF\n---\ntitle: An ordinary paragraph with no closing line.', 'Next.'])
})

test('note aliases preserve original type prefixes and canonical Unicode IDs without repairing invalid notes', () => {
  const one = 'Reference[^e\u0301]\n\n[^footnote:É]: First.'
  const two = 'Reference[^footnote:é]\n\n[^E\u0301]: Second.'
  assert.deepEqual(isolateReplyMarkdown([one, two]), [
    'Reference[^docwen-ref-1-1-1]\n\n[^footnote:docwen-ref-1-1-1]: First.',
    'Reference[^footnote:docwen-ref-1-2-1]\n\n[^docwen-ref-1-2-1]: Second.',
  ])
  const untyped = 'Default[^id] explicit[^footnote:id].\n\n[^id]: A.\n[^footnote:id]: B.'
  assert.equal(isolateReplyMarkdown([untyped, 'Next'])[0],
    'Default[^docwen-ref-1-1-1] explicit[^footnote:docwen-ref-1-1-1].\n\n[^docwen-ref-1-1-1]: A.\n[^footnote:docwen-ref-1-1-1]: B.')
  const invalid = 'Note[^footnote:] and missing[^unbound].\n\n[^footnote:]: The ID is still empty.'
  assert.deepEqual(isolateReplyMarkdown([invalid, 'Next']), [invalid, 'Next'])
})

test('chapter previews and drafts include only their referenced note blocks', () => {
  const first = '# First\n\nClaim.[^1] Repeat[^1].\n\n'
  const next = '# Next\n\nOther text and literal `[^2]` or \\[^2].\n\n'
  const notes = '[^1]: Supporting note.\n\n    Preserved continuation.\n\n[^2]: Unrelated ![picture](ignored.png).'
  const selected = '# First\n\nClaim.[^1] Repeat[^1].\n\n[^1]: Supporting note.\n\n    Preserved continuation.'
  assert.deepEqual(sections(first + next + notes), [
    { title: 'First', markdown: selected },
    { title: 'Next', markdown: next },
  ])
  assert.deepEqual(sections('Claim.[^1]\n\n' + notes), [
    { label: 'entire', markdown: 'Claim.[^1]\n\n[^1]: Supporting note.\n\n    Preserved continuation.' },
  ])
})

test('selected notes preserve spelling, typed identity and image descriptions in the draft', () => {
  const first = '# First\r\n\r\nClaim.[^footnote:e\u0301] End.[^endnote:1]\r\n\r\n'
  const next = '# Next\r\n\r\nOther text.\r\n\r\n'
  const typed = '  [^É]: Supporting ![Figure](photo.png).\r\n\r\n      More detail.'
  const endnote = '[^endnote:1]: Endnote text.'
  const notes = '[^1]: This bare footnote is unrelated.\r\n\r\n' + typed + '\r\n\r\n' + endnote
  const preview = first + typed + '\r\n\r\n' + endnote
  assert.deepEqual(sections(first + next + notes), [
    { title: 'First', markdown: preview, draftMarkdown: preview.replace('![Figure](photo.png)', 'Figure') },
    { title: 'Next', markdown: next },
  ])
})

test('a selected section keeps the definitions for its full, collapsed and shortcut links', () => {
  const first = '# A\n\nSee [**report**][target], [target][] and [target].\n\n'
  const next = '# B\n\nOther text.\n\n'
  const target = '[target]: <https://example.org/report?a=1&b=2> "Quarterly report"'
  const unrelated = '[unused]: https://example.org/unrelated'
  assert.deepEqual(sections(first + next + target + '\n\n' + unrelated), [
    { title: 'A', markdown: first + target },
    { title: 'B', markdown: next },
  ])
})

test('a definition inside a blockquote can still travel across a section boundary', () => {
  const first = '# A\n\n[Nested link][target].\n\n'
  const next = '# B\n\n> [target]: <https://example.test/path?a=1&b=2>\n>   "Nested title"\n>\n> This quote stays.'
  const selected = sections(first + next)
  assert.deepEqual(selected[0], { title: 'A', markdown: first + '[target]: <https://example.test/path?a=1&#38;b=2> "Nested title"' })
  assert.deepEqual(selected[1], { title: 'B', markdown: next })
})

test('a nested definition preserves both ordered-list items and is copied only when needed elsewhere', () => {
  const intro = '# Intro\n\nSee [the source][spec].\n\n'
  const checklist = '# Checklist\n\n1. [spec]: https://example.org/spec\n\n   Preserve this step in the list.\n2. Check again.'
  const selected = sections(intro + checklist)
  assert.deepEqual(selected, [
    { title: 'Intro', markdown: intro + '[spec]: <https://example.org/spec>' },
    { title: 'Checklist', markdown: checklist },
  ])
  const list = fromMarkdown(selected[1].markdown).children.find(node => node.type === 'list')
  assert.equal(list?.ordered, true)
  assert.equal(list?.children.length, 2)
  const reused = checklist + ' See [the source][spec].'
  assert.equal(sections(intro + reused)[1].markdown, reused)
})

test('interior link and footnote definitions preserve separate ordered-list starts even when unused', () => {
  const opts = { extensions: [gfmFootnote()], mdastExtensions: [gfmFootnoteFromMarkdown()] }
  for (const [type, definition] of [
    ['definition', '[unused]: https://example.test/'],
    ['footnoteDefinition', '[^unused]: This note is unreferenced.'],
  ]) {
    const source = '# Checklist\n\n1. Initial.\n\n' + definition + '\n\n7. Separate.'
    const [selected] = sections(source)
    assert.equal(selected.markdown, source)
    assert.equal(selected.draftMarkdown, undefined)
    const blocks = fromMarkdown(selected.markdown, opts).children
    assert.deepEqual(blocks.map(node => node.type), ['heading', 'list', type, 'list'])
    assert.deepEqual(blocks.filter(node => node.type === 'list').map(node => node.start), [1, 7])
  }
})

test('a retained data-image definition is sanitized without merging adjacent lists', () => {
  const original = '# Checklist\n\n1. Start.\n\n[asset]: data:image/png;base64,AA==\n\n7. [Show image][asset].'
  const [selected] = sections(original)
  assert.equal(selected.markdown, original)
  const draft = '# Checklist\n\n1. Start.\n\n[asset]: <>\n\n7. Show image.'
  assert.equal(selected.draftMarkdown, draft)
  const blocks = fromMarkdown(draft).children
  assert.deepEqual(blocks.filter(node => node.type === 'list').map(node => node.start), [1, 7])
  assert.equal(blocks.find(node => node.type === 'definition')?.url, '')
})

test('an interior footnote keeps its location and brings along its linked definition', () => {
  const opts = { extensions: [gfmFootnote()], mdastExtensions: [gfmFootnoteFromMarkdown()] }
  const body = '# Checklist\n\n1. Claim.[^1]\n\n[^1]: [Background][context].\n\n7. Separate.\n\n'
  const context = '[context]: https://example.test/context'
  const [selected] = sections(body + context + '\n\n[unused]: https://example.test/unused')
  assert.equal(selected.markdown, body + context)
  const blocks = fromMarkdown(selected.markdown, opts).children
  assert.deepEqual(blocks.filter(node => node.type === 'list').map(node => node.start), [1, 7])
  assert.equal(blocks.filter(node => node.type === 'footnoteDefinition').length, 1)
  assert.equal(blocks.find(node => node.type === 'definition')?.url, 'https://example.test/context')
})

test('a retained root definition cannot take precedence over the earlier winning definition', () => {
  const first = '[spec]: https://example.test/first'
  const body = '# Checklist\n\n1. Start.\n\n[spec]: https://example.test/second\n\n7. Read [the spec][spec].'
  const selected = sections('# Previous\n\n' + first + '\n\n' + body)[1].markdown
  assert.equal(selected, first + '\n\n' + body)
  const blocks = fromMarkdown(selected).children
  assert.deepEqual(blocks.filter(node => node.type === 'list').map(node => node.start), [1, 7])
  assert.equal(blocks.find(node => node.type === 'definition')?.url, 'https://example.test/first')
})

test('a retained list definition cannot take precedence over an earlier definition in another section', () => {
  const winning = '[spec]: https://example.org/first "Original"'
  const intro = '# Intro\n\n' + winning + '\n\n'
  const checklist = '# Checklist\n\n1. [spec]: https://example.org/second\n\n   See [the source][spec].\n2. Check again.'
  const projected = sections(intro + checklist)[1].markdown
  assert.equal(projected, winning + '\n\n' + checklist)
  const ast = fromMarkdown(projected).children
  const first = ast[0]
  assert.equal(first.type === 'definition' && first.url, 'https://example.org/first')
  assert.equal(first.type === 'definition' && first.title, 'Original')
  const list = ast.find(node => node.type === 'list')
  assert.equal(list?.ordered, true)
  assert.equal(list?.children.length, 2)
  const paragraph = list?.children[0].children.find(node => node.type === 'paragraph')
  assert.ok(paragraph?.children.some(node => node.type === 'linkReference' && node.identifier === 'spec'))
})

test('a winning link definition moved in a note remains ahead of a duplicate data-image definition', () => {
  const note = '[^1]: Guide metadata.\n\n    [spec]: https://example.org/first "Original"'
  const ordered = '# Checklist\n\n1. [spec]: data:image/png;base64,AA==\n\n   See [the source][spec].[^1]\n2. Check again.'
  const [selected] = sections(note + '\n\n' + ordered)
  const winning = '[spec]: <https://example.org/first> "Original"' + '\n\n'
  assert.equal(selected.markdown, winning + ordered + '\n\n' + note)
  const draft = selected.draftMarkdown!
  assert.equal(draft, winning + ordered.replace('data:image/png;base64,AA==', '<>') + '\n\n' + note)
  const tree = fromMarkdown(draft, { extensions: [gfmFootnote()], mdastExtensions: [gfmFootnoteFromMarkdown()] })
  const first = tree.children[0]
  assert.equal(first.type === 'definition' && first.url, 'https://example.org/first')
  const list = tree.children.find(node => node.type === 'list')
  assert.equal(list?.ordered, true)
  assert.equal(list?.children.length, 2)
  assert.equal(list?.children[0].children[0].type, 'definition')
  assert.equal(tree.children.find(node => node.type === 'footnoteDefinition')?.identifier, '1')
})

test('a nested data-image definition keeps its list marker after draft sanitation', () => {
  const markdown = '# Checklist\n\n1. [Scan]: data:image/png;base64,AA==\n\n   Keep this step.\n2. [Show scan][Scan].'
  const [selected] = sections(markdown)
  assert.equal(selected.markdown, markdown)
  const draft = '# Checklist\n\n1. [Scan]: <>\n\n   Keep this step.\n2. Show scan.'
  assert.equal(selected.draftMarkdown, draft)
  const list = fromMarkdown(draft).children.find(node => node.type === 'list')
  assert.equal(list?.ordered, true)
  assert.equal(list?.children.length, 2)
  assert.equal(list?.children[0].children[0].type, 'definition')
})

test('appending selected definitions closes a genuine EOF fence without changing code text', () => {
  const opts = { extensions: [gfmFootnote()], mdastExtensions: [gfmFootnoteFromMarkdown()] }
  const header = '[guide]: https://example.org/guide "Guide"\n\n[^1]: Supporting note.\n\n'
  const body = '# Final\n\nSee [guide][guide].[^1]\n\n~~~text\nCode [guide] and [^1].\n\n'
  const [selected] = sections(header + body)
  assert.equal(selected.markdown, body + '~~~\n\n[^1]: Supporting note.\n\n[guide]: https://example.org/guide "Guide"')
  const before = fromMarkdown(header + body, opts).children
  const after = fromMarkdown(selected.markdown, opts).children
  assert.equal(after.find(node => node.type === 'code')?.value, before.find(node => node.type === 'code')?.value)
  assert.equal(after.find(node => node.type === 'definition')?.url, 'https://example.org/guide')
  assert.equal(after.find(node => node.type === 'footnoteDefinition')?.identifier, '1')
  const prose = after.find(node => node.type === 'paragraph')
  assert.ok(prose?.children.some(node => node.type === 'linkReference'))
  assert.ok(prose?.children.some(node => node.type === 'footnoteReference'))
  const noDependencies = '# Example\n\n~~~text\nLeave this open.'
  assert.equal(sections(noDependencies)[0].markdown, noDependencies)
})

test('the chosen footnote keeps its link definitions and the draft drops image-only definitions', () => {
  const first = '# A\n\nClaim.[^1]\n\n![Photo][asset], [Inline graphic][data] and [Original file][shared] ![Also shown][shared].\n\n'
  const next = '# B\n\nOther text.\n\n'
  const note = '[^1]: See [Background][context].\n\n    More context.'
  const asset = '[asset]: cover.png'
  const data = '[data]: data:image/png;base64,AA=='
  const shared = '[shared]: shared.png "Source photo"'
  const context = '[context]: https://example.org/reference'
  const unused = '[unused]: https://example.org/irrelevant'
  const preview = first + [note, asset, data, shared, context].join('\n\n')
  const draft = first.replace('![Photo][asset], [Inline graphic][data]', 'Photo, Inline graphic').replace('![Also shown][shared]', 'Also shown')
    + [note, shared, context].join('\n\n')
  assert.deepEqual(sections(first + next + [note, asset, data, shared, context, unused].join('\n\n')), [
    { title: 'A', markdown: preview, draftMarkdown: draft },
    { title: 'B', markdown: next },
  ])
})

test('a referenced note nested in a quote or list can be copied without the surrounding section', () => {
  const opts = { extensions: [gfmFootnote()], mdastExtensions: [gfmFootnoteFromMarkdown()] }
  const first = '# Findings\n\nFour rows failed.[^audit]\n\n'
  for (const enclosing of ['> [^audit]: Derived from the attendance log.', '1. [^audit]: Derived from the attendance log.']) {
    const sources = '# Sources\n\n' + enclosing + '\n\nUnrelated source prose.'
    const projected = sections(first + sources)
    assert.equal(projected[0].markdown, first + '[^audit]: Derived from the attendance log.')
    assert.equal(projected[1].markdown, sources)
    const output = fromMarkdown(projected[0].markdown, opts).children
    assert.equal(output.find(node => node.type === 'footnoteDefinition')?.identifier, 'audit')
    assert.ok(output.find(node => node.type === 'paragraph')?.children.some(node => node.type === 'footnoteReference'))
  }
})

test('nested note copies keep their paragraphs and linked images in preview, with text only in the draft', () => {
  const first = '# Findings\n\nFour rows failed.[^audit]\n\n'
  const sources = [
    '# Sources', '',
    '> [^audit]: From the [attendance log][log]. ![Chart][chart] ![[photo.png]]',
    '>',
    '>     More detail.', '',
    'Unrelated source prose.', '',
    '[log]: https://example.org/log "Attendance"',
    '[chart]: data:image/png;base64,AA==',
  ].join('\n')
  const selected = sections(first + sources)[0]
  assert.equal(selected.markdown, first +
    '[^audit]: From the [attendance log][log]. ![Chart][chart] ![[photo.png]]\n\n    More detail.' +
    '\n\n[log]: https://example.org/log "Attendance"\n\n[chart]: data:image/png;base64,AA==')
  assert.equal(selected.draftMarkdown, first +
    '[^audit]: From the [attendance log][log]. Chart\n\n    More detail.\n\n[log]: https://example.org/log "Attendance"')
})

test('a section includes transitive notes once, even when note references form a cycle', () => {
  const opts = { extensions: [gfmFootnote()], mdastExtensions: [gfmFootnoteFromMarkdown()] }
  const first = '# Findings\n\nFour rows failed.[^audit] More detail.[^audit]\n\n'
  const next = '# Sources\n\nOther source material.\n\n'
  const audit = '[^audit]: Derived from the [notes](https://example.org/notes).[^log]'
  const log = '[^log]: Permalink and backlink to audit.[^audit]'
  const unrelated = '[^unused]: Unrelated note.'
  const picked = sections(first + next + [audit, log, unrelated].join('\n\n'))
  assert.deepEqual(picked, [
    { title: 'Findings', markdown: first + audit + '\n\n' + log },
    { title: 'Sources', markdown: next },
  ])
  const nodes = fromMarkdown(picked[0].markdown, opts).children
  const notes = nodes.filter(node => node.type === 'footnoteDefinition')
  assert.deepEqual(notes.map(note => note.identifier), ['audit', 'log'])
  const auditParagraph = notes[0].children.find(node => node.type === 'paragraph')
  assert.ok(auditParagraph?.children.some(node => node.type === 'footnoteReference' && node.identifier === 'log'))
})

test('section notes keep Core short and tab-indented continuations, with their links', () => {
  const opts = { extensions: [gfmFootnote()], mdastExtensions: [gfmFootnoteFromMarkdown()] }
  const markdown = [
    '# Findings', '', 'Four rows failed.[^audit]', '', '# Sources', '', 'Unrelated source material.', '',
    '[^audit]: Initial note.', '', '  ## Supporting detail', '', '   See the [attendance log][log]. ![Plot](plot.png =6x7)',
    '\tSame note, tab continued.', '', '[log]: https://example.org/log',
  ].join('\r\n')
  const picked = sections(markdown)
  assert.deepEqual(picked.map(section => 'title' in section ? section.title : section.label), ['Findings', 'Sources'])
  const first = picked[0]
  assert.match(first.markdown, /!\[Plot\]\(plot\.png =6x7\)/u)
  assert.doesNotMatch(picked[1].markdown, /Supporting detail|attendance log|\[\^audit\]|docwen-section/u)
  const draft = first.draftMarkdown ?? ''
  assert.match(draft, /\[attendance log\]\[log\]\. Plot\r\n    Same note, tab continued\./u)
  assert.doesNotMatch(draft, /\bplot\.png|docwen-section/u)
  assert.equal(draft.replaceAll('\r\n', '').includes('\n'), false)
  const tree = fromMarkdown(draft, opts)
  const note = tree.children.find(node => node.type === 'footnoteDefinition')
  assert.ok(note?.children.some(node => node.type === 'heading' && node.depth === 2))
  assert.ok(note?.children.some(node => node.type === 'paragraph' &&
    node.children.some(child => child.type === 'linkReference' && child.identifier === 'log')))
  assert.equal(tree.children.find(node => node.type === 'definition')?.url, 'https://example.org/log')
})

test('short note continuations respect definition indentation and stop before ordinary prose', () => {
  const opts = { extensions: [gfmFootnote()], mdastExtensions: [gfmFootnoteFromMarkdown()] }
  const markdown = '# First\n\nA claim.[^audit]\n\n# Sources\n\n  [^audit]: Initial note.\n\n' +
    '    Second paragraph at two spaces relative.\nOutside the note.\n\nAnother ordinary paragraph.'
  const picked = sections(markdown)
  assert.equal(picked[0].markdown, '# First\n\nA claim.[^audit]\n\n  [^audit]: Initial note.\n\n' +
    '      Second paragraph at two spaces relative.')
  const source = fromMarkdown(picked[1].markdown, opts).children.find(node => node.type === 'footnoteDefinition')
  assert.equal(source?.children.length, 2)
  assert.match(picked[1].markdown, /\n\nOutside the note\.\n\nAnother ordinary paragraph\.$/u)
  assert.doesNotMatch(picked[1].markdown, /docwen-section/u)
})

test('ordinary prose after a note stays in its own section even when GFM reads it as a lazy continuation', () => {
  const first = '# First\n\nA claim.[^audit]\n\n'
  const second = '# Sources\n\n'
  for (const note of ['[^audit]: Initial note.', '[^audit]: Initial note.\n    Continued note.']) {
    const picked = sections(first + second + note + '\nOutside the note.')
    assert.deepEqual(picked, [
      { title: 'First', markdown: first + note },
      { title: 'Sources', markdown: second + note + '\n\nOutside the note.' },
    ])
  }
})

test('only earlier replies with open top-level fences need a fence closer', () => {
  const closed = '  ~~~~lang\r\ncode\r\n   ~~~~~ \t'
  const indented = '    ```Not an opening fence'
  const last = '~~~\nlast at EOF'
  const open = '~~~'
  assert.deepEqual(isolateReplyMarkdown([closed, indented, last]), [closed, indented, last])
  assert.deepEqual(isolateReplyMarkdown([open, last]), ['~~~\n~~~', last])
  assert.deepEqual(isolateReplyMarkdown([open]), [open])
})

test('keeps images in the section preview and adds only text and image descriptions to a draft', () => {
  const intro = 'Overview ![Main \\*diagram\\*](main.png)\n\n'
  const detail = '# Details\n\n![Photo][fig] then ![[images/page 1.png]] ![image omitted]()\n\n[fig]: image.png\n\n'
  const examples = '# Examples\n\n`![Sample](fixture.png)`'
  assert.deepEqual(sections(intro + detail + examples), [
    { label: 'introduction', markdown: intro, draftMarkdown: 'Overview Main \\*diagram\\*\n\n' },
    { title: 'Details', markdown: detail.trimEnd(), draftMarkdown: '# Details\n\nPhoto then  image omitted\n\n' },
    { title: 'Examples', markdown: examples },
  ])
  assert.deepEqual(imageTargets('![image omitted]()'), [])
  assert.deepEqual(imageTargets('![Omitted][image]\n\n[image]: <>'), [])
  assert.deepEqual(sections('![](image.png)'), [{ label: 'entire', markdown: '![](image.png)', draftMarkdown: '' }])
})

test('cancels the accepted task and waits for the process range before returning', async () => {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const controller = new AbortController()
  const calls: string[] = []
  let started!: () => void, confirm!: (stopped: boolean) => void
  const checkingExit = new Promise<void>(resolve => { started = resolve })
  const exitConfirmation = new Promise<boolean>(resolve => { confirm = resolve })
  const done = new Promise<{ exitCode: number }>(resolve => {
    stdin.once('end', () => { stdout.end(); resolve({ exitCode: 0 }) })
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
        reply(hello)
        break
      case 'capability/list':
        reply({ capabilities: [capability(IMPORT)] })
        break
      case 'task/plan':
        reply(plan(IMPORT))
        break
      case 'task/execute':
        reply({ task_id: 'task', state: 'accepted' })
        setImmediate(() => controller.abort(new Error('Cancelled by test')))
        break
      case 'task/cancel':
        assert.equal(request.params.task_id, 'task')
        reply({ task_id: 'task', state: 'cancellation_requested' })
        send({ method: 'task/cancelled', params: { task_id: 'task', sequence: 1, reason: 'cancel', diagnostics: [] } })
        break
      default:
        throw new Error('Unexpected Machine call')
    }
  })
  let settled = false
  const outcome = assert.rejects(runFixture({
    stdin, stdout, done,
    terminate: () => { stdin.end() },
    waitForExit: () => { started(); return exitConfirmation },
  }, IMPORT, [], {}, controller.signal), /Cancelled by test/).finally(() => { settled = true })
  try {
    await Promise.race([checkingExit, outcome.then(() => { throw new Error('Operation settled before checking process exit.') })])
    // Give a prematurely returned result a turn to settle while confirmation is still held.
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.equal(settled, false, 'Cancellation must wait for the process group to exit.')
  } finally {
    confirm(true)
    await outcome
  }
  assert.deepEqual(calls, ['initialize', 'capability/list', 'task/plan', 'task/execute', 'task/cancel'])
})
