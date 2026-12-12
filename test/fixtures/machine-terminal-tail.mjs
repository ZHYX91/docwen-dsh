// A byte-framed peer for cross-process transport tests, never an installed DocWen.
const mode = process.argv[2]
let input = Buffer.alloc(0)
function send(message) {
  const body = Buffer.from(JSON.stringify({ jsonrpc: '2.0', ...message }))
  process.stdout.write(Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`), body]))
}
const completed = sequence => ({ method: 'task/completed',
  params: { task_id: 'task.1', sequence, bundle: {}, diagnostics: [] } })
function request({ id, method }) {
  if (method === 'initialize') return send({ id, result: {
    protocol: { name: 'docwen.machine', major: 2, minor: 0 }, server: { name: 'DocWen', version: '0.24.2' },
    artifact_bundle_schema: 'docwen.artifact_bundle.v3',
  } })
  if (method === 'capability/list') return send({ id, result: { capabilities: [
    { capability_id: 'merge.pdf.documents', availability: 'available', options_schema: { properties: {} } },
  ] } })
  if (method === 'task/plan') return send({ id, result: { plan_id: 'p', capability_id: 'merge.pdf.documents' } })
  if (method !== 'task/execute') throw new Error('Unexpected fixture request.')
  send({ id, result: { state: 'accepted', task_id: 'task.1' } })
  send(completed(1))
}
process.stdin.on('data', chunk => {
  input = Buffer.concat([input, chunk])
  for (;;) {
    const end = input.indexOf('\r\n\r\n')
    if (end < 0) return
    const match = /^Content-Length: ([1-9]\d*)$/.exec(input.subarray(0, end).toString('ascii'))
    if (!match) throw new Error('Invalid fixture request framing.')
    const length = Number(match[1])
    if (input.length < end + 4 + length) return
    const message = JSON.parse(input.subarray(end + 4, end + 4 + length))
    input = input.subarray(end + 4 + length)
    request(message)
  }
})
process.stdin.on('end', () => {
  // Write only after the client has accepted the result and closed its input.
  // This exercises the OS pipe and final process-exit window, not only one buffer.
  if (mode === 'duplicate') send(completed(2))
  else if (mode === 'truncated') process.stdout.write('Content-Length: 25\r\n\r\n{"jsonrpc":')
})
