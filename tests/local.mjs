// Offline contract and integration tests for the optional dsh-whaleharmony local transport.
// Uses only Node built-ins; no network services except the plugin's own loopback
// HTTP listener in the quota-isolation regression.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import { test, after } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  createSpecForDirectory,
  createSpecForSession,
  normalizeTargetForV3,
  workspaceDirectory,
} from '../workspace-compat.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PLUGIN_DIR = path.resolve(HERE, '..')
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'whaleharmony-local-'))
process.env.DSH_HOME = TMP

const STORE_DIR = path.join(TMP, 'storages', 'dsh-peer')
const SETTINGS_FILE = path.join(STORE_DIR, 'settings.json')
const DELIVERY_FILE = path.join(STORE_DIR, 'delivery.jsonl')

const WS1 = path.join(TMP, 'Workspace One')
const WS2 = path.join(TMP, 'Workspace Two')
const WS3 = path.join(TMP, 'Workspace Three')
for (const dir of [WS1, WS2, WS3]) fs.mkdirSync(dir, { recursive: true })
const WS2_ALIAS = path.join(TMP, 'Workspace Two Alias')
let hasAlias = true
try {
  fs.symlinkSync(WS2, WS2_ALIAS, process.platform === 'win32' ? 'junction' : 'dir')
} catch {
  hasAlias = false
}
const REAL_WS1 = fs.realpathSync(WS1)
const REAL_WS2 = fs.realpathSync(WS2)
const REAL_WS3 = fs.realpathSync(WS3)
const caseAlias = (p) => (process.platform === 'win32' ? p.toUpperCase() : p)

const local = await import('../local-transport.js')
const { apply, inject } = await import('../index.js')
const pkg = JSON.parse(fs.readFileSync(path.join(PLUGIN_DIR, 'package.json'), 'utf8'))

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

after(() => {
  try {
    fs.rmSync(TMP, { recursive: true, force: true })
  } catch {
    /* temp cleanup is best effort on Windows junctions */
  }
})

function writeSettings(settings) {
  fs.mkdirSync(STORE_DIR, { recursive: true })
  fs.writeFileSync(SETTINGS_FILE, JSON.stringify(settings, null, 2) + '\n', 'utf8')
}

function readAudit() {
  try {
    return fs
      .readFileSync(DELIVERY_FILE, 'utf8')
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => JSON.parse(line))
  } catch (err) {
    if (err.code === 'ENOENT') return []
    throw err
  }
}

function hasOwn(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key)
}

async function freePort() {
  return await new Promise((resolve, reject) => {
    const s = http.createServer()
    s.once('error', reject)
    s.listen(0, '127.0.0.1', () => {
      const port = s.address().port
      s.close(() => resolve(port))
    })
  })
}

function codeOf(expected, pattern) {
  return (err) => {
    assert.equal(err?.code, expected, `expected code ${expected}, got ${err?.code}: ${err?.message}`)
    if (pattern) assert.match(String(err.message), pattern)
    return true
  }
}

// ------------------------------------------------------------------ pure logic
test('normalizeLocalConfig: defaults, strict types, invalid delivery warns once', () => {
  assert.deepEqual(local.normalizeLocalConfig(), {
    localEnabled: false,
    localDefaultDelivery: 'queue',
    localMaxMessageBytes: 65536,
    localCreateLimit: 5,
  })
  assert.deepEqual(local.normalizeLocalConfig(null), local.LOCAL_DEFAULTS)
  assert.equal(local.normalizeLocalConfig({ localEnabled: 'true' }).localEnabled, false)
  assert.equal(local.normalizeLocalConfig({ localEnabled: true }).localEnabled, true)
  assert.equal(local.normalizeLocalConfig({ localDefaultDelivery: 'steer' }).localDefaultDelivery, 'steer')
  assert.deepEqual(
    local.normalizeLocalConfig({
      localDefaultDelivery: 'now',
      localMaxMessageBytes: 0,
      localCreateLimit: 1.5,
    }),
    { localEnabled: false, localDefaultDelivery: 'queue', localMaxMessageBytes: 65536, localCreateLimit: 5 },
  )
  assert.equal(local.normalizeLocalConfig({ localMaxMessageBytes: Number.MAX_SAFE_INTEGER }).localMaxMessageBytes, Number.MAX_SAFE_INTEGER)
  assert.equal(local.normalizeLocalConfig({ localMaxMessageBytes: '123' }).localMaxMessageBytes, 65536)
  const warnings = []
  const normalized = local.normalizeLocalConfig(
    { localDefaultDelivery: 'BOGUS', localMaxMessageBytes: 100, localCreateLimit: 2 },
    { warn: (message) => warnings.push(message) },
  )
  assert.deepEqual(normalized, {
    localEnabled: false,
    localDefaultDelivery: 'queue',
    localMaxMessageBytes: 100,
    localCreateLimit: 2,
  })
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /localDefaultDelivery/)
  assert.equal(local.localError('E_LOCAL_BAD_ARGS', 'E_LOCAL_BAD_ARGS: already prefixed').message, 'E_LOCAL_BAD_ARGS: already prefixed')
})

test('classifyLocalArgs: action defaults and verbatim message bodies', () => {
  assert.deepEqual(local.classifyLocalArgs({ action: 'list' }), {
    action: 'list',
    query: null,
    workspace: null,
    limit: 20,
  })
  assert.deepEqual(local.classifyLocalArgs({ action: 'list', query: '  MiXeD  ', limit: 100 }), {
    action: 'list',
    query: 'mixed',
    workspace: null,
    limit: 100,
  })
  const body = '  first line\n  second line  '
  assert.deepEqual(local.classifyLocalArgs({ action: 'send', session_id: '  session-b  ', message: body }), {
    action: 'send',
    session_id: 'session-b',
    message: body,
    delivery: 'queue',
    intent: 'note',
    chain: null,
    hop: 1,
    originId: null,
  })
  assert.equal(
    local.classifyLocalArgs(
      { action: 'send', session_id: 'session-b', message: body },
      { localDefaultDelivery: 'steer' },
    ).delivery,
    'steer',
  )
  assert.deepEqual(
    local.classifyLocalArgs({
      action: 'send',
      session_id: 'session-b',
      message: body,
      delivery: 'steer',
      intent: 'question',
      chain: '  c-1  ',
      hop: 2,
      originId: '  origin-1  ',
    }),
    {
      action: 'send',
      session_id: 'session-b',
      message: body,
      delivery: 'steer',
      intent: 'question',
      chain: 'c-1',
      hop: 2,
      originId: 'origin-1',
    },
  )
  assert.deepEqual(
    local.classifyLocalArgs({
      action: 'create',
      title: `  ${'t'.repeat(120)}  `,
      message: body,
      workspace: '  /tmp/ws  ',
      agentPreset: '  code  ',
    }),
    {
      action: 'create',
      title: 't'.repeat(120),
      message: body,
      workspace: '/tmp/ws',
      agentPreset: 'code',
    },
  )
  assert.equal(
    local.classifyLocalArgs({ action: 'create', title: 'T', message: body, agentPreset: '   ' }).agentPreset,
    null,
  )
})

test('classifyLocalArgs: malformed shapes and per-action extra fields are BAD_ARGS', () => {
  const baseSend = { action: 'send', session_id: 'session-b', message: 'x' }
  const cases = [
    null,
    [],
    {},
    { action: 'bulk' },
    { action: 'send', session_id: 'session-b' },
    { ...baseSend, message: '   \n\t ' },
    { ...baseSend, session_id: '   ' },
    { ...baseSend, delivery: 'now' },
    { ...baseSend, intent: 'chat' },
    { ...baseSend, hop: 0 },
    { ...baseSend, hop: 1.5 },
    { ...baseSend, hop: '1' },
    { ...baseSend, chain: '   ' },
    { ...baseSend, chain: 'c'.repeat(129) },
    { ...baseSend, originId: '' },
    { ...baseSend, originId: 'o'.repeat(129) },
    { ...baseSend, extra: true },
    { action: 'list', query: 42 },
    { action: 'list', limit: 0 },
    { action: 'list', limit: 101 },
    { action: 'list', limit: 1.5 },
    { action: 'list', workspace: '  ' },
    { action: 'list', message: 'x' },
    { action: 'create', title: '   ', message: 'x' },
    { action: 'create', title: 't'.repeat(121), message: 'x' },
    { action: 'create', title: 'T', message: '   ' },
    { action: 'create', title: 'T', message: 'x', workspace: '' },
    { action: 'create', title: 'T', message: 'x', agentPreset: 5 },
    { action: 'create', title: 'T', message: 'x', delivery: 'queue' },
  ]
  for (const args of cases) {
    assert.throws(() => local.classifyLocalArgs(args), codeOf('E_LOCAL_BAD_ARGS'), JSON.stringify(args))
  }
})

test('renderLocalRelay: exact attribution literal, metadata, and unchanged body', () => {
  const body = '  keep  every\nblank line\n'
  const blocks = local.renderLocalRelay(
    {
      senderSessionId: 'session-a',
      senderTitle: 'Planner "One"',
      intent: 'question',
      chain: 'chain-1',
      hop: 2,
      originId: 'origin-9',
    },
    body,
  )
  const expected =
    'Message from local session "session-a" ("Planner \\"One\\"") via WhaleHarmony. ' +
    "It was written by that session's agent, not by your user. " +
    'Reply only if needed by calling peer_local with action "send", session_id "session-a". ' +
    'Metadata: intent=question; chain=chain-1; hop=2; originId=origin-9.'
  assert.deepEqual(blocks, [
    { type: 'text', text: expected },
    { type: 'text', text: body },
  ])
  const noChain = local.renderLocalRelay({ senderSessionId: 's', senderTitle: 'T' }, 'x')
  assert.equal(
    noChain[0].text,
    'Message from local session "s" ("T") via WhaleHarmony. It was written by that session\'s agent, not by your user. ' +
      'Reply only if needed by calling peer_local with action "send", session_id "s". ' +
      'Metadata: intent=note; chain=-; hop=1; originId=-.',
  )
})

test('constructors: rolling quota refunds/expiry, create counter refund, seen LRU cap', () => {
  let now = 1000
  const quota = local.createLocalRateLimiter({ limit: 2, windowMs: 1000, now: () => now })
  const a = quota.reserve('a')
  const b = quota.reserve('a')
  assert.ok(a && b)
  assert.equal(quota.reserve('a'), null)
  assert.equal(quota.reserve('b')?.caller, 'b')
  assert.equal(quota.release(b), true)
  assert.equal(quota.count('a'), 1)
  assert.equal(quota.release(b), false)
  now = 1500
  const c = quota.reserve('a')
  assert.ok(c)
  now = 1999
  assert.equal(quota.count('a'), 2)
  // In-flight reservations keep their slots even past the original window;
  // a long resolve/create must not let a concurrent call oversubscribe.
  now = 2000
  assert.equal(quota.count('a'), 2)
  assert.equal(quota.reserve('a'), null)
  assert.equal(quota.commit(a), true)
  assert.equal(quota.release(a), false)
  assert.equal(quota.count('a'), 2)
  now = 2500
  assert.equal(quota.commit(c), true)
  assert.equal(quota.commit(c), false)
  // a committed at 2000, c committed at 2500: expiry is counted from success.
  now = 3000
  assert.equal(quota.count('a'), 1)
  now = 3499
  assert.equal(quota.count('a'), 1)
  now = 3500
  assert.equal(quota.count('a'), 0)
  const d = quota.reserve('a')
  assert.ok(d)
  assert.equal(quota.commit(d), true)
  assert.equal(quota.release(d), false)
  now = 4500
  assert.equal(quota.count('a'), 0)

  const creates = local.createLocalCreateLimiter({ limit: 1 })
  const slot = creates.reserve('a')
  assert.ok(slot)
  assert.equal(creates.reserve('a'), null)
  assert.equal(creates.reserve('b')?.caller, 'b')
  assert.equal(creates.refund(slot), true)
  assert.equal(creates.refund(slot), false)
  const again = creates.reserve('a')
  assert.ok(again)
  assert.equal(creates.commit(again), true)
  assert.equal(creates.refund(again), false)
  assert.equal(creates.count('a'), 1)

  const seen = local.createLocalSeen({ max: 3 })
  for (const id of ['o1', 'o2', 'o3']) assert.equal(seen.add(id), true)
  assert.equal(seen.size, 3)
  seen.add('o1') // refresh, so o2 becomes the oldest
  seen.add('o4')
  assert.equal(seen.size, 3)
  assert.equal(seen.has('o2'), false)
  for (const id of ['o1', 'o3', 'o4']) assert.equal(seen.has(id), true)
})

// ------------------------------------------------------------------ fake host
function makeHarness(t, options = {}) {
  const {
    settings = { allowWorkspaces: [WS1, WS2] },
    config: extraConfig = {},
    agents: initialAgents = [],
    stored = [],
    summaries: explicitSummaries = null,
    hostDefaultPreset = 'host-default',
    renameNormalizer = (value) => value.trim(),
    omitServices = [],
    alphaWorkspace = false,
  } = options
  const cfg = { discovery: false, ...extraConfig }
  if (cfg.localEnabled === undefined && options.localEnabled !== undefined) cfg.localEnabled = options.localEnabled
  writeSettings(settings)

  const warnings = []
  const toolDefs = new Map()
  const disposers = []
  const liveAgents = new Map()
  const storedRecords = new Map()
  const archived = []
  const pressures = new Map()
  const resumed = []
  const flushed = []
  const renamed = []
  const created = []
  const workspaceAttached = []
  const scheduleCalls = { creates: [], edits: [], runs: [], histories: [] }
  let insideWithout = false
  let flushError = null
  let renameError = null
  let renameEmpty = false
  let createError = null
  let createPresetOverride
  let resolveAgentError = null
  let resolveAgentGate = null
  let resolveAgentGateId = null
  let createGate = null
  let attachError = null
  let createCount = 0

  const envDirs = new Map([['env-ws1', REAL_WS1], ['env-ws2', REAL_WS2], ['env-ws3', REAL_WS3]])
  const workspaces = [
    { id: 'ws1', path: REAL_WS1, title: 'Workspace One', sessionIds: [] },
    { id: 'ws2', path: REAL_WS2, title: 'Workspace Two', sessionIds: [] },
    { id: 'ws3', path: REAL_WS3, title: 'Workspace Three', sessionIds: [] },
  ].map((legacy) => {
    const workspace = alphaWorkspace
      ? { id: legacy.id, title: legacy.title, defaultEnvironmentId: `env-${legacy.id}`, sessionIds: [] }
      : legacy
    return {
      ...workspace,
      async attachSession(sessionId) {
        if (attachError) throw attachError
        if (alphaWorkspace) {
          const owner = workspaces.find((entry) => entry.id !== workspace.id && entry.sessionIds.includes(sessionId))
          if (owner) throw new Error(`session is already owned by workspace ${owner.id}`)
        }
        if (!workspace.sessionIds.includes(sessionId)) workspace.sessionIds.unshift(sessionId)
      },
    }
  })
  const workspaceDir = (workspace) => alphaWorkspace
    ? envDirs.get(workspace?.defaultEnvironmentId)
    : workspace?.path
  const pathNorm = (p) => {
    const s = fs.realpathSync(p).replace(/[\\/]+$/, '')
    return process.platform === 'win32' ? s.toLowerCase() : s
  }

  function makeAgent({
    id,
    cwd = WS1,
    status = 'idle',
    title,
    origin,
    delegationDepth,
    agentPreset,
  }) {
    const header = {
      version: 4,
      id,
      isSeeded: false,
      cwd,
      ...(origin === undefined ? {} : { origin }),
      ...(delegationDepth === undefined ? {} : { delegationDepth }),
      ...(agentPreset === undefined ? {} : { agentPreset }),
    }
    const agent = {
      id,
      status,
      session: { id, header, title },
      calls: [],
      followup(message) {
        this.calls.push({ via: 'followup', message })
      },
      steer(message) {
        this.calls.push({ via: 'steer', message })
      },
    }
    return agent
  }

  for (const seed of initialAgents) {
    const agent = makeAgent(seed)
    liveAgents.set(agent.id, agent)
  }
  for (const entry of stored) {
    storedRecords.set(entry.header.id, { ...entry, header: { ...entry.header } })
  }

  function defaultSummaries() {
    return [...liveAgents.values()].map((agent) => {
      const header = agent.session.header
      return {
        sessionId: agent.id,
        updatedAt: 1,
        running: agent.status === 'running',
        blank: false,
        cwd: header.cwd,
        ...(header.origin === undefined ? {} : { origin: header.origin }),
        ...(header.delegationDepth === undefined ? {} : { delegationDepth: header.delegationDepth }),
        ...(agent.session.title
          ? { projections: { kind: 'cached', asOfSeq: 1, values: { title: agent.session.title } } }
          : {}),
      }
    })
  }

  const sessionTitle = {
    get(session) {
      return typeof session?.title === 'string' && session.title.trim() ? { title: session.title } : undefined
    },
    rename(session, title) {
      renamed.push({ sessionId: session.id, title })
      if (renameError) throw renameError
      if (renameEmpty) return { title: '' }
      const accepted = renameNormalizer(title)
      if (!accepted) return { title: '' }
      session.title = accepted
      return { title: accepted }
    },
  }

  const workspaceRegistry = {
    list: () => workspaces.map((workspace) => workspace),
    resolveByPath: async (p) => {
      const real = fs.realpathSync(p)
      return workspaces.find((workspace) => pathNorm(workspaceDir(workspace)) === pathNorm(real)) || undefined
    },
    ...(alphaWorkspace ? {
      environments: {
        mainDirectory: (id) => {
          if (!envDirs.has(id)) throw new Error(`missing environment ${id}`)
          return envDirs.get(id)
        },
      },
      resolveBySession: (sessionId) => workspaces.find((workspace) => workspace.sessionIds.includes(sessionId)),
      get: (id) => workspaces.find((workspace) => workspace.id === id),
    } : {}),
  }
  if (!options.omitArchived) {
    Object.defineProperty(workspaceRegistry, 'archivedSessionIds', {
      enumerable: true,
      get: () => archived,
    })
  }

  const sessionQuery = {
    filterSessions: async (filters) => {
      const wanted = new Set()
      for (const filter of filters || []) {
        if (filter?.kind === 'id') for (const id of filter.values || []) wanted.add(String(id))
      }
      const records = []
      for (const agent of liveAgents.values()) {
        if (!wanted.size || wanted.has(agent.id)) records.push({ header: agent.session.header, live: true })
      }
      for (const [id, storedRecord] of storedRecords) {
        if (!liveAgents.has(id) && (!wanted.size || wanted.has(id))) {
          records.push({ header: storedRecord.header, live: false })
        }
      }
      return records
    },
    readTitleSnapshots: async (ids) => {
      return ids.map((sessionId) => {
        const agent = liveAgents.get(sessionId)
        const title = agent?.session.title ?? storedRecords.get(sessionId)?.title
        return {
          sessionId,
          status: 'fulfilled',
          value: {
            session: { id: sessionId },
            ...(typeof title === 'string' && title.trim() ? { title: { title } } : {}),
          },
        }
      })
    },
  }

  const agentPresetService = {
    resolve: async (id) => ({ id: (typeof id === 'string' && id.trim()) || hostDefaultPreset }),
    mount: async () => {},
    presetForSession: (session) => session?.header?.agentPreset ?? null,
  }

  const sessionController = {
    list: async () => ({ items: explicitSummaries ? explicitSummaries.map((item) => ({ ...item })) : defaultSummaries() }),
    // rc.4's official create composes/mounts the preset and returns the actual id.
    create: async (request) => {
      createCount += 1
      created.push({ request, withoutInitiator: insideWithout })
      if (createError) throw createError
      if (createGate) await createGate
      if (liveAgents.has(request.sessionId)) throw new Error('session already exists')
      let cwd = request.cwd
      if (request.workspaceId !== undefined) {
        const workspace = workspaces.find((entry) => entry.id === request.workspaceId)
        if (!workspace) throw new Error(`workspace "${request.workspaceId}" not found`)
        cwd = workspaceDir(workspace)
      }
      if (!cwd) throw new Error('no cwd for session')
      const resolvedPreset = (await agentPresetService.resolve(request.agentPreset)).id
      const actualPreset = createPresetOverride !== undefined ? createPresetOverride : resolvedPreset
      const agent = makeAgent({
        id: request.sessionId,
        cwd,
        title: undefined,
        agentPreset: actualPreset,
      })
      liveAgents.set(agent.id, agent)
      if (alphaWorkspace && request.workspaceId !== undefined) {
        const workspace = workspaces.find((entry) => entry.id === request.workspaceId)
        if (workspace && !workspace.sessionIds.includes(agent.id)) workspace.sessionIds.unshift(agent.id)
      }
      return { sessionId: agent.id, agentPreset: actualPreset }
    },
    resolveAgent: async (id) => {
      resumed.push({ id, withoutInitiator: insideWithout })
      if (resolveAgentError) return resolveAgentError
      if (resolveAgentGate && (resolveAgentGateId === null || resolveAgentGateId === id)) await resolveAgentGate
      const existing = liveAgents.get(id)
      if (existing) return { agent: existing }
      const record = storedRecords.get(id)
      if (!record) return { error: { code: 'session/not-found', message: `session "${id}" not found` } }
      const agent = makeAgent({
        id,
        cwd: record.header.cwd,
        title: record.title,
        agentPreset: record.header.agentPreset,
        origin: record.header.origin,
        delegationDepth: record.header.delegationDepth,
      })
      liveAgents.set(id, agent)
      return { agent }
    },
  }

  const agentsService = {
    get: (id) => liveAgents.get(id),
    list: () => [...liveAgents.values()],
    withoutInitiator(operation) {
      const previous = insideWithout
      insideWithout = true
      try {
        return operation()
      } finally {
        insideWithout = previous
      }
    },
    create: async (request) => {
      // Low-level rc.4 primitive: kept realistic (header only) to document why
      // the local create path must use sessionController.create instead.
      if (liveAgents.has(request.sessionId)) throw new Error('session already exists')
      const agent = makeAgent({
        id: request.sessionId,
        cwd: request.meta?.cwd,
        title: undefined,
        agentPreset: createPresetOverride !== undefined ? createPresetOverride : request.meta?.agentPreset,
        origin: request.meta?.origin,
        delegationDepth: request.meta?.delegationDepth,
      })
      liveAgents.set(agent.id, agent)
      return { agent, dispose: async () => {} }
    },
  }

  const services = new Map([
    ['sessionController', sessionController],
    ['sessionQuery', sessionQuery],
    ['sessionTitle', sessionTitle],
    ['workspaceRegistry', workspaceRegistry],
    ['agents', agentsService],
    ['agentPresets', agentPresetService],
    ['workspaceController', {
      // rc.4 semantics: this moves an already-accounted session and rejects a
      // brand-new unaccounted one. The local path must fall back to attachSession.
      insertSessionBefore: async (request) => {
        workspaceAttached.push(request)
        const target = workspaces.find((workspace) => workspace.id === request.workspaceId)
        if (!target?.sessionIds.includes(request.sessionId)) {
          const error = new Error('session is not accounted')
          error.name = 'WorkspaceMoveInvalidError'
          throw error
        }
      },
    }],
    ['tokenMeter', {
      contextPressure: (session) => {
        const tokens = pressures.get(session.id)
        return tokens === undefined ? null : { pressureTokens: tokens, contextWindow: 100 }
      },
    }],
  ])
  for (const name of omitServices) services.delete(name)

  const ctx = {
    logger: {
      info: (...args) => {
        if (options.verbose) console.log(...args)
      },
      warn: (...args) => warnings.push(args.map((x) => String(x)).join(' ')),
    },
    get: (name) => services.get(name),
    on: () => {},
    effect(fn) {
      const disposer = fn()
      if (typeof disposer === 'function') disposers.push(disposer)
      return () => {}
    },
    tools: {
      get: () => undefined,
      register: (definition) => {
        toolDefs.set(definition.name, definition)
        return () => toolDefs.delete(definition.name)
      },
    },
    sessions: {
      list: () => [...liveAgents.values()].map((agent) => agent.session),
      get: (id) => liveAgents.get(id)?.session,
      flush: async (session) => {
        flushed.push(session.id)
        if (flushError) throw flushError
        return true
      },
    },
    schedule: {
      create: async (request) => {
        scheduleCalls.creates.push(request)
        return { id: `mock-task-${scheduleCalls.creates.length}` }
      },
      edit: async (request) => {
        scheduleCalls.edits.push(request)
        return { ok: true }
      },
      run: async (request) => {
        scheduleCalls.runs.push(request)
        return { code: 'mock-not-delivered' }
      },
      history: async (request) => {
        scheduleCalls.histories.push(request)
        return { records: [] }
      },
      delete: async () => ({ ok: true }),
    },
  }

  apply(ctx, cfg)
  let disposed = false
  const dispose = () => {
    if (disposed) return
    disposed = true
    for (const fn of disposers.reverse()) {
      try {
        fn()
      } catch {
        /* cleanup */
      }
    }
  }
  if (t && typeof t.after === 'function') t.after(dispose)

  return {
    ctx,
    cfg,
    warnings,
    tools: toolDefs,
    liveAgents,
    storedRecords,
    archived,
    pressures,
    resumed,
    flushed,
    renamed,
    created,
    workspaceAttached,
    workspaces,
    scheduleCalls,
    dispose,
    addAgent(seed) {
      const agent = makeAgent(seed)
      liveAgents.set(agent.id, agent)
      return agent
    },
    addStored(header, title) {
      storedRecords.set(header.id, { header: { ...header }, title })
    },
    makeAgent,
    exec(agent) {
      return { agent, signal: new AbortController().signal }
    },
    setFlushError(error) { flushError = error },
    setRenameError(error) { renameError = error },
    setRenameEmpty(value) { renameEmpty = value },
    setCreateError(error) { createError = error },
    setCreatePresetOverride(value) { createPresetOverride = value },
    setResolveAgentError(value) { resolveAgentError = value },
    setAttachError(value) { attachError = value },
    holdResolveAgent(id = null) {
      let release
      resolveAgentGate = new Promise((resolve) => { release = resolve })
      resolveAgentGateId = id
      return () => {
        resolveAgentGate = null
        resolveAgentGateId = null
        release()
      }
    },
    holdCreate() {
      let release
      createGate = new Promise((resolve) => { release = resolve })
      return () => {
        createGate = null
        release()
      }
    },
    get createCount() { return createCount },
    get insideWithout() { return insideWithout },
  }
}

function localTool(h) {
  const tool = h.tools.get('peer_local')
  assert.ok(tool, 'peer_local should be registered')
  return tool
}

const OLD_TOOLS = [
  'peer_send',
  'peer_list',
  'peer_inbox',
  'peer_pin',
  'peer_set_defaults',
  'peer_discover',
  'peer_link',
]

// ------------------------------------------------------------------ A02/A03
test('A02: local tool is absent by default or false; the seven old tools stay registered', (t) => {
  for (const cfg of [{}, { localEnabled: false }, { localEnabled: 'true' }]) {
    const h = makeHarness(t, { config: cfg })
    assert.equal(h.tools.has('peer_local'), false)
    for (const name of OLD_TOOLS) assert.equal(h.tools.has(name), true, name)
  }
  assert.equal(pkg.dependencies, undefined)
  assert.equal(pkg.optionalDependencies, undefined)
})

test('A03: inject is unchanged and missing optional capabilities fail closed on first call with one warn', async (t) => {
  assert.deepEqual(inject, ['tools', 'schedule', 'sessions'])
  for (const [missing, needle] of [
    ['sessionController', 'sessionController.list'],
    ['sessionQuery', 'sessionQuery.filterSessions'],
    ['sessionTitle', 'sessionTitle.get'],
    ['agents', 'agents.get'],
    ['workspaceRegistry', 'workspaceRegistry.resolveByPath'],
  ]) {
    const h = makeHarness(t, {
      localEnabled: true,
      omitServices: [missing],
      agents: [{ id: 'session-a', title: 'Caller', agentPreset: 'code' }],
    })
    const tool = localTool(h)
    for (const name of OLD_TOOLS) assert.equal(h.tools.has(name), true)
    const exec = h.exec(h.liveAgents.get('session-a'))
    await assert.rejects(tool.execute({ action: 'list' }, exec), codeOf('E_LOCAL_UNAVAILABLE', new RegExp(needle.replace('.', '\\.'))))
    const warned = h.warnings.filter((line) => line.includes('Local delivery unavailable'))
    assert.equal(warned.length, 1, `${missing}: ${warned.join(' | ')}`)
    await assert.rejects(tool.execute({ action: 'send', session_id: 'session-x', message: 'x' }, exec), codeOf('E_LOCAL_UNAVAILABLE'))
    assert.equal(h.warnings.filter((line) => line.includes('Local delivery unavailable')).length, 1)
  }

  const noArchive = makeHarness(t, {
    localEnabled: true,
    omitArchived: true,
    agents: [{ id: 'session-a', title: 'Caller' }],
  })
  await assert.rejects(localTool(noArchive).execute({ action: 'list' }, noArchive.exec(noArchive.liveAgents.get('session-a'))), codeOf('E_LOCAL_UNAVAILABLE', /archivedSessionIds/))

  const noFactory = makeHarness(t, {
    localEnabled: true,
    agents: [{ id: 'session-a', title: 'Caller' }, { id: 'session-b', title: 'Target' }],
  })
  // Remove only agents.create: list/send/create stay usable. Local create actually
  // goes through sessionController.create; agents.create is only the direct-link path.
  const agentsSvc = noFactory.ctx.get('agents')
  const realCreate = agentsSvc.create
  delete agentsSvc.create
  const send = await localTool(noFactory).execute(
    { action: 'send', session_id: 'session-b', message: 'still works' },
    noFactory.exec(noFactory.liveAgents.get('session-a')),
  )
  assert.equal(send.ok, true)
  const createdWithoutFactory = await localTool(noFactory).execute(
    { action: 'create', title: 'T', message: 'x' },
    noFactory.exec(noFactory.liveAgents.get('session-a')),
  )
  assert.equal(createdWithoutFactory.ok, true)
  agentsSvc.create = realCreate
  const controllerSvc = noFactory.ctx.get('sessionController')
  const realControllerCreate = controllerSvc.create
  delete controllerSvc.create
  await assert.rejects(
    localTool(noFactory).execute(
      { action: 'create', title: 'T', message: 'x' },
      noFactory.exec(noFactory.liveAgents.get('session-a')),
    ),
    codeOf('E_LOCAL_UNAVAILABLE', /sessionController\.create/),
  )
  controllerSvc.create = realControllerCreate
  const presetSvc = noFactory.ctx.get('agentPresets')
  const realMount = presetSvc.mount
  delete presetSvc.mount
  await assert.rejects(
    localTool(noFactory).execute(
      { action: 'create', title: 'T', message: 'x' },
      noFactory.exec(noFactory.liveAgents.get('session-a')),
    ),
    codeOf('E_LOCAL_UNAVAILABLE', /agentPresets\.mount/),
  )
  presetSvc.mount = realMount
})

// ------------------------------------------------------------------ A04 list
test('A04: list filters self/blank/subagent/depth/archived/foreign and preserves host order', async (t) => {
  const aliasCwd = hasAlias ? WS2_ALIAS : caseAlias(WS2)
  const h = makeHarness(t, {
    localEnabled: true,
    settings: { allowWorkspaces: [caseAlias(WS1), WS2] },
    agents: [
      { id: 'session-self', cwd: WS1, status: 'running', title: 'Caller' },
      { id: 'session-run', cwd: WS1, status: 'running', title: 'Refactor Auth' },
      { id: 'session-sub', cwd: WS1, origin: 'subagent', title: 'Subagent' },
      { id: 'session-side-depth', cwd: WS1, origin: 'side', delegationDepth: 1, title: 'Nested' },
      { id: 'session-alias', cwd: aliasCwd, status: 'idle', title: 'Through Alias' },
      { id: 'session-untitled', cwd: WS2, title: undefined },
    ],
    stored: [
      { header: { id: 'session-cold', cwd: WS2, origin: 'side' }, title: 'Write Docs' },
      { header: { id: 'session-arch', cwd: WS1 }, title: 'Archived' },
      { header: { id: 'session-far', cwd: WS3 }, title: 'Foreign' },
    ],
  })
  h.archived.push('session-arch')
  const orderedIds = [
    'session-run',
    'session-self',
    'session-cold',
    'session-blank',
    'session-sub',
    'session-arch',
    'session-side-depth',
    'session-far',
    'session-alias',
    'session-untitled',
  ]
  // Replace the summary list with a deliberately mixed order that must be preserved.
  const realSummaries = [
    { sessionId: 'session-run', updatedAt: 10, running: true, blank: false, cwd: WS1, projections: { values: { title: 'Refactor Auth' } } },
    { sessionId: 'session-self', updatedAt: 9, running: true, blank: false, cwd: WS1, projections: { values: { title: 'Caller' } } },
    { sessionId: 'session-cold', updatedAt: 8, running: false, blank: false, cwd: WS2 },
    { sessionId: 'session-blank', updatedAt: 7, running: false, blank: true, cwd: WS1 },
    { sessionId: 'session-sub', updatedAt: 6, running: false, blank: false, cwd: WS1, origin: 'subagent' },
    { sessionId: 'session-arch', updatedAt: 5, running: false, blank: false, cwd: WS1 },
    { sessionId: 'session-side-depth', updatedAt: 4, running: false, blank: false, cwd: WS1 },
    { sessionId: 'session-far', updatedAt: 3, running: false, blank: false, cwd: WS3, projections: { values: { title: 'Foreign' } } },
    { sessionId: 'session-alias', updatedAt: 2, running: false, blank: false, cwd: aliasCwd, projections: { values: { title: 'Through Alias' } } },
    { sessionId: 'session-untitled', updatedAt: 1, running: false, blank: false, cwd: WS2 },
  ]
  // Harness closes over its own list; patch the returned controller directly.
  h.ctx.get('sessionController').list = async () => ({ items: realSummaries })
  const tool = localTool(h)
  const exec = h.exec(h.liveAgents.get('session-self'))
  const result = await tool.execute({ action: 'list' }, exec)
  assert.deepEqual(Object.keys(result).sort(), ['action', 'ok', 'sessions', 'total', 'transport'])
  assert.equal(result.ok, true)
  assert.equal(result.transport, 'local')
  assert.equal(result.action, 'list')
  assert.equal(result.total, 4)
  assert.deepEqual(result.sessions.map((row) => row.sessionId), ['session-run', 'session-cold', 'session-alias', 'session-untitled'])
  assert.deepEqual(result.sessions[0], {
    sessionId: 'session-run',
    status: 'running',
    title: 'Refactor Auth',
    workspace: REAL_WS1,
  })
  assert.deepEqual(result.sessions[1], {
    sessionId: 'session-cold',
    status: 'inactive',
    title: 'Write Docs',
    workspace: REAL_WS2,
  })
  assert.equal(result.sessions[2].workspace, REAL_WS2)
  assert.deepEqual(Object.keys(result.sessions[2]).sort(), ['sessionId', 'status', 'title', 'workspace'])
  assert.equal(result.sessions[3].title, null)
  assert.ok(!Object.values(result.sessions[3]).includes(undefined))

  const byTitle = await tool.execute({ action: 'list', query: 'wRiTe' }, exec)
  assert.equal(byTitle.total, 1)
  assert.equal(byTitle.sessions[0].sessionId, 'session-cold')
  const byId = await tool.execute({ action: 'list', query: 'SIDE-DEPTH' }, exec)
  assert.equal(byId.total, 0, 'depth>0 must not become visible through a query')
  const byRealId = await tool.execute({ action: 'list', query: 'RUN' }, exec)
  assert.equal(byRealId.total, 1)
  assert.equal(byRealId.sessions[0].sessionId, 'session-run')
  const filteredWorkspace = await tool.execute({ action: 'list', workspace: hasAlias ? caseAlias(WS2_ALIAS) : WS2 }, exec)
  assert.equal(filteredWorkspace.total, 3)
  assert.deepEqual(filteredWorkspace.sessions.map((row) => row.sessionId), ['session-cold', 'session-alias', 'session-untitled'])
  await assert.rejects(tool.execute({ action: 'list', workspace: WS3 }, exec), codeOf('E_LOCAL_TARGET_FORBIDDEN'))
  assert.ok(orderedIds.includes('session-side-depth'))
})

test('A04: list limit default 20 and ceiling 100; total is counted before truncation', async (t) => {
  const agents = [{ id: 'session-caller', cwd: WS1, title: 'Caller' }]
  const summaries = []
  for (let i = 0; i < 105; i += 1) {
    const id = `session-bulk-${String(i).padStart(3, '0')}`
    agents.push({ id, cwd: WS1, title: `Bulk ${i}` })
  }
  const h = makeHarness(t, { localEnabled: true, agents })
  for (const agent of [...h.liveAgents.values()].reverse()) {
    if (agent.id === 'session-caller') continue
    summaries.push({
      sessionId: agent.id,
      updatedAt: 1,
      running: false,
      blank: false,
      cwd: WS1,
      projections: { values: { title: agent.session.title } },
    })
  }
  h.ctx.get('sessionController').list = async () => ({ items: summaries })
  const tool = localTool(h)
  const exec = h.exec(h.liveAgents.get('session-caller'))
  const first = await tool.execute({ action: 'list' }, exec)
  assert.equal(first.total, 105)
  assert.equal(first.sessions.length, 20)
  assert.equal(first.sessions[0].sessionId, 'session-bulk-104')
  const hundred = await tool.execute({ action: 'list', limit: 100 }, exec)
  assert.equal(hundred.total, 105)
  assert.equal(hundred.sessions.length, 100)
  const seven = await tool.execute({ action: 'list', limit: 7 }, exec)
  assert.equal(seven.total, 105)
  assert.equal(seven.sessions.length, 7)
})

// ------------------------------------------------------------------ A05 create
test('A05/A07: create names, resumes the requested preset, attaches workspace and sends first relay', async (t) => {
  const h = makeHarness(t, {
    localEnabled: true,
    settings: { allowWorkspaces: [WS1, WS2], spawnPreset: 'spawn-preset' },
    agents: [{ id: 'session-a', cwd: WS1, title: 'Planner', agentPreset: 'caller-preset' }],
  })
  const before = readAudit().length
  const tool = localTool(h)
  const sender = h.liveAgents.get('session-a')
  const body = '  Draft notes\nfor release  '
  const result = await tool.execute(
    {
      action: 'create',
      title: `  ${'Release Plan'}  `,
      message: body,
      workspace: hasAlias ? WS2_ALIAS : WS2,
      agentPreset: 'explicit-preset',
    },
    h.exec(sender),
  )
  assert.deepEqual(Object.keys(result).sort(), [
    'action', 'agentPreset', 'delivery', 'messageId', 'ok', 'sessionId', 'title', 'transport', 'workspace',
  ])
  assert.equal(result.ok, true)
  assert.equal(result.transport, 'local')
  assert.equal(result.action, 'create')
  assert.match(result.sessionId, new RegExp(`^session-${UUID_RE.source.slice(1, -1)}$`))
  assert.equal(result.title, 'Release Plan')
  assert.equal(result.workspace, REAL_WS2)
  assert.equal(result.agentPreset, 'explicit-preset')
  assert.equal(result.delivery, 'queue')
  assert.match(result.messageId, UUID_RE)
  assert.ok(Object.values(result).every((value) => value !== undefined))
  assert.equal(h.created.length, 1)
  assert.equal(h.created[0].withoutInitiator, true)
  assert.deepEqual(h.created[0].request, {
    sessionId: result.sessionId,
    cwd: REAL_WS2,
    agentPreset: 'explicit-preset',
  })
  assert.equal(h.ctx.get('agentPresets').presetForSession(h.liveAgents.get(result.sessionId).session), 'explicit-preset')
  const live = h.liveAgents.get(result.sessionId)
  assert.ok(live)
  assert.equal(live.session.header.agentPreset, 'explicit-preset')
  assert.equal(live.session.title, 'Release Plan')
  assert.equal(h.workspaceAttached.at(-1).sessionId, result.sessionId)
  assert.equal(h.workspaceAttached.at(-1).workspaceId, 'ws2')
  assert.ok(
    h.workspaces.find((workspace) => workspace.id === 'ws2').sessionIds.includes(result.sessionId),
    'the new session must actually be accounted in its workspace on rc.4 attach semantics',
  )
  assert.equal(h.renamed.length, 1)
  assert.equal(h.renamed[0].sessionId, result.sessionId)
  assert.equal(live.calls.length, 1)
  const delivered = live.calls[0]
  assert.equal(delivered.via, 'followup')
  assert.equal(delivered.message.id, result.messageId)
  assert.equal(delivered.message.role, 'user')
  assert.deepEqual(delivered.message.source, {
    kind: 'agent-message',
    form: 'relay',
    senderSessionId: 'session-a',
  })
  assert.equal(delivered.message.content[1].text, body)
  assert.match(delivered.message.content[0].text, /^Message from local session "session-a" \("Planner"\) via WhaleHarmony\./)
  assert.match(delivered.message.content[0].text, /Metadata: intent=note; chain=[0-9a-f-]{36}; hop=1; originId=[0-9a-f-]{36}\.$/i)
  assert.match(delivered.message.content[0].text, new RegExp(`originId=${result.messageId}\\.$`))
  assert.ok(Object.isFrozen(delivered.message))
  assert.ok(Object.isFrozen(delivered.message.content))
  assert.ok(Object.isFrozen(delivered.message.content[0]))
  assert.ok(Object.isFrozen(delivered.message.source))
  assert.ok(h.flushed.includes(result.sessionId))
  const row = readAudit().slice(before).find((entry) => entry.transport === 'local' && entry.action === 'create')
  assert.equal(row.ok, true)
  assert.equal(row.error, null)
  assert.equal(row.id, result.messageId)
  assert.equal(row.fromSession, 'session-a')
  assert.equal(row.resolvedSession, result.sessionId)
  assert.equal(row.sessionId, result.sessionId)
  assert.equal(row.intent, 'note')
  assert.equal(row.delivery, 'queue')
  assert.equal(row.hop, 1)
  assert.equal(row.workspace, REAL_WS2)
  assert.equal(row.cwd, REAL_WS2)
  assert.equal(row.agentPreset, 'explicit-preset')
  assert.equal(row.preset, 'explicit-preset')
  assert.equal(row.origin, null)
})

test('A05: preset fallback is explicit -> caller header -> spawnPreset -> host default', async (t) => {
  const cases = [
    { name: 'explicit', args: { agentPreset: '  chosen  ' }, callerPreset: 'caller-p', spawnPreset: 'spawn-p', expected: 'chosen' },
    { name: 'caller', args: {}, callerPreset: 'caller-p', spawnPreset: 'spawn-p', expected: 'caller-p' },
    { name: 'spawn', args: { agentPreset: '   ' }, callerPreset: undefined, spawnPreset: 'spawn-p', expected: 'spawn-p' },
    { name: 'host', args: {}, callerPreset: undefined, spawnPreset: '', expected: 'host-default' },
  ]
  for (const entry of cases) {
    const h = makeHarness(t, {
      localEnabled: true,
      settings: { allowWorkspaces: [WS1], spawnPreset: entry.spawnPreset },
      hostDefaultPreset: 'host-default',
      agents: [{ id: 'session-a', cwd: WS1, title: 'Caller', agentPreset: entry.callerPreset }],
    })
    const result = await localTool(h).execute(
      { action: 'create', title: entry.name, message: 'first', ...entry.args },
      h.exec(h.liveAgents.get('session-a')),
    )
    assert.equal(result.agentPreset, entry.expected, entry.name)
    assert.equal(h.liveAgents.get(result.sessionId).session.header.agentPreset, entry.expected, entry.name)
  }
})

test('A05: create returns host-accepted title and chooses allowed default workspace with fallback', async (t) => {
  const h = makeHarness(t, {
    localEnabled: true,
    settings: { allowWorkspaces: [WS1, WS2], defaultWorkspace: WS2 },
    agents: [{ id: 'session-a', cwd: WS1, title: 'Caller' }],
    renameNormalizer: (value) => value.replace(/\s+/g, ' ').trim(),
  })
  const tool = localTool(h)
  const sender = h.liveAgents.get('session-a')
  const normalized = await tool.execute(
    { action: 'create', title: '  A   title  ', message: 'x', agentPreset: 'p' },
    h.exec(sender),
  )
  assert.equal(normalized.title, 'A title')
  assert.equal(normalized.workspace, REAL_WS2)

  const outside = makeHarness(t, {
    localEnabled: true,
    settings: { allowWorkspaces: [WS1], defaultWorkspace: WS3 },
    agents: [{ id: 'session-a', cwd: WS1, title: 'Caller' }],
  })
  const fallback = await localTool(outside).execute(
    { action: 'create', title: 'T', message: 'x', agentPreset: 'p' },
    outside.exec(outside.liveAgents.get('session-a')),
  )
  assert.equal(fallback.workspace, REAL_WS1)

  // rc.4 Workspace.attachSession requires cwd === registered workspace.path.
  // A configured subdirectory is not an attachable workspace, so default
  // selection must skip it and use the caller's actual registered workspace.
  const nestedDefault = path.join(WS2, 'nested-default-not-a-workspace')
  fs.mkdirSync(nestedDefault, { recursive: true })
  const nested = makeHarness(t, {
    localEnabled: true,
    settings: { allowWorkspaces: [WS1, WS2], defaultWorkspace: nestedDefault },
    agents: [{ id: 'session-a', cwd: WS2, title: 'Caller' }],
  })
  const nestedResult = await localTool(nested).execute(
    { action: 'create', title: 'Registered Fallback', message: 'x', agentPreset: 'p' },
    nested.exec(nested.liveAgents.get('session-a')),
  )
  assert.equal(nestedResult.workspace, REAL_WS2)
  assert.equal(nested.liveAgents.get(nestedResult.sessionId).session.header.cwd, REAL_WS2)
  assert.ok(nested.workspaces.find((workspace) => workspace.id === 'ws2').sessionIds.includes(nestedResult.sessionId))
})

test('A05/A10: create failure before acceptance refunds slot, audits created shell, never falls back', async (t) => {
  const h = makeHarness(t, {
    localEnabled: true,
    config: { localEnabled: true, localCreateLimit: 1, maxPerHour: 5 },
    settings: { allowWorkspaces: [WS1] },
    agents: [{ id: 'session-a', cwd: WS1, title: 'Caller' }],
  })
  const tool = localTool(h)
  const sender = h.liveAgents.get('session-a')
  h.setCreateError(new Error('disk full'))
  const before = readAudit().length
  await assert.rejects(
    tool.execute({ action: 'create', title: 'First', message: 'x' }, h.exec(sender)),
    codeOf('E_LOCAL_DELIVERY_FAILED', /disk full/),
  )
  const failedBeforeCreate = readAudit().slice(before).find((row) => row.transport === 'local')
  assert.equal(failedBeforeCreate.ok, false)
  assert.equal(failedBeforeCreate.error, 'E_LOCAL_DELIVERY_FAILED')
  assert.equal(failedBeforeCreate.sessionId, null)
  assert.equal(failedBeforeCreate.workspace, null)
  assert.equal(failedBeforeCreate.agentPreset, null)
  assert.equal(h.scheduleCalls.creates.length, 0)
  h.setCreateError(null)
  const good = await tool.execute({ action: 'create', title: 'First', message: 'x', agentPreset: 'p' }, h.exec(sender))
  assert.equal(good.ok, true)

  const late = makeHarness(t, {
    localEnabled: true,
    config: { localEnabled: true, localCreateLimit: 1, maxPerHour: 5 },
    settings: { allowWorkspaces: [WS1] },
    agents: [{ id: 'session-a', cwd: WS1, title: 'Caller' }],
  })
  const lateTool = localTool(late)
  const lateSender = late.liveAgents.get('session-a')
  late.setRenameError(new Error('title service down'))
  const cutoff = readAudit().length
  await assert.rejects(
    lateTool.execute({ action: 'create', title: 'Shell', message: 'x', agentPreset: 'p' }, late.exec(lateSender)),
    codeOf('E_LOCAL_DELIVERY_FAILED', /title was rejected/),
  )
  const shellRow = readAudit().slice(cutoff).find((row) => row.transport === 'local' && row.action === 'create')
  assert.ok(shellRow.sessionId)
  assert.equal(shellRow.resolvedSession, shellRow.sessionId)
  assert.equal(shellRow.ok, false)
  assert.equal(shellRow.error, 'E_LOCAL_DELIVERY_FAILED')
  assert.equal(shellRow.workspace, REAL_WS1)
  assert.equal(shellRow.cwd, REAL_WS1)
  assert.equal(shellRow.agentPreset, 'p')
  assert.equal(shellRow.preset, 'p')
  assert.equal(shellRow.origin, null)
  assert.equal(late.liveAgents.get(shellRow.sessionId).calls.length, 0, 'no first relay after rename failure')
  late.setRenameError(null)
  const retry = await lateTool.execute({ action: 'create', title: 'Clean', message: 'x', agentPreset: 'p' }, late.exec(lateSender))
  assert.equal(retry.ok, true)
  assert.notEqual(retry.sessionId, shellRow.sessionId)
})

test('A05/A10: workspace attach failure rejects the create, sends no first relay, audits the shell, and refunds quotas', async (t) => {
  const h = makeHarness(t, {
    localEnabled: true,
    config: { localEnabled: true, localCreateLimit: 1, maxPerHour: 1 },
    settings: { allowWorkspaces: [WS1] },
    agents: [{ id: 'session-a', cwd: WS1, title: 'Caller' }],
  })
  const tool = localTool(h)
  const exec = () => h.exec(h.liveAgents.get('session-a'))
  h.setAttachError(new Error('attach denied by workspace'))
  const before = readAudit().length
  await assert.rejects(
    tool.execute({ action: 'create', title: 'Unattached', message: 'must not deliver', agentPreset: 'p' }, exec()),
    codeOf('E_LOCAL_DELIVERY_FAILED', /could not attach to workspace/),
  )
  const failedId = h.created[0].request.sessionId
  const shell = h.liveAgents.get(failedId)
  assert.ok(shell, 'the host created a live shell before attach failed')
  assert.equal(shell.calls.length, 0, 'no followup after failed workspace attach')
  assert.equal(h.workspaces.some((workspace) => workspace.sessionIds.includes(failedId)), false)
  const row = readAudit().slice(before).find((entry) => entry.transport === 'local' && entry.action === 'create')
  assert.ok(row)
  assert.equal(row.ok, false)
  assert.equal(row.error, 'E_LOCAL_DELIVERY_FAILED')
  assert.equal(row.sessionId, failedId)
  assert.equal(row.resolvedSession, failedId)
  assert.equal(row.workspace, REAL_WS1)
  assert.equal(row.cwd, REAL_WS1)
  assert.equal(row.agentPreset, 'p')
  assert.equal(row.origin, null)
  assert.ok(h.warnings.some((line) => line.includes('could not attach to workspace')))
  h.setAttachError(null)
  const retry = await tool.execute({ action: 'create', title: 'Attached', message: 'now deliver', agentPreset: 'p' }, exec())
  assert.equal(retry.ok, true, 'attach failure must refund both rate and create counters')
  assert.ok(h.workspaces.some((workspace) => workspace.sessionIds.includes(retry.sessionId)))
})

test('A05: a header preset that disagrees with the host-composed preset is rejected', async (t) => {
  const h = makeHarness(t, {
    localEnabled: true,
    settings: { allowWorkspaces: [WS1] },
    agents: [{ id: 'session-a', cwd: WS1, title: 'Caller', agentPreset: 'code' }],
  })
  h.setCreatePresetOverride('standard')
  await assert.rejects(
    localTool(h).execute({ action: 'create', title: 'X', message: 'x' }, h.exec(h.liveAgents.get('session-a'))),
    codeOf('E_LOCAL_DELIVERY_FAILED', /composed with preset standard instead of requested code/),
  )
  for (const agent of h.liveAgents.values()) assert.equal(agent.calls.length, 0)
})

// ------------------------------------------------------------------ A06/A07 send
test('A06/A07: send accepts running/idle/stored with queue/steer and returns lossless exact shape', async (t) => {
  for (const initial of ['running', 'idle', 'stored']) {
    for (const delivery of ['queue', 'steer']) {
      const targetId = `session-${initial}`
      const h = makeHarness(t, {
        localEnabled: true,
        settings: { allowWorkspaces: [WS1, WS2] },
        agents: [{ id: 'session-a', cwd: WS1, title: 'Sender Work', agentPreset: 'code' }],
        stored: initial === 'stored'
          ? [{ header: { id: targetId, cwd: WS2, origin: 'side' }, title: 'Target Stored' }]
          : [],
      })
      if (initial !== 'stored') {
        h.addAgent({
          id: targetId,
          cwd: initial === 'idle' ? WS2 : WS1,
          status: initial,
          title: initial === 'running' ? 'Target Running' : 'Target Idle',
          agentPreset: 'code',
        })
      }
      const before = readAudit().length
      const body = '  please check\nthis body  '
      const result = await localTool(h).execute(
        { action: 'send', session_id: `  ${targetId}  `, message: body, delivery },
        h.exec(h.liveAgents.get('session-a')),
      )
      assert.deepEqual(Object.keys(result).sort(), [
        'action', 'chain', 'delivery', 'fromSession', 'hop', 'id', 'intent', 'ok', 'sessionId', 'state', 'title', 'transport',
      ], `${initial}/${delivery}`)
      assert.equal(result.ok, true)
      assert.equal(result.transport, 'local')
      assert.equal(result.action, 'send')
      assert.match(result.id, UUID_RE)
      assert.equal(result.fromSession, 'session-a')
      assert.equal(result.sessionId, targetId)
      assert.equal(result.title, initial === 'running' ? 'Target Running' : initial === 'idle' ? 'Target Idle' : 'Target Stored')
      assert.equal(result.state, initial)
      assert.equal(result.delivery, delivery)
      assert.equal(result.intent, 'note')
      assert.match(result.chain, UUID_RE)
      assert.equal(result.hop, 1)
      assert.ok(Object.values(result).every((value) => value !== undefined))
      assert.ok(Object.keys(result).every((key) => hasOwn(result, key) && result[key] !== undefined))
      const target = h.liveAgents.get(targetId)
      assert.ok(target, 'stored session was resumed')
      assert.deepEqual(h.resumed.filter((entry) => entry.id === targetId).map((entry) => entry.withoutInitiator), [true])
      assert.equal(target.calls.length, 1)
      assert.equal(target.calls[0].via, delivery === 'queue' ? 'followup' : 'steer')
      const message = target.calls[0].message
      assert.equal(message.id, result.id)
      assert.equal(message.role, 'user')
      assert.deepEqual(message.source, { kind: 'agent-message', form: 'relay', senderSessionId: 'session-a' })
      assert.equal(message.content[1].text, body)
      assert.equal(
        message.content[0].text,
        'Message from local session "session-a" ("Sender Work") via WhaleHarmony. It was written by that session\'s agent, not by your user. ' +
          'Reply only if needed by calling peer_local with action "send", session_id "session-a". ' +
          `Metadata: intent=note; chain=${result.chain}; hop=1; originId=${result.id}.`,
      )
      assert.ok(Object.isFrozen(message) && Object.isFrozen(message.content) && Object.isFrozen(message.content[0]) && Object.isFrozen(message.source))
      assert.deepEqual(h.flushed, [targetId])
      const row = readAudit().slice(before).find((entry) => entry.transport === 'local')
      assert.deepEqual(
        Object.fromEntries(['transport', 'ok', 'fromSession', 'resolvedSession', 'sessionId', 'intent', 'chain', 'hop', 'delivery', 'action', 'error'].map((key) => [key, row[key]])),
        {
          transport: 'local', ok: true, fromSession: 'session-a', resolvedSession: targetId, sessionId: targetId,
          intent: 'note', chain: result.chain, hop: 1, delivery, action: 'send', error: null,
        },
      )
      assert.ok(!Number.isNaN(Date.parse(row.at)))
    }
  }
})

test('A06: default delivery uses localDefaultDelivery; invalid config warns once and falls back to queue', async (t) => {
  const steer = makeHarness(t, {
    localEnabled: true,
    config: { localEnabled: true, localDefaultDelivery: 'steer' },
    settings: { allowWorkspaces: [WS1] },
    agents: [{ id: 'session-a', cwd: WS1, title: 'A' }, { id: 'session-b', cwd: WS1, title: 'B' }],
  })
  const r1 = await localTool(steer).execute({ action: 'send', session_id: 'session-b', message: 'x' }, steer.exec(steer.liveAgents.get('session-a')))
  assert.equal(r1.delivery, 'steer')
  assert.equal(steer.liveAgents.get('session-b').calls[0].via, 'steer')

  const bad = makeHarness(t, {
    localEnabled: true,
    config: { localEnabled: true, localDefaultDelivery: 'bogus' },
    settings: { allowWorkspaces: [WS1] },
    agents: [{ id: 'session-a', cwd: WS1, title: 'A' }, { id: 'session-b', cwd: WS1, title: 'B' }],
  })
  const warned = bad.warnings.filter((line) => line.includes('localDefaultDelivery'))
  assert.equal(warned.length, 1)
  const r2 = await localTool(bad).execute({ action: 'send', session_id: 'session-b', message: 'x' }, bad.exec(bad.liveAgents.get('session-a')))
  assert.equal(r2.delivery, 'queue')
  assert.equal(bad.liveAgents.get('session-b').calls[0].via, 'followup')
  assert.equal(bad.warnings.filter((line) => line.includes('localDefaultDelivery')).length, 1)
})

test('A06: missing target title is null, never undefined', async (t) => {
  const h = makeHarness(t, {
    localEnabled: true,
    settings: { allowWorkspaces: [WS1] },
    agents: [{ id: 'session-a', cwd: WS1, title: 'A' }, { id: 'session-b', cwd: WS1, title: undefined }],
  })
  const result = await localTool(h).execute({ action: 'send', session_id: 'session-b', message: 'x' }, h.exec(h.liveAgents.get('session-a')))
  assert.equal(result.title, null)
  assert.equal(Object.hasOwn(result, 'title'), true)
})

// ------------------------------------------------------------------ A08 whitelist
test('A08: cross-workspace whitelist uses realpath/case/separator rules for list/send/create', async (t) => {
  const aliasCwd = hasAlias ? WS2_ALIAS : caseAlias(WS2)
  const h = makeHarness(t, {
    localEnabled: true,
    settings: { allowWorkspaces: [caseAlias(WS1), WS2] },
    agents: [
      { id: 'session-a', cwd: WS1, title: 'Caller' },
      { id: 'session-ws2', cwd: aliasCwd, title: 'In WS2' },
      { id: 'session-ws3', cwd: WS3, title: 'Outside' },
      { id: 'session-sub-forbidden', cwd: WS2, title: 'Sub', origin: 'subagent' },
    ],
  })
  const tool = localTool(h)
  const sender = h.liveAgents.get('session-a')
  const exec = h.exec(sender)
  const list = await tool.execute({ action: 'list' }, exec)
  assert.deepEqual(list.sessions.map((row) => row.sessionId), ['session-ws2'])
  assert.equal(list.sessions[0].workspace, REAL_WS2)
  const accepted = await tool.execute({ action: 'send', session_id: 'session-ws2', message: 'cross allowed' }, exec)
  assert.equal(accepted.ok, true)
  assert.equal(h.liveAgents.get('session-ws2').calls.at(-1).via, 'followup')
  const made = await tool.execute({ action: 'create', title: 'Cross', message: 'go', workspace: aliasCwd, agentPreset: 'p' }, exec)
  assert.equal(made.ok, true)
  assert.equal(made.workspace, REAL_WS2)
  assert.equal(h.liveAgents.get(made.sessionId).session.header.cwd, REAL_WS2)

  for (const agent of h.liveAgents.values()) agent.calls.length = 0
  const beforeCreate = h.created.length
  await assert.rejects(tool.execute({ action: 'send', session_id: 'session-ws3', message: 'no' }, exec), codeOf('E_LOCAL_TARGET_FORBIDDEN'))
  await assert.rejects(tool.execute({ action: 'create', title: 'No', message: 'no', workspace: WS3, agentPreset: 'p' }, exec), codeOf('E_LOCAL_TARGET_FORBIDDEN'))
  await assert.rejects(tool.execute({ action: 'create', title: 'No', message: 'no', workspace: path.join(TMP, 'not-registered'), agentPreset: 'p' }, exec), codeOf('E_LOCAL_TARGET_FORBIDDEN'))
  const excluded = await tool.execute({ action: 'list', query: 'Outside' }, exec)
  assert.equal(excluded.total, 0)
  for (const id of ['session-ws2', 'session-ws3', 'session-a']) assert.equal(h.liveAgents.get(id).calls.length, 0)
  assert.equal(h.created.length, beforeCreate)
})

test('A08: callers outside the whitelist are rejected, and empty allowWorkspaces disables all targets', async (t) => {
  const outsideCaller = makeHarness(t, {
    localEnabled: true,
    settings: { allowWorkspaces: [WS1] },
    agents: [{ id: 'session-far-caller', cwd: WS3, title: 'Far' }, { id: 'session-b', cwd: WS1, title: 'Allowed target' }],
  })
  const toolA = localTool(outsideCaller)
  const execA = outsideCaller.exec(outsideCaller.liveAgents.get('session-far-caller'))
  await assert.rejects(toolA.execute({ action: 'list' }, execA), codeOf('E_LOCAL_TARGET_FORBIDDEN'))
  await assert.rejects(toolA.execute({ action: 'send', session_id: 'session-b', message: 'no' }, execA), codeOf('E_LOCAL_TARGET_FORBIDDEN'))
  await assert.rejects(toolA.execute({ action: 'create', title: 'No', message: 'no', agentPreset: 'p' }, execA), codeOf('E_LOCAL_TARGET_FORBIDDEN'))
  assert.equal(outsideCaller.liveAgents.get('session-b').calls.length, 0)

  const empty = makeHarness(t, {
    localEnabled: true,
    settings: { allowWorkspaces: [] },
    agents: [{ id: 'session-a', cwd: WS1, title: 'Caller' }, { id: 'session-b', cwd: WS1, title: 'Target' }],
  })
  const tool = localTool(empty)
  const exec = empty.exec(empty.liveAgents.get('session-a'))
  const listed = await tool.execute({ action: 'list' }, exec)
  assert.deepEqual(listed, { ok: true, transport: 'local', action: 'list', total: 0, sessions: [] })
  await assert.rejects(tool.execute({ action: 'send', session_id: 'session-b', message: 'no' }, exec), codeOf('E_LOCAL_TARGET_FORBIDDEN'))
  await assert.rejects(tool.execute({ action: 'create', title: 'No', message: 'no', agentPreset: 'p' }, exec), codeOf('E_LOCAL_TARGET_FORBIDDEN'))
  assert.equal(empty.liveAgents.get('session-b').calls.length, 0)
  assert.equal(empty.created.length, 0)
})

// ------------------------------------------------------------------ A09 rejection paths
test('A09: every rejection code is stable, zero-delivery, and audited when a target was selected', async (t) => {
  const baseAgents = [
    { id: 'session-a', cwd: WS1, title: 'Caller' },
    { id: 'session-b', cwd: WS1, title: 'Target' },
  ]
  async function rejectCase(name, expected, setup, args, pattern) {
    const h = makeHarness(t, {
      localEnabled: true,
      settings: { allowWorkspaces: [WS1] },
      agents: baseAgents.map((agent) => ({ ...agent })),
    })
    const maybeArgs = typeof args === 'function' ? args(h) : args
    const beforeAudit = readAudit().length
    if (setup) await setup(h)
    const beforeCalls = [...h.liveAgents.values()].reduce((sum, agent) => sum + agent.calls.length, 0)
    await assert.rejects(
      localTool(h).execute(maybeArgs, h.exec(h.liveAgents.get('session-a'))),
      codeOf(expected, pattern),
      name,
    )
    const afterCalls = [...h.liveAgents.values()].reduce((sum, agent) => sum + agent.calls.length, 0)
    assert.equal(afterCalls, beforeCalls, `${name}: followup/steer must not run`)
    assert.equal(h.scheduleCalls.creates.length + h.scheduleCalls.edits.length + h.scheduleCalls.runs.length, 0, `${name}: no remote fallback`)
    return { h, beforeAudit }
  }

  let r = await rejectCase('self', 'E_LOCAL_TARGET_SELF', null, { action: 'send', session_id: 'session-a', message: 'x' })
  assert.equal(readAudit().slice(r.beforeAudit).at(-1).error, 'E_LOCAL_TARGET_SELF')

  r = await rejectCase('unknown', 'E_LOCAL_TARGET_NOT_FOUND', null, { action: 'send', session_id: 'session-missing', message: 'x' })
  assert.equal(readAudit().slice(r.beforeAudit).at(-1).error, 'E_LOCAL_TARGET_NOT_FOUND')

  r = await rejectCase('archived', 'E_LOCAL_TARGET_ARCHIVED', (h) => { h.archived.push('session-b') }, { action: 'send', session_id: 'session-b', message: 'x' })
  assert.equal(readAudit().slice(r.beforeAudit).at(-1).error, 'E_LOCAL_TARGET_ARCHIVED')

  r = await rejectCase('subagent target', 'E_LOCAL_TARGET_SUBAGENT', async (h) => {
    h.liveAgents.delete('session-b')
    h.addAgent({ id: 'session-b', cwd: WS1, title: 'Child', origin: 'subagent' })
  }, { action: 'send', session_id: 'session-b', message: 'x' })

  // Caller-invalid variants never reach a target spy.
  for (const mutate of [
    (exec) => ({ signal: exec.signal }),
    (exec) => ({ ...exec, agent: { ...exec.agent, session: { ...exec.agent.session, header: { ...exec.agent.session.header, origin: 'subagent' } } } }),
    (exec) => ({ ...exec, agent: { ...exec.agent, session: { ...exec.agent.session, header: { ...exec.agent.session.header, delegationDepth: 1 } } } }),
  ]) {
    const h = makeHarness(t, { localEnabled: true, settings: { allowWorkspaces: [WS1] }, agents: baseAgents.map((agent) => ({ ...agent })) })
    const original = h.exec(h.liveAgents.get('session-a'))
    await assert.rejects(localTool(h).execute({ action: 'send', session_id: 'session-b', message: 'x' }, mutate(original)), codeOf('E_LOCAL_CALLER_INVALID'))
    assert.equal(h.liveAgents.get('session-b').calls.length, 0)
  }

  for (const [name, args] of [
    ['empty message', { action: 'send', session_id: 'session-b', message: '   ' }],
    ['empty title', { action: 'create', title: '  ', message: 'x' }],
    ['illegal action', { action: 'bulk' }],
    ['illegal delivery', { action: 'send', session_id: 'session-b', message: 'x', delivery: 'now' }],
  ]) {
    const h = makeHarness(t, { localEnabled: true, settings: { allowWorkspaces: [WS1] }, agents: baseAgents.map((agent) => ({ ...agent })) })
    const before = h.warnings.length
    const snapshot = readAudit().length
    await assert.rejects(localTool(h).execute(args, h.exec(h.liveAgents.get('session-a'))), codeOf('E_LOCAL_BAD_ARGS'), name)
    assert.equal(h.liveAgents.get('session-b').calls.length, 0)
    assert.ok(h.warnings.slice(before).some((line) => line.includes('E_LOCAL_BAD_ARGS')), `${name}: at least warn`)
    assert.equal(readAudit().slice(snapshot).some((row) => row.transport === 'local'), false, `${name}: no half audit`)
  }

  r = await rejectCase('too large', 'E_LOCAL_TOO_LARGE', null, { action: 'send', session_id: 'session-b', message: '界'.repeat(30000) })
  assert.equal(readAudit().slice(r.beforeAudit).at(-1).error, 'E_LOCAL_TOO_LARGE')
  r = await rejectCase('hop', 'E_LOCAL_HOP_LIMIT', null, { action: 'send', session_id: 'session-b', message: 'x', hop: 3 })
  assert.equal(readAudit().slice(r.beforeAudit).at(-1).hop, 3)

  r = await rejectCase('pressure', 'E_LOCAL_TARGET_PRESSURE', (h) => { h.pressures.set('session-b', 400_000) }, { action: 'send', session_id: 'session-b', message: 'x' })
  assert.equal(readAudit().slice(r.beforeAudit).at(-1).error, 'E_LOCAL_TARGET_PRESSURE')
  r = await rejectCase('pressure exactly hard line', 'E_LOCAL_TARGET_PRESSURE', (h) => { h.pressures.set('session-b', 325_000) }, { action: 'send', session_id: 'session-b', message: 'x' })
  assert.equal(readAudit().slice(r.beforeAudit).at(-1).error, 'E_LOCAL_TARGET_PRESSURE')

  // originId is remembered only after a real local acceptance. Reusing it is rejected without a second wake.
  const originHarness = makeHarness(t, { localEnabled: true, settings: { allowWorkspaces: [WS1] }, agents: baseAgents.map((agent) => ({ ...agent })) })
  const originalTool = localTool(originHarness)
  const originalExec = () => originHarness.exec(originHarness.liveAgents.get('session-a'))
  const first = await originalTool.execute({ action: 'send', session_id: 'session-b', message: 'origin seed', originId: 'origin-fixed' }, originalExec())
  assert.equal(first.ok, true)
  const target = originHarness.liveAgents.get('session-b')
  assert.equal(target.calls.length, 1)
  const beforeDuplicate = readAudit().length
  await assert.rejects(
    originalTool.execute({ action: 'send', session_id: 'session-b', message: 'loop', originId: 'origin-fixed' }, originalExec()),
    codeOf('E_LOCAL_ORIGIN_SEEN'),
  )
  assert.equal(target.calls.length, 1)
  assert.equal(readAudit().slice(beforeDuplicate).at(-1).error, 'E_LOCAL_ORIGIN_SEEN')
  // A different originId is fine; seen state belongs to this transport instance only.
  const next = await originalTool.execute({ action: 'send', session_id: 'session-b', message: 'fresh', originId: 'origin-next' }, originalExec())
  assert.equal(next.ok, true)

  // Sliding one-hour quota: two accepted sends fill it; the third is refused before any wake.
  const limited = makeHarness(t, {
    localEnabled: true,
    config: { localEnabled: true, maxPerHour: 2 },
    settings: { allowWorkspaces: [WS1] },
    agents: baseAgents.map((agent) => ({ ...agent })),
  })
  const limitedTool = localTool(limited)
  const limitedExec = () => limited.exec(limited.liveAgents.get('session-a'))
  assert.equal((await limitedTool.execute({ action: 'send', session_id: 'session-b', message: 'one' }, limitedExec())).ok, true)
  assert.equal((await limitedTool.execute({ action: 'send', session_id: 'session-b', message: 'two' }, limitedExec())).ok, true)
  const beforeRate = readAudit().length
  await assert.rejects(limitedTool.execute({ action: 'send', session_id: 'session-b', message: 'three' }, limitedExec()), codeOf('E_LOCAL_RATE_LIMITED'))
  assert.equal(limited.liveAgents.get('session-b').calls.length, 2)
  assert.equal(readAudit().slice(beforeRate).at(-1).error, 'E_LOCAL_RATE_LIMITED')
})

test('A09: concurrent sends with the same explicit origin are serialized; only one can deliver', async (t) => {
  const h = makeHarness(t, {
    localEnabled: true,
    config: { localEnabled: true, maxPerHour: 10 },
    settings: { allowWorkspaces: [WS1] },
    agents: [{ id: 'session-a', cwd: WS1, title: 'Caller' }, { id: 'session-b', cwd: WS1, title: 'Target' }],
  })
  const tool = localTool(h)
  const exec = () => h.exec(h.liveAgents.get('session-a'))
  const releaseResolve = h.holdResolveAgent('session-b')
  const first = tool.execute({ action: 'send', session_id: 'session-b', message: 'first', originId: 'origin-race' }, exec())
  for (let i = 0; i < 200 && !h.resumed.some((entry) => entry.id === 'session-b'); i += 1) await sleep(0)
  assert.equal(h.resumed.some((entry) => entry.id === 'session-b'), true)
  const beforeSecond = readAudit().length
  await assert.rejects(
    tool.execute({ action: 'send', session_id: 'session-b', message: 'duplicate while first in flight', originId: 'origin-race' }, exec()),
    codeOf('E_LOCAL_ORIGIN_SEEN'),
  )
  assert.equal(h.liveAgents.get('session-b').calls.length, 0, 'the concurrent duplicate must not deliver')
  assert.equal(readAudit().slice(beforeSecond).at(-1).error, 'E_LOCAL_ORIGIN_SEEN')
  releaseResolve()
  const result = await first
  assert.equal(result.ok, true)
  assert.equal(h.liveAgents.get('session-b').calls.length, 1)
  await assert.rejects(
    tool.execute({ action: 'send', session_id: 'session-b', message: 'duplicate after success', originId: 'origin-race' }, exec()),
    codeOf('E_LOCAL_ORIGIN_SEEN'),
  )
  assert.equal(h.liveAgents.get('session-b').calls.length, 1)
})

test('A07/A09 regression: a reply can use the received message id as originId in the shared local process', async (t) => {
  const h = makeHarness(t, {
    localEnabled: true,
    config: { localEnabled: true, maxHop: 10 },
    settings: { allowWorkspaces: [WS1] },
    agents: [
      { id: 'session-a', cwd: WS1, title: 'Caller' },
      { id: 'session-b', cwd: WS1, title: 'Responder' },
    ],
  })
  const tool = localTool(h)
  const a = h.liveAgents.get('session-a')
  const b = h.liveAgents.get('session-b')

  // First message omits originId: the generated message id is its origin, but must not poison the reply.
  const first = await tool.execute({ action: 'send', session_id: 'session-b', message: 'ping' }, h.exec(a))
  assert.equal(first.ok, true)
  assert.equal(b.calls.length, 1)
  const received = b.calls[0].message
  assert.equal(received.id, first.id)
  assert.match(received.content[0].text, new RegExp(`originId=${first.id}\\.$`))

  // B follows the A07 header: reply to A with originId = the message id it received.
  const reply = await tool.execute(
    { action: 'send', session_id: 'session-a', message: 'pong', originId: received.id, chain: first.chain, hop: 2, intent: 'note' },
    h.exec(b),
  )
  assert.equal(reply.ok, true)
  assert.equal(reply.id !== first.id, true)
  assert.equal(a.calls.length, 1)
  assert.equal(a.calls[0].message.id, reply.id)

  // A caller-supplied origin is still replay-protected once accepted.
  const beforeDuplicate = readAudit().length
  await assert.rejects(
    tool.execute({ action: 'send', session_id: 'session-a', message: 'loop', originId: received.id, chain: first.chain, hop: 2 }, h.exec(b)),
    codeOf('E_LOCAL_ORIGIN_SEEN'),
  )
  assert.equal(a.calls.length, 1)
  assert.equal(readAudit().slice(beforeDuplicate).at(-1).error, 'E_LOCAL_ORIGIN_SEEN')

  // The next alternating reply uses reply.id. It was generated, not caller-supplied, so it is not in seen.
  const again = await tool.execute(
    { action: 'send', session_id: 'session-b', message: 'next', originId: reply.id, chain: first.chain, hop: 3 },
    h.exec(a),
  )
  assert.equal(again.ok, true)
  assert.equal(b.calls.length, 2)
  assert.equal(b.calls[1].message.id, again.id)
  const last = await tool.execute(
    { action: 'send', session_id: 'session-a', message: 'last', originId: again.id, chain: first.chain, hop: 4 },
    h.exec(b),
  )
  assert.equal(last.ok, true)
  assert.equal(a.calls.length, 2)
  assert.equal(a.calls[1].message.id, last.id)

  // An original message with a caller-supplied originId advertises that custom value in metadata.
  // A reply still uses the received message id (not that custom value), and must be accepted.
  const seeded = await tool.execute(
    { action: 'send', session_id: 'session-b', message: 'explicit-origin seed', originId: 'custom-origin' },
    h.exec(a),
  )
  assert.equal(seeded.ok, true)
  const seededMessage = b.calls.at(-1).message
  assert.equal(seededMessage.id, seeded.id)
  assert.match(seededMessage.content[0].text, /Metadata: .*originId=custom-origin\.$/)
  const replyToExplicit = await tool.execute(
    { action: 'send', session_id: 'session-a', message: 'reply to explicit-origin message', originId: seededMessage.id, chain: seeded.chain, hop: 2 },
    h.exec(b),
  )
  assert.equal(replyToExplicit.ok, true)
  assert.equal(a.calls.at(-1).message.id, replyToExplicit.id)
})

test('A07 regression: the first message from create can be replied to using its messageId as originId', async (t) => {
  const h = makeHarness(t, {
    localEnabled: true,
    settings: { allowWorkspaces: [WS1] },
    agents: [{ id: 'session-a', cwd: WS1, title: 'Caller' }],
  })
  const tool = localTool(h)
  const a = h.liveAgents.get('session-a')
  const made = await tool.execute(
    { action: 'create', title: 'Reply Target', message: 'hello from creator', agentPreset: 'p' },
    h.exec(a),
  )
  assert.equal(made.ok, true)
  const child = h.liveAgents.get(made.sessionId)
  assert.ok(child)
  assert.equal(child.calls.length, 1)
  const received = child.calls[0].message
  assert.equal(received.id, made.messageId)
  assert.match(received.content[0].text, new RegExp(`originId=${made.messageId}\\.$`))

  // create cannot take an explicit origin, so its generated messageId must be usable exactly once as a reply origin.
  const back = await tool.execute(
    { action: 'send', session_id: 'session-a', message: 'reply from child', originId: received.id },
    h.exec(child),
  )
  assert.equal(back.ok, true)
  assert.equal(a.calls.length, 1)
  assert.equal(a.calls[0].message.id, back.id)
  await assert.rejects(
    tool.execute({ action: 'send', session_id: 'session-a', message: 'duplicate', originId: received.id }, h.exec(child)),
    codeOf('E_LOCAL_ORIGIN_SEEN'),
  )
  assert.equal(a.calls.length, 1)
})

// ------------------------------------------------------------------ A10 limits/refunds
test('A10: localCreateLimit defaults to 5 per caller per process; a new plugin instance starts clean', async (t) => {
  const h = makeHarness(t, {
    localEnabled: true,
    settings: { allowWorkspaces: [WS1] },
    agents: [{ id: 'session-a', cwd: WS1, title: 'Caller' }],
  })
  const tool = localTool(h)
  const exec = h.exec(h.liveAgents.get('session-a'))
  for (let i = 0; i < 5; i += 1) {
    const made = await tool.execute({ action: 'create', title: `Child ${i}`, message: 'hello', agentPreset: 'p' }, exec)
    assert.equal(made.ok, true)
  }
  assert.equal(h.created.length, 5)
  const callsBefore = [...h.liveAgents.values()].reduce((sum, agent) => sum + agent.calls.length, 0)
  const auditBefore = readAudit().length
  await assert.rejects(tool.execute({ action: 'create', title: 'Child 5', message: 'hello', agentPreset: 'p' }, exec), codeOf('E_LOCAL_CREATE_LIMIT'))
  assert.equal(h.created.length, 5)
  assert.equal([...h.liveAgents.values()].reduce((sum, agent) => sum + agent.calls.length, 0), callsBefore)
  assert.equal(readAudit().slice(auditBefore).at(-1).error, 'E_LOCAL_CREATE_LIMIT')

  const restarted = makeHarness(t, {
    localEnabled: true,
    settings: { allowWorkspaces: [WS1] },
    agents: [{ id: 'session-a', cwd: WS1, title: 'Caller' }],
  })
  const afterRestart = await localTool(restarted).execute({ action: 'create', title: 'After restart', message: 'hello', agentPreset: 'p' }, restarted.exec(restarted.liveAgents.get('session-a')))
  assert.equal(afterRestart.ok, true)
})

test('A10: create counters are independent per caller and rate counts send/create together', async (t) => {
  const h = makeHarness(t, {
    localEnabled: true,
    config: { localEnabled: true, localCreateLimit: 1, maxPerHour: 10 },
    settings: { allowWorkspaces: [WS1] },
    agents: [
      { id: 'session-a', cwd: WS1, title: 'Caller A' },
      { id: 'session-b', cwd: WS1, title: 'Caller B' },
      { id: 'session-target', cwd: WS1, title: 'Target' },
    ],
  })
  const tool = localTool(h)
  const a = await tool.execute({ action: 'create', title: 'A', message: 'x', agentPreset: 'p' }, h.exec(h.liveAgents.get('session-a')))
  assert.equal(a.ok, true)
  await assert.rejects(tool.execute({ action: 'create', title: 'A2', message: 'x', agentPreset: 'p' }, h.exec(h.liveAgents.get('session-a'))), codeOf('E_LOCAL_CREATE_LIMIT'))
  const b = await tool.execute({ action: 'create', title: 'B', message: 'x', agentPreset: 'p' }, h.exec(h.liveAgents.get('session-b')))
  assert.equal(b.ok, true)

  const combined = makeHarness(t, {
    localEnabled: true,
    config: { localEnabled: true, localCreateLimit: 5, maxPerHour: 1 },
    settings: { allowWorkspaces: [WS1] },
    agents: [{ id: 'session-a', cwd: WS1, title: 'Caller' }, { id: 'session-target', cwd: WS1, title: 'Target' }],
  })
  const combinedTool = localTool(combined)
  const exec = () => combined.exec(combined.liveAgents.get('session-a'))
  assert.equal((await combinedTool.execute({ action: 'send', session_id: 'session-target', message: 'one' }, exec())).ok, true)
  await assert.rejects(combinedTool.execute({ action: 'create', title: 'Blocked by shared local rate', message: 'two', agentPreset: 'p' }, exec()), codeOf('E_LOCAL_RATE_LIMITED'))
  assert.equal(combined.created.length, 0)
  assert.equal(combined.liveAgents.get('session-target').calls.length, 1)
})

test('A10: failed send or failed create never consumes local quota', async (t) => {
  const h = makeHarness(t, {
    localEnabled: true,
    config: { localEnabled: true, maxPerHour: 1, localCreateLimit: 1 },
    settings: { allowWorkspaces: [WS1] },
    agents: [{ id: 'session-a', cwd: WS1, title: 'Caller' }, { id: 'session-b', cwd: WS1, title: 'Target' }],
  })
  const tool = localTool(h)
  const exec = () => h.exec(h.liveAgents.get('session-a'))
  await assert.rejects(tool.execute({ action: 'send', session_id: 'session-missing', message: 'no' }, exec()), codeOf('E_LOCAL_TARGET_NOT_FOUND'))
  await assert.rejects(tool.execute({ action: 'send', session_id: 'session-a', message: 'no' }, exec()), codeOf('E_LOCAL_TARGET_SELF'))
  const okSend = await tool.execute({ action: 'send', session_id: 'session-b', message: 'finally' }, exec())
  assert.equal(okSend.ok, true)

  const c = makeHarness(t, {
    localEnabled: true,
    config: { localEnabled: true, maxPerHour: 1, localCreateLimit: 1 },
    settings: { allowWorkspaces: [WS1] },
    agents: [{ id: 'session-a', cwd: WS1, title: 'Caller' }],
  })
  const ct = localTool(c)
  const ce = () => c.exec(c.liveAgents.get('session-a'))
  await assert.rejects(ct.execute({ action: 'create', title: ' ', message: 'x' }, ce()), codeOf('E_LOCAL_BAD_ARGS'))
  c.setCreateError(new Error('boom'))
  await assert.rejects(ct.execute({ action: 'create', title: 'T', message: 'x', agentPreset: 'p' }, ce()), codeOf('E_LOCAL_DELIVERY_FAILED'))
  c.setCreateError(null)
  const made = await ct.execute({ action: 'create', title: 'T', message: 'x', agentPreset: 'p' }, ce())
  assert.equal(made.ok, true)
})

test('A10: local quota does not consume the remote peer maxPerHour quota', async (t) => {
  const port = await freePort()
  const token = 'local-transport-test-token-123456'
  const h = makeHarness(t, {
    localEnabled: true,
    config: { localEnabled: true, maxPerHour: 1, token, port, discovery: false },
    settings: { allowWorkspaces: [WS1] },
    agents: [{ id: 'session-a', cwd: WS1, title: 'Caller' }, { id: 'session-b', cwd: WS1, title: 'Target' }],
  })
  const base = `http://127.0.0.1:${port}`
  let up = false
  for (let i = 0; i < 40; i += 1) {
    try {
      const hello = await fetch(`${base}/hello`, { headers: { authorization: `Bearer ${token}` } })
      if (hello.ok) {
        up = true
        break
      }
    } catch {
      /* server not yet listening */
    }
    await sleep(25)
  }
  assert.equal(up, true, 'plugin HTTP listener did not start')
  const tool = localTool(h)
  const exec = () => h.exec(h.liveAgents.get('session-a'))
  assert.equal((await tool.execute({ action: 'send', session_id: 'session-b', message: 'local uses quota' }, exec())).ok, true)
  await assert.rejects(tool.execute({ action: 'send', session_id: 'session-b', message: 'local over quota' }, exec()), codeOf('E_LOCAL_RATE_LIMITED'))

  const remote = async (id) => await fetch(`${base}/message`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ id, from: 'peer-x', text: 'remote hi', intent: 'note' }),
  })
  const one = await remote('remote-local-quota-1')
  assert.equal(one.status, 200, 'remote sender still has its own full quota')
  const body = await one.json()
  assert.equal(body.ok, true)
  const two = await remote('remote-local-quota-2')
  assert.equal(two.status, 429, 'remote quota is actually independent and enforced')
})

test('A05/A06/A10: peer_local has no forced timeout, and caller abort during resolve never delivers and refunds quota', async (t) => {
  const h = makeHarness(t, {
    localEnabled: true,
    config: { localEnabled: true, maxPerHour: 1, localCreateLimit: 1 },
    settings: { allowWorkspaces: [WS1] },
    agents: [{ id: 'session-a', cwd: WS1, title: 'Caller' }, { id: 'session-b', cwd: WS1, title: 'Target' }],
  })
  const tool = localTool(h)
  assert.equal(Object.hasOwn(tool, 'timeoutMs'), false, 'no non-cooperative 20s deadline that could turn an accepted delivery into TOOL_TIMEOUT')
  const ac = new AbortController()
  const releaseResolve = h.holdResolveAgent('session-b')
  const before = readAudit().length
  const pending = tool.execute(
    { action: 'send', session_id: 'session-b', message: 'wait on resolve' },
    { agent: h.liveAgents.get('session-a'), signal: ac.signal },
  )
  for (let i = 0; i < 200 && !h.resumed.some((entry) => entry.id === 'session-b'); i += 1) await sleep(0)
  assert.equal(h.resumed.some((entry) => entry.id === 'session-b'), true, 'resolveAgent is in flight')
  ac.abort(new Error('caller cancelled'))
  await assert.rejects(pending, (err) => {
    assert.equal(err.name, 'AbortError')
    assert.equal(err.code, 'E_LOCAL_DELIVERY_FAILED')
    assert.match(err.message, /cancelled before acceptance/)
    assert.equal(err.message.includes('E_LOCAL_DELIVERY_FAILED: E_LOCAL_DELIVERY_FAILED'), false)
    return true
  })
  releaseResolve()
  await sleep(0)
  assert.equal(h.liveAgents.get('session-b').calls.length, 0, 'abort during resolve must not call followup or steer')
  const row = readAudit().slice(before).at(-1)
  assert.equal(row.transport, 'local')
  assert.equal(row.ok, false)
  assert.equal(row.error, 'E_LOCAL_DELIVERY_FAILED')
  assert.equal(row.id !== null, true)
  const next = await tool.execute(
    { action: 'send', session_id: 'session-b', message: 'after cancel' },
    { agent: h.liveAgents.get('session-a'), signal: new AbortController().signal },
  )
  assert.equal(next.ok, true, 'the aborted attempt must have refunded its reserved local quota')
  assert.equal(h.liveAgents.get('session-b').calls.length, 1)
})

test('A05/A10: abort while official create is in flight leaves an audited shell, sends no first message, refunds all counters', async (t) => {
  const h = makeHarness(t, {
    localEnabled: true,
    config: { localEnabled: true, maxPerHour: 1, localCreateLimit: 1 },
    settings: { allowWorkspaces: [WS1] },
    agents: [{ id: 'session-a', cwd: WS1, title: 'Caller' }],
  })
  const tool = localTool(h)
  const ac = new AbortController()
  const releaseCreate = h.holdCreate()
  const before = readAudit().length
  const pending = tool.execute(
    { action: 'create', title: 'Cancelled Shell', message: 'must not be delivered', agentPreset: 'p' },
    { agent: h.liveAgents.get('session-a'), signal: ac.signal },
  )
  for (let i = 0; i < 200 && h.created.length === 0; i += 1) await sleep(0)
  assert.equal(h.created.length, 1, 'official create is in flight')
  ac.abort(new Error('caller cancelled'))
  releaseCreate()
  await assert.rejects(pending, (err) => {
    assert.equal(err.name, 'AbortError')
    assert.equal(err.message.startsWith('E_LOCAL_DELIVERY_FAILED:'), true)
    return true
  })
  const row = readAudit().slice(before).find((entry) => entry.transport === 'local' && entry.action === 'create')
  assert.ok(row, 'the created-but-cancelled shell is audited')
  assert.equal(row.ok, false)
  assert.equal(row.error, 'E_LOCAL_DELIVERY_FAILED')
  assert.ok(row.sessionId)
  assert.equal(row.resolvedSession, row.sessionId)
  assert.equal(row.workspace, REAL_WS1)
  assert.equal(row.cwd, REAL_WS1)
  assert.equal(row.agentPreset, 'p')
  assert.equal(row.origin, null)
  assert.ok(h.liveAgents.has(row.sessionId), 'the host-created session remains as an audited empty shell')
  assert.equal(h.liveAgents.get(row.sessionId).calls.length, 0, 'cancelled create must not send its first relay')
  const next = await tool.execute(
    { action: 'create', title: 'Next Create', message: 'now allowed', agentPreset: 'p' },
    { agent: h.liveAgents.get('session-a'), signal: new AbortController().signal },
  )
  assert.equal(next.ok, true, 'both rate and create counters must have been refunded')
  assert.notEqual(next.sessionId, row.sessionId)
})

// ------------------------------------------------------------------ A11 audit
test('A11: audit failure or flush failure only warns; an accepted local send is not rolled back or retried', async (t) => {
  const h = makeHarness(t, {
    localEnabled: true,
    settings: { allowWorkspaces: [WS1] },
    agents: [{ id: 'session-a', cwd: WS1, title: 'Caller' }, { id: 'session-b', cwd: WS1, title: 'Target' }],
  })
  const tool = localTool(h)
  const exec = () => h.exec(h.liveAgents.get('session-a'))
  const lock = `${DELIVERY_FILE}.lock`
  fs.mkdirSync(STORE_DIR, { recursive: true })
  fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, host: os.hostname(), at: Date.now() }), 'utf8')
  try {
    const accepted = await tool.execute({ action: 'send', session_id: 'session-b', message: 'audit lock is busy' }, exec())
    assert.equal(accepted.ok, true)
  } finally {
    fs.rmSync(lock, { force: true })
  }
  assert.equal(h.liveAgents.get('session-b').calls.length, 1)
  assert.ok(h.warnings.some((line) => line.includes('Local audit skipped')))
  assert.equal(h.scheduleCalls.creates.length + h.scheduleCalls.edits.length + h.scheduleCalls.runs.length, 0)

  const f = makeHarness(t, {
    localEnabled: true,
    settings: { allowWorkspaces: [WS1] },
    agents: [{ id: 'session-a', cwd: WS1, title: 'Caller' }, { id: 'session-b', cwd: WS1, title: 'Target' }],
  })
  f.setFlushError(new Error('flush disk full'))
  const before = readAudit().length
  const sent = await localTool(f).execute({ action: 'send', session_id: 'session-b', message: 'flush will fail' }, f.exec(f.liveAgents.get('session-a')))
  assert.equal(sent.ok, true)
  assert.equal(f.liveAgents.get('session-b').calls.length, 1, 'flush failure does not redeliver')
  assert.ok(f.warnings.some((line) => line.includes('flush failed')))
  const row = readAudit().slice(before).at(-1)
  assert.equal(row.transport, 'local')
  assert.equal(row.ok, true)
  assert.equal(row.error, null)
  assert.equal(f.scheduleCalls.creates.length + f.scheduleCalls.edits.length + f.scheduleCalls.runs.length, 0)
})

// ------------------------------------------------------------------ workspace v3 / DSH 0.4 alpha
test('v3 helpers: alpha directory/session lookup, ambiguous fail-closed and persisted target migration', () => {
  const dirs = new Map([['env-ws1', WS1], ['env-ws2', WS2]])
  const ws1 = { id: 'ws1', defaultEnvironmentId: 'env-ws1', sessionIds: [] }
  const ws2 = { id: 'ws2', defaultEnvironmentId: 'env-ws2', sessionIds: [] }
  const registry = {
    environments: { mainDirectory: (id) => dirs.get(id) },
    list: () => [ws1, ws2],
    resolveBySession: (id) => (id === 'session-in-ws2' ? ws2 : undefined),
  }
  assert.equal(workspaceDirectory(registry, ws1), WS1)
  assert.equal(Object.hasOwn(ws1, 'path'), false)
  assert.deepEqual(createSpecForDirectory(registry, WS2, { requireRegistered: true }), { workspaceId: 'ws2' })
  assert.deepEqual(createSpecForSession(registry, 'session-in-ws2', WS1), { workspaceId: 'ws2' })
  assert.deepEqual(normalizeTargetForV3(registry, {
    kind: 'new_once', create: { cwd: WS2, agentPreset: 'code' },
  }), { kind: 'new_once', create: { workspaceId: 'ws2', agentPreset: 'code' } })

  const twin = { id: 'ws2-twin', defaultEnvironmentId: 'env-twin', sessionIds: [] }
  dirs.set('env-twin', WS2)
  const duplicate = { ...registry, list: () => [ws1, ws2, twin] }
  assert.throws(
    () => createSpecForDirectory(duplicate, WS2, { requireRegistered: true }),
    (err) => err.code === 'E_WORKSPACE_AMBIGUOUS' && /ws2, ws2-twin/.test(err.message),
  )
  assert.throws(
    () => normalizeTargetForV3(duplicate, { kind: 'new_once', create: { cwd: WS2 } }),
    (err) => err.code === 'E_WORKSPACE_AMBIGUOUS',
  )
})

test('v3 local transport: list/create derive directories from environments and create with workspaceId', async (t) => {
  const h = makeHarness(t, {
    alphaWorkspace: true,
    localEnabled: true,
    settings: { allowWorkspaces: [WS1, WS2] },
    agents: [
      { id: 'session-a', cwd: WS1, title: 'Caller', agentPreset: 'p' },
      { id: 'session-b', cwd: WS2, title: 'Target', agentPreset: 'p' },
    ],
  })
  const tool = localTool(h)
  const exec = h.exec(h.liveAgents.get('session-a'))
  const listed = await tool.execute({ action: 'list' }, exec)
  assert.equal(listed.ok, true)
  assert.ok(listed.sessions.some((row) => row.sessionId === 'session-b' && row.workspace === REAL_WS2))

  const made = await tool.execute({ action: 'create', title: 'Alpha child', message: 'hello', workspace: WS2, agentPreset: 'p' }, exec)
  assert.equal(made.ok, true)
  assert.equal(made.workspace, REAL_WS2)
  const request = h.created.at(-1).request
  assert.equal(request.workspaceId, 'ws2')
  assert.equal(Object.hasOwn(request, 'cwd'), false, 'v3 create must not pass cwd alongside workspaceId')
  const ws2 = h.workspaces.find((workspace) => workspace.id === 'ws2')
  assert.ok(ws2.sessionIds.includes(made.sessionId), 'controller.create auto-attached the new session')
  assert.equal(h.liveAgents.get(made.sessionId).calls.length, 1, 'first relay delivered once')
})
