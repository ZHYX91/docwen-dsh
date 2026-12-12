import { writeFileSync } from 'node:fs'
import path from 'node:path'
// A byte-framed peer for cross-process transport tests, never an installed DocWen.
const mode = process.argv[2]
let input = Buffer.alloc(0)
function send(message) {
  const body = Buffer.from(JSON.stringify({ jsonrpc: '2.0', ...message }))
  process.stdout.write(Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`), body]))
}
const { hello, cap, plan, finish } = JSON.parse(process.argv[3])
let root
function request({ id, method, params }) {
  if (method === 'initialize') return send({ id, result: hello })
  if (method === 'capability/list') return send({ id, result: { capabilities: [cap] } })
  if (method === 'task/plan') {
    root = params.output.staging_root.path
    return send({ id, result: plan })
  }
  if (method !== 'task/execute') throw new Error('Unexpected fixture request.')
  send({ id, result: { state: 'accepted', task_id: 'task.1' } })
  writeFileSync(path.join(root, 'result.pdf'), 'x')
  send(finish)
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
  if (mode === 'duplicate') send(finish)
  else if (mode === 'truncated') process.stdout.write('Content-Length: 25\r\n\r\n{"jsonrpc":')
})
