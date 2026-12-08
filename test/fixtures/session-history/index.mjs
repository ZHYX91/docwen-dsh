import { createHash, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import path from 'node:path'

export const name = 'docwen-test-history'
export const inject = ['sessions', 'attachments', 'connection', 'agents', 'tools', 'sessionQuery']

// Only installed into a disposable test profile. Use DSH's session and attachment
// stores so downstream consumers see committed events and a real stored image.
const redPng =
  'iVBORw0KGgoAAAANSUhEUgAAAAYAAAAGCAIAAABvrngfAAAAEklEQVR4nGP8z4AOmDBEqCoEAHOtAQvMuQmAAAAAAElFTkSuQmCC'

function appendReply(session, turn, markdown, userContent) {
  const messageId = randomUUID()
  session.append('turn/start', { turn })
  session.append('user/message', {
    id: randomUUID(), role: 'user', source: { kind: 'user' }, content: userContent,
  }, { surfaceOp: 'append' })
  session.append('step/start', { turn, step: 1 })
  session.append('assistant/message', {
    turn, step: 1,
    stream: [{ type: 'text-chunks', time0: Date.now(), index: 0, dt: [], texts: [markdown] }],
    message: {
      id: messageId, role: 'assistant', source: { kind: 'model', provider: 'fixture', model: 'fixture' },
      content: [{ type: 'text', text: markdown }],
    },
  }, { surfaceOp: 'append' })
  session.append('step/end', { turn, step: 1 })
  session.append('turn/end', { turn, reason: { kind: 'completed' } })
  return messageId
}

export function apply(ctx) {
  const sessionId = process.env.DOCWEN_SMOKE_SESSION
  if (!sessionId) return
  let seeded = false
  let draftSeeded = false
  let combinedSeeded = false
  let replyId
  // Exercise the installed tool executor at an open turn without a provider account.
  const stopToolProbe = ctx.connection.fetch.register({
    path: '/api/docwen-smoke-tool',
    methods: ['POST'],
    requestBody: 'buffered',
    async fetch(request) {
      const agent = ctx.agents.get(sessionId)
      if (!agent || !replyId) return new Response(null, { status: 409 })
      const callId = 'docwen-test-' + randomUUID()
      const session = agent.session
      const scenario = new URL(request.url, 'http://localhost').searchParams.get('case')
      const processCases = {
        split: { turn: 3, capabilityId: 'split.pdf.every_page', path: 'two-pages.pdf' },
        tables: { turn: 4, capabilityId: 'convert.markdown_tables.to_csv', path: 'two-tables.md' },
      }
      const operation = Object.hasOwn(processCases, scenario) ? processCases[scenario] : undefined
      const turn = operation?.turn ?? 2
      const options = operation
        ? { action: 'process', capabilityId: operation.capabilityId, sources: [{ kind: 'workspace', path: operation.path }], options: {} }
        : { action: 'export', messageIds: [replyId], options: {} }
      session.append('turn/start', { turn })
      try {
        const batch = await ctx.tools.execute({
          agent,
          signal: request.signal,
          calls: [
            {
              type: 'tool-call',
              id: callId,
              name: 'docwen',
              arguments: JSON.stringify(options),
            },
          ],
        })
        const { events } = await ctx.sessionQuery.readSession(sessionId)
        const presentations = events.filter(
          (e) => e.type === 'deliverables/presented' && e.data.callId === callId,
        )
        return Response.json({
          successful: batch.results.length === 1 && batch.results[0].result.isError === false,
          deliveries: await Promise.all(presentations.map(async (e) => ({
            turn: e.data.turn, count: e.data.files.length,
            ...(operation ? { files: await Promise.all(e.data.files.map(async (file) => ({
              name: path.basename(file.path),
              sha256: createHash('sha256').update(await readFile(file.path)).digest('hex'),
            }))) } : {}),
          }))),
        })
      } finally {
        session.append('turn/end', { turn, reason: { kind: 'completed' } })
      }
    },
  })
  ctx.effect(() => stopToolProbe, 'Release the test tool-execution route')
  const unregister = ctx.connection.fetch.register({
    path: '/api/docwen-smoke-seed',
    methods: ['POST'],
    requestBody: 'buffered',
    async fetch(request) {
      const params = new URL(request.url, 'http://localhost').searchParams
      const combinedSessionId = params.get('combinedSessionId')
      if (combinedSessionId !== null) {
        const combined = ctx.sessions.get(combinedSessionId)
        if (!seeded || combinedSeeded || !combined || combinedSessionId === sessionId)
          return new Response(null, { status: 409 })
        combinedSeeded = true
        const first = [
          '---', 'title: Combined report', "summary: 'Literal example ![Cover](missing-metadata-image.png)'", '---', '',
          '# First combined reply', '', '[First link][source] and a footnote.[^footnote:1]', '',
          '[source]: https://example.invalid/docwen-first', '', '[^1]: First reply note.', '',
          '![Markdown chart](figure\\#notes.png', ' =30x15)', '',
          '![[figure\\#notes.png|Wiki chart|20x10]]', '',
          '![Angle chart](<a chart.png> =26x13)', '',
          '~~~text', 'A code example with an implicit end.',
        ].join('\n')
        const second = [
          '---', 'title: Second reply metadata only', 'cover: ![[missing-second-cover.png]]', '...', '',
          '####### Second combined reply', '', '[Second link][source] and a footnote.[^1]', '',
          '[source]: https://example.invalid/docwen-second', '', '[^1]: Second reply note.',
        ].join('\n')
        return Response.json({
          messageIds: [
            appendReply(combined, 1, first, [{ type: 'text', text: 'Provide the first reply.' }]),
            appendReply(combined, 2, second, [{ type: 'text', text: 'Provide the next reply.' }]),
          ],
        })
      }
      const draftSessionId = params.get('draftSessionId')
      if (draftSessionId !== null) {
        const draft = ctx.sessions.get(draftSessionId)
        if (!seeded || draftSeeded || !draft || draftSessionId === sessionId)
          return new Response(null, { status: 409 })
        draftSeeded = true
        // Reveal the conversation view in the host UI without creating an assistant action.
        // Appending directly to the test log keeps the model and agent inbox out of this case.
        draft.append('turn/start', { turn: 1 })
        draft.append('user/message', {
          id: randomUUID(), role: 'user', source: { kind: 'user' },
          content: [{ type: 'text', text: 'Test session with no assistant replies.' }],
        }, { surfaceOp: 'append' })
        draft.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
        return Response.json({ sessionId: draftSessionId })
      }
      const session = ctx.sessions.get(sessionId)
      if (seeded || !session) return new Response(null, { status: 409 })
      seeded = true
      const [attachment, cover] = await ctx.attachments.saveImages([
        { data: Buffer.from(redPng, 'base64'), mediaType: 'image/png', name: 'session.png' },
        { data: Buffer.from(redPng, 'base64'), mediaType: 'image/png', name: 'Chapter 1: Draft.png' },
      ])
      if (attachment.attachmentId !== cover.attachmentId || attachment.name !== 'session.png' || cover.name !== 'Chapter 1: Draft.png') {
        throw new Error('The installed host did not preserve both names for one attachment ID.')
      }
      const linkedNote = await ctx.attachments.saveFile({
        name: 'linked-note.md', data: Buffer.from('# Attached note\n\n![Session](session.png)\n\n![[images/Chapter 1: Draft.png]]'),
      })
      const ambiguousNote = await ctx.attachments.saveFile({
        name: 'ambiguous-note.md', data: Buffer.from('# Ambiguous note\n\n![First](a/session.png)\n\n![Second](b/session.png)'),
      })
      const markdown = [
        '# Release review',
        '',
        'The historic reply includes two pictures.',
        '',
        'Pairing witness （',
        '',
        '![Session](dsh-attachment:' + attachment.attachmentId + ')',
        '',
        '![Workspace](figure.png)',
        '',
        '# Follow-up',
        '',
        'The second section.',
      ].join('\n')
      replyId = appendReply(session, 1, markdown, [
        { type: 'text', text: 'Review these images.' },
        { type: 'image', attachment },
        { type: 'image', attachment: cover },
        { type: 'file', attachment: linkedNote },
        { type: 'file', attachment: ambiguousNote },
      ])
      return Response.json({ messageId: replyId })
    },
  })
  ctx.effect(() => unregister, 'Release the test fixture route')
}
