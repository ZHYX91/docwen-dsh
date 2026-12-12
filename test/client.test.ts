import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { attachmentChoices, attachmentItem, compatible, fileMedia, itemLabel, jobsFor, resultItem, savedFileOption, savedResultTitle, shifted, wireIntent, workbenchOptions, type Capability, type Item, type Job } from '../src/client-model.js'
import { SessionBinding } from '../src/client-session.js'
import { parsePages } from '../src/client-model.js'

test('page drafts enforce the live item ceiling and selection count independently', () => {
  const rule = { minItems: 1, maxItems: 2, items: { minimum: 1, maximum: 5 } }
  const parse = (text: string) => parsePages(text, rule, en => en)
  assert.deepEqual(parse('5，1'), { value: [5, 1], error: '' })
  assert.deepEqual(parse('   '), { error: '' })
  assert.match(parse('6').error, /exceed 5/)
  assert.match(parse('3,4,5').error, /at most 2/)
  for (const draft of ['0', '5,5', '1.1', '2,']) assert.ok(parse(draft).error)
  assert.deepEqual(parsePages('6, 5, 4', { items: { minimum: 1 } }, en => en).value, [6, 5, 4])
})


const item = (name: string): Item => ({ key: name, label: name, media: fileMedia(name), source: { kind: 'workspace', path: name } })
const pdf = { role:'source', min_items:1, max_items:1, media_types:['application/pdf'] }
function capability(id: string, slots: Capability['input_shape']['slots']): Capability {
  return { capability_id:id, availability:'available', operation:'convert', input_shape:{ slots }, output_media_types:[], options_schema:{} }
}
test('one source per plan batches independently; many-source plans preserve user order in one task', () => {
  const sources = [item('2.pdf'), item('1.pdf'), item('3.pdf')]
  const caps = capability('split.pdf.every_page',[pdf])
  assert.deepEqual(jobsFor(caps,sources,{}).map(j => j.label), ['2.pdf','1.pdf','3.pdf'])
  const merged = capability('merge.pdf.documents',[{role:'source', min_items:2, media_types:pdf.media_types}])
  assert.deepEqual(jobsFor(merged,[sources[0]],{}),[])
  const ordered = shifted(sources, 2, -1)
  const [job] = jobsFor(merged,ordered,{})
  assert.deepEqual(JSON.parse(String(wireIntent(job.intent).body)).sources.map((s: { path:string }) => s.path),['2.pdf','3.pdf','1.pdf'])
  assert.deepEqual(sources.map(i=>i.label),['2.pdf','1.pdf','3.pdf'])
})
test('selection honours availability, source roles, and required non-source slots', () => {
  const cap = capability('convert', [pdf])
  assert.ok(!compatible(cap,[item('not.docx')]))
  assert.ok(!compatible({...cap, availability:'unavailable'},[item('yes.pdf')]))
  assert.ok(compatible({...cap, availability:'limited'},[item('yes.pdf')]))
  assert.ok(!compatible(capability('resolved',[pdf,{ ...pdf, role:'resolved',min_items:1 }]),[item('yes.pdf')]))
})
test('attachment choices label same filenames by conversation order and size', () => {
  const attachments = [
    { id: 'a', name: 'logo.png', mediaType: 'image/png', bytes: 72 },
    { id: 'b', name: 'note.md', mediaType: 'text/markdown', bytes: 44 },
    { id: 'c', name: 'logo.png', mediaType: 'image/png', bytes: 72 },
    { id: 'd', name: 'logo.png', mediaType: 'image/png' },
  ]
  const choices = attachmentChoices(attachments, (english) => english)
  assert.deepEqual(choices.map(({ label, bytes, value }) => [label, bytes, value]), [
    ['logo.png (#1, 72 B)', 72, '["a","logo.png"]'],
    ['note.md', 44, '["b","note.md"]'],
    ['logo.png (#2, 72 B)', 72, '["c","logo.png"]'],
    ['logo.png (#3)', undefined, '["d","logo.png"]'],
  ])
  assert.deepEqual(choices.map(a => a.name), attachments.map(a => a.name))
})

test('attachment selections use the admitted image MIME while retaining the original filename', () => {
  const [choice] = attachmentChoices([{ id: 'image', name: 'scan.png', mediaType: 'image/jpeg', bytes: 80 }], en => en)
  const selected = attachmentItem(choice)
  assert.equal(selected.label, 'scan.png')
  const pictures = capability('merge.images.to_tiff', [{
    role: 'source', min_items: 2, media_types: ['image/jpeg', 'image/png', 'image/bmp', 'image/gif', 'image/webp', 'image/tiff'],
  }])
  const png = capability('convert.png.to_ocr_markdown', [{ ...pdf, media_types: ['image/png'] }])
  assert.ok(compatible(pictures, [selected, item('other.png')]))
  assert.ok(!compatible(png, [selected]))
  const [job] = jobsFor(pictures, [selected, item('other.png')], {})
  assert.deepEqual(JSON.parse(String(wireIntent(job.intent).body)).sources, [
    { kind: 'attachment', attachmentId: 'image', attachmentName: 'scan.png' },
    item('other.png').source,
  ])
})

test('a multi-file job observes the server file-count limit but permits independent batch jobs', () => {
  const sources = Array.from({ length: 65 }, (_, index) => item(`${index}.pdf`))
  const merged = capability('merge.pdf.documents', [{ role: 'source', min_items: 2, media_types: pdf.media_types }])
  assert.equal(jobsFor(merged, sources.slice(0, 64), {}).length, 1)
  assert.deepEqual(jobsFor(merged, sources, {}), [])
  assert.equal(jobsFor(capability('split.pdf.every_page', [pdf]), sources, {}).length, 65)
})
test('Markdown plus individually picked images is a single job with linked roles, including mixed uploads', async () => {
  const cap = capability('convert.markdown_source.to_docx',[
    { ...pdf, media_types:['text/markdown'] }, {role:'linked_resource',min_items:0,media_types:['image/png']},
  ])
  const source = item('original.md')
  const photo: Item = {...item('local.png'),source:{ kind:'upload', file:new File(['PNG'], 'local.png',{type:'image/png'}) }}
  const other = item('assets/remote.png')
  const [job] = jobsFor(cap,[photo, source, other],{proofread:{}})
  const encoded = wireIntent(job.intent)
  assert.ok(encoded.multipart && encoded.body instanceof FormData)
  assert.deepEqual(JSON.parse(String(encoded.body.get('intent'))).sources,[
    {kind:'upload',field:'file0',name:'local.png',role:'linked_resource'}, {kind:'workspace',path:'original.md'},
    {kind:'workspace',path:'assets/remote.png',role:'linked_resource'},
  ])
  const part = encoded.body.get('file0') as File
  assert.equal(part.name, 'file0')
  assert.equal(await part.text(), 'PNG')
  assert.deepEqual(jobsFor(cap,[source,item('second.md'),photo],{}),[])
})
function delayed<T>() {
  let resolve!: (value:T) => void
  const promise = new Promise<T>(res => {resolve=res})
  return {promise,resolve}
}
function result(id:string) {
  const main = { id: 'main', path: 'note.md', media: 'text/markdown', bytes: 1, sha256: 'a'.repeat(64) }
  return {id, label:id, primary:'main', created:'2026-01-01', files:[main], warnings:[]}
}
const exportJob = (id:string): Job => ({status:'queued',label:id,intent:{action:'export',messageIds:[id],options:{}}})
test('same-named saved files keep distinct localized option and selection labels with their original IDs', () => {
  const file = { path: 'Conversation.docx', bytes: 11, media: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', sha256: '' }
  const results = [
    { ...result('first'), label: 'Conversation reply', created: '2026-12-09T08:07:06.123Z', files: [{ ...file, id: 'word-a' }] },
    { ...result('second'), label: 'Conversation reply', created: '2026-12-09T08:07:06.124Z', files: [{ ...file, id: 'word-b' }] },
  ]
  const english = (en: string) => en
  const chinese = (_en: string, zh: string) => zh
  const labels = [...results.map(saved => saved.label), 'Conversation replies', 'report.docx']
  assert.deepEqual(labels.map(label => savedResultTitle(label, english)), labels)
  assert.deepEqual(labels.map(label => savedResultTitle(label, chinese)), ['会话回复', '会话回复', '合编会话回复', 'report.docx'])
  const choices = results.map(saved => savedFileOption(saved, saved.files[0], english))
  const items = choices.map(({ value }) => {
    const [resultId, artifactId] = JSON.parse(value)
    const saved = results.find(r => r.id === resultId)!
    return resultItem(saved, saved.files.find(f => f.id === artifactId)!)
  })
  assert.notEqual(choices[0].label, choices[1].label)
  assert.ok(choices[0].label.endsWith('.123') && choices[1].label.endsWith('.124'))
  assert.deepEqual(choices.map(choice => choice.label), items.map(item => itemLabel(item, english)))
  assert.deepEqual(results.map(saved => savedFileOption(saved, saved.files[0], chinese).label),
    items.map(item => itemLabel(item, chinese)))
  assert.notEqual(itemLabel(items[0], english), itemLabel(items[0], chinese))
  assert.deepEqual(items.map(item => item.label), ['Conversation.docx', 'Conversation.docx'])
  const request = wireIntent({ action: 'process', capabilityId: 'merge', options: {}, inputs: items })
  assert.deepEqual(JSON.parse(String(request.body)).sources, [
    { kind: 'result', resultId: 'first', artifactId: 'word-a' },
    { kind: 'result', resultId: 'second', artifactId: 'word-b' },
  ])
})

test('retry sends only failed rows, keeps successful files and preserves chronological results', async t => {
  const calls: { label: string; taskId: string }[] = []
  t.mock.method(globalThis,'fetch',async (address:string, init: RequestInit) => {
    const query = new URL(address, 'http://test').searchParams
    if (query.get('action') === 'result') return Response.json({error:'missing'},{status:404})
    const label = JSON.parse(String(init.body)).messageIds[0]
    const taskId = query.get('taskId')!
    calls.push({ label, taskId })
    if (calls.length === 1) return Response.json({error:'rejected'},{status:422})
    return Response.json({ ...result(taskId), created: new Date(calls.length).toISOString() })
  })
  const binding = new SessionBinding('session')
  await binding.submit([exportJob('one'),exportJob('two')])
  assert.deepEqual(binding.snapshot().jobs.map(j=>j.status),['failed','done'])
  await binding.retry()
  assert.deepEqual(calls.map(c=>c.label),['one','two','one'])
  assert.equal(calls[0].taskId, calls[2].taskId)
  assert.notEqual(calls[0].taskId, calls[1].taskId)
  assert.deepEqual(binding.snapshot().results.map(r=>r.id),[calls[0].taskId,calls[1].taskId])
})
test('lost replies recover only the owning result and do not redispatch completed rows', async t => {
  const saved = new Map<string, ReturnType<typeof result>>()
  const posts: string[] = []
  let available = false, checks = 0
  t.mock.method(globalThis,'fetch',async (address:string, init: RequestInit) => {
    const query = new URL(address, 'http://test').searchParams
    assert.equal(query.get('sessionId'), 'same-session')
    if (query.get('action') === 'result') {
      checks++
      const id = query.get('resultId')!
      return Response.json(available ? saved.get(id) : result('different-id'))
    }
    const id = query.get('taskId')!
    posts.push(id)
    saved.set(id, result(id))
    if (posts.length === 1) throw TypeError('Lost after publication')
    return Response.json(saved.get(id))
  })
  const binding = new SessionBinding('same-session')
  await binding.submit([exportJob('a'),exportJob('b')])
  assert.deepEqual(binding.snapshot().jobs.map(j=>j.status),['uncertain','done'])
  assert.equal(binding.snapshot().jobs[0].taskId, posts[0])
  await binding.submit([exportJob('a')])
  await binding.submit(jobsFor(capability('convert.pdf',[pdf]),[item('file.pdf')],{}))
  assert.equal(posts.length, 2, 'Neither the same reply nor a new file may replace the unconfirmed queue')
  assert.deepEqual(binding.snapshot().jobs.map(j=>j.status),['uncertain','done'])
  available = true
  await binding.retry(posts[0])
  assert.equal(posts.length, 2)
  assert.equal(checks, 2)
  assert.deepEqual(binding.snapshot().jobs.map(j=>[j.status,j.resultId]),posts.map(id=>['done',id]))
  assert.equal(binding.snapshot().results.length, 2)
  await binding.submit([exportJob('a')])
  assert.equal(posts.length, 3)
  assert.notEqual(posts[2], posts[0])
})
test('a status revision recovers a saved reply after the POST response and direct lookup are lost', async t => {
  const posts: string[] = []
  let reads = 0
  const binding = new SessionBinding('session')
  const signal = new AbortController().signal
  t.mock.method(globalThis, 'fetch', async (address: string) => {
    const query = new URL(address, 'http://test').searchParams
    switch (query.get('action')) {
      case 'status': return Response.json({ active: null, resultRevision: String(posts.length) })
      case 'list': return Response.json({ results: posts.map(id => result(id)) })
      case 'result': reads++; return Response.json({}, { status: 503 })
      case 'run': posts.push(query.get('taskId')!); throw new TypeError('Lost reply')
      default: throw new Error('Unexpected action')
    }
  })
  await binding.refreshActive(signal)
  await binding.submit([exportJob('reply')])
  assert.equal(binding.snapshot().jobs[0].status, 'uncertain')
  await binding.submit([exportJob('reply')])
  await binding.refreshActive(signal)
  const [job] = binding.snapshot().jobs
  assert.deepEqual([job.status, job.resultId, job.error], ['done', posts[0], undefined])
  assert.equal(binding.snapshot().results[0].id, posts[0])
  await binding.retry(posts[0])
  assert.equal(posts.length, 1)
  assert.equal(reads, 1)
})

test('a matching list entry settles an unconfirmed task only with a valid primary file', async t => {
  const posts: string[] = []
  let rows: unknown[] = []
  t.mock.method(globalThis, 'fetch', async (address: string) => {
    const query = new URL(address, 'http://test').searchParams
    if (query.get('action') === 'list') return Response.json({ results: rows })
    if (query.get('action') === 'result') return Response.json({ ...result(posts[0]), primary: '', files: [] })
    posts.push(query.get('taskId')!)
    throw new TypeError('Lost reply')
  })
  const binding = new SessionBinding('session')
  await binding.submit([exportJob('reply')])
  const saved = result(posts[0])
  for (const row of [result('other'), { ...saved, primary: '', files: [] }, { ...saved, primary: 'missing' },
    { ...saved, files: [{ ...saved.files[0], sha256: '' }] }]) {
    rows = [row]
    await binding.refreshResults()
    assert.equal(binding.snapshot().jobs[0].status, 'uncertain')
  }
  rows = [saved]
  await binding.refreshResults()
  const [job] = binding.snapshot().jobs
  assert.deepEqual([job.status, job.resultId, job.error], ['done', saved.id, undefined])
  await binding.retry()
  assert.equal(posts.length, 1)
})

test('a successful list read during retry prevents a duplicate POST even if direct readback fails', async t => {
  const posts: string[] = []
  let reads = 0
  const lookup = delayed<Response>()
  t.mock.method(globalThis, 'fetch', async (address: string) => {
    const query = new URL(address, 'http://test').searchParams
    if (query.get('action') === 'list') return Response.json({ results: [result(posts[0])] })
    if (query.get('action') === 'result') return ++reads === 1 ? Response.json({}, { status: 404 }) : lookup.promise
    posts.push(query.get('taskId')!)
    throw new TypeError('Lost reply')
  })
  const binding = new SessionBinding('session')
  await binding.submit([exportJob('reply')])
  const retry = binding.retry()
  await binding.refreshResults()
  lookup.resolve(Response.json({}, { status: 404 }))
  await retry
  assert.equal(binding.snapshot().jobs[0].status, 'done')
  assert.equal(posts.length, 1)
})

test('only a committed deletion retires its matching task and cannot trigger replay', async t => {
  const posts: string[] = []
  const deleting = delayed<Response>()
  let deletes = 0
  t.mock.method(globalThis, 'fetch', async (address: string) => {
    const query = new URL(address, 'http://test').searchParams
    if (query.get('action') === 'delete') return ++deletes === 1 ? Response.json({ ok: false }) : deleting.promise
    if (query.get('action') === 'result') return Response.json({}, { status: 404 })
    if (query.get('action') === 'list') return Response.json({ results: [{ ...result(posts[0]), primary: '', files: [] }] })
    posts.push(query.get('taskId')!)
    if (posts.length === 1) throw new TypeError('Lost reply')
    return Response.json(result(posts.at(-1)!))
  })
  const binding = new SessionBinding('session')
  await binding.submit([exportJob('reply'), exportJob('another')])
  await binding.refreshResults()
  await binding.remove(posts[0])
  assert.deepEqual(binding.snapshot().jobs.map(job => job.status), ['uncertain', 'done'])
  const removal = binding.remove(posts[0])
  await binding.retry()
  deleting.resolve(Response.json({ ok: true, warning: 'cleanup_pending' }))
  await removal
  await binding.retry()
  assert.deepEqual(binding.snapshot().jobs.map(job => job.taskId), [posts[1]])
  assert.equal(posts.length, 2)
  await binding.submit([exportJob('new')])
  assert.equal(posts.length, 3)
  assert.notEqual(posts[0], posts[2])
})

test('stopping checks releases lost inputs without reporting failure, deleting or resending', async t => {
  const posts: string[] = []
  t.mock.method(globalThis, 'fetch', async (address: string) => {
    const query = new URL(address, 'http://test').searchParams
    if (query.get('action') === 'list') return Response.json({ results: [result(posts[0])] })
    if (query.get('action') === 'result') return Response.json({}, { status: 404 })
    assert.equal(query.get('action'), 'run')
    posts.push(query.get('taskId')!)
    if (posts.length <= 2) throw new TypeError('Lost reply')
    return Response.json(result(posts.at(-1)!))
  })
  const binding = new SessionBinding('session')
  await binding.submit(jobsFor(capability('convert.pdf', [pdf]), [item('a.pdf'), item('b.pdf')], {}))
  binding.stopChecking(posts[0])
  const first = binding.snapshot().jobs[0]
  assert.equal(first.status, 'dismissed')
  assert.equal(first.error, undefined)
  assert.ok(first.intent.action === 'process' && !first.intent.inputs.length)
  await binding.retry(posts[0])
  await binding.submit([exportJob('new')])
  assert.equal(posts.length, 2, 'another unconfirmed task still requires attention')
  await binding.refreshResults()
  assert.deepEqual(binding.snapshot().jobs.map(job => job.status), ['done', 'uncertain'])
  binding.stopChecking(posts[1])
  await binding.retry()
  assert.equal(posts.length, 2)
  await binding.submit([exportJob('new')])
  assert.equal(posts.length, 3)
  assert.equal(new Set(posts).size, 3)
})

test('a lost export and unavailable readback keep the exact attempt until it is checked or retried', async t => {
  const posts: string[] = []
  const checking = delayed<void>()
  const interruptedRead = delayed<Response>()
  let resultReads = 0
  let serverCancellations = 0
  t.mock.method(globalThis, 'fetch', async (address: string, init: RequestInit) => {
    const query = new URL(address, 'http://test').searchParams
    switch (query.get('action')) {
      case 'result': {
        if (query.get('resultId') !== posts[0]) return Response.json({}, { status: 404 })
        resultReads++
        if (resultReads === 1) return Response.json({}, { status: 503 })
        if (resultReads === 2) {
          checking.resolve()
          return interruptedRead.promise
        }
        return Response.json({}, { status: 404 })
      }
      case 'cancel': serverCancellations++; return Response.json({ ok: true })
      case 'list': return Response.json({ results: [] })
      case 'run': {
        const taskId = query.get('taskId')!
        posts.push(taskId)
        if (posts.length === 1) throw new TypeError('The export response was lost')
        if (posts.length === 2) return Response.json({}, { status: 422 })
        assert.deepEqual(JSON.parse(String(init.body)).messageIds, ['earlier-reply'])
        return Response.json(result(taskId))
      }
      default: throw new Error('Unexpected request')
    }
  })
  const binding = new SessionBinding('session')
  await binding.submit([exportJob('earlier-reply'), exportJob('failed-reply')])
  assert.deepEqual(binding.snapshot().jobs.map(job => job.status), ['uncertain', 'failed'])

  const firstCheck = binding.retry(posts[0])
  await checking.promise
  await binding.cancel()
  interruptedRead.resolve(Response.json({}, { status: 503 }))
  await firstCheck
  assert.equal(serverCancellations, 0, 'Interrupting a readback must not cancel the task ID at the host')
  await binding.submit([exportJob('new-reply')])
  assert.equal(posts.length, 2)
  assert.deepEqual(binding.snapshot().jobs.map(job => job.status), ['uncertain', 'failed'])

  await binding.retry(posts[0])
  assert.equal(resultReads, 3)
  assert.equal(posts.length, 3)
  assert.equal(posts[2], posts[0], 'Retriable work uses the original attempt ID')
  assert.deepEqual(binding.snapshot().jobs.map(job => job.status), ['done', 'failed'])
})

test('a definite run connection rejection pauses a batch and permits same-ID retry after a fresh check', async t => {
  const cases = [
    { status: 504, code: 'docwen_connection_timeout', savedOnFailure: true },
    { status: 504, code: 'docwen_connection_timeout', savedOnFailure: false },
    { status: 503, code: 'docwen_unavailable', savedOnFailure: true },
    { status: 409, code: 'docwen_incompatible', savedOnFailure: true },
    { status: 503, code: 'docwen_unavailable', savedOnFailure: false },
    { status: 409, code: 'docwen_incompatible', savedOnFailure: false },
    { status: 404, code: 'docwen_not_found', savedOnFailure: false },
    { status: 403, code: 'docwen_permission_denied', savedOnFailure: false },
  ]
  for (const sample of cases) {
    await t.test(sample.code + (sample.savedOnFailure ? ' with saved result' : ' without saved result'), async current => {
      const posts: { taskId: string; path: string }[] = []
      const reads: string[] = []
      let probes = 0
      current.mock.method(globalThis, 'fetch', async (address: string, init: RequestInit) => {
        const query = new URL(address, 'http://test').searchParams
        switch (query.get('action')) {
          case 'catalog':
            probes++
            return Response.json({ version: 'recheck-' + probes, capabilities: [], templates: [], numberingSchemes: [], optimizations: [] })
          case 'result': {
            const id = query.get('resultId')!
            reads.push(id)
            return sample.savedOnFailure && posts.length === 1
              ? Response.json(result(id))
              : Response.json({}, { status: 404 })
          }
          case 'run': {
            const taskId = query.get('taskId')!
            const path = JSON.parse(String(init.body)).sources[0].path
            posts.push({ taskId, path })
            if (posts.length === 1) return Response.json({ code: sample.code }, { status: sample.status })
            return Response.json(result(taskId))
          }
          default: throw new Error('Unexpected request')
        }
      })
      const binding = new SessionBinding('session')
      await binding.refreshCatalog()
      const cap = capability('convert.pdf', [pdf])
      await binding.submit(jobsFor(cap, [item('first.pdf'), item('second.pdf')], {}))
      const firstId = posts[0].taskId
      assert.deepEqual(reads, [firstId])
      assert.deepEqual(posts.map(row => row.path), ['first.pdf'])
      assert.deepEqual(binding.snapshot().connection, { status: 'failed', code: sample.code })
      assert.equal(binding.snapshot().catalog, undefined)
      assert.deepEqual(binding.snapshot().jobs.map(job => job.status), [sample.savedOnFailure ? 'done' : 'failed', 'queued'])
      assert.deepEqual(binding.snapshot().results.map(saved => saved.id), sample.savedOnFailure ? [firstId] : [])

      await binding.retry()
      await binding.submit(jobsFor(cap, [item('new.pdf')], {}))
      assert.equal(posts.length, 1, 'No further task is dispatched before reconnecting')

      await binding.refreshCatalog(true)
      assert.deepEqual(binding.snapshot().connection, { status: 'ready', version: 'recheck-2' })
      await binding.retry()
      assert.deepEqual(binding.snapshot().jobs.map(job => job.status), ['done', 'done'])
      assert.deepEqual(posts.map(row => row.path), sample.savedOnFailure
        ? ['first.pdf', 'second.pdf'] : ['first.pdf', 'first.pdf', 'second.pdf'])
      if (!sample.savedOnFailure) {
        assert.equal(posts[1].taskId, firstId)
        assert.deepEqual(reads, [firstId, firstId])
      }
      assert.notEqual(posts.at(-1)!.taskId, firstId)
    })
  }
})

test('bare 503, an unreadable response and an unconfirmed exit keep the outcome uncertain', async t => {
  const failures = [
    () => Response.json({}, { status: 503 }),
    () => new Response('temporarily unavailable', { status: 503 }),
    () => { throw new TypeError('Network response lost') },
    () => Response.json({ code: 'process_exit_unconfirmed' }, { status: 409 }),
  ]
  let dispatches = 0
  t.mock.method(globalThis, 'fetch', async (address: string) => {
    const query = new URL(address, 'http://test').searchParams
    if (query.get('action') === 'catalog') return Response.json({ version: 'mock' })
    if (query.get('action') === 'result') return Response.json({}, { status: 404 })
    return failures[dispatches++]()
  })
  const binding = new SessionBinding('session')
  await binding.refreshCatalog()
  await binding.submit(failures.map((_, index) => exportJob(String(index))))
  assert.deepEqual(binding.snapshot().connection, { status: 'ready', version: 'mock' })
  assert.deepEqual(binding.snapshot().jobs.map(job => job.status), failures.map(() => 'uncertain'))
  await binding.submit([exportJob('another')])
  assert.equal(dispatches, failures.length)
})

test('a rejected retry cannot settle an older attempt whose outcome is unknown', async t => {
  const attempts: string[] = []
  t.mock.method(globalThis, 'fetch', async (address: string) => {
    const query = new URL(address, 'http://test').searchParams
    if (query.get('action') === 'catalog') return Response.json({ version: 'mock' })
    if (query.get('action') === 'result') return Response.json({}, { status: 404 })
    attempts.push(query.get('taskId')!)
    if (attempts.length === 1) throw new TypeError('The first outcome was lost')
    return Response.json({ code: 'docwen_unavailable' }, { status: 503 })
  })
  const binding = new SessionBinding('session')
  await binding.refreshCatalog()
  await binding.submit([exportJob('reply')])
  assert.equal(binding.snapshot().jobs[0].status, 'uncertain')
  await binding.retry()
  assert.deepEqual(binding.snapshot().connection, { status: 'failed', code: 'docwen_unavailable' })
  assert.equal(binding.snapshot().jobs[0].status, 'uncertain')
  assert.deepEqual(attempts, [attempts[0], attempts[0]])
})

for (const [code, status] of [
  ['session_unavailable', 404], ['request_cancelled', 499], ['task_timeout', 504], ['task_busy', 409],
  ['invalid_request', 400], ['file_access_denied', 403], ['input_too_large', 413], ['operation_failed', 422],
] as const) {
  test('retry ' + code + ' cannot discard a published export while session readback is unavailable', async t => {
    const posts: string[] = []
    const dispatched = delayed<void>(), cancelled = delayed<Response>()
    let restored = false
    t.mock.method(globalThis, 'fetch', async (address: string, init: RequestInit) => {
      const query = new URL(address, 'http://test').searchParams
      if (query.get('action') === 'result') {
        assert.equal(query.get('resultId'), posts[0])
        return restored ? Response.json(result(posts[0])) : Response.json({ code: 'session_unavailable' }, { status: 404 })
      }
      if (query.get('action') === 'cancel') {
        assert.equal(JSON.parse(String(init.body)).taskId, posts[0])
        cancelled.resolve(Response.json({ code }, { status }))
        return Response.json({ ok: true })
      }
      assert.equal(query.get('action'), 'run')
      posts.push(query.get('taskId')!)
      if (posts.length === 1) throw new TypeError('Published, then lost the response')
      dispatched.resolve()
      return code === 'request_cancelled' ? cancelled.promise : Response.json({ code }, { status })
    })
    const binding = new SessionBinding('session')
    await binding.submit([exportJob('reply')])
    const original = binding.snapshot().jobs[0]
    assert.equal(original.status, 'uncertain')
    const retry = binding.retry(original.taskId)
    if (code === 'request_cancelled') {
      await dispatched.promise
      await binding.cancel()
    }
    await retry
    const pending = binding.snapshot().jobs[0]
    assert.equal(pending.status, 'uncertain')
    assert.equal(pending.taskId, posts[0])
    assert.deepEqual(pending.intent, original.intent)
    await binding.submit([exportJob('reply')])
    assert.deepEqual(posts, [original.taskId, original.taskId])
    restored = true
    await binding.retry(original.taskId)
    assert.equal(binding.snapshot().jobs[0].status, 'done')
    assert.equal(binding.snapshot().jobs[0].resultId, original.taskId)
    assert.deepEqual(binding.snapshot().results.map(row => row.id), [original.taskId])
    assert.equal(posts.length, 2, 'Recovery must use the saved result without a third POST')
  })
}

test('the task reports a definite busy rejection, an external cancellation, and an unconfirmed saved result', async t => {
  const replies = [
    ['task_timeout', 504], ['task_busy', 409], ['request_cancelled', 499], ['result_already_saved', 409],
  ] as const
  let attempt = 0
  t.mock.method(globalThis, 'fetch', async (address: string) => {
    const query = new URL(address, 'http://test').searchParams
    if (query.get('action') === 'result') return Response.json({}, { status: 404 })
    const [code, status] = replies[attempt++]
    return Response.json({ code }, { status })
  })
  const binding = new SessionBinding('session')
  await binding.submit([exportJob('slow'), exportJob('busy'), exportJob('cancelled'), exportJob('saved')])
  assert.deepEqual(binding.snapshot().jobs.map(job => [job.status, job.error]), [
    ['failed', 'task_timeout'], ['failed', 'task_busy'], ['cancelled', undefined], ['uncertain', 'result_already_saved'],
  ])
})
test('cancelling uses the running session task ID and prevents every undispatched row', async t => {
  const running = delayed<Response>()
  let runId: string | null = null, cancelId: string | undefined, runs = 0
  t.mock.method(globalThis,'fetch', async (address:string,init:RequestInit) => {
    const query = new URL(address,'http://test').searchParams
    assert.equal(query.get('sessionId'),'only-this-session')
    assert.equal(new Headers(init.headers).get('x-docwen-dsh'),'1')
    if (query.get('action') === 'cancel') {
      cancelId = JSON.parse(String(init.body)).taskId
      running.resolve(Response.json({code:'request_cancelled'},{status:499}))
      return Response.json({ok:true})
    }
    if (query.get('action') === 'result') return Response.json({error:'missing'},{status:404})
    runs++; runId=query.get('taskId'); return running.promise
  })
  const binding = new SessionBinding('only-this-session')
  const submitted = binding.submit([exportJob('a'),exportJob('b')])
  await binding.cancel()
  await submitted
  assert.equal(cancelId, runId)
  assert.ok(cancelId)
  assert.equal(runs,1)
  assert.deepEqual(binding.snapshot().jobs.map(j=>j.status),['cancelled','cancelled'])
})

test('PDF merging accepts PDF files in order and rejects layouts without a real conversion route', () => {
  const merge = capability('merge.pdf.documents', [{ role: 'source', min_items: 2, media_types: ['application/pdf'] }])
  assert.equal(compatible(merge, [item('a.pdf'), item('b.ofd')]), false)
  assert.equal(jobsFor(merge, [item('a.pdf'), item('b.pdf')], {}).length, 1)
})
test('completed file rows release their upload references while failed rows remain retryable', async t => {
  let calls=0
  t.mock.method(globalThis,'fetch',async (address:string) => {
    const query = new URL(address, 'http://test').searchParams
    if (query.get('action') === 'result') return Response.json({error:'missing'},{status:404})
    calls++
    return calls === 1 ? Response.json(result(query.get('taskId')!)) : Response.json({error:'failed'},{status:422})
  })
  const first: Item = {...item('a.pdf'),source:{kind:'upload', file:new File(['a'],'a.pdf')}}
  const second: Item = {...item('b.pdf'),source:{kind:'upload', file:new File(['b'],'b.pdf')}}
  const binding=new SessionBinding('s')
  await binding.submit(jobsFor(capability('split.pdf.every_page',[pdf]),[first, second],{}))
  const rows=binding.snapshot().jobs
  assert.deepEqual(rows.map(j => j.intent.action === 'process' ? j.intent.inputs.length : -1),[0,1])
})

test('Word imports select portable image output only when the installed Core supports it', () => {
  const docx = capability('convert.docx.to_markdown', [])
  docx.options_schema = {properties: {
    preserve_resources: {type:'boolean'},
    image_mode: {enum:['file', 'omit']},
    image_link_style: {enum:['wiki_embed', 'markdown_embed'], default:'wiki_embed'},
  }}
  assert.deepEqual(workbenchOptions(docx), {
    preserve_resources:true, image_mode:'file', image_link_style:'markdown_embed',
  })
  assert.deepEqual(workbenchOptions({...docx, capability_id:'validate.markdown'}), {})
  assert.deepEqual(workbenchOptions({...docx, options_schema:{properties:{image_mode:{enum:['omit']}}}}), {})
})

test('a slow saved-results refresh cannot replace a newer successful refresh', async t => {
  const old = delayed<Response>()
  let requests = 0
  t.mock.method(globalThis, 'fetch', async (address: string) => {
    const query = new URL(address, 'http://test').searchParams
    assert.equal(query.get('action'), 'list')
    assert.equal(query.get('sessionId'), 'session')
    return ++requests === 1 ? old.promise : Response.json({ results: [result('new')] })
  })
  const binding = new SessionBinding('session')
  const first = binding.refreshResults()
  await binding.refreshResults()
  assert.deepEqual(binding.snapshot().results.map(row => row.id), ['new'])
  old.resolve(Response.json({ results: [result('old')] }))
  await first
  assert.deepEqual(binding.snapshot().results.map(row => row.id), ['new'])
})

test('a superseded results error cannot appear after a newer refresh succeeds', async t => {
  const old = delayed<Response>()
  let requests = 0
  t.mock.method(globalThis, 'fetch', async () =>
    ++requests === 1 ? old.promise : Response.json({ results: [result('new')] }))
  const binding = new SessionBinding('session')
  const first = binding.refreshResults()
  await binding.refreshResults()
  old.resolve(Response.json({ error: 'Old refresh failed' }, { status: 500 }))
  await first
  assert.equal(binding.snapshot().error, undefined)
})

test('attachment refreshes retain the latest list and ignore superseded errors', async t => {
  const old = delayed<Response>()
  let requests = 0
  t.mock.method(globalThis, 'fetch', async (address: string) => {
    assert.equal(new URL(address, 'http://test').searchParams.get('action'), 'attachments')
    return ++requests === 1 ? old.promise : Response.json([{ id: 'new', name: 'new.docx', mediaType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' }])
  })
  const binding = new SessionBinding('session')
  const signal = new AbortController().signal
  const first = binding.refreshAttachments(signal)
  await binding.refreshAttachments(signal)
  old.resolve(Response.json([{ id: 'old', name: 'old.docx' }]))
  await first
  assert.deepEqual(binding.snapshot().attachments.map(item => item.id), ['new'])

  const stale = delayed<Response>()
  t.mock.method(globalThis, 'fetch', async () => ++requests === 3 ? stale.promise : Response.json([]))
  const previous = binding.refreshAttachments(signal)
  await binding.refreshAttachments(signal)
  stale.resolve(Response.json({ error: 'Old attachment refresh failed' }, { status: 500 }))
  await previous
  assert.deepEqual(binding.snapshot().attachments, [])
  assert.equal(binding.snapshot().error, undefined)
})

test('a superseded active-task failure cannot mask a later successful status', async t => {
  const old = delayed<Response>()
  let requests = 0
  t.mock.method(globalThis, 'fetch', async (address: string) => {
    if (new URL(address, 'http://test').searchParams.get('action') === 'list')
      return Response.json({ results: [] })
    return ++requests === 1 ? old.promise : Response.json({ active: { id: 'current' }, resultRevision: 'initial' })
  })
  const binding = new SessionBinding('session')
  const signal = new AbortController().signal
  const first = binding.refreshActive(signal)
  await binding.refreshActive(signal)
  old.resolve(Response.json({ error: 'Expired status request' }, { status: 500 }))
  await first
  assert.equal(binding.snapshot().active?.id, 'current')
  assert.equal(binding.snapshot().error, undefined)
})

test('status polling is shared by open views, stops when they close, and refreshes on reopening', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const statusSignals: AbortSignal[] = []
  const pending = delayed<Response>()
  let active: { id: string } | null = { id: 'external-task' }
  const drain = () => new Promise<void>(resolve => { setImmediate(resolve) })
  t.mock.method(globalThis, 'fetch', async (address: string, init: RequestInit) => {
    const query = new URL(address, 'http://test').searchParams
    if (query.get('action') === 'list') {
      return Response.json({ results: active ? [] : [result('external-task')] })
    }
    assert.equal(query.get('action'), 'status')
    statusSignals.push(init.signal!)
    if (statusSignals.length === 4) return pending.promise
    return Response.json({ active, resultRevision: active ? 'running' : 'saved' })
  })
  const binding = new SessionBinding('session')
  try {
    const closePanel = binding.watchStatus()
    const closeExport = binding.watchStatus()
    await drain()
    assert.equal(statusSignals.length, 1, 'Opening two views starts just one poll')
    assert.equal(binding.snapshot().active?.id, 'external-task')
    closePanel()
    closePanel()
    t.mock.timers.tick(800)
    await drain()
    assert.equal(statusSignals.length, 2, 'The export window still owns the shared poll')
    assert.equal(statusSignals[1].aborted, false)

    closeExport()
    assert.equal(statusSignals[1].aborted, true)
    active = null
    t.mock.timers.tick(10_000)
    await drain()
    assert.equal(statusSignals.length, 2)
    assert.equal(binding.snapshot().active?.id, 'external-task', 'No view was open when the external task finished')

    const closeReopenedExport = binding.watchStatus()
    await drain()
    assert.equal(statusSignals.length, 3, 'Reopening the export window checks status immediately')
    assert.equal(binding.snapshot().active, null)
    assert.deepEqual(binding.snapshot().results.map(row => row.id), ['external-task'])
    t.mock.timers.tick(6000)
    assert.equal(statusSignals.length, 4)
    binding.dispose()
    assert.equal(statusSignals[3].aborted, true, 'Disposal aborts the in-flight status request')
    pending.resolve(Response.json({ active: { id: 'stale' }, resultRevision: 'late' }))
    await drain()
    closeReopenedExport()
    binding.watchStatus()()
    t.mock.timers.tick(10_000)
    await drain()
    assert.equal(statusSignals.length, 4)
    assert.equal(binding.snapshot().active, null)
  } finally { binding.dispose() }
})

test('a task that finishes between idle polls updates saved results by revision', async t => {
  let revision = 'before', lists = 0
  t.mock.method(globalThis, 'fetch', async (address: string) => {
    const action = new URL(address, 'http://test').searchParams.get('action')
    if (action === 'status') return Response.json({ active: null, resultRevision: revision })
    assert.equal(action, 'list')
    lists++
    return Response.json({ results: [result(revision)] })
  })
  const binding = new SessionBinding('session')
  const signal = new AbortController().signal
  await binding.refreshActive(signal)
  revision = 'after'
  await binding.refreshActive(signal)
  await binding.refreshActive(signal)
  assert.equal(binding.snapshot().active, null)
  assert.deepEqual(binding.snapshot().results.map(row => row.id), ['after'])
  assert.equal(lists, 2)
})

test('saved results keep a continuous history after new items and an external deletion', async t => {
  const row = (time: number) => [time, result('item-' + time)] as const
  let rows = [row(8), row(7), row(6), row(5), row(4), row(3), row(2), row(1)]
  let resultRevision = 'before'
  t.mock.method(globalThis, 'fetch', async (address: string) => {
    const query = new URL(address, 'http://test').searchParams
    if (query.get('action') === 'status') return Response.json({ active: null, resultRevision })
    assert.equal(query.get('action'), 'list')
    const before = query.get('before')
    const start = before ? rows.findIndex(([time, row]) => before === String(time) + ':' + row.id) + 1 : 0
    if (before) assert.ok(start > 0, 'use a real cursor from the current page')
    const last = rows[start + 1]
    const next = last && rows[start + 2] ? String(last[0]) + ':' + last[1].id : undefined
    return Response.json({ results: rows.slice(start, start + 2).map(([, row]) => row), next })
  })
  const binding = new SessionBinding('session')
  const signal = new AbortController().signal
  await binding.refreshActive(signal)
  await binding.moreResults()
  assert.deepEqual(binding.snapshot().results.map(row => row.id), ['item-8', 'item-7', 'item-6', 'item-5'])
  rows = [row(11), row(10), row(9), ...rows.filter(([time]) => time !== 5)]
  resultRevision = 'after'
  await binding.refreshActive(signal)
  assert.deepEqual(binding.snapshot().results.map(row => row.id), [
    'item-11', 'item-10', 'item-9', 'item-8', 'item-7', 'item-6', 'item-4', 'item-3',
  ])
  await binding.moreResults()
  assert.deepEqual(binding.snapshot().results.slice(-3).map(row => row.id), ['item-3', 'item-2', 'item-1'])
})

test('result polling does not interrupt a page requested by the user', async t => {
  const older = delayed<Response>()
  let resultRevision = 'before', headFetches = 0
  t.mock.method(globalThis, 'fetch', async (address: string) => {
    const query = new URL(address, 'http://test').searchParams
    if (query.get('action') === 'status') return Response.json({ active: null, resultRevision })
    if (query.has('before')) return older.promise
    headFetches++
    return Response.json({ results: [result('recent')], next: '2:recent' })
  })
  const binding = new SessionBinding('session')
  const signal = new AbortController().signal
  await binding.refreshActive(signal)
  const more = binding.moreResults()
  resultRevision = 'after'
  await binding.refreshActive(signal)
  assert.equal(headFetches, 1)
  older.resolve(Response.json({ results: [result('old')], next: '1:old' }))
  await more
  assert.deepEqual(binding.snapshot().results.map(row => row.id), ['recent', 'old'])
  await binding.refreshActive(signal)
  assert.equal(headFetches, 2)
  assert.deepEqual(binding.snapshot().results.map(row => row.id), ['recent', 'old'])
})

test('a failed saved-results fetch does not acknowledge the revision', async t => {
  let lists = 0
  t.mock.method(globalThis, 'fetch', async (address: string) => {
    if (new URL(address, 'http://test').searchParams.get('action') === 'status')
      return Response.json({ active: null, resultRevision: 'same' })
    if (++lists === 1) return Response.json({ error: 'Private system details', code: 'untrusted_code' }, { status: 500 })
    return Response.json({ results: [result('saved')] })
  })
  const binding = new SessionBinding('session')
  const signal = new AbortController().signal
  await binding.refreshActive(signal)
  assert.equal(binding.snapshot().error, 'operation_failed')
  await binding.refreshActive(signal)
  await binding.refreshActive(signal)
  assert.deepEqual(binding.snapshot().results.map(row => row.id), ['saved'])
  assert.equal(binding.snapshot().error, undefined)
  assert.equal(lists, 2)
})

test('connection checks expose the version and classify retry failures without raw errors', async t => {
  const first = delayed<Response>()
  let requests = 0
  t.mock.method(globalThis, 'fetch', async (address: string) => {
    assert.equal(new URL(address, 'http://test').searchParams.get('action'), 'catalog')
    if (++requests === 1) return first.promise
    return Response.json({ code: 'docwen_not_found', error: 'Private executable path' }, { status: 404 })
  })
  const binding = new SessionBinding('owner')
  assert.deepEqual(binding.snapshot().connection, { status: 'idle' })
  const checking = binding.refreshCatalog()
  const remount = binding.refreshCatalog()
  assert.deepEqual(binding.snapshot().connection, { status: 'checking' })
  first.resolve(Response.json({ version: '0.24.2', capabilities: [], templates: [], numberingSchemes: [], optimizations: [] }))
  await Promise.all([checking, remount])
  assert.deepEqual(binding.snapshot().connection, { status: 'ready', version: '0.24.2' })
  assert.equal(requests, 1)
  await binding.refreshCatalog(true)
  assert.deepEqual(binding.snapshot().connection, { status: 'failed', code: 'docwen_not_found' })
  assert.equal(binding.snapshot().catalog, undefined)
  assert.equal(binding.snapshot().error, undefined)
})

test('saved-results refreshes cannot overwrite completed actions or reappear in a switched session', async t => {
  const original = delayed<Response>()
  const afterCompletion = delayed<Response>()
  let firstLists = 0
  let finishedId = ''
  t.mock.method(globalThis, 'fetch', async (address: string) => {
    const query = new URL(address, 'http://test').searchParams
    const session = query.get('sessionId')
    const action = query.get('action')
    if (session === 'one' && action === 'list') {
      return ++firstLists === 1 ? original.promise : afterCompletion.promise
    }
    if (session === 'one' && action === 'run') {
      finishedId = query.get('taskId') ?? ''
      assert.ok(finishedId)
      return Response.json(result(finishedId))
    }
    assert.equal(session, 'two')
    assert.equal(action, 'list')
    return Response.json({ results: [result('other-session')] })
  })
  const first = new SessionBinding('one')
  const startedBeforeAction = first.refreshResults()
  await first.submit([exportJob('finished')])
  original.resolve(Response.json({ results: [result('obsolete')] }))
  await startedBeforeAction
  assert.deepEqual(first.snapshot().results.map(row => row.id), [finishedId])

  const switchSignal = new AbortController()
  const closingPanel = first.refreshResults(switchSignal.signal)
  switchSignal.abort()
  const second = new SessionBinding('two')
  await second.refreshResults()
  afterCompletion.resolve(Response.json({ results: [result('old-view')] }))
  await closingPanel
  assert.deepEqual(first.snapshot().results.map(row => row.id), [finishedId])
  assert.deepEqual(second.snapshot().results.map(row => row.id), ['other-session'])
})

test('a remounted panel can submit its original ordered files and options only in the owning session', async t => {
  const binding = new SessionBinding('owner')
  const source: Item = { ...item('local.pdf'), source: { kind: 'upload', file: new File(['original bytes'], 'local.pdf') } }
  const merged = capability('merge.pdf.documents', [{ role: 'source', min_items: 2, media_types: ['application/pdf'] }])
  let notifications = 0
  const unmount = binding.subscribe(() => { notifications++ })
  binding.updateWorkbench({ items: [item('second.pdf'), source], path: 'unfinished/path', selected: merged.capability_id,
    options: { pages: [3, 1], offset_range: '2-4' }, optionDrafts: { pages: '3, 1' }, preview: source.key })
  binding.updateResultView('saved', { expanded: true, sectionIndex: 2, imageId: 'picture' })
  binding.updateExportOptions('combined', { template_name: 'chosen-template', proofread: {} })
  binding.updateExportOptionDrafts('combined', { wiki_links: '[{"unfinished":' })
  unmount()
  const before = notifications
  binding.updateResultView('saved', { sectionIndex: 1 })
  assert.equal(notifications, before, 'unmounted views must be unsubscribed')
  // A new component subscribes to the same session; no file input can reconstruct
  // this browser File after a remount, so the stored draft must retain its bytes.
  const remounted = binding.snapshot()
  assert.equal(remounted.workbench.path, 'unfinished/path')
  assert.equal(remounted.workbench.preview, source.key)
  assert.deepEqual(remounted.workbench.optionDrafts, { pages: '3, 1' })
  assert.deepEqual(remounted.resultViews.saved, { expanded: true, sectionIndex: 1, imageId: 'picture' })
  assert.equal(remounted.exportOptions.combined.template_name, 'chosen-template')
  assert.deepEqual(remounted.exportOptionDrafts.combined, { wiki_links: '[{"unfinished":' })
  assert.deepEqual(new SessionBinding('other').snapshot().workbench.items, [])
  assert.deepEqual(new SessionBinding('other').snapshot().resultViews, {})
  assert.deepEqual(new SessionBinding('other').snapshot().exportOptionDrafts, {})
  let posted = false
  t.mock.method(globalThis, 'fetch', async (address: string, init: RequestInit) => {
    const query = new URL(address, 'http://test').searchParams
    assert.equal(query.get('sessionId'), 'owner')
    assert.equal(query.get('action'), 'run')
    assert.ok(init.body instanceof FormData)
    const request = JSON.parse(String(init.body.get('intent')))
    assert.equal(request.capabilityId, merged.capability_id)
    assert.deepEqual(request.sources, [{ kind: 'workspace', path: 'second.pdf' }, { kind: 'upload', field: 'file1', name: 'local.pdf' }])
    assert.deepEqual(request.options, { pages: [3, 1], offset_range: '2-4' })
    assert.equal(await (init.body.get('file1') as File).text(), 'original bytes')
    posted = true
    return Response.json(result(query.get('taskId')!))
  })
  await binding.submit(jobsFor(merged, remounted.workbench.items, remounted.workbench.options))
  assert.ok(posted)
  assert.equal(binding.snapshot().jobs[0].status, 'done')
  binding.dispose()
  assert.deepEqual(binding.snapshot().workbench.items, [], 'plugin disposal must release retained browser Files')
  assert.deepEqual(binding.snapshot().resultViews, {})
  assert.deepEqual(binding.snapshot().exportOptions, {})
  assert.deepEqual(binding.snapshot().workbench.optionDrafts, {})
  assert.deepEqual(binding.snapshot().exportOptionDrafts, {})
  binding.updateWorkbench({ items: [source] })
  assert.deepEqual(binding.snapshot().workbench.items, [], 'disposed bindings cannot reacquire draft files')
})

test('deletion clears only the confirmed result’s view, preview and selected files', async t => {
  const binding = new SessionBinding('owner')
  binding.updateResultView('one', { expanded: true, sectionIndex: 3 })
  binding.updateResultView('two', { expanded: true, sectionIndex: 1 })
  const first = { ...item('one.md'), source: { kind: 'result' as const, resultId: 'one', artifactId: 'md' } }
  const second = { ...item('two.md'), source: { kind: 'result' as const, resultId: 'two', artifactId: 'md' } }
  const other = item('workspace.md')
  binding.updateWorkbench({ items: [first, second, other], preview: first.key, path: 'draft.md' })
  let allowed = false
  t.mock.method(globalThis, 'fetch', async (_address: string, init: RequestInit) => {
    assert.deepEqual(JSON.parse(String(init.body)), { resultId: 'one' })
    return Response.json({ ok: allowed, warning: 'cleanup_pending' })
  })
  await binding.remove('one')
  assert.equal(binding.snapshot().resultViews.one.sectionIndex, 3)
  assert.deepEqual(binding.snapshot().workbench.items, [first, second, other])
  assert.equal(binding.snapshot().workbench.preview, first.key)
  allowed = true
  await binding.remove('one')
  assert.equal(binding.snapshot().cleanupPending, true)
  assert.equal(binding.snapshot().resultViews.one, undefined)
  assert.deepEqual(binding.snapshot().workbench.items, [second, other])
  assert.equal(binding.snapshot().workbench.preview, '')
  assert.equal(binding.snapshot().workbench.path, 'draft.md')
  assert.equal(binding.snapshot().resultViews.two.sectionIndex, 1)
})

test('Chinese product name follows the active script without changing the panel name', async () => {
  const { chineseName } = await import('../src/client-model.js')
  assert.equal(chineseName('DocWen · 博文简记', 'zh-CN'), 'DocWen · 博文简记')
  for (const locale of ['zh-Hant', 'zh-TW', 'zh_HK', 'zh-Hant-MO']) {
    assert.equal(chineseName('DocWen · 博文简记', locale), 'DocWen · 博文簡記')
    assert.equal(chineseName('DocWen', locale), 'DocWen')
  }
})
