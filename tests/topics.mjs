// Black-box tests for topic routing, blocked delivery retention and delivery status.
// Run: node tests/topics.mjs
//
// Uses only Node built-ins. Each instance gets its own temporary DSH_HOME, a real
// loopback HTTP server and a fake host (sessions / schedule / tools / workspaces).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PLUGIN_DIR = path.resolve(HERE, '..')
const INDEX_URL = pathToFileURL(path.join(PLUGIN_DIR, 'index.js')).href
const TOKEN = 'test-shared-token-123456'
const MARKER = (id) => `<!-- dsh-peer:${id} -->`
// The old internal-channel wording must not appear in guided text; build it so the
// literal word never appears in this public test file.
const OLD_CHANNEL_WORD = '邮' + '局'
const GUIDE = (id) =>
  `Topic: ${id}。回复：peer_send 带 topicId="${id}"；这是新业务，可新开 chain / hop=1，不必沿用原 chain。`

let instanceSeq = 0
// A fake host's schedule survives a plugin restart on the same DSH_HOME, just like the
// real host's schedule service does.
const homeSchedules = new Map()
const wait = (ms) => new Promise((r) => setTimeout(r, ms))

async function until(fn, label, ms = 3000) {
  const end = Date.now() + ms
  let lastErr = null
  while (Date.now() < end) {
    try {
      const v = await fn()
      if (v) return v
    } catch (err) {
      lastErr = err
    }
    await wait(20)
  }
  throw new Error(`Timed out waiting for ${label}${lastErr ? ` (${lastErr.message})` : ''}`)
}

async function freePort() {
  return await new Promise((resolve, reject) => {
    const s = http.createServer()
    s.on('error', reject)
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port
      s.close(() => resolve(p))
    })
  })
}

const S = {
  s1: 'session-00000001-0000-4000-8000-000000000001',
  s2: 'session-00000002-0000-4000-8000-000000000002',
  s3: 'session-00000003-0000-4000-8000-000000000003',
  s4: 'session-00000004-0000-4000-8000-000000000004',
  s5: 'session-00000005-0000-4000-8000-000000000005',
  s6: 'session-00000006-0000-4000-8000-000000000006',
  s7: 'session-00000007-0000-4000-8000-000000000007',
  s8: 'session-00000008-0000-4000-8000-000000000008',
  s9: 'session-00000009-0000-4000-8000-000000000009',
  peer: 'session-10000001-0000-4000-8000-000000000001',
}

function readJsonl(file) {
  try {
    return fs
      .readFileSync(file, 'utf8')
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean)
      .map((l) => JSON.parse(l))
  } catch {
    return []
  }
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

/**
 * Start one plugin instance with its own DSH_HOME and fake host.
 * sessionDefs: [{ id, cwd?, origin?, delegationDepth?, archived? }]
 */
async function startInstance(options = {}) {
  const {
    name = 'host-a',
    tag = 'a',
    peers = [],
    sessionDefs = [],
    allowWorkspaces = [],
    extraSettings = {},
    home: reuseHome = null,
    port: fixedPort = null,
    maxPerHour = undefined,
  } = options
  const home = reuseHome || fs.mkdtempSync(path.join(os.tmpdir(), `whaleharmony-topics-${tag}-`))
  const workspaceDir = path.join(home, 'workspace-a')
  fs.mkdirSync(workspaceDir, { recursive: true })
  const storeDir = path.join(home, 'storages', 'dsh-peer')
  fs.mkdirSync(storeDir, { recursive: true })
  const settingsPath = path.join(storeDir, 'settings.json')
  if (!fs.existsSync(settingsPath)) {
    const roots = allowWorkspaces.length ? allowWorkspaces : [workspaceDir]
    fs.writeFileSync(
      settingsPath,
      JSON.stringify({ allowWorkspaces: roots, minRunIntervalMs: 50, ...extraSettings }, null, 2) + '\n',
      'utf8',
    )
  }

  process.env.DSH_HOME = home
  instanceSeq += 1
  const mod = await import(`${INDEX_URL}?instance=${tag}-${instanceSeq}`)
  const port = fixedPort || (await freePort())

  const sessions = new Map()
  const archivedIds = []
  for (const def of sessionDefs) {
    const id = String(def.id)
    sessions.set(id, {
      id,
      archived: def.archived === true,
      header: {
        id,
        cwd: def.cwd ?? workspaceDir,
        origin: def.origin ?? 'user',
        delegationDepth: def.delegationDepth ?? 0,
        agentPreset: 'standard',
      },
    })
    if (def.archived === true) archivedIds.push(id)
  }

  const sched =
    homeSchedules.get(home) ||
    {
      creates: [],
      edits: [],
      runs: [],
      targets: new Map(),
      prompts: new Map(),
      deliveries: [],
      archivedDelivery: new Set(),
      pending: false,
      n: 0,
    }
  homeSchedules.set(home, sched)
  const warnings = []
  const services = new Map()
  services.set('workspaceRegistry', { list: () => [], archivedSessionIds: archivedIds })
  const toolDefs = new Map()
  const eventHandlers = new Map()
  const disposers = []

  const archivedForDelivery = (target) => {
    if (!target || target.kind !== 'session') return null
    const sid = String(target.sessionId)
    return sched.archivedDelivery.has(sid) ? sid : null
  }
  const archivedError = (sid) => {
    const err = new Error(`target Session "${sid}" is archived.`)
    err.code = 'invalid_rule'
    return err
  }

  const schedule = {
    create: async (req) => {
      const archived = archivedForDelivery(req.target)
      if (archived) throw archivedError(archived)
      sched.n += 1
      const id = 'task-' + sched.n
      sched.creates.push({ id, req })
      sched.targets.set(id, req.target)
      return { id }
    },
    edit: async (req) => {
      sched.edits.push(req)
      const current = sched.targets.get(req.id)
      const next = req.patch && req.patch.target ? req.patch.target : current
      const archived = archivedForDelivery(next)
      if (archived) throw archivedError(archived)
      if (req.patch && req.patch.target) sched.targets.set(req.id, req.patch.target)
      if (req.patch && typeof req.patch.prompt === 'string') sched.prompts.set(req.id, req.patch.prompt)
      return { ok: true }
    },
    run: async (req) => {
      sched.runs.push(req)
      const target = sched.targets.get(req.id) || null
      const archived = archivedForDelivery(target)
      if (archived) throw archivedError(archived)
      if (sched.pending) return { code: 'schedule_execution_pending' }
      const sid = target && target.kind === 'session' && target.sessionId ? String(target.sessionId) : 'session-auto-0001'
      sched.deliveries.push({ taskId: req.id, sessionId: sid, prompt: sched.prompts.get(req.id) || '' })
      return { code: 'ok', lastDelivery: { messageId: 'msg-' + req.id, targetSessionId: sid } }
    },
    history: async () => ({ records: [] }),
  }

  const ctx = {
    logger: { info: () => {}, warn: (m) => warnings.push(String(m)) },
    on: (event, fn) => {
      eventHandlers.set(event, fn)
    },
    tools: {
      get: () => undefined,
      register: (def) => {
        toolDefs.set(def.name, def)
        return () => {}
      },
    },
    sessions: {
      list: () => [...sessions.values()].filter((s) => s.archived !== true),
      get: (id) => sessions.get(id),
    },
    schedule,
    effect: (fn) => {
      const d = fn()
      if (typeof d === 'function') disposers.push(d)
      return () => {}
    },
    get: (nm) => services.get(nm),
    webServer: {
      register: () => () => {},
    },
  }

  const config = {
    name,
    port,
    host: '127.0.0.1',
    token: TOKEN,
    peers: peers.map((p) => ({ ...p })),
    discovery: false,
  }
  if (Number.isFinite(maxPerHour)) config.maxPerHour = maxPerHour
  mod.apply(ctx, config)

  const url = `http://127.0.0.1:${port}`
  const headers = { authorization: `Bearer ${TOKEN}` }
  await until(async () => {
    const res = await fetch(`${url}/hello`, { headers: { ...headers, connection: 'close' } })
    return res.ok
  }, `${name} listening`)

  const inst = {
    name,
    url,
    port,
    home,
    storeDir,
    workspaceDir,
    settingsPath,
    mod,
    ctx,
    toolDefs,
    sessions,
    archivedIds,
    sched,
    warnings,
    get topicsFile() {
      return path.join(storeDir, 'topics.json')
    },
    readTopics: () => readJson(path.join(storeDir, 'topics.json')),
    deliveryRows: () => readJsonl(path.join(storeDir, 'delivery.jsonl')),
    inboxRows: () => readJsonl(path.join(storeDir, 'inbox.jsonl')),
    queueRows: () => readJson(path.join(storeDir, 'delivery-queue.json')) || [],
    outboxRows: () => readJsonl(path.join(storeDir, 'outbox.jsonl')),
    deadLetters: () => readJsonl(path.join(storeDir, 'dead-letter.jsonl')),
    async tool(toolName, args = {}, sessionId = null) {
      const def = toolDefs.get(toolName)
      if (!def) throw new Error(`tool ${toolName} is not registered`)
      const exec = sessionId
        ? { agent: { id: sessionId, session: { id: sessionId, header: { id: sessionId } } } }
        : {}
      return await def.execute(args, exec)
    },
    async raw(method, pathname, body, extraHeaders = {}) {
      const res = await fetch(`${url}${pathname}`, {
        method,
        headers:
          body === undefined
            ? { ...headers, connection: 'close', ...extraHeaders }
            : { ...headers, connection: 'close', 'content-type': 'application/json', ...extraHeaders },
        body: body === undefined ? undefined : JSON.stringify(body),
      })
      const text = await res.text()
      let json = null
      try {
        json = JSON.parse(text)
      } catch {
        json = null
      }
      return { status: res.status, json, raw: text }
    },
    post: (body) => inst.raw('POST', '/message', body),
    hello: async () => (await inst.raw('GET', '/hello')).json,
    helloFeatures: async () => (await inst.raw('GET', '/hello')).json?.features || null,
    deliveredMarked: (sessionId, msgId) =>
      sched.deliveries.filter((d) => d.sessionId === sessionId && String(d.prompt).includes(MARKER(msgId))),
    deliveredAnywhere: (msgId) => sched.deliveries.filter((d) => String(d.prompt).includes(MARKER(msgId))),
    recordsFor: (msgId) => inst.deliveryRows().filter((r) => r.id === msgId),
    queueJob: (msgId) => (readJson(path.join(storeDir, 'delivery-queue.json')) || []).find((j) => j.id === msgId) || null,
    async dispose() {
      for (const d of disposers.reverse()) {
        try {
          await d()
        } catch {
          /* ignore */
        }
      }
      await wait(20)
    },
  }
  return inst
}

/** Minimal fake HTTP peer that records POST /message bodies. */
async function startFakePeer({ name, features = null, port: fixedPort = null }) {
  const received = []
  let posts = 0
  const server = http.createServer((req, res) => {
    const send = (code, obj) => {
      const body = JSON.stringify(obj)
      res.writeHead(code, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) })
      res.end(body)
    }
    if (req.method === 'GET' && req.url === '/hello') {
      send(200, {
        ok: true,
        name,
        peer: 'dsh-whaleharmony',
        version: '1.0.0',
        protocol: 2,
        sessions: 1,
        ...(features ? { features } : {}),
      })
      return
    }
    if (req.method === 'POST' && req.url === '/message') {
      let raw = ''
      req.on('data', (c) => {
        raw += c
      })
      req.on('end', () => {
        posts += 1
        let body = {}
        try {
          body = JSON.parse(raw)
        } catch {
          /* ignore */
        }
        received.push(body)
        send(200, { ok: true, id: body.id, chain: body.chain, hop: body.hop, name })
      })
      return
    }
    send(404, { ok: false, error: 'not found' })
  })
  const port = fixedPort || (await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port))))
  if (fixedPort) await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve))
  return {
    server,
    port,
    url: `http://127.0.0.1:${port}`,
    received,
    get posts() {
      return posts
    },
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections?.()
        server.close(() => resolve())
      }),
  }
}

// ------------------------------------------------------------------ A05
test('A05 topic lifecycle: create/list/rebind/close, validation and no settings writes', async (t) => {
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'whaleharmony-outside-'))
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }))
  const inst = await startInstance({
    tag: 'a05',
    peers: [{ name: 'peer-b', url: 'http://127.0.0.1:9' }],
    sessionDefs: [
      { id: S.s1 },
      { id: S.s2 },
      { id: S.peer, origin: 'subagent', delegationDepth: 1 },
      { id: S.s3, cwd: outside },
      { id: S.s4, archived: true },
    ],
  })
  t.after(() => inst.dispose())

  const def = inst.toolDefs.get('peer_topic')
  assert.ok(def, 'peer_topic tool must be registered')
  assert.equal(def.parameters.additionalProperties, false)
  assert.deepEqual(def.parameters.required, ['action'])

  const expectCode = async (args, code, sessionId = null) => {
    await assert.rejects(
      () => inst.tool('peer_topic', args, sessionId),
      (err) => {
        assert.equal(err.code, code, `expected ${code}, got ${err.code}: ${err.message}`)
        return true
      },
    )
  }

  await expectCode({}, 'E_TOPIC_BAD_ARGS')
  await expectCode({ action: 'nope' }, 'E_TOPIC_BAD_ARGS')
  await expectCode({ action: 'create' }, 'E_TOPIC_BAD_ARGS')
  await expectCode({ action: 'create', peer: 'nobody' }, 'E_TOPIC_FORBIDDEN')
  await expectCode({ action: 'create', peer: 'peer-b', sessionId: 'session-missing' }, 'E_TOPIC_FORBIDDEN')
  await expectCode({ action: 'create', peer: 'peer-b', sessionId: S.peer }, 'E_TOPIC_FORBIDDEN')
  await expectCode({ action: 'create', peer: 'peer-b', sessionId: S.s3 }, 'E_TOPIC_FORBIDDEN')
  await expectCode({ action: 'create', peer: 'peer-b', sessionId: S.s4 }, 'E_TOPIC_FORBIDDEN')
  await expectCode({ action: 'create', peer: 'peer-b' }, 'E_TOPIC_BAD_ARGS')
  await expectCode({ action: 'rebind', topicId: 'topic-00000000-0000-4000-8000-000000000000', sessionId: S.s1 }, 'E_TOPIC_UNKNOWN')
  await expectCode({ action: 'close', topicId: 'topic-00000000-0000-4000-8000-000000000000' }, 'E_TOPIC_UNKNOWN')
  await expectCode({ action: 'rebind', topicId: 'x' }, 'E_TOPIC_BAD_ARGS')
  await expectCode({ action: 'rebind', sessionId: S.s1 }, 'E_TOPIC_BAD_ARGS')

  const settingsBefore = fs.readFileSync(inst.settingsPath, 'utf8')

  const created = await inst.tool('peer_topic', { action: 'create', peer: 'peer-b', sessionId: S.s1 })
  assert.equal(created.ok, true)
  assert.match(created.topic.id, /^topic-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
  assert.equal(created.topic.peer, 'peer-b')
  assert.equal(created.topic.localSessionId, S.s1)
  assert.equal(created.topic.workspace, fs.realpathSync(inst.workspaceDir))
  assert.equal(created.topic.closedAt, null)
  assert.ok(created.topic.createdAt && created.topic.updatedAt)

  const topicId = created.topic.id
  const disk = inst.readTopics()
  assert.equal(disk.version, 1)
  assert.deepEqual(Object.keys(disk.topics), [topicId])
  assert.deepEqual(Object.keys(disk.topics[topicId]).sort(), [
    'closedAt',
    'createdAt',
    'localSessionId',
    'peer',
    'updatedAt',
    'workspace',
  ])
  assert.equal(disk.topics[topicId].localSessionId, S.s1)

  // caller defaults to the session shown in exec
  const byCaller = await inst.tool('peer_topic', { action: 'create', peer: 'peer-b' }, S.s2)
  assert.equal(byCaller.ok, true)
  assert.equal(byCaller.topic.localSessionId, S.s2)
  assert.equal(inst.readTopics().topics[byCaller.topic.id].localSessionId, S.s2)

  const listed = await inst.tool('peer_topic', { action: 'list' })
  assert.equal(listed.ok, true)
  assert.equal(listed.topics.length, 2)
  const row = listed.topics.find((x) => x.id === topicId)
  assert.equal(row.closedAt, null)
  assert.equal(row.pendingBlocks, 0)
  const filtered = await inst.tool('peer_topic', { action: 'list', peer: 'peer-b' })
  assert.equal(filtered.topics.length, 2)
  const none = await inst.tool('peer_topic', { action: 'list', peer: 'peer-x' })
  assert.deepEqual(none.topics, [])

  // rebind + idempotent repeat
  const rebound = await inst.tool('peer_topic', { action: 'rebind', topicId, sessionId: S.s2 })
  assert.equal(rebound.ok, true)
  assert.equal(rebound.resumed, 0)
  assert.equal(rebound.topic.localSessionId, S.s2)
  const reboundAgain = await inst.tool('peer_topic', { action: 'rebind', topicId, sessionId: S.s2 })
  assert.equal(reboundAgain.ok, true)
  assert.equal(reboundAgain.resumed, 0)
  assert.equal(reboundAgain.topic.localSessionId, S.s2)
  await expectCode({ action: 'rebind', topicId, sessionId: S.s3 }, 'E_TOPIC_FORBIDDEN')
  assert.equal(inst.readTopics().topics[topicId].localSessionId, S.s2, 'failed rebind must not change the binding')

  // close + idempotent repeat
  const closed = await inst.tool('peer_topic', { action: 'close', topicId })
  assert.equal(closed.ok, true)
  assert.ok(closed.topic.closedAt)
  const closedAgain = await inst.tool('peer_topic', { action: 'close', topicId })
  assert.equal(closedAgain.ok, true)
  assert.equal(closedAgain.topic.closedAt, closed.topic.closedAt)
  await expectCode({ action: 'rebind', topicId, sessionId: S.s1 }, 'E_TOPIC_CLOSED')
  const afterClose = await inst.tool('peer_topic', { action: 'list' })
  assert.equal(afterClose.topics.find((x) => x.id === topicId).closedAt, closed.topic.closedAt)
  assert.equal(afterClose.topics.find((x) => x.id === byCaller.topic.id).closedAt, null)

  // closing never writes settings
  assert.equal(fs.readFileSync(inst.settingsPath, 'utf8'), settingsBefore, 'peer_topic must not write settings.json')
  // no temp files left behind
  const leftovers = fs.readdirSync(inst.storeDir).filter((f) => f.includes('.tmp-'))
  assert.deepEqual(leftovers, [])
})

// ------------------------------------------------------------------ A06
test('A06 two instances: topic send and reply land only in the bound session', async (t) => {
  const portA = await freePort()
  const b = await startInstance({
    name: 'peer-b',
    tag: 'a06b',
    sessionDefs: [{ id: S.peer }],
    peers: [{ name: 'host-a', url: `http://127.0.0.1:${portA}`, token: TOKEN }],
  })
  const a = await startInstance({
    name: 'host-a',
    tag: 'a06a',
    port: portA,
    sessionDefs: [{ id: S.s1 }, { id: S.s2 }],
    peers: [{ name: 'peer-b', url: b.url, token: TOKEN }],
  })
  t.after(async () => {
    await a.dispose()
    await b.dispose()
  })

  assert.equal((await a.hello()).features.topics, true, '/hello features.topics must be true')
  assert.equal((await a.hello()).peer, 'dsh-whaleharmony')

  // B's own inbox target (the request is a normal message for B).
  await b.tool('peer_pin', { sessionId: S.peer })
  // Pin another session on A: topic traffic must never fall back to it.
  await a.tool('peer_pin', { sessionId: S.s2 })
  const created = await a.tool('peer_topic', { action: 'create', peer: 'peer-b', sessionId: S.s1 })
  const topicId = created.topic.id

  const sent = await a.tool('peer_send', { peer: 'peer-b', text: 'please review', topicId }, S.s1)
  assert.equal(sent.ok, true)
  assert.equal(sent.queued, false)
  assert.equal(sent.topicId, topicId)
  assert.equal(sent.route, null, 'topic sends must not echo the internal route')
  assert.ok(!JSON.stringify(sent).includes(S.peer), 'tool output must not echo the peer internal session')

  // B receives the message with topicId and a topic guide prompt.
  await until(() => b.deliveredMarked(S.peer, sent.id).length === 1, 'B delivery')
  const bInbox = b.inboxRows().find((m) => m.id === sent.id)
  assert.equal(bInbox.topicId, topicId)
  const bPrompt = b.sched.prompts.get(b.sched.deliveries.find((d) => d.prompt.includes(MARKER(sent.id))).taskId)
  assert.ok(bPrompt.includes(GUIDE(topicId)), 'topic guide text must be injected on the receiving side')
  assert.ok(!bPrompt.includes('hop=2'), 'topic guide must not ask for hop+1')
  assert.ok(!bPrompt.includes('原样带上 chain'))
  // B does not own the topic: the request is delivered through B's normal route and the
  // ticket is only carried along for the reply.
  const bRow = b.recordsFor(sent.id).find((r) => r.ok === true)
  assert.ok(bRow, 'B delivered the topic-tagged request through its normal route')
  assert.equal(bRow.routeSource, 'default')
  assert.equal(bRow.topicId, topicId)

  // B replies with the same topicId in a fresh chain at hop=1.
  const replyChain = crypto.randomUUID()
  const reply = await b.tool(
    'peer_send',
    { peer: 'host-a', text: 'review done', intent: 'note', topicId, chain: replyChain, hop: 1 },
    S.peer,
  )
  assert.equal(reply.ok, true)
  assert.equal(reply.topicId, topicId)

  await until(() => a.deliveredMarked(S.s1, reply.id).length === 1, 'A delivery to S1')
  assert.equal(a.deliveredMarked(S.s1, reply.id).length, 1, 'S1 receives exactly one copy')
  assert.equal(a.deliveredMarked(S.s2, reply.id).length, 0, 'the pinned session receives no copy')
  assert.equal(a.deliveredAnywhere(reply.id).length, 1, 'no broadcast')
  assert.equal(JSON.parse(fs.readFileSync(a.settingsPath, 'utf8')).targetSessionId, S.s2, 'pin must not change')

  const rows = a.recordsFor(reply.id)
  const okRow = rows.find((r) => r.ok === true)
  assert.ok(okRow, 'delivery row for the reply')
  assert.equal(okRow.routeSource, 'topic')
  assert.equal(okRow.resolvedSession, S.s1)
  assert.equal(okRow.topicId, topicId)

  // A's inbox keeps the topicId and the reply is visible to peer_inbox.
  const inbox = await a.tool('peer_inbox', { limit: 10 })
  const item = inbox.items.find((m) => m.id === reply.id)
  assert.ok(item)
  assert.equal(item.topicId, topicId)
  assert.equal(item.delivery.ok, true)
  assert.equal(item.delivery.retained, false)
})

// ------------------------------------------------------------------ A07
test('A07 multi-topic isolation: concurrent topics never cross sessions', async (t) => {
  const inst = await startInstance({
    tag: 'a07',
    peers: [{ name: 'peer-b', url: 'http://127.0.0.1:9' }],
    sessionDefs: [{ id: S.s1 }, { id: S.s2 }, { id: S.s3 }, { id: S.s4 }],
  })
  t.after(() => inst.dispose())
  await inst.tool('peer_pin', { sessionId: S.s4 })

  const t1 = (await inst.tool('peer_topic', { action: 'create', peer: 'peer-b', sessionId: S.s1 })).topic.id
  const t2 = (await inst.tool('peer_topic', { action: 'create', peer: 'peer-b', sessionId: S.s2 })).topic.id
  const t3 = (await inst.tool('peer_topic', { action: 'create', peer: 'peer-b', sessionId: S.s3 })).topic.id
  const t4 = (await inst.tool('peer_topic', { action: 'create', peer: 'peer-b', sessionId: S.s3 })).topic.id

  const send = (id, topicId, fromSession = 'session-aaaa0001-0000-4000-8000-000000000001') =>
    inst.post({ from: 'peer-b', text: 'message ' + id, id, topicId, chain: crypto.randomUUID(), hop: 1, intent: 'note', fromSession })

  const results = await Promise.all([
    send('m1', t1),
    send('m2', t2),
    send('m3', t3, 'session-aaaa0002-0000-4000-8000-000000000002'),
    send('m4', t4),
  ])
  for (const r of results) assert.equal(r.status, 200, r.raw)

  await until(
    () => ['m1', 'm2', 'm3', 'm4'].every((id) => inst.deliveredAnywhere(id).length >= 1),
    'all four deliveries',
  )
  assert.equal(inst.deliveredMarked(S.s1, 'm1').length, 1)
  assert.equal(inst.deliveredMarked(S.s2, 'm1').length, 0)
  assert.equal(inst.deliveredMarked(S.s3, 'm1').length, 0)
  assert.equal(inst.deliveredMarked(S.s4, 'm1').length, 0)
  assert.equal(inst.deliveredMarked(S.s2, 'm2').length, 1)
  assert.equal(inst.deliveredMarked(S.s1, 'm2').length, 0)
  assert.equal(inst.deliveredMarked(S.s3, 'm3').length, 1)
  assert.equal(inst.deliveredMarked(S.s3, 'm4').length, 1)
  assert.equal(inst.deliveredMarked(S.s4, 'm3').length, 0)
  assert.equal(inst.deliveredMarked(S.s4, 'm4').length, 0)
  assert.equal(inst.deliveredAnywhere('m3').length, 1)
  assert.equal(inst.deliveredAnywhere('m4').length, 1)
  assert.equal(inst.deliveredAnywhere('m1').length + inst.deliveredAnywhere('m2').length, 2)
  assert.equal(inst.deliveredMarked(S.s4, 'm1').length + inst.deliveredMarked(S.s4, 'm2').length, 0)

  // the link/default path is unchanged: a message without topicId goes to the pin
  const legacy = await inst.post({ from: 'peer-b', text: 'legacy', id: 'm5', chain: crypto.randomUUID(), hop: 1, intent: 'note' })
  assert.equal(legacy.status, 200)
  await until(() => inst.deliveredMarked(S.s4, 'm5').length === 1, 'legacy pinned delivery')
  assert.equal(inst.deliveredAnywhere('m5').length, 1)
})

// ------------------------------------------------------------------ A08
test('A08 fail-closed validation happens before dedupe, quota, inbox and never falls back', async (t) => {
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'whaleharmony-outside-a08-'))
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }))
  const inst = await startInstance({
    tag: 'a08',
    maxPerHour: 3,
    peers: [{ name: 'peer-b', url: 'http://127.0.0.1:9' }],
    sessionDefs: [
      { id: S.s1 },
      { id: S.s2 },
      { id: S.s3 },
      { id: S.s4 },
      { id: S.s5 },
      { id: S.s6 },
      { id: S.s7 },
      { id: S.s8 },
      { id: S.s9 },
    ],
  })
  t.after(() => inst.dispose())

  const t1 = (await inst.tool('peer_topic', { action: 'create', peer: 'peer-b', sessionId: S.s1 })).topic.id
  const tClosed = (await inst.tool('peer_topic', { action: 'create', peer: 'peer-b', sessionId: S.s2 })).topic.id
  await inst.tool('peer_topic', { action: 'close', topicId: tClosed })
  const tArch = (await inst.tool('peer_topic', { action: 'create', peer: 'peer-b', sessionId: S.s3 })).topic.id
  const tGone = (await inst.tool('peer_topic', { action: 'create', peer: 'peer-b', sessionId: S.s4 })).topic.id
  const tSub = (await inst.tool('peer_topic', { action: 'create', peer: 'peer-b', sessionId: S.s5 })).topic.id
  const tOut = (await inst.tool('peer_topic', { action: 'create', peer: 'peer-b', sessionId: S.s6 })).topic.id
  const tOkay = (await inst.tool('peer_topic', { action: 'create', peer: 'peer-b', sessionId: S.s7 })).topic.id

  // A link + a pin exist to prove a rejected topic request never falls back to them.
  await inst.tool('peer_pin', { sessionId: S.s8 })
  await inst.tool('peer_link', { action: 'create', peer: 'peer-b', localSession: S.s9, remoteHint: 'abcd0001' })

  // mutate the bound sessions to illegal states after creation
  inst.sessions.get(S.s3).archived = true
  inst.archivedIds.push(S.s3)
  inst.sessions.delete(S.s4)
  inst.sessions.get(S.s5).header.origin = 'subagent'
  inst.sessions.get(S.s5).header.delegationDepth = 1
  inst.sessions.get(S.s6).header.cwd = outside

  const base = (over = {}) => ({
    from: 'peer-b',
    text: 'hello',
    chain: crypto.randomUUID(),
    hop: 1,
    intent: 'note',
    ...over,
  })
  const bad = async (body, status, code) => {
    const r = await inst.post(body)
    assert.equal(r.status, status, `${JSON.stringify(body).slice(0, 80)} -> ${r.raw}`)
    assert.equal(r.json.code, code)
    return r
  }

  await bad(base({ id: 'bad-1', topicId: 123 }), 400, 'E_TOPIC_BAD')
  await bad(base({ id: 'bad-2', topicId: '' }), 400, 'E_TOPIC_BAD')
  await bad(base({ id: 'bad-3', topicId: '   ' }), 400, 'E_TOPIC_BAD')
  await bad(base({ id: 'bad-4', topicId: 'topic-' + 'a'.repeat(130) }), 400, 'E_TOPIC_BAD')
  await bad(base({ id: 'bad-5', topicId: t1, route: { session: S.s1 } }), 400, 'E_ROUTE_AMBIGUOUS')
  await bad(base({ id: 'bad-6', topicId: 'topic-00000000-0000-4000-8000-000000000000' }), 404, 'E_TOPIC_UNKNOWN')
  await bad(base({ id: 'bad-7', topicId: tClosed }), 410, 'E_TOPIC_CLOSED')
  await bad(base({ id: 'bad-8', topicId: t1, from: 'peer-x' }), 403, 'E_TOPIC_FORBIDDEN')
  await bad(base({ id: 'bad-9', topicId: tArch }), 409, 'E_TOPIC_TARGET_ARCHIVED')
  await bad(base({ id: 'bad-10', topicId: tGone }), 403, 'E_TOPIC_FORBIDDEN')
  await bad(base({ id: 'bad-11', topicId: tSub }), 403, 'E_TOPIC_FORBIDDEN')
  await bad(base({ id: 'bad-12', topicId: tOut }), 403, 'E_TOPIC_FORBIDDEN')
  // fromSession matching the link does not matter for a rejected topic
  await bad(base({ id: 'bad-13', topicId: tClosed, fromSession: 'session-abcd0001-0000-4000-8000-000000000001' }), 410, 'E_TOPIC_CLOSED')

  assert.equal(inst.sched.deliveries.length, 0, 'rejected requests must not deliver anything')
  const inboxBefore = inst.inboxRows()
  assert.equal(inboxBefore.some((m) => String(m.id).startsWith('bad-')), false, 'rejected requests never reach the inbox')
  const audit = inst.deliveryRows()
  for (const row of audit.filter((r) => String(r.id).startsWith('bad-'))) {
    assert.equal(row.ok, false)
    assert.equal(row.phase, 'route-rejected')
  }
  assert.ok(audit.some((r) => r.id === 'bad-1' && r.code === 'E_TOPIC_BAD'), 'format rejection is audited')
  assert.ok(audit.some((r) => r.id === 'bad-2' && r.code === 'E_TOPIC_BAD' && r.topicId == null), 'empty topicId audited with no topicId')
  assert.ok(audit.some((r) => r.id === 'bad-7' && r.code === 'E_TOPIC_CLOSED' && r.topicId === tClosed))
  assert.ok(audit.some((r) => r.id === 'bad-9' && r.code === 'E_TOPIC_TARGET_ARCHIVED'))
  const seen = readJson(path.join(inst.storeDir, 'seen.json')) || { ids: [] }
  assert.equal(seen.ids.some((id) => String(id).startsWith('bad-')), false, 'rejections must not write seen')

  // The same id that was rejected is still accepted later (no seen entry).
  const retry = await inst.post(base({ id: 'bad-8', topicId: tOkay, from: 'peer-b' }))
  assert.equal(retry.status, 200, retry.raw)
  assert.equal(retry.json.duplicate, undefined, 'a rejected id must not be treated as a duplicate')
  await until(() => inst.deliveredMarked(S.s7, 'bad-8').length === 1, 'valid retry delivery')
  assert.equal(inst.deliveredMarked(S.s8, 'bad-8').length, 0)
  assert.equal(inst.deliveredMarked(S.s9, 'bad-8').length, 0)

  // Quota: rejects above did not consume the 3/hour allowance (bad-8 above used the first slot).
  const q1 = await inst.post(base({ id: 'q-1', topicId: tOkay }))
  const q2 = await inst.post(base({ id: 'q-2', topicId: tOkay }))
  assert.equal(q1.status, 200, q1.raw)
  assert.equal(q2.status, 200, q2.raw)
  const q3 = await inst.post(base({ id: 'q-3', topicId: tOkay }))
  assert.equal(q3.status, 429, 'the third accepted message in the hour is rate limited')

  // The valid topic messages went only to the topic target.
  await until(
    () => inst.deliveredMarked(S.s7, 'q-1').length === 1 && inst.deliveredMarked(S.s7, 'q-2').length === 1,
    'quota deliveries',
  )
  assert.equal(inst.deliveredMarked(S.s8, 'q-1').length + inst.deliveredMarked(S.s8, 'q-2').length, 0)
  assert.equal(inst.deliveredMarked(S.s9, 'q-1').length + inst.deliveredMarked(S.s9, 'q-2').length, 0)
})

// ------------------------------------------------------------------ A09
test('A09 capability negotiation: topics only go to peers that advertise them', async (t) => {
  const oldPeer = await startFakePeer({ name: 'peer-old', features: { directed: true, links: true, linkCreate: true } })
  const newPeer = await startFakePeer({
    name: 'peer-new',
    features: { directed: true, links: true, linkCreate: true, topics: true },
  })
  const deadPortOld = await freePort()
  const deadPortNew = await freePort()
  const inst = await startInstance({
    tag: 'a09',
    peers: [
      { name: 'peer-old', url: oldPeer.url, token: TOKEN },
      { name: 'peer-new', url: newPeer.url, token: TOKEN },
      { name: 'peer-dead-old', url: `http://127.0.0.1:${deadPortOld}`, token: TOKEN },
      { name: 'peer-dead-new', url: `http://127.0.0.1:${deadPortNew}`, token: TOKEN },
    ],
  })
  let revivedOld = null
  let revivedNew = null
  t.after(async () => {
    await inst.dispose()
    await oldPeer.close()
    await newPeer.close()
    if (revivedOld) await revivedOld.close()
    if (revivedNew) await revivedNew.close()
  })

  const topicId = 'topic-11111111-1111-4111-8111-111111111111'

  // explicit support -> exactly one POST carrying the topicId
  const okSend = await inst.tool('peer_send', { peer: 'peer-new', text: 'with topic', topicId })
  assert.equal(okSend.ok, true)
  assert.equal(okSend.topicId, topicId)
  assert.equal(okSend.route, null)
  assert.equal(newPeer.posts, 1)
  assert.equal(newPeer.received[0].topicId, topicId)
  assert.equal(newPeer.received[0].id, okSend.id)
  assert.equal('route' in newPeer.received[0], false)

  // explicit lack of support -> local error, zero POST
  await assert.rejects(
    () => inst.tool('peer_send', { peer: 'peer-old', text: 'nope', topicId }),
    (err) => {
      assert.equal(err.code, 'E_TOPIC_UNSUPPORTED')
      return true
    },
  )
  assert.equal(oldPeer.posts, 0, 'an old peer must not receive a bare message')
  assert.equal(inst.outboxRows().length, 0, 'explicitly unsupported peers do not go to the outbox')

  // offline + unknown capability -> outbox with topicId, no POST
  const queuedOld = await inst.tool('peer_send', { peer: 'peer-dead-old', text: 'offline old', topicId })
  assert.equal(queuedOld.ok, true)
  assert.equal(queuedOld.queued, true)
  assert.equal(queuedOld.topicId, topicId)
  const outbox1 = inst.outboxRows()
  const entryOld = outbox1.find((e) => e.id === queuedOld.id)
  assert.ok(entryOld, 'outbox entry for the offline send')
  assert.equal(entryOld.topicId, topicId)
  assert.equal(entryOld.to, 'peer-dead-old')

  // the peer comes back as an OLD peer: retry re-checks /hello and dead-letters
  revivedOld = await startFakePeer({
    name: 'peer-dead-old',
    features: { directed: true, links: true, linkCreate: true },
    port: deadPortOld,
  })
  await inst.tool('peer_list')
  await until(() => inst.deadLetters().some((d) => d.id === queuedOld.id), 'dead letter for old peer')
  const dead = inst.deadLetters().find((d) => d.id === queuedOld.id)
  assert.equal(dead.phase, 'topic-unsupported')
  assert.equal(dead.topicId, topicId)
  assert.equal(revivedOld.posts, 0, 'never send bare to a peer that turned out old')
  await until(() => !inst.outboxRows().some((e) => e.id === queuedOld.id), 'outbox entry removed after dead letter')

  // offline + unknown -> outbox; peer comes back supporting topics -> retry with same id and topicId
  const queuedNew = await inst.tool('peer_send', { peer: 'peer-dead-new', text: 'offline new', topicId })
  assert.equal(queuedNew.queued, true)
  revivedNew = await startFakePeer({
    name: 'peer-dead-new',
    features: { directed: true, links: true, linkCreate: true, topics: true },
    port: deadPortNew,
  })
  await inst.tool('peer_list')
  await until(() => revivedNew.received.some((m) => m.id === queuedNew.id), 'retry to new peer')
  const got = revivedNew.received.find((m) => m.id === queuedNew.id)
  assert.equal(got.topicId, topicId)
  assert.equal(got.id, queuedNew.id, 'retries keep the same message id')
  await until(() => !inst.outboxRows().some((e) => e.id === queuedNew.id), 'outbox entry removed after success')
})

// ------------------------------------------------------------------ A10
test('A10 inbox guide text: topic messages get the new-chain guide, old messages stay on hop+1', async (t) => {
  const inst = await startInstance({
    tag: 'a10',
    peers: [{ name: 'peer-b', url: 'http://127.0.0.1:9' }],
    sessionDefs: [{ id: S.s1 }, { id: S.s2 }],
  })
  t.after(() => inst.dispose())
  const topicId = (await inst.tool('peer_topic', { action: 'create', peer: 'peer-b', sessionId: S.s1 })).topic.id

  const chainA = crypto.randomUUID()
  const r1 = await inst.post({ from: 'peer-b', text: 'topic msg', id: 't-msg-1', topicId, chain: chainA, hop: 1, intent: 'question' })
  assert.equal(r1.status, 200, r1.raw)
  assert.equal(r1.json.topicId, topicId)
  assert.equal(r1.json.route.source, 'topic')
  assert.equal(r1.json.route.target.sessionId, S.s1)
  await until(() => inst.deliveredMarked(S.s1, 't-msg-1').length === 1, 'topic delivery')

  const topicPrompt = inst.sched.prompts.get(
    inst.sched.deliveries.find((d) => String(d.prompt).includes(MARKER('t-msg-1'))).taskId,
  )
  assert.ok(topicPrompt.includes(GUIDE(topicId)), 'exact topic guide text')
  assert.ok(!topicPrompt.includes(`hop=2`), 'no old hop+1 instruction')
  assert.ok(!topicPrompt.includes('原样带上 chain'), 'no old chain instruction')
  assert.ok(!topicPrompt.includes(OLD_CHANNEL_WORD), 'no internal channel wording')
  assert.ok(!topicPrompt.includes(`chain="${chainA}"`), 'topic replies may start a new chain')

  const messages = await inst.raw('GET', '/messages?limit=10')
  const item1 = messages.json.items.find((m) => m.id === 't-msg-1')
  assert.equal(item1.topicId, topicId)
  const inbox1 = await inst.tool('peer_inbox', { limit: 10 })
  const i1 = inbox1.items.find((m) => m.id === 't-msg-1')
  assert.equal(i1.topicId, topicId)
  assert.equal(i1.delivery.ok, true)
  assert.deepEqual(
    { ok: i1.delivery.ok, phase: i1.delivery.phase, retained: i1.delivery.retained },
    { ok: true, phase: null, retained: false },
  )

  // no topicId -> old guide text (product wording only), unchanged hop+1 advice
  const chainB = crypto.randomUUID()
  const r2 = await inst.post({ from: 'peer-b', text: 'plain msg', id: 't-msg-2', chain: chainB, hop: 1, intent: 'note' })
  assert.equal(r2.status, 200, r2.raw)
  assert.equal(r2.json.topicId, null)
  await until(() => inst.sched.deliveries.some((d) => String(d.prompt).includes(MARKER('t-msg-2'))), 'plain delivery')
  const plainPrompt = inst.sched.deliveries.find((d) => String(d.prompt).includes(MARKER('t-msg-2'))).prompt
  assert.ok(plainPrompt.includes(`并原样带上 chain="${chainB}"、hop=2`), 'old hop+1 guide stays')
  assert.ok(!plainPrompt.includes('Topic:'), 'plain message carries no topic guide')
  assert.ok(!plainPrompt.includes(OLD_CHANNEL_WORD), 'no internal channel wording')
  const messages2 = await inst.raw('GET', '/messages?limit=10')
  assert.equal(messages2.json.items.find((m) => m.id === 't-msg-2').topicId, undefined)
  const inbox2 = await inst.tool('peer_inbox', { limit: 10 })
  assert.equal(inbox2.items.find((m) => m.id === 't-msg-2').topicId, null)
})

// ------------------------------------------------------------------ A11
test('A11 persistence: restart keeps topics, corrupt file is backed up, limit is 500, legacy queue is queued', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'whaleharmony-topics-a11-'))
  t.after(() => fs.rmSync(home, { recursive: true, force: true }))
  const storeDir = path.join(home, 'storages', 'dsh-peer')
  const topicsFile = path.join(storeDir, 'topics.json')

  // a) persist active + closed across a restart
  const first = await startInstance({
    tag: 'a11-1',
    home,
    peers: [{ name: 'peer-b', url: 'http://127.0.0.1:9' }],
    sessionDefs: [{ id: S.s1 }, { id: S.s2 }],
  })
  const tOpen = (await first.tool('peer_topic', { action: 'create', peer: 'peer-b', sessionId: S.s1 })).topic.id
  const tClosed = (await first.tool('peer_topic', { action: 'create', peer: 'peer-b', sessionId: S.s2 })).topic.id
  const closedAt = (await first.tool('peer_topic', { action: 'close', topicId: tClosed })).topic.closedAt
  await first.dispose()

  const second = await startInstance({
    tag: 'a11-2',
    home,
    peers: [{ name: 'peer-b', url: 'http://127.0.0.1:9' }],
    sessionDefs: [{ id: S.s1 }, { id: S.s2 }],
  })
  const listed = await second.tool('peer_topic', { action: 'list' })
  assert.equal(listed.topics.length, 2)
  assert.equal(listed.topics.find((x) => x.id === tOpen).closedAt, null)
  assert.equal(listed.topics.find((x) => x.id === tOpen).localSessionId, S.s1)
  assert.equal(listed.topics.find((x) => x.id === tClosed).closedAt, closedAt)
  const afterRestart = await second.post({ from: 'peer-b', text: 'after restart', id: 'restart-1', topicId: tOpen, chain: crypto.randomUUID(), hop: 1 })
  assert.equal(afterRestart.status, 200, afterRestart.raw)
  await until(() => second.deliveredMarked(S.s1, 'restart-1').length === 1, 'delivery after restart')
  await second.dispose()

  // b) corrupt JSON -> backup .corrupt-<ts>, start empty, create works again
  fs.writeFileSync(topicsFile, '{ this is not json', 'utf8')
  const third = await startInstance({
    tag: 'a11-3',
    home,
    peers: [{ name: 'peer-b', url: 'http://127.0.0.1:9' }],
    sessionDefs: [{ id: S.s1 }],
  })
  const backups = fs.readdirSync(storeDir).filter((f) => /^topics\.json\.corrupt-\d+$/.test(f))
  assert.equal(backups.length, 1, 'corrupt topics.json is backed up as .corrupt-<ts>')
  assert.equal(fs.readFileSync(path.join(storeDir, backups[0]), 'utf8'), '{ this is not json')
  assert.deepEqual((await third.tool('peer_topic', { action: 'list' })).topics, [])
  const fresh = await third.tool('peer_topic', { action: 'create', peer: 'peer-b', sessionId: S.s1 })
  assert.equal(fresh.ok, true)
  assert.equal(third.readTopics().topics[fresh.topic.id].localSessionId, S.s1)
  await third.dispose()

  // c) limit: 500 entries including closed
  const entries = {}
  for (let i = 0; i < 500; i += 1) {
    const id = `topic-${String(i).padStart(8, '0')}-0000-4000-8000-000000000000`
    entries[id] = {
      peer: 'peer-b',
      localSessionId: S.s1,
      workspace: fs.realpathSync(path.join(home, 'workspace-a')),
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      closedAt: i % 2 === 0 ? '2026-01-02T00:00:00.000Z' : null,
    }
  }
  fs.writeFileSync(topicsFile, JSON.stringify({ version: 1, topics: entries }, null, 2) + '\n', 'utf8')
  const fourth = await startInstance({
    tag: 'a11-4',
    home,
    peers: [{ name: 'peer-b', url: 'http://127.0.0.1:9' }],
    sessionDefs: [{ id: S.s1 }],
  })
  assert.equal(fourth.readTopics() && Object.keys(fourth.readTopics().topics).length, 500)
  await assert.rejects(
    () => fourth.tool('peer_topic', { action: 'create', peer: 'peer-b', sessionId: S.s1 }),
    (err) => {
      assert.equal(err.code, 'E_TOPIC_LIMIT')
      return true
    },
  )
  assert.equal(Object.keys(fourth.readTopics().topics).length, 500, 'existing topics are not evicted')
  await fourth.dispose()

  // d) legacy delivery-queue.json entries without the new fields behave as queued
  fs.writeFileSync(topicsFile, JSON.stringify({ version: 1, topics: {} }) + '\n', 'utf8')
  fs.writeFileSync(
    path.join(storeDir, 'delivery-queue.json'),
    JSON.stringify(
      [
        {
          text: 'legacy job text\n\n<!-- dsh-peer:legacy-1 -->',
          id: 'legacy-1',
          from: 'peer-b',
          target: { kind: 'session', sessionId: S.s1 },
          routeSource: 'explicit',
          fromSession: null,
          workspace: null,
          degraded: false,
          ownerHost: null,
        },
      ],
      null,
      2,
    ) + '\n',
    'utf8',
  )
  const fifth = await startInstance({
    tag: 'a11-5',
    home,
    sessionDefs: [{ id: S.s1 }],
  })
  await until(() => fifth.deliveredMarked(S.s1, 'legacy-1').length === 1, 'legacy queue job delivery')
  const legacyRow = fifth.recordsFor('legacy-1').find((r) => r.ok === true)
  assert.ok(legacyRow)
  assert.equal(legacyRow.resolvedSession, S.s1)
  await until(() => fifth.queueRows().length === 0, 'legacy queue drained')
  await fifth.dispose()
})

// ------------------------------------------------------------------ A12
test('A12 archived targets are retained as blocked jobs and do not wedge the queue', async (t) => {
  const inst = await startInstance({
    tag: 'a12',
    peers: [{ name: 'peer-b', url: 'http://127.0.0.1:9' }],
    sessionDefs: [{ id: S.s1 }, { id: S.s2 }, { id: S.s3 }, { id: S.s4 }],
  })
  t.after(() => inst.dispose())
  const t1 = (await inst.tool('peer_topic', { action: 'create', peer: 'peer-b', sessionId: S.s1 })).topic.id
  const t2 = (await inst.tool('peer_topic', { action: 'create', peer: 'peer-b', sessionId: S.s2 })).topic.id
  await inst.tool('peer_pin', { sessionId: S.s3 })

  // The session still looks live to the HTTP validation, but the host reports it
  // archived when delivery actually runs (the race this feature exists for).
  inst.sched.archivedDelivery.add(S.s1)
  const blockedMsg = await inst.post({ from: 'peer-b', text: 'will be blocked', id: 'blk-1', topicId: t1, chain: crypto.randomUUID(), hop: 1 })
  assert.equal(blockedMsg.status, 200, blockedMsg.raw)
  assert.equal(blockedMsg.json.queued, true)

  await until(() => inst.recordsFor('blk-1').some((r) => r.phase === 'target-archived'), 'target-archived audit')
  const row = inst.recordsFor('blk-1').find((r) => r.phase === 'target-archived')
  assert.equal(row.ok, false)
  assert.equal(row.retained, true)
  assert.equal(row.topicId, t1)

  await until(
    () => {
      const job = inst.queueJob('blk-1')
      return job && job.status === 'blocked'
    },
    'blocked queue job',
  )
  const job = inst.queueJob('blk-1')
  assert.equal(job.status, 'blocked')
  assert.equal(job.blockedReason, 'target-archived')
  assert.ok(job.blockedAt && !Number.isNaN(Date.parse(job.blockedAt)))
  assert.ok(job.attempts >= 1)
  assert.equal(job.topicId, t1)
  assert.equal(job.text.includes('will be blocked'), true)
  const topicAfter = inst.readTopics().topics[t1]
  assert.ok(topicAfter, 'the topic is never deleted on archive')
  assert.equal(topicAfter.closedAt, null)
  const listAfter = await inst.tool('peer_topic', { action: 'list' })
  assert.equal(listAfter.topics.find((x) => x.id === t1).pendingBlocks, 1)

  // close is refused while an undelivered blocked job exists
  await assert.rejects(
    () => inst.tool('peer_topic', { action: 'close', topicId: t1 }),
    (err) => {
      assert.equal(err.code, 'E_TOPIC_PENDING')
      return true
    },
  )
  assert.equal(inst.readTopics().topics[t1].closedAt, null, 'refused close must leave the topic open')

  // the blocked head does not stop the next queued job
  const nextMsg = await inst.post({ from: 'peer-b', text: 'goes through', id: 'blk-2', topicId: t2, chain: crypto.randomUUID(), hop: 1 })
  assert.equal(nextMsg.status, 200, nextMsg.raw)
  await until(() => inst.deliveredMarked(S.s2, 'blk-2').length === 1, 'queued job after blocked head')
  assert.equal(inst.queueJob('blk-1').status, 'blocked', 'blocked job stays in the queue')
  assert.equal(inst.queueJob('blk-2'), null, 'delivered job is removed')

  // old path (no topic) is also retained and visible, and never auto-rerouted
  inst.sched.archivedDelivery.add(S.s3)
  const legacyMsg = await inst.post({ from: 'peer-b', text: 'legacy will block', id: 'blk-3', chain: crypto.randomUUID(), hop: 1 })
  assert.equal(legacyMsg.status, 200, legacyMsg.raw)
  await until(() => inst.recordsFor('blk-3').some((r) => r.phase === 'target-archived'), 'legacy target-archived audit')
  const legacyRow = inst.recordsFor('blk-3').find((r) => r.phase === 'target-archived')
  assert.equal(legacyRow.retained, true)
  assert.equal('topicId' in legacyRow, false, 'old path rows do not gain a topicId')
  await until(
    () => {
      const j = inst.queueJob('blk-3')
      return j && j.status === 'blocked'
    },
    'legacy blocked job',
  )
  const legacyJob = inst.queueJob('blk-3')
  assert.equal('topicId' in legacyJob, false)
  assert.equal(legacyJob.blockedReason, 'target-archived')
  await wait(100)
  assert.equal(inst.deliveredAnywhere('blk-3').length, 0, 'legacy blocked jobs are not auto-rerouted')

  // a later plain message still gets delivered (new_once fallback after unpin)
  const plain = await inst.post({ from: 'peer-b', text: 'plain after block', id: 'blk-4', chain: crypto.randomUUID(), hop: 1 })
  assert.equal(plain.status, 200, plain.raw)
  await until(() => inst.deliveredAnywhere('blk-4').length >= 1, 'plain delivery after blocked legacy job')
  assert.equal(inst.queueJob('blk-3').status, 'blocked', 'legacy blocked job is still retained')
})

// ------------------------------------------------------------------ A13
test('A13 rebind resumes blocked jobs exactly once, survives restart, and re-blocks on another archived target', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'whaleharmony-topics-a13-'))
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'whaleharmony-outside-a13-'))
  t.after(() => {
    fs.rmSync(home, { recursive: true, force: true })
    fs.rmSync(outside, { recursive: true, force: true })
  })
  const defs = [
    { id: S.s1 },
    { id: S.s2 },
    { id: S.s3 },
    { id: S.s4 },
    { id: S.s5 },
  ]

  const first = await startInstance({
    tag: 'a13-1',
    home,
    peers: [{ name: 'peer-b', url: 'http://127.0.0.1:9' }],
    sessionDefs: [...defs, { id: S.s6, cwd: outside }],
  })
  const topicId = (await first.tool('peer_topic', { action: 'create', peer: 'peer-b', sessionId: S.s1 })).topic.id
  first.sched.archivedDelivery.add(S.s1)
  const msg = await first.post({ from: 'peer-b', text: 'deliver me once', id: 'rb-1', topicId, chain: crypto.randomUUID(), hop: 1 })
  assert.equal(msg.status, 200, msg.raw)
  await until(() => first.queueJob('rb-1') && first.queueJob('rb-1').status === 'blocked', 'blocked on S1')

  // invalid new target: rejected, binding unchanged
  await assert.rejects(
    () => first.tool('peer_topic', { action: 'rebind', topicId, sessionId: S.s6 }),
    (err) => {
      assert.equal(err.code, 'E_TOPIC_FORBIDDEN')
      return true
    },
  )
  assert.equal(first.readTopics().topics[topicId].localSessionId, S.s1)
  assert.equal(first.queueJob('rb-1').status, 'blocked')

  // rebind to S2, which is archived before delivery: blocked again, no success record
  first.sched.archivedDelivery.add(S.s2)
  const rebound1 = await first.tool('peer_topic', { action: 'rebind', topicId, sessionId: S.s2 })
  assert.equal(rebound1.ok, true)
  assert.equal(rebound1.resumed, 1)
  assert.equal(rebound1.topic.localSessionId, S.s2)
  assert.equal(first.readTopics().topics[topicId].localSessionId, S.s2)
  await until(
    () => first.recordsFor('rb-1').filter((r) => r.phase === 'target-archived' && r.retained === true).length >= 2,
    'second archive block',
  )
  await until(() => first.queueJob('rb-1') && first.queueJob('rb-1').status === 'blocked', 'blocked again on S2')
  assert.equal(first.queueJob('rb-1').attempts >= 2, true)
  assert.equal(first.recordsFor('rb-1').some((r) => r.ok === true), false, 'no success record before delivery')
  assert.equal(first.deliveredMarked(S.s1, 'rb-1').length, 0)
  assert.equal(first.deliveredMarked(S.s2, 'rb-1').length, 0)
  const blockedBeforeRestart = first.queueJob('rb-1')
  assert.equal(blockedBeforeRestart.status, 'blocked')
  await first.dispose()

  // restart: the blocked job is still there and not retried on startup
  const second = await startInstance({
    tag: 'a13-2',
    home,
    peers: [{ name: 'peer-b', url: 'http://127.0.0.1:9' }],
    sessionDefs: defs,
  })
  await wait(120)
  assert.equal(second.queueJob('rb-1').status, 'blocked', 'startup does not auto-retry blocked jobs')
  assert.equal(second.sched.deliveries.length, 0)

  // after restart, rebind to a healthy session -> delivered exactly once
  const rebound2 = await second.tool('peer_topic', { action: 'rebind', topicId, sessionId: S.s3 })
  assert.equal(rebound2.ok, true)
  assert.equal(rebound2.resumed, 1)
  assert.equal(rebound2.topic.localSessionId, S.s3)
  await until(() => second.deliveredMarked(S.s3, 'rb-1').length === 1, 'delivery after restart rebind')
  assert.equal(second.deliveredMarked(S.s3, 'rb-1').length, 1)
  assert.equal(second.deliveredAnywhere('rb-1').length, 1, 'exactly once, no old targets')
  assert.equal(second.queueRows().length, 0, 'queue drained after success')
  const okRows = second.recordsFor('rb-1').filter((r) => r.ok === true)
  assert.equal(okRows.length, 1, 'exactly one success record')
  assert.equal(okRows[0].resolvedSession, S.s3)
  assert.equal(okRows[0].routeSource, 'topic')
  assert.equal(okRows[0].topicId, topicId)

  // resending the same id is blocked by seen (duplicate), no second delivery
  const dup = await second.post({ from: 'peer-b', text: 'deliver me once', id: 'rb-1', topicId, chain: crypto.randomUUID(), hop: 1 })
  assert.equal(dup.status, 200)
  assert.equal(dup.json.duplicate, true)
  await wait(80)
  assert.equal(second.deliveredMarked(S.s3, 'rb-1').length, 1, 'duplicate id does not deliver again')
  assert.equal(second.recordsFor('rb-1').filter((r) => r.ok === true).length, 1)
  await second.dispose()
})

// ------------------------------------------------------------------ A14
test('A14 peer_inbox exposes topicId and the latest delivery status without breaking old rows', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'whaleharmony-topics-a14-'))
  t.after(() => fs.rmSync(home, { recursive: true, force: true }))
  const storeDir = path.join(home, 'storages', 'dsh-peer')
  fs.mkdirSync(storeDir, { recursive: true })
  const oldDeliveryLine = JSON.stringify({ at: '2026-01-01T00:00:00.000Z', id: 'old-1', ok: true, waitedMs: 12 }) + '\n'
  fs.writeFileSync(path.join(storeDir, 'delivery.jsonl'), oldDeliveryLine, 'utf8')
  const seeded = [
    { id: 'old-1', from: 'peer-b', text: 'old with delivery', intent: 'note', chain: 'c-old-1', hop: 1, at: '2026-01-01T00:00:00.000Z' },
    { id: 'old-2', from: 'peer-b', text: 'old without delivery', intent: 'note', chain: 'c-old-2', hop: 1, at: '2026-01-01T00:00:01.000Z' },
  ]
  fs.writeFileSync(
    path.join(storeDir, 'inbox.jsonl'),
    seeded.map((m) => JSON.stringify(m)).join('\n') + '\n',
    'utf8',
  )

  const inst = await startInstance({
    tag: 'a14',
    home,
    peers: [{ name: 'peer-b', url: 'http://127.0.0.1:9' }],
    sessionDefs: [{ id: S.s1 }, { id: S.s2 }],
  })
  t.after(() => inst.dispose())

  const inbox0 = await inst.tool('peer_inbox', { limit: 10 })
  const old1 = inbox0.items.find((m) => m.id === 'old-1')
  const old2 = inbox0.items.find((m) => m.id === 'old-2')
  assert.deepEqual(
    { ok: old1.delivery.ok, phase: old1.delivery.phase, at: old1.delivery.at, retained: old1.delivery.retained },
    { ok: true, phase: null, at: '2026-01-01T00:00:00.000Z', retained: false },
  )
  assert.equal(old1.topicId, null)
  assert.equal(old2.delivery, null, 'no delivery record -> null')
  assert.equal(old2.topicId, null)
  assert.equal(old1.text, 'old with delivery')
  assert.equal(old1.chain, 'c-old-1')
  assert.equal(old1.hop, 1)

  const topicId = (await inst.tool('peer_topic', { action: 'create', peer: 'peer-b', sessionId: S.s1 })).topic.id
  const topic2 = (await inst.tool('peer_topic', { action: 'create', peer: 'peer-b', sessionId: S.s2 })).topic.id

  const okMsg = await inst.post({ from: 'peer-b', text: 'topic ok', id: 'a14-ok', topicId, chain: crypto.randomUUID(), hop: 1 })
  assert.equal(okMsg.status, 200, okMsg.raw)
  await until(() => inst.recordsFor('a14-ok').some((r) => r.ok === true), 'topic success')

  inst.sched.archivedDelivery.add(S.s2)
  const blkMsg = await inst.post({ from: 'peer-b', text: 'topic blocked', id: 'a14-blk', topicId: topic2, chain: crypto.randomUUID(), hop: 1 })
  assert.equal(blkMsg.status, 200, blkMsg.raw)
  await until(() => inst.recordsFor('a14-blk').some((r) => r.phase === 'target-archived'), 'topic blocked')
  await until(() => inst.queueJob('a14-blk') && inst.queueJob('a14-blk').status === 'blocked', 'blocked queue job')

  const inbox1 = await inst.tool('peer_inbox', { limit: 10 })
  const okItem = inbox1.items.find((m) => m.id === 'a14-ok')
  assert.equal(okItem.topicId, topicId)
  assert.equal(okItem.delivery.ok, true)
  assert.equal(okItem.delivery.retained, false)
  assert.ok(okItem.delivery.at)
  const blkItem = inbox1.items.find((m) => m.id === 'a14-blk')
  assert.equal(blkItem.topicId, topic2)
  assert.deepEqual(
    { ok: blkItem.delivery.ok, phase: blkItem.delivery.phase, retained: blkItem.delivery.retained },
    { ok: false, phase: 'target-archived', retained: true },
  )

  // /messages carries topicId for topic items and leaves old items untouched
  const messages = await inst.raw('GET', '/messages?limit=10')
  assert.equal(messages.json.items.find((m) => m.id === 'a14-ok').topicId, topicId)
  assert.equal(messages.json.items.find((m) => m.id === 'a14-blk').topicId, topic2)
  assert.equal('topicId' in messages.json.items.find((m) => m.id === 'old-1'), false)
  const inboxFileLines = inst.inboxRows()
  assert.deepEqual(inboxFileLines.find((m) => m.id === 'old-1'), seeded[0], 'old inbox rows stored unchanged')

  // "latest delivery record wins": unblock by rebinding to the same (now healthy) session
  inst.sched.archivedDelivery.delete(S.s2)
  const resumed = await inst.tool('peer_topic', { action: 'rebind', topicId: topic2, sessionId: S.s2 })
  assert.equal(resumed.resumed, 1)
  await until(() => inst.recordsFor('a14-blk').some((r) => r.ok === true), 'resumed success')
  const inbox2 = await inst.tool('peer_inbox', { limit: 10 })
  const blkItem2 = inbox2.items.find((m) => m.id === 'a14-blk')
  assert.equal(blkItem2.delivery.ok, true)
  assert.equal(blkItem2.delivery.retained, false)
  assert.equal(blkItem2.delivery.phase, null)
  assert.ok(blkItem2.delivery.at >= '2026-01-01T00:00:00.000Z')

  // old delivery.jsonl rows are untouched (still the first line, verbatim)
  assert.equal(fs.readFileSync(path.join(storeDir, 'delivery.jsonl'), 'utf8').split('\n')[0] + '\n', oldDeliveryLine)
})
