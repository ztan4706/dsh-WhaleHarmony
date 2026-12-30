// Chorus 1.1.0 tests: group model/API, membership, peer_broadcast, groupId wire checks,
// capability negotiation, offline outbox/restart, idempotency, lock boundary and security.
// Node built-ins only; real loopback HTTP for the plugin and fake peers.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PLUGIN_DIR = path.resolve(HERE, '..')
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'whaleharmony-chorus-'))
process.env.DSH_HOME = TMP

const STORE_DIR = path.join(TMP, 'storages', 'dsh-peer')
const SETTINGS_FILE = path.join(STORE_DIR, 'settings.json')
const OUTBOX_FILE = path.join(STORE_DIR, 'outbox.jsonl')
const DELIVERY_FILE = path.join(STORE_DIR, 'delivery.jsonl')
const DEAD_LETTER_FILE = path.join(STORE_DIR, 'dead-letter.jsonl')
const WORKSPACE = path.join(TMP, 'host-a')
const OUTSIDE = path.join(TMP, 'outside')
fs.mkdirSync(STORE_DIR, { recursive: true })
fs.mkdirSync(WORKSPACE, { recursive: true })
fs.mkdirSync(OUTSIDE, { recursive: true })
fs.writeFileSync(SETTINGS_FILE, JSON.stringify({ allowWorkspaces: [WORKSPACE] }, null, 2) + '\n', 'utf8')

const { apply } = await import('../index.js')
const chorus = await import('../chorus.js')
const TOKEN = 'chorus-test-token-123456'
const SESSION_A = 'session-caller-a'
const SESSION_B = 'session-caller-b'
const SESSION_C = 'session-caller-c'
const SESSION_SUB = 'session-sub-agent'
const SESSION_OUT = 'session-outside'
const execs = (id) => ({ agent: { session: { header: { id } } }, signal: new AbortController().signal })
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

function readAudit() {
  try {
    return fs
      .readFileSync(DELIVERY_FILE, 'utf8')
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => JSON.parse(line))
  } catch {
    return []
  }
}

function readOutbox() {
  try {
    return fs
      .readFileSync(OUTBOX_FILE, 'utf8')
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => JSON.parse(line))
  } catch {
    return []
  }
}

function readDeadLetters() {
  try {
    return fs
      .readFileSync(DEAD_LETTER_FILE, 'utf8')
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => JSON.parse(line))
  } catch {
    return []
  }
}

async function startFakePeer({ name, sessions = [], features = { directed: true, links: true, linkCreate: true, topics: true, chorus: true }, delayMs = 0, autoStart = true }) {
  const received = []
  const featuresObj = { ...features }
  const sessionsList = sessions.map((session) => ({ ...session }))
  const seen = new Set()
  const server = http.createServer((req, res) => {
    const send = (code, body) => {
      res.writeHead(code, { 'content-type': 'application/json' })
      res.end(JSON.stringify(body))
    }
    const respond = () => {
      if (req.method === 'GET' && req.url === '/hello') {
        send(200, {
          ok: true,
          name,
          version: '1.1.0',
          sessions: sessionsList.length,
          features: featuresObj,
          pinned: '',
          started: '2026-12-30T00:00:00.000Z',
        })
        return
      }
      if (req.method === 'GET' && req.url === '/sessions') {
        send(200, { ok: true, name, sessions: sessionsList })
        return
      }
      if (req.method === 'POST' && req.url === '/message') {
        let raw = ''
        req.on('data', (chunk) => {
          raw += chunk
        })
        req.on('end', () => {
          let body = {}
          try {
            body = JSON.parse(raw)
          } catch {
            /* ignore */
          }
          received.push(body)
          const duplicate = seen.has(String(body.id))
          seen.add(String(body.id))
          send(200, {
            ok: true,
            id: body.id,
            chain: body.chain,
            hop: body.hop,
            name,
            ...(duplicate ? { duplicate: true, reason: 'id-seen', queued: false } : {}),
          })
        })
        return
      }
      send(404, { ok: false, error: 'not found' })
    }
    if (delayMs > 0 && req.method === 'GET') setTimeout(respond, delayMs)
    else respond()
  })
  let listening = false
  let port = 0
  const start = async () => {
    if (listening) return
    port = await new Promise((resolve, reject) => {
      const onError = (err) => reject(err)
      server.once('error', onError)
      server.listen(port || 0, '127.0.0.1', () => {
        server.removeListener('error', onError)
        resolve(server.address().port)
      })
    })
    listening = true
  }
  const stop = async () => {
    if (!listening) return
    server.closeAllConnections?.()
    await new Promise((resolve) => server.close(resolve))
    listening = false
  }
  if (autoStart) await start()
  return {
    name,
    received,
    features: featuresObj,
    sessions: sessionsList,
    get port() {
      return port
    },
    get listening() {
      return listening
    },
    start,
    stop,
  }
}

async function waitFor(fn, timeoutMs = 3000) {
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

const cleanup = []

async function startHost({ localEnabled = true, port, peers = [] } = {}) {
  const liveAgents = new Map()
  const makeAgent = ({ id, cwd = WORKSPACE, title = id, origin, delegationDepth }) => {
    const header = {
      version: 4,
      id,
      isSeeded: false,
      cwd,
      ...(origin ? { origin } : {}),
      ...(delegationDepth ? { delegationDepth } : {}),
    }
    const agent = {
      id,
      status: 'idle',
      session: { id, header, title },
      calls: [],
      followup(message) {
        this.calls.push({ via: 'followup', message })
      },
      steer(message) {
        this.calls.push({ via: 'steer', message })
      },
    }
    liveAgents.set(id, agent)
    return agent
  }
  makeAgent({ id: SESSION_A, title: 'Caller A' })
  makeAgent({ id: SESSION_B, title: 'Local B' })
  makeAgent({ id: SESSION_C, title: 'Local C' })
  makeAgent({ id: SESSION_SUB, title: 'Child', origin: 'subagent' })
  makeAgent({ id: SESSION_OUT, cwd: OUTSIDE, title: 'Outside' })

  const services = new Map()
  const workspaces = [{ id: 'ws1', path: WORKSPACE, title: 'host-a', sessionIds: [] }]
  const workspaceRegistry = {
    list: () => workspaces,
    resolveByPath: async (p) => workspaces.find((w) => w.path === fs.realpathSync(p)),
  }
  Object.defineProperty(workspaceRegistry, 'archivedSessionIds', { enumerable: true, get: () => [] })
  services.set('workspaceRegistry', workspaceRegistry)
  services.set('sessionController', {
    list: async () => ({ items: [...liveAgents.values()].map((a) => ({ sessionId: a.id, running: a.status === 'running' })) }),
    resolveAgent: async (id) => {
      const agent = liveAgents.get(id)
      return agent ? { agent } : { error: { code: 'session/not-found', message: `session "${id}" not found` } }
    },
    create: async () => {
      throw new Error('create is not used in chorus tests')
    },
  })
  services.set('sessionQuery', {
    filterSessions: async (filters) => {
      const wanted = new Set()
      for (const filter of filters || []) if (filter?.kind === 'id') for (const id of filter.values || []) wanted.add(String(id))
      return [...liveAgents.values()]
        .filter((a) => !wanted.size || wanted.has(a.id))
        .map((a) => ({ header: a.session.header, live: true }))
    },
    readTitleSnapshots: async (ids) =>
      ids.map((id) => ({
        sessionId: id,
        status: 'fulfilled',
        value: { session: { id }, ...(liveAgents.get(id)?.session?.title ? { title: { title: liveAgents.get(id).session.title } } : {}) },
      })),
  })
  services.set('sessionTitle', {
    get: (session) => (session?.title ? { title: session.title } : undefined),
    rename: async (session, title) => {
      session.title = title
      return { title }
    },
  })
  services.set('agents', {
    get: (id) => liveAgents.get(id),
    list: () => [...liveAgents.values()],
    withoutInitiator: (operation) => operation(),
  })
  services.set('agentPresets', { resolve: async (id) => ({ id: id || 'standard' }), mount: async () => {} })
  services.set('tokenMeter', { contextPressure: () => null })

  const routes = []
  const disposers = []
  const tools = new Map()
  const warnings = []
  const scheduleTargets = new Map()
  let taskN = 0
  const ctx = {
    logger: { info: () => {}, warn: (...args) => warnings.push(args.map(String).join(' ')) },
    get: (name) => services.get(name),
    on: () => {},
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
      flush: async () => true,
    },
    schedule: {
      create: async (req) => {
        const id = `task-${++taskN}`
        scheduleTargets.set(id, req.target)
        return { id }
      },
      edit: async (req) => {
        if (req.patch?.target) scheduleTargets.set(req.id, req.patch.target)
        return { ok: true }
      },
      run: async (req) => {
        const target = scheduleTargets.get(req.id)
        return {
          code: 'ok',
          lastDelivery: {
            messageId: `msg-${req.id}`,
            targetSessionId: target?.kind === 'session' ? target.sessionId : null,
          },
        }
      },
      history: async () => ({ records: [] }),
      delete: async () => ({ ok: true }),
    },
    webServer: {
      register: (route) => {
        routes.push(route)
        return () => {
          const index = routes.indexOf(route)
          if (index >= 0) routes.splice(index, 1)
        }
      },
    },
  }

  apply(ctx, {
    name: 'host-a',
    port,
    host: '127.0.0.1',
    token: TOKEN,
    minRunIntervalMs: 50,
    maxPerHour: 100,
    outboxRetryMs: 1000,
    discovery: false,
    localEnabled,
    peers: peers.map((peer) => ({ name: peer.name, url: `http://127.0.0.1:${peer.port}` })),
    target: { kind: 'new_once' },
  })

  await waitFor(async () => {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/hello`, {
        headers: { authorization: `Bearer ${TOKEN}` },
      })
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
      res.writeHead(500, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: false, error: String(err?.message ?? err) }))
    })
  })
  await new Promise((resolve, reject) => {
    proxy.once('error', reject)
    proxy.listen(0, '127.0.0.1', resolve)
  })
  const proxyPort = proxy.address().port
  const host = {
    routes,
    tools,
    warnings,
    liveAgents,
    port,
    proxyPort,
    exec: (id) => ({ agent: liveAgents.get(id), signal: new AbortController().signal }),
    async call(method, url, body) {
      const res = await fetch(`http://127.0.0.1:${proxyPort}${url}`, {
        method,
        headers:
          body === undefined
            ? { accept: 'application/json' }
            : { accept: 'application/json', 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      })
      const text = await res.text()
      let json = null
      try {
        json = JSON.parse(text)
      } catch {
        /* leave null */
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
        /* leave null */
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

// ------------------------------------------------------------------ integration
const peerA = await startFakePeer({
  name: 'peer-a',
  sessions: [{ id: 'session-r1', short: 'r1', title: 'Remote One', preset: 'code', busy: false }],
})
const peerOld = await startFakePeer({
  name: 'peer-old',
  features: { directed: true, links: true, linkCreate: true, topics: true },
  sessions: [{ id: 'session-old1', short: 'old1', title: 'Old One' }],
})
const peerSlow = await startFakePeer({
  name: 'peer-slow',
  delayMs: 900,
  sessions: [{ id: 'session-slow1', short: 'slow1', title: 'Slow One' }],
})
const peerOff = await startFakePeer({
  name: 'peer-off',
  sessions: [{ id: 'session-o1', short: 'o1', title: 'Offline One' }],
})
cleanup.push(async () => {
  await peerA.stop()
  await peerOld.stop()
  await peerSlow.stop()
  await peerOff.stop()
})

const port1 = await freePort()
const host = await startHost({ localEnabled: true, port: port1, peers: [peerA, peerOld, peerSlow, peerOff] })

after(async () => {
  for (const fn of cleanup.reverse()) {
    try {
      await fn()
    } catch {
      /* cleanup best effort */
    }
  }
  try {
    fs.rmSync(TMP, { recursive: true, force: true })
  } catch {
    /* Windows may hold the directory briefly */
  }
})

// ------------------------------------------------------------------ pure helpers
test('chorus helpers: shape, control chars, limits, deterministic ids', () => {
  const groups = chorus.sanitizeChorusGroups([
    { id: 'a-1', name: '  Team\u0001 One  ', members: [{ kind: 'local', sessionId: ' s1 ' }, { kind: 'peer', peer: 'p', sessionId: 's2' }] },
    { id: 'a-1', name: 'duplicate id', members: [] },
    { id: 'bad id', name: 'bad', members: [] },
  ])
  assert.equal(groups.length, 1)
  assert.equal(groups[0].name, 'Team One')
  assert.deepEqual(groups[0].members, [
    { kind: 'local', sessionId: 's1' },
    { kind: 'peer', peer: 'p', sessionId: 's2' },
  ])
  assert.equal(chorus.cleanGroupName('a\u0000b'), 'ab')
  assert.equal(chorus.isValidGroupId('team_1'), true)
  assert.equal(chorus.isValidGroupId('bad id'), false)
  const b = { kind: 'peer', peer: 'host-b', sessionId: 'session-1' }
  assert.equal(chorus.deriveBroadcastMessageId('bid', b), chorus.deriveBroadcastMessageId('bid', b))
  assert.notEqual(chorus.deriveBroadcastMessageId('bid', b), chorus.deriveBroadcastMessageId('other', b))
})

test('group API: auth route, candidates, CRUD, validation, persistence', async () => {
  assert.equal(host.routes.length, 1)
  assert.equal(host.routes[0].path, '/api/dsh-whaleharmony')
  assert.equal(host.routes[0].auth, 'required')

  const initial = await host.call('GET', '/api/dsh-whaleharmony/chorus')
  assert.equal(initial.status, 200)
  assert.deepEqual(initial.json.groups, [])
  assert.ok(initial.json.local.some((s) => s.id === SESSION_A), 'local candidate list includes live top-level sessions')
  assert.equal(initial.json.local.some((s) => s.id === SESSION_SUB), false, 'subagent is not a candidate')
  assert.equal(initial.json.local.some((s) => s.id === SESSION_OUT), false, 'outside allowWorkspaces is not a candidate')
  const pa = initial.json.peers.find((p) => p.name === 'peer-a')
  assert.equal(pa.chorus, true)
  assert.equal(pa.sessions[0].id, 'session-r1')
  const old = initial.json.peers.find((p) => p.name === 'peer-old')
  assert.equal(old.chorus, false)
  assert.equal(old.sessions.length, 0)

  const create = await host.call('POST', '/api/dsh-whaleharmony/chorus/groups', {
    action: 'create',
    groupId: 'team-one',
    name: 'Team One',
    members: [
      { kind: 'local', sessionId: SESSION_A },
      { kind: 'local', sessionId: SESSION_B },
      { kind: 'peer', peer: 'peer-a', sessionId: 'session-r1' },
    ],
  })
  assert.equal(create.status, 200, create.text)
  assert.equal(create.json.group.id, 'team-one')
  assert.equal(create.json.group.members.length, 3)
  assert.ok(create.json.group.createdAt)
  assert.ok(create.json.group.updatedAt)

  const stored = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8'))
  assert.equal(stored.chorusGroups[0].id, 'team-one')

  // Duplicate id / name
  assert.equal((await host.call('POST', '/api/dsh-whaleharmony/chorus/groups', {
    action: 'create', groupId: 'team-one', name: 'Other',
    members: [{ kind: 'local', sessionId: SESSION_A }, { kind: 'local', sessionId: SESSION_B }],
  })).status, 409)
  assert.equal((await host.call('POST', '/api/dsh-whaleharmony/chorus/groups', {
    action: 'create', groupId: 'team-two', name: 'team one',
    members: [{ kind: 'local', sessionId: SESSION_A }, { kind: 'local', sessionId: SESSION_B }],
  })).status, 409)

  // Shape and membership validation
  assert.equal((await host.call('POST', '/api/dsh-whaleharmony/chorus/groups', {
    action: 'create', groupId: 'bad-size', name: 'Bad Size', members: [{ kind: 'local', sessionId: SESSION_A }],
  })).status, 400)
  assert.equal((await host.call('POST', '/api/dsh-whaleharmony/chorus/groups', {
    action: 'create', groupId: 'bad-sub', name: 'Bad Sub',
    members: [{ kind: 'local', sessionId: SESSION_A }, { kind: 'local', sessionId: SESSION_SUB }],
  })).status, 400)
  assert.equal((await host.call('POST', '/api/dsh-whaleharmony/chorus/groups', {
    action: 'create', groupId: 'bad-out', name: 'Bad Out',
    members: [{ kind: 'local', sessionId: SESSION_A }, { kind: 'local', sessionId: SESSION_OUT }],
  })).status, 400)
  assert.equal((await host.call('POST', '/api/dsh-whaleharmony/chorus/groups', {
    action: 'create', groupId: 'bad-old', name: 'Bad Old',
    members: [{ kind: 'local', sessionId: SESSION_A }, { kind: 'peer', peer: 'peer-old', sessionId: 'session-old1' }],
  })).status, 400)
  assert.equal((await host.call('POST', '/api/dsh-whaleharmony/chorus/groups', {
    action: 'create', groupId: 'bad-peer-session', name: 'Bad Peer Session',
    members: [{ kind: 'local', sessionId: SESSION_A }, { kind: 'peer', peer: 'peer-a', sessionId: 'session-nope' }],
  })).status, 400)
  assert.equal((await host.call('POST', '/api/dsh-whaleharmony/chorus/groups', {
    action: 'create', groupId: 'bad id', name: 'Bad Id',
    members: [{ kind: 'local', sessionId: SESSION_A }, { kind: 'local', sessionId: SESSION_B }],
  })).status, 400)
  assert.equal((await host.call('POST', '/api/dsh-whaleharmony/chorus/groups', {
    action: 'create', groupId: 'too-many', name: 'Too Many',
    members: Array.from({ length: 51 }, () => ({ kind: 'local', sessionId: SESSION_A })),
  })).status, 400)
  assert.equal((await host.call('POST', '/api/dsh-whaleharmony/chorus/groups', {
    action: 'create', groupId: 'long-name', name: 'x'.repeat(65),
    members: [{ kind: 'local', sessionId: SESSION_A }, { kind: 'local', sessionId: SESSION_B }],
  })).status, 400)

  const update = await host.call('POST', '/api/dsh-whaleharmony/chorus/groups', {
    action: 'update', groupId: 'team-one', name: 'Renamed Team',
    members: [
      { kind: 'local', sessionId: SESSION_A },
      { kind: 'local', sessionId: SESSION_C },
    ],
  })
  assert.equal(update.status, 200, update.text)
  assert.equal(update.json.group.name, 'Renamed Team')
  assert.equal(update.json.group.createdAt, create.json.group.createdAt)
  assert.notEqual(update.json.group.updatedAt, update.json.group.createdAt)
  assert.equal(update.json.group.members.some((m) => m.kind === 'peer'), false)

  const unknown = await host.call('POST', '/api/dsh-whaleharmony/chorus/groups', { action: 'delete', groupId: 'nope' })
  assert.equal(unknown.status, 404)
  const deleted = await host.call('POST', '/api/dsh-whaleharmony/chorus/groups', { action: 'delete', groupId: 'team-one' })
  assert.equal(deleted.status, 200)
  assert.equal(deleted.json.groups.length, 0)

  const [ca, cb] = await Promise.all([
    host.call('POST', '/api/dsh-whaleharmony/chorus/groups', {
      action: 'create', groupId: 'concurrency-a', name: 'Concurrency A',
      members: [{ kind: 'local', sessionId: SESSION_A }, { kind: 'local', sessionId: SESSION_B }],
    }),
    host.call('POST', '/api/dsh-whaleharmony/chorus/groups', {
      action: 'create', groupId: 'concurrency-b', name: 'Concurrency B',
      members: [{ kind: 'local', sessionId: SESSION_A }, { kind: 'local', sessionId: SESSION_B }],
    }),
  ])
  assert.equal(ca.status, 200, ca.text)
  assert.equal(cb.status, 200, cb.text)
  const afterConcurrent = await host.call('GET', '/api/dsh-whaleharmony/chorus')
  assert.ok(afterConcurrent.json.groups.some((g) => g.id === 'concurrency-a'))
  assert.ok(afterConcurrent.json.groups.some((g) => g.id === 'concurrency-b'))
  for (const id of ['concurrency-a', 'concurrency-b']) {
    assert.equal((await host.call('POST', '/api/dsh-whaleharmony/chorus/groups', { action: 'delete', groupId: id })).status, 200)
  }

  // No token/path leakage
  const text = initial.text + create.text + update.text
  assert.equal(text.includes(TOKEN), false)
  assert.equal(text.includes(TMP), false)
})

test('peer_broadcast: local + remote fan-out, exclusion, partial failure, incoming group validation', async () => {
  // Create a group with local A/B/C and remote peer-a/r1.
  const created = await host.call('POST', '/api/dsh-whaleharmony/chorus/groups', {
    action: 'create', groupId: 'bcast', name: 'Broadcast Team',
    members: [
      { kind: 'local', sessionId: SESSION_A },
      { kind: 'local', sessionId: SESSION_B },
      { kind: 'peer', peer: 'peer-a', sessionId: 'session-r1' },
    ],
  })
  assert.equal(created.status, 200, created.text)

  const tool = host.tools.get('peer_broadcast')
  assert.ok(tool, 'peer_broadcast must be registered')
  assert.equal(host.tools.has('peer_local'), true, 'localEnabled:true must keep peer_local')

  peerA.received.length = 0
  const beforeB = host.liveAgents.get(SESSION_B).calls.length
  const result = await tool.execute({ groupId: 'bcast', text: 'hello group', broadcastId: 'b-1' }, host.exec(SESSION_A))
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.complete, true)
  assert.equal(result.counts.delivered, 2)
  assert.equal(result.counts.failed, 0)
  assert.equal(result.results.length, 2)
  assert.equal(host.liveAgents.get(SESSION_B).calls.length, beforeB + 1, 'local member B receives one relay')
  assert.equal(host.liveAgents.get(SESSION_B).calls[beforeB].via, 'followup')
  const localRelay = host.liveAgents.get(SESSION_B).calls[beforeB].message
  const localText = localRelay.content.map((block) => (typeof block?.text === 'string' ? block.text : '')).join('\n')
  assert.match(localText, /\[Chorus: Broadcast Team \| groupId=bcast\]/)
  assert.match(localText, /hello group/)
  assert.equal(peerA.received.length, 1)
  const remote = peerA.received[0]
  assert.equal(remote.route.session, 'session-r1')
  assert.equal(remote.groupId, 'bcast')
  assert.equal(remote.fromSession, SESSION_A)
  assert.equal(remote.id, result.results.find((r) => r.target.kind === 'peer').id)
  assert.match(remote.text, /hello group/)
  assert.match(remote.text, /groupId=bcast/)
  assert.equal(result.results.find((r) => r.target.kind === 'local' && r.target.sessionId === SESSION_A), undefined, 'caller is excluded')

  await assert.rejects(
    () => tool.execute({ groupId: 'bcast', text: 'x'.repeat(24001) }, host.exec(SESSION_A)),
    (err) => err.code === 'E_CHORUS_BAD_ARGS',
  )

  // Same broadcastId = same ids; local is duplicate, remote is reported duplicate by fake peer.
  const again = await tool.execute({ groupId: 'bcast', text: 'different body', broadcastId: 'b-1' }, host.exec(SESSION_A))
  assert.equal(again.results.every((r) => r.duplicate === true), true, JSON.stringify(again.results))
  assert.equal(host.liveAgents.get(SESSION_B).calls.length, beforeB + 1, 'same broadcastId does not create a second local turn')
  assert.equal(peerA.received.length, 2, 'remote retry reuses the same id; receiver dedupes by id')
  assert.equal(peerA.received[1].id, remote.id)

  // Non-member caller and unknown group fail closed.
  await assert.rejects(
    () => tool.execute({ groupId: 'bcast', text: 'nope' }, host.exec(SESSION_SUB)),
    (err) => err.code === 'E_CHORUS_NOT_MEMBER',
  )
  await assert.rejects(
    () => tool.execute({ groupId: 'missing', text: 'nope' }, host.exec(SESSION_A)),
    (err) => err.code === 'E_CHORUS_GROUP_NOT_FOUND',
  )

  // Member removed from the group (recreate without B) is no longer a recipient.
  await host.call('POST', '/api/dsh-whaleharmony/chorus/groups', {
    action: 'update', groupId: 'bcast', name: 'Broadcast Team',
    members: [{ kind: 'local', sessionId: SESSION_A }, { kind: 'peer', peer: 'peer-a', sessionId: 'session-r1' }],
  })
  peerA.received.length = 0
  const onlyRemote = await tool.execute({ groupId: 'bcast', text: 'slim' }, host.exec(SESSION_A))
  assert.equal(onlyRemote.counts.delivered, 1)
  assert.equal(onlyRemote.results.length, 1)
  assert.equal(onlyRemote.results[0].target.kind, 'peer')

  // Make peer-a old (no chorus) -> partial failure, local recipient still receives.
  peerA.features.chorus = false
  peerA.received.length = 0
  const partial = await tool.execute({ groupId: 'bcast', text: 'partial', broadcastId: 'b-partial' }, host.exec(SESSION_A))
  assert.equal(partial.ok, false)
  assert.equal(partial.complete, false)
  assert.equal(partial.results[0].status, 'failed')
  assert.equal(partial.results[0].code, 'E_CHORUS_UNSUPPORTED')
  assert.equal(peerA.received.length, 0, 'unsupported peer receives zero POSTs')
  peerA.features.chorus = true

  // Incoming group message checks (direct /message): valid peer+session+local target only.
  const group = created.json.group
  const incoming = await host.raw('POST', '/message', {
    from: 'peer-a', fromSession: 'session-r1', text: 'incoming group', intent: 'note',
    id: 'in-group-1', chain: 'c-in-1', hop: 1, groupId: group.id,
    route: { session: SESSION_A },
  })
  assert.equal(incoming.status, 200, incoming.text)
  assert.equal(incoming.json.groupId, group.id)
  const inbox = await host.tools.get('peer_inbox').execute({ limit: 10 })
  const row = inbox.items.find((item) => item.id === 'in-group-1')
  assert.ok(row)
  assert.equal(row.groupId, group.id)
  assert.ok(readAudit().some((rec) => rec.id === 'in-group-1' && rec.ok === true && rec.groupId === group.id))

  const rejected = await host.raw('POST', '/message', {
    from: 'peer-a', fromSession: 'session-r1', text: 'bad group', id: 'in-group-bad', groupId: 'missing-group',
    route: { session: SESSION_B },
  })
  assert.equal(rejected.status, 404)
  assert.equal(rejected.json.code, 'E_CHORUS_GROUP_NOT_FOUND')
  const rejectedSender = await host.raw('POST', '/message', {
    from: 'peer-a', fromSession: 'not-a-member', text: 'bad sender', id: 'in-group-bad2', groupId: group.id,
    route: { session: SESSION_B },
  })
  assert.equal(rejectedSender.status, 403)
  const rejectedTarget = await host.raw('POST', '/message', {
    from: 'peer-a', fromSession: 'session-r1', text: 'bad target', id: 'in-group-bad3', groupId: group.id,
    route: { session: SESSION_C },
  })
  assert.equal(rejectedTarget.status, 403)
  const rejectedRoute = await host.raw('POST', '/message', {
    from: 'peer-a', fromSession: 'session-r1', text: 'no route', id: 'in-group-bad4', groupId: group.id,
  })
  assert.equal(rejectedRoute.status, 400)
  const rejectedTopic = await host.raw('POST', '/message', {
    from: 'peer-a', fromSession: 'session-r1', text: 'topic combo', id: 'in-group-bad5', groupId: group.id,
    topicId: 'topic-abc', route: { session: SESSION_B },
  })
  assert.equal(rejectedTopic.status, 400)
  const afterRejects = await host.tools.get('peer_inbox').execute({ limit: 100 })
  for (const id of ['in-group-bad', 'in-group-bad2', 'in-group-bad3', 'in-group-bad4', 'in-group-bad5']) {
    assert.equal(afterRejects.items.some((item) => item.id === id), false, `rejected ${id} must not enter inbox`)
  }
  assert.equal(peerA.received.length, 0, 'incoming group message must not be auto-rebroadcast')
})

test('group API lock boundary: slow peer validation does not hold settings lock', async () => {
  const pdef = host.tools.get('peer_set_defaults')
  const started = Date.now()
  const createPromise = host.call('POST', '/api/dsh-whaleharmony/chorus/groups', {
    action: 'create', groupId: 'slow-team', name: 'Slow Team',
    members: [
      { kind: 'local', sessionId: SESSION_A },
      { kind: 'peer', peer: 'peer-slow', sessionId: 'session-slow1' },
    ],
  })
  // peer-slow delays /hello and /sessions by ~900ms each; the settings write must not wait.
  await sleep(100)
  const t0 = Date.now()
  await pdef.execute({ spawnReadBoot: true })
  const elapsed = Date.now() - t0
  assert.ok(elapsed < 600, `peer_set_defaults should not block on slow peer validation, took ${elapsed}ms`)
  const created = await createPromise
  assert.equal(created.status, 200, created.text)
  assert.ok(Date.now() - started >= 900, 'the slow validation actually happened')
})

test('restart: persisted groups, offline outbox (not misjudged), localEnabled:false failure', async () => {
  // Stop the offline peer, then dispose host1 (a genuine plugin restart with the same store).
  await peerOff.stop()
  await host.dispose()
  cleanup.pop()

  const port2 = await freePort()
  const host2 = await startHost({ localEnabled: false, port: port2, peers: [peerA, peerOld, peerSlow, peerOff] })
  cleanup.push(() => host2.dispose())

  const listed = await host2.call('GET', '/api/dsh-whaleharmony/chorus')
  assert.equal(listed.status, 200)
  assert.ok(listed.json.groups.some((g) => g.id === 'bcast'), 'groups persist across restart')
  assert.equal(host2.tools.has('peer_local'), false, 'localEnabled:false does not register peer_local')
  const bcast = host2.tools.get('peer_broadcast')
  assert.ok(bcast)

  // Create an offline-team while peer-off is online, then stop it. (peerOff is stopped here, so
  // start it briefly to create the group, then stop it again.)
  await peerOff.start()
  const created = await host2.call('POST', '/api/dsh-whaleharmony/chorus/groups', {
    action: 'create', groupId: 'offline-team', name: 'Offline Team',
    members: [
      { kind: 'local', sessionId: SESSION_A },
      { kind: 'local', sessionId: SESSION_B },
      { kind: 'peer', peer: 'peer-off', sessionId: 'session-o1' },
    ],
  })
  assert.equal(created.status, 200, created.text)
  await peerOff.stop()
  peerOff.received.length = 0

  // peerInfo is empty after restart; offline must be queued, not E_CHORUS_UNSUPPORTED.
  const queued = await bcast.execute({ groupId: 'offline-team', text: 'offline retry', broadcastId: 'restart-1' }, host2.exec(SESSION_A))
  assert.equal(queued.ok, false)
  assert.equal(queued.complete, false)
  assert.equal(queued.counts.delivered, 0)
  assert.equal(queued.counts.queued, 1, JSON.stringify(queued))
  assert.equal(queued.counts.failed, 1)
  const localResult = queued.results.find((r) => r.target.kind === 'local')
  assert.equal(localResult.code, 'E_CHORUS_LOCAL_DISABLED')
  const queueRow = readOutbox().find((row) => row.groupId === 'offline-team')
  assert.ok(queueRow, 'outbox row keeps groupId')
  assert.equal(queueRow.id, queued.results.find((r) => r.target.kind === 'peer').id)

  // Bring the peer back; outbox retry must deliver the same id exactly once.
  await peerOff.start()
  const listedPeers = host2.tools.get('peer_list')
  await listedPeers.execute()
  await waitFor(() => peerOff.received.length >= 1, 4000)
  assert.equal(peerOff.received.length, 1, JSON.stringify(peerOff.received))
  assert.equal(peerOff.received[0].id, queueRow.id)
  assert.equal(peerOff.received[0].groupId, 'offline-team')
  await waitFor(() => readOutbox().length === 0, 3000)
  assert.equal(readOutbox().length, 0, 'outbox drains after delivery')

  // A second offline (after restart) broadcast must also queue, not fail as unsupported.
  await peerOff.stop()
  const queued2 = await bcast.execute({ groupId: 'offline-team', text: 'again offline', broadcastId: 'restart-2' }, host2.exec(SESSION_A))
  const peerResult2 = queued2.results.find((r) => r.target.kind === 'peer')
  assert.equal(peerResult2.status, 'queued')
  assert.equal(peerResult2.code, undefined)

  // If the peer comes back as an old build (no features.chorus), the outbox retry must
  // dead-letter "chorus-unsupported" without posting the queued message.
  const receivedBefore = peerOff.received.length
  peerOff.features.chorus = false
  await peerOff.start()
  await host2.tools.get('peer_list').execute()
  await waitFor(() => readDeadLetters().some((row) => row.phase === 'chorus-unsupported'), 4000)
  assert.ok(
    readDeadLetters().some((row) => row.phase === 'chorus-unsupported' && row.groupId === 'offline-team'),
    'old peer gets a chorus-unsupported dead letter',
  )
  assert.equal(peerOff.received.length, receivedBefore, 'old peer receives no bare POST')
})
