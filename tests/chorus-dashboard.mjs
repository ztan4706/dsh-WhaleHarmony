// Chorus 1.1.0 phase 2 tests: activity state store, transcript helpers, cross-host watch
// validation, panel/peer read endpoints and SSE fan-out. Node built-ins only.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'whaleharmony-dashboard-'))
process.env.DSH_HOME = TMP
const STORE_DIR = path.join(TMP, 'storages', 'dsh-peer')
const SETTINGS_FILE = path.join(STORE_DIR, 'settings.json')
const WORKSPACE = path.join(TMP, 'host-a')
fs.mkdirSync(STORE_DIR, { recursive: true })
fs.mkdirSync(WORKSPACE, { recursive: true })
fs.writeFileSync(SETTINGS_FILE, JSON.stringify({ allowWorkspaces: [WORKSPACE] }, null, 2) + '\n', 'utf8')

const { apply } = await import('../index.js')
const stateMod = await import('../chorus-state.js')
const watch = await import('../chorus-watch.js')

const TOKEN = 'dashboard-test-token-123456'
const SESSION_A = 'session-dash-a'
const SESSION_B = 'session-dash-b'
const SESSION_C = 'session-dash-c'
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function freePort() {
  return new Promise((resolve, reject) => {
    const s = http.createServer()
    s.once('error', reject)
    s.listen(0, '127.0.0.1', () => {
      const port = s.address().port
      s.close(() => resolve(port))
    })
  })
}

async function waitFor(fn, timeoutMs = 4000) {
  const end = Date.now() + timeoutMs
  let last = null
  while (Date.now() < end) {
    try {
      last = await fn()
      if (last) return last
    } catch (err) {
      last = err
    }
    await sleep(50)
  }
  return last
}

// ------------------------------------------------------------------ unit: state store
test('state store: priority, pauses, wait kinds, TTL and restart', () => {
  let nowMs = 1_000_000
  const store = stateMod.createChorusStateStore({ now: () => nowMs, ttlMs: 15000 })
  assert.equal(store.snapshot('s1').state, 'unknown')
  assert.equal(store.snapshot('s1').stale, true)

  store.setInitial('s1', 'running')
  assert.equal(store.snapshot('s1').state, 'thinking')
  store.recordAgentStatus({ agent: { id: 's1' }, status: 'running' })
  assert.equal(store.snapshot('s1').state, 'thinking')

  store.recordAssistantStream({ agent: { id: 's1' }, frame: { type: 'chunk', chunk: { type: 'reasoning-delta', text: 'hmm' } } })
  assert.equal(store.snapshot('s1').state, 'thinking')
  store.recordAssistantStream({ agent: { id: 's1' }, frame: { type: 'chunk', chunk: { type: 'text-delta', text: 'hi' } } })
  assert.equal(store.snapshot('s1').state, 'streaming')
  store.recordAssistantStream({ agent: { id: 's1' }, frame: { type: 'end' } })
  assert.equal(store.snapshot('s1').state, 'thinking')

  nowMs += 10
  store.recordSessionEvent('s1', { type: 'tool/call', seq: 5, data: { callId: 'c1', name: 'pwsh' } })
  assert.equal(store.snapshot('s1').state, 'tool')
  assert.equal(store.snapshot('s1').detail.toolName, 'pwsh')

  store.recordAgentPaused({ agent: { id: 's1' }, id: 'p1' })
  store.recordAgentPaused({ agent: { id: 's1' }, id: 'p2' })
  assert.equal(store.snapshot('s1').state, 'waiting')
  assert.equal(store.snapshot('s1').detail.waitKind, null)
  store.markRequest('s1', 'approval', 1)
  assert.equal(store.snapshot('s1').detail.waitKind, 'approval')
  store.markRequest('s1', 'approval', -1)
  store.markRequest('s1', 'question', 1)
  assert.equal(store.snapshot('s1').detail.waitKind, 'question')
  store.markRequest('s1', 'question', -1)

  store.recordAgentResumed({ agent: { id: 's1' }, id: 'p1' })
  assert.equal(store.snapshot('s1').state, 'waiting', 'overlapping pause keeps waiting')
  store.recordAgentResumed({ agent: { id: 's1' }, id: 'p2' })
  assert.equal(store.snapshot('s1').state, 'tool', 'tool call survives waiting')

  store.recordSessionEvent('s1', { type: 'tool/result', seq: 6, data: { callId: 'c1' } })
  assert.equal(store.snapshot('s1').state, 'thinking')
  store.recordAgentStatus({ agent: { id: 's1' }, status: 'idle' })
  assert.equal(store.snapshot('s1').state, 'idle')

  store.recordAgentPaused({ agent: { id: 's1' }, id: 'p3' })
  store.recordSessionEvent('s1', { type: 'turn/end', seq: 7, data: {} })
  assert.equal(store.snapshot('s1').state, 'waiting', 'turn/end does not clear pauses')

  nowMs += 16000
  const stale = store.snapshot('s1')
  assert.equal(stale.state, 'unknown')
  assert.equal(stale.stale, true)

  const restarted = stateMod.createChorusStateStore({ now: () => nowMs })
  assert.equal(restarted.snapshot('s1').state, 'unknown', 'restart never assumes idle')
})

test('state store: bounded table and missing status stays unknown', () => {
  const store = stateMod.createChorusStateStore({ maxSessions: 3 })
  for (const id of ['a', 'b', 'c', 'd']) store.recordAgentStatus({ agent: { id }, status: 'running' })
  assert.equal(store.size(), 3)
  assert.equal(store.has('a'), false)
  assert.equal(store.has('d'), true)
  assert.equal(store.snapshot('a').state, 'unknown')
})

test('state store: real tool/result shape pairs through message.toolCallId (out of order)', () => {
  const store = stateMod.createChorusStateStore()
  store.recordAgentStatus({ agent: { id: 's' }, status: 'running' })
  store.recordSessionEvent('s', { type: 'tool/call', seq: 1, data: { callId: 'c1', name: 'read' } })
  store.recordSessionEvent('s', { type: 'tool/call', seq: 2, data: { callId: 'c2', name: 'pwsh' } })
  assert.equal(store.snapshot('s').state, 'tool')
  store.recordSessionEvent('s', { type: 'tool/result', seq: 3, data: { message: { toolCallId: 'c2' } } })
  assert.equal(store.snapshot('s').state, 'tool')
  assert.equal(store.snapshot('s').detail.toolName, 'read', 'c2 completes first; c1 remains the active call')
  store.recordSessionEvent('s', { type: 'tool/result', seq: 4, data: { message: { toolCallId: 'c1' } } })
  assert.equal(store.snapshot('s').state, 'thinking')
})

// ------------------------------------------------------------------ unit: watch helpers
test('watch helpers: authorization, seq/limit and transcript wording', () => {
  const groups = [
    {
      id: 'team',
      name: 'Team',
      members: [
        { kind: 'local', sessionId: 'local-1' },
        { kind: 'peer', peer: 'peer-a', sessionId: 'remote-1' },
      ],
    },
  ]
  const ok = watch.authorizePeerWatch(groups, { groupId: 'team', from: 'peer-a', fromSession: 'remote-1' })
  assert.equal(ok.ok, true)
  assert.equal(watch.authorizePeerWatch(groups, { groupId: 'bad id', from: 'peer-a', fromSession: 'remote-1' }).status, 400)
  assert.equal(watch.authorizePeerWatch(groups, { groupId: 'missing', from: 'peer-a', fromSession: 'remote-1' }).status, 404)
  assert.equal(watch.authorizePeerWatch(groups, { groupId: 'team', from: 'peer-a', fromSession: 'wrong' }).status, 403)
  assert.equal(
    watch.authorizePeerWatch(groups, { groupId: 'team', from: 'peer-a', fromSession: 'remote-1', sessionId: 'remote-1' }).status,
    404,
  )
  assert.equal(
    watch.authorizePeerWatch(groups, { groupId: 'team', from: 'peer-a', fromSession: 'remote-1', sessionId: 'local-1' }).ok,
    true,
  )
  assert.equal(watch.parseSeqParam('').value, null)
  assert.equal(watch.parseSeqParam('5').value, 5)
  assert.equal(watch.parseSeqParam('-1').ok, false)
  assert.equal(watch.parseSeqParam('abc').ok, false)
  assert.equal(watch.transcriptLimit(undefined), 20)
  assert.equal(watch.transcriptLimit(99), 20)
  assert.equal(watch.transcriptLimit(0), 20)

  // Real 0.4.1-alpha.1 shape: user/message data IS the UserMessage ({ id, role, content, source? }).
  const events = [
    {
      type: 'user/message',
      seq: 1,
      time: 1000,
      data: { id: 'u1', role: 'user', content: [{ type: 'text', text: 'hello' }], source: 'user' },
    },
    {
      type: 'assistant/message',
      seq: 2,
      time: 2000,
      data: {
        message: {
          content: [
            { type: 'reasoning', text: 'SECRET REASONING' },
            { type: 'text', text: 'answer' },
            { type: 'tool-call', id: 'c1', name: 'read', arguments: '{}' },
          ],
        },
      },
    },
    { type: 'user/message', seq: 3, time: 3000, data: { id: 'u2', role: 'user', content: 'next', source: 'user' } },
  ]
  const all = watch.extractSegments(events)
  assert.equal(all.length, 4)
  assert.equal(all[0].role, 'user')
  assert.equal(all[0].text, 'hello', 'real user/message content is on data.content')
  assert.equal(all[3].role, 'user')
  assert.equal(all[3].text, 'next')
  assert.equal(all.some((s) => s.role === 'reasoning' || /SECRET/.test(s.text || '')), false, 'reasoning never extracted')
  assert.equal(all.find((s) => s.role === 'tool').toolName, 'read')
  assert.equal(all[0].at, new Date(1000).toISOString())
  // Legacy nested fixture (older logs) still extracts.
  const legacy = watch.extractSegments([
    { type: 'user/message', seq: 1, time: 1000, data: { message: { content: [{ type: 'text', text: 'legacy' }] } } },
  ])
  assert.deepEqual(legacy.map((s) => s.text), ['legacy'])

  const since = watch.buildTranscript(events, { sinceSeq: 1, limit: 2 })
  assert.deepEqual(since.segments.map((s) => s.text), ['answer', 'read'])
  assert.equal(since.hasMore, true)
  assert.equal(since.nextSeq, 2)
  const before = watch.buildTranscript(events, { beforeSeq: 3, limit: 2 })
  assert.deepEqual(before.segments.map((s) => s.text), ['answer', 'read'])
  assert.equal(before.hasMore, true)
  const latest = watch.buildTranscript(events, { limit: 1 })
  assert.deepEqual(latest.segments.map((s) => s.text), ['next'])
  const huge = watch.buildTranscript(
    [{ type: 'assistant/message', seq: 1, data: { message: { content: [{ type: 'text', text: 'x'.repeat(200000) }] } } }],
    { limit: 1 },
  )
  assert.equal(huge.truncated, true)
  assert.ok(Buffer.byteLength(JSON.stringify(huge.segments), 'utf8') <= 64 * 1024)

  const frame = watch.sseFrame('snapshot', { ok: true }, 3)
  assert.match(frame, /id: 3\nevent: snapshot\ndata: \{"ok":true\}\n\n/)
  assert.match(watch.sseFrame('update', { ok: true }), /^event: update\ndata: /)

  const bigMembers = Array.from({ length: 50 }, (_, i) => ({
    sessionId: 'session-' + i,
    title: 't'.repeat(3000),
    preview: { text: 'x'.repeat(240) },
  }))
  const rawFrame = watch.sseFrame('snapshot', { ok: true, groupId: 'g', asOf: 'x', members: bigMembers })
  assert.ok(Buffer.byteLength(rawFrame, 'utf8') > 64 * 1024)
  const bounded = watch.boundSseFrame('snapshot', { ok: true, groupId: 'g', asOf: 'x', members: bigMembers }, 1)
  assert.ok(Buffer.byteLength(bounded, 'utf8') <= 64 * 1024)
  assert.match(bounded, /trimmed/)
  const hugeMembers = Array.from({ length: 50 }, (_, i) => ({ sessionId: 's'.repeat(3000) + i, title: 't', preview: null }))
  const fallback = watch.boundSseFrame(
    'snapshot',
    { ok: true, groupId: 'g'.repeat(200000), asOf: 'a'.repeat(200000), members: hugeMembers },
    1,
  )
  assert.ok(Buffer.byteLength(fallback, 'utf8') <= 64 * 1024)
  assert.match(fallback, /"members":\[\]/)
})

// ------------------------------------------------------------------ integration harness
const cleanup = []

async function startWatchPeer({ name, features = { directed: true, links: true, linkCreate: true, topics: true, chorus: true, chorusWatch: true }, sessions = [], activityMembers = [] }) {
  const sseClients = new Set()
  const transcriptCalls = []
  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://peer.invalid')
    const send = (code, body) => {
      res.writeHead(code, { 'content-type': 'application/json' })
      res.end(JSON.stringify(body))
    }
    if (req.method === 'GET' && url.pathname === '/hello') {
      return send(200, { ok: true, name, version: '1.1.0', sessions: sessions.length, features, pinned: '', started: '2026-12-30T00:00:00.000Z' })
    }
    if (req.method === 'GET' && url.pathname === '/sessions') {
      return send(200, { ok: true, name, sessions })
    }
    if (req.method === 'GET' && url.pathname === '/chorus/activity') {
      return send(200, { ok: true, groupId: url.searchParams.get('groupId'), asOf: new Date().toISOString(), ttlMs: 15000, members: activityMembers })
    }
    if (req.method === 'GET' && url.pathname === '/chorus/activity/stream') {
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache' })
      res.write(watch.sseRetry(3000))
      res.write(watch.sseFrame('snapshot', { ok: true, groupId: url.searchParams.get('groupId'), asOf: new Date().toISOString(), members: activityMembers }, 1))
      sseClients.add(res)
      req.on('close', () => sseClients.delete(res))
      return
    }
    if (req.method === 'GET' && url.pathname === '/chorus/transcript') {
      transcriptCalls.push({ search: url.search, from: url.searchParams.get('from'), fromSession: url.searchParams.get('fromSession') })
      return send(200, {
        ok: true,
        groupId: url.searchParams.get('groupId'),
        sessionId: url.searchParams.get('sessionId'),
        segments: [{ seq: 9, role: 'assistant', text: 'from peer', at: null }],
        nextSeq: 9,
        hasMore: false,
        truncated: false,
      })
    }
    send(404, { ok: false, error: 'not found' })
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  return {
    name,
    port: server.address().port,
    features,
    transcriptCalls,
    pushUpdate(members) {
      for (const res of sseClients) res.write(watch.sseFrame('update', { ok: true, asOf: new Date().toISOString(), members, removed: [] }, 2))
    },
    async stop() {
      for (const res of sseClients) {
        try {
          res.end()
        } catch {
          /* ignore */
        }
      }
      sseClients.clear()
      server.closeAllConnections?.()
      await new Promise((resolve) => server.close(resolve))
    },
  }
}

async function startHost({ port, peers = [] } = {}) {
  const liveAgents = new Map()
  const makeAgent = ({ id, title = id }) => {
    const header = { version: 4, id, isSeeded: false, cwd: WORKSPACE }
    const agent = { id, session: { id, header, title }, status: undefined }
    liveAgents.set(id, agent)
    return agent
  }
  makeAgent({ id: SESSION_A, title: 'Dash A' })
  makeAgent({ id: SESSION_B, title: 'Dash B' })
  makeAgent({ id: SESSION_C, title: 'Dash C' })

  const events = new Map()
  events.set(SESSION_A, [
    { type: 'user/message', seq: 1, time: 1000, data: { id: 'u1', role: 'user', content: [{ type: 'text', text: 'q' }] } },
    {
      type: 'assistant/message',
      seq: 2,
      time: 2000,
      data: { message: { content: [{ type: 'reasoning', text: 'SECRET' }, { type: 'text', text: 'a' }, { type: 'tool-call', id: 'c1', name: 'pwsh', arguments: '{}' }] } },
    },
  ])
  events.set(SESSION_B, [])
  events.set(SESSION_C, [])

  const services = new Map()
  const workspaces = [{ id: 'ws1', path: WORKSPACE, title: 'host', sessionIds: [] }]
  const workspaceRegistry = {
    list: () => workspaces,
    resolveByPath: async (p) => workspaces.find((w) => w.path === fs.realpathSync(p)),
  }
  Object.defineProperty(workspaceRegistry, 'archivedSessionIds', { enumerable: true, get: () => [] })
  services.set('workspaceRegistry', workspaceRegistry)
  services.set('agents', {
    get: (id) => liveAgents.get(id),
    list: () => [...liveAgents.values()],
    withoutInitiator: (operation) => operation(),
  })
  services.set('sessionPersistence', {
    stat: async (id) => ({ eventCount: (events.get(id) || []).length }),
    open: async (id) => {
      const list = events.get(id) || []
      return {
        read: async (from = 0, count) => ({ events: list.slice(from, count == null ? undefined : from + count) }),
        close: async () => {},
      }
    },
  })
  services.set('tokenMeter', { contextPressure: () => null })
  services.set('sessionTitle', { get: (session) => (session?.title ? { title: session.title } : undefined) })

  const routes = []
  const disposers = []
  const tools = new Map()
  const scheduleTargets = new Map()
  let taskN = 0
  const ctx = {
    logger: { info: () => {}, warn: () => {} },
    get: (name) => services.get(name),
    on: (event, fn) => {
      if (!events) return
      const list = ctx._handlers.get(event) || []
      list.push(fn)
      ctx._handlers.set(event, list)
      return () => {
        const cur = ctx._handlers.get(event) || []
        const i = cur.indexOf(fn)
        if (i >= 0) cur.splice(i, 1)
      }
    },
    _handlers: new Map(),
    effect: (fn) => {
      const d = fn()
      if (typeof d === 'function') disposers.push(d)
      return () => {}
    },
    tools: {
      get: () => undefined,
      register: (definition) => {
        tools.set(definition.name, definition)
        return () => tools.delete(definition.name)
      },
    },
    sessions: {
      list: () => [...liveAgents.values()].map((a) => a.session),
      get: (id) => liveAgents.get(id)?.session,
    },
    schedule: {
      create: async (req) => {
        const id = `task-${++taskN}`
        scheduleTargets.set(id, req.target)
        return { id }
      },
      edit: async () => ({ ok: true }),
      run: async (req) => ({ code: 'ok', lastDelivery: { messageId: `m-${req.id}`, targetSessionId: null } }),
      history: async () => ({ records: [] }),
      delete: async () => ({ ok: true }),
    },
    webServer: {
      register: (route) => {
        routes.push(route)
        return () => {
          const i = routes.indexOf(route)
          if (i >= 0) routes.splice(i, 1)
        }
      },
    },
  }

  apply(ctx, {
    name: 'host-a',
    port,
    host: '127.0.0.1',
    token: TOKEN,
    outboxRetryMs: 1000,
    discovery: false,
    localEnabled: true,
    peers: peers.map((p) => ({ name: p.name, url: `http://127.0.0.1:${p.port}` })),
    target: { kind: 'new_once' },
  })

  await waitFor(async () => {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/hello`, { headers: { authorization: `Bearer ${TOKEN}` } })
      return res.ok
    } catch {
      return false
    }
  }, 3000)

  const proxy = http.createServer((req, res) => {
    const route = routes[0]
    if (!route) {
      res.writeHead(503, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: false, error: 'no route' }))
      return
    }
    Promise.resolve(route.handler(req, res)).catch((err) => {
      if (!res.headersSent) {
        res.writeHead(500, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: false, error: String(err?.message ?? err) }))
      }
    })
  })
  await new Promise((resolve, reject) => {
    proxy.once('error', reject)
    proxy.listen(0, '127.0.0.1', resolve)
  })
  const proxyPort = proxy.address().port

  const host = {
    port,
    proxyPort,
    handler: (event, ...args) => {
      for (const fn of ctx._handlers.get(event) || []) fn(...args)
    },
    async call(method, url, body) {
      const res = await fetch(`http://127.0.0.1:${proxyPort}${url}`, {
        method,
        headers: body === undefined ? { accept: 'application/json' } : { accept: 'application/json', 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      })
      const text = await res.text()
      let json = null
      try {
        json = JSON.parse(text)
      } catch {
        /* ignore */
      }
      return { status: res.status, json, text }
    },
    async raw(method, pathname, body) {
      const res = await fetch(`http://127.0.0.1:${port}${pathname}`, {
        method,
        headers: {
          authorization: `Bearer ${TOKEN}`,
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
          accept: 'application/json',
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      })
      const text = await res.text()
      let json = null
      try {
        json = JSON.parse(text)
      } catch {
        /* ignore */
      }
      return { status: res.status, json, text }
    },
    async dispose() {
      for (const fn of disposers.reverse()) {
        try {
          fn()
        } catch {
          /* ignore */
        }
      }
      proxy.closeAllConnections?.()
      await new Promise((resolve) => proxy.close(resolve))
      await sleep(40)
    },
  }
  cleanup.push(() => host.dispose())
  return host
}

function parseSseEvents(buffer, out) {
  let idx = buffer.indexOf('\n\n')
  while (idx >= 0) {
    const block = buffer.slice(0, idx)
    buffer = buffer.slice(idx + 2)
    let event = 'message'
    const data = []
    for (const line of block.split('\n')) {
      if (line.startsWith('event:')) event = line.slice(6).trim()
      else if (line.startsWith('data:')) data.push(line.slice(5).trim())
    }
    if (data.length) {
      try {
        out.push({ event, data: JSON.parse(data.join('\n')) })
      } catch {
        /* ignore */
      }
    }
    idx = buffer.indexOf('\n\n')
  }
  return buffer
}

const peer = await startWatchPeer({
  name: 'peer-watch',
  sessions: [{ id: 'session-remote-1', short: 'rem1', title: 'Remote One', preset: 'code', busy: false }],
  activityMembers: [
    {
      kind: 'local',
      peer: null,
      sessionId: 'session-remote-1',
      short: 'rem1',
      title: 'Remote One',
      host: 'peer-watch',
      presence: 'online',
      state: 'tool',
      detail: { toolName: 'read', waitKind: null, since: '2026-12-30T04:00:00.000Z' },
      asOf: '2026-12-30T04:00:05.000Z',
      seq: 12,
      stale: false,
      preview: null,
    },
  ],
})
const oldPeer = await startWatchPeer({
  name: 'peer-old-watch',
  features: { directed: true, links: true, linkCreate: true, topics: true, chorus: true },
  sessions: [{ id: 'session-old-1', short: 'old1', title: 'Old One' }],
})
cleanup.push(async () => {
  await peer.stop()
  await oldPeer.stop()
})

const port = await freePort()
const host = await startHost({ port, peers: [peer, oldPeer] })

after(async () => {
  for (const fn of cleanup.reverse()) {
    try {
      await fn()
    } catch {
      /* ignore */
    }
  }
  try {
    fs.rmSync(TMP, { recursive: true, force: true })
  } catch {
    /* ignore */
  }
})

// ------------------------------------------------------------------ integration
test('panel activity + transcript + peer watch protocol and auth', async () => {
  const created = await host.call('POST', '/api/dsh-whaleharmony/chorus/groups', {
    action: 'create',
    groupId: 'dash-team',
    name: 'Dash Team',
    members: [
      { kind: 'local', sessionId: SESSION_A },
      { kind: 'local', sessionId: SESSION_B },
      { kind: 'peer', peer: 'peer-watch', sessionId: 'session-remote-1' },
    ],
  })
  assert.equal(created.status, 200, created.text)

  const hello = await host.raw('GET', '/hello')
  assert.equal(hello.status, 200)
  assert.equal(hello.json.features.chorusWatch, true)
  assert.equal(hello.json.features.chorus, true)

  // Emit real host events: state should move through waiting/tool/idle.
  host.handler('agent/status', { agent: { id: SESSION_A }, status: 'running' })
  host.handler('session/event', { id: SESSION_A }, { type: 'tool/call', seq: 6, data: { callId: 'c-main', name: 'pwsh' } })
  host.handler('agent/paused', { agent: { id: SESSION_A }, id: 'pause-1' })
  let releaseApproval = null
  const pendingApproval = new Promise((resolve) => {
    releaseApproval = resolve
  })
  host.handler('approval/request', { agent: { id: SESSION_A }, toolName: 'pwsh' }, () => pendingApproval)
  let activity = await waitFor(async () => {
    const r = await host.call('GET', '/api/dsh-whaleharmony/chorus/activity?groupId=dash-team')
    const a = r.json?.members?.find((m) => m.sessionId === SESSION_A)
    return a && a.state === 'waiting' && a.detail?.waitKind === 'approval' ? r : null
  })
  assert.ok(activity, 'activity shows waiting+approval')
  const a = activity.json.members.find((m) => m.sessionId === SESSION_A)
  assert.equal(a.kind, 'local')
  assert.equal(a.detail.toolName, 'pwsh')
  assert.ok(a.preview, 'preview present')
  assert.equal(a.preview.role, 'tool')
  assert.equal(JSON.stringify(activity.json).includes('SECRET'), false, 'reasoning never leaves the API')
  assert.equal(JSON.stringify(activity.json).includes('cwd'), false)
  releaseApproval('allowed-once')

  host.handler('agent/resumed', { agent: { id: SESSION_A }, id: 'pause-1' })
  host.handler('session/event', { id: SESSION_A }, { type: 'tool/result', seq: 7, data: { callId: 'c-main' } })
  host.handler('agent/status', { agent: { id: SESSION_A }, status: 'idle' })
  host.handler('session/event', { id: SESSION_A }, { type: 'turn/end', seq: 8, data: {} })

  const peers = activity.json.peers || []
  assert.equal(peers.find((p) => p.name === 'peer-watch').chorusWatch, true)
  assert.equal(peers.find((p) => p.name === 'peer-old-watch').chorusWatch, false)

  // Transcript: local member, reasoning excluded.
  const tr = await host.call('GET', `/api/dsh-whaleharmony/chorus/transcript?groupId=dash-team&sessionId=${SESSION_A}&limit=5`)
  assert.equal(tr.status, 200, tr.text)
  assert.ok(tr.json.segments.some((s) => s.text === 'a'))
  assert.equal(JSON.stringify(tr.json).includes('SECRET'), false)
  assert.equal(tr.json.segments.some((s) => s.role === 'reasoning'), false)
  assert.ok(tr.json.segments.some((s) => s.toolName === 'pwsh'))

  // Transcript: unknown session / non-member / bad seq.
  assert.equal((await host.call('GET', `/api/dsh-whaleharmony/chorus/transcript?groupId=dash-team&sessionId=nope`)).status, 404)
  assert.equal((await host.call('GET', `/api/dsh-whaleharmony/chorus/transcript?groupId=dash-team&sessionId=${SESSION_C}`)).status, 404)
  assert.equal((await host.call('GET', `/api/dsh-whaleharmony/chorus/transcript?groupId=dash-team&sessionId=${SESSION_A}&sinceSeq=bad`)).status, 400)

  // Peer-side watch protocol: valid peer member can read only local members.
  const pAct = await host.raw('GET', `/chorus/activity?groupId=dash-team&from=peer-watch&fromSession=session-remote-1`)
  assert.equal(pAct.status, 200, pAct.text)
  assert.ok(pAct.json.members.every((m) => m.kind === 'local'))
  assert.equal(pAct.json.members.some((m) => m.sessionId === 'session-remote-1'), false)
  const pTr = await host.raw(
    'GET',
    `/chorus/transcript?groupId=dash-team&sessionId=${SESSION_A}&from=peer-watch&fromSession=session-remote-1`,
  )
  assert.equal(pTr.status, 200, pTr.text)
  assert.equal(JSON.stringify(pTr.json).includes('SECRET'), false)

  // Fail closed: unknown group, wrong caller, non-local transcript session.
  assert.equal((await host.raw('GET', '/chorus/activity?groupId=missing&from=peer-watch&fromSession=session-remote-1')).status, 404)
  assert.equal((await host.raw('GET', '/chorus/activity?groupId=dash-team&from=peer-watch&fromSession=nope')).status, 403)
  assert.equal(
    (await host.raw('GET', `/chorus/transcript?groupId=dash-team&sessionId=session-remote-1&from=peer-watch&fromSession=session-remote-1`)).status,
    404,
  )
  // No token: JSON 401, never a stream.
  const noAuth = await fetch(`http://127.0.0.1:${host.port}/chorus/activity/stream?groupId=dash-team&from=peer-watch&fromSession=session-remote-1`)
  assert.equal(noAuth.status, 401)
  assert.equal(noAuth.headers.get('content-type')?.includes('application/json'), true)

  // Panel transcript proxy for a remote member uses from/fromSession.
  const proxyTr = await host.call('GET', `/api/dsh-whaleharmony/chorus/transcript?groupId=dash-team&sessionId=session-remote-1&limit=5`)
  assert.equal(proxyTr.status, 200, proxyTr.text)
  assert.equal(proxyTr.json.segments[0].text, 'from peer')
  assert.equal(peer.transcriptCalls.at(-1).from, 'host-a')
  assert.equal(peer.transcriptCalls.at(-1).fromSession, SESSION_A)
})

test('panel SSE: snapshot then update; upstream watch fills remote member', async () => {
  const res = await fetch(`http://127.0.0.1:${host.proxyPort}/api/dsh-whaleharmony/chorus/stream?groupId=dash-team`, {
    headers: { accept: 'text/event-stream' },
  })
  assert.equal(res.status, 200)
  assert.match(res.headers.get('content-type') || '', /text\/event-stream/)
  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  const seen = []
  const pump = async (predicate, timeoutMs = 4000) => {
    const end = Date.now() + timeoutMs
    while (Date.now() < end) {
      if (predicate(seen)) return true
      const { value, done } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      buffer = parseSseEvents(buffer, seen)
    }
    return predicate(seen)
  }
  const gotSnapshot = await pump((arr) => arr.some((ev) => ev.event === 'snapshot'))
  assert.equal(gotSnapshot, true, 'initial snapshot frame')
  const first = seen.find((ev) => ev.event === 'snapshot')
  assert.ok(first.data.members.some((m) => m.sessionId === SESSION_A))
  assert.ok(first.data.ttlMs > 0)
  assert.ok(seen.some((ev) => ev.event === 'snapshot'), 'first frame is a snapshot')

  // Upstream watcher (peer-watch stream) should fill the remote member.
  let remoteSeen = false
  try {
    remoteSeen = await pump(
      (arr) =>
        arr.some(
          (ev) =>
            (ev.event === 'snapshot' || ev.event === 'update') &&
            (ev.data.members || []).some((m) => m.sessionId === 'session-remote-1' && m.state === 'tool'),
        ),
      6000,
    )
  } catch {
    remoteSeen = false
  }
  assert.equal(remoteSeen, true, 'remote member state arrives through the upstream SSE')

  // Local state change -> update frame.
  host.handler('agent/status', { agent: { id: SESSION_A }, status: 'running' })
  host.handler('session/event', { id: SESSION_A }, { type: 'tool/call', seq: 9, data: { callId: 'c2', name: 'read' } })
  const gotUpdate = await pump(
    (arr) => arr.some((ev) => ev.event === 'update' && ev.data.members?.some((m) => m.sessionId === SESSION_A && m.state === 'tool')),
  )
  assert.equal(gotUpdate, true, 'update frame after local state change')

  await reader.cancel()
})

test('peer SSE: authorized viewer gets snapshot and updates for local members', async () => {
  const res = await fetch(
    `http://127.0.0.1:${host.port}/chorus/activity/stream?groupId=dash-team&from=peer-watch&fromSession=session-remote-1`,
    { headers: { authorization: `Bearer ${TOKEN}`, accept: 'text/event-stream' } },
  )
  assert.equal(res.status, 200)
  assert.match(res.headers.get('content-type') || '', /text\/event-stream/)
  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  const seen = []
  const end = Date.now() + 4000
  while (Date.now() < end && !seen.some((ev) => ev.event === 'snapshot')) {
    const { value } = await reader.read()
    buffer += decoder.decode(value, { stream: true })
    buffer = parseSseEvents(buffer, seen)
  }
  const snap = seen.find((ev) => ev.event === 'snapshot')
  assert.ok(snap, 'peer snapshot')
  assert.ok(snap.data.members.every((m) => m.kind === 'local'))
  assert.ok(snap.data.members.some((m) => m.sessionId === SESSION_A))

  host.handler('agent/status', { agent: { id: SESSION_B }, status: 'running' })
  const end2 = Date.now() + 4000
  let gotUpdate = false
  while (Date.now() < end2 && !gotUpdate) {
    const { value, done } = await reader.read()
    if (done) break
    buffer += decoder.decode(value, { stream: true })
    buffer = parseSseEvents(buffer, seen)
    gotUpdate = seen.some(
      (ev) =>
        ev.event === 'update' &&
        (ev.data.members || []).some((m) => m.sessionId === SESSION_B && (m.state === 'thinking' || m.state === 'streaming')),
    )
  }
  assert.equal(gotUpdate, true, 'peer subscriber receives local update')
  await reader.cancel()
})
