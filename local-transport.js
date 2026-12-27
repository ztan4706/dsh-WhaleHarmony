// dsh-whaleharmony optional same-host transport.
//
// This module owns validation, relay rendering, local quotas and the peer_local
// action handlers. It has no Cordis dependency and no third-party imports. The
// host plugin supplies only a thin adapter around live services and existing
// helpers; remote HTTP / schedule delivery never enters this module.
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { isWorkspaceV3Registry, workspaceDirectory, workspacesMatchingDirectory } from './workspace-compat.js'

export const LOCAL_TOOL = 'peer_local'

export const LOCAL_DEFAULTS = Object.freeze({
  localEnabled: false,
  localDefaultDelivery: 'queue',
  localMaxMessageBytes: 65_536,
  localCreateLimit: 5,
})

const LOCAL_WINDOW_MS = 3_600_000
const LOCAL_SEEN_MAX = 1000
const MAX_TITLE_CHARS = 120
const MAX_LIST_LIMIT = 100
const DEFAULT_LIST_LIMIT = 20
const MAX_REF_CHARS = 128
const INTENTS = new Set(['note', 'question', 'handoff'])
const DELIVERIES = new Set(['queue', 'steer'])
const ACTIONS = new Set(['list', 'send', 'create'])

const ACTION_FIELDS = Object.freeze({
  list: new Set(['action', 'query', 'workspace', 'limit']),
  send: new Set([
    'action',
    'session_id',
    'message',
    'delivery',
    'intent',
    'chain',
    'hop',
    'originId',
  ]),
  create: new Set(['action', 'title', 'message', 'workspace', 'agentPreset']),
})

/** Create an Error carrying the stable local error code exposed by the tool. */
export function localError(code, message, options = undefined) {
  // Keep the stable code visible even after rc.4's tool pipeline flattens an
  // ordinary Error to its message. (Structured error.info is reserved for the
  // host's own HarnessError class; this zero-dependency module does not import
  // the host package just to satisfy instanceof.)
  const prefix = `${code}: `
  const detail = String(message).startsWith(prefix) ? String(message).slice(prefix.length) : String(message)
  const error = new Error(`${prefix}${detail}`, options?.cause === undefined ? undefined : { cause: options.cause })
  error.name = 'LocalPeerError'
  error.code = code
  return error
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function text(value) {
  return typeof value === 'string' ? value.trim() : ''
}

function chars(value) {
  return [...value].length
}

function positiveSafeInteger(value, fallback) {
  return Number.isSafeInteger(value) && value > 0 ? value : fallback
}

function badArgs(message) {
  return localError('E_LOCAL_BAD_ARGS', message)
}

function defaultDeliveryOf(rawConfig) {
  if (!isRecord(rawConfig) || rawConfig.localDefaultDelivery === undefined) return 'queue'
  return DELIVERIES.has(rawConfig.localDefaultDelivery) ? rawConfig.localDefaultDelivery : 'queue'
}

/**
 * Validate the optional local config field by field. Invalid scalar values fall
 * back to their defaults; an invalid localDefaultDelivery emits one warning.
 */
export function normalizeLocalConfig(rawConfig = {}, options = {}) {
  const raw = isRecord(rawConfig) ? rawConfig : {}
  const warn = typeof options === 'function' ? options : options?.warn
  if (raw.localDefaultDelivery !== undefined && !DELIVERIES.has(raw.localDefaultDelivery)) {
    if (typeof warn === 'function') {
      warn('[dsh-whaleharmony] localDefaultDelivery must be "queue" or "steer"; using "queue"')
    }
  }
  return {
    localEnabled: raw.localEnabled === true,
    localDefaultDelivery: defaultDeliveryOf(raw),
    localMaxMessageBytes: positiveSafeInteger(raw.localMaxMessageBytes, LOCAL_DEFAULTS.localMaxMessageBytes),
    localCreateLimit: positiveSafeInteger(raw.localCreateLimit, LOCAL_DEFAULTS.localCreateLimit),
  }
}

/**
 * Validate one raw tool argument object and apply action-specific defaults.
 * The returned command contains only JSON-safe values and no caller-owned object
 * references; message bodies are deliberately preserved verbatim.
 */
export function classifyLocalArgs(args, options = {}) {
  if (!isRecord(args)) throw badArgs('peer_local arguments must be an object')
  const action = args.action
  if (typeof action !== 'string' || !ACTIONS.has(action)) {
    throw badArgs('action must be one of "list", "send", or "create"')
  }
  const allowed = ACTION_FIELDS[action]
  for (const key of Object.keys(args)) {
    if (!allowed.has(key)) throw badArgs(`field "${key}" is not allowed for ${action}`)
  }
  for (const key of Object.keys(args)) {
    if (args[key] === undefined) throw badArgs(`field "${key}" must not be undefined`)
  }

  if (action === 'list') {
    if (args.query !== undefined && typeof args.query !== 'string') {
      throw badArgs('query must be a string')
    }
    if (args.workspace !== undefined) {
      if (typeof args.workspace !== 'string' || text(args.workspace) === '') {
        throw badArgs('workspace must be a non-empty absolute path string')
      }
    }
    if (args.limit !== undefined) {
      if (!Number.isSafeInteger(args.limit) || args.limit < 1 || args.limit > MAX_LIST_LIMIT) {
        throw badArgs(`limit must be an integer from 1 to ${MAX_LIST_LIMIT}`)
      }
    }
    const query = args.query === undefined ? '' : args.query.trim()
    return {
      action,
      query: query === '' ? null : query.toLowerCase(),
      workspace: args.workspace === undefined ? null : args.workspace.trim(),
      limit: args.limit === undefined ? DEFAULT_LIST_LIMIT : args.limit,
    }
  }

  if (typeof args.message !== 'string' || args.message.trim() === '') {
    throw badArgs('message must be a string containing non-whitespace text')
  }

  if (action === 'send') {
    if (typeof args.session_id !== 'string' || args.session_id.trim() === '') {
      throw badArgs('session_id must be a non-empty string')
    }
    const configuredDelivery = options?.localDefaultDelivery
    const fallbackDelivery = DELIVERIES.has(configuredDelivery) ? configuredDelivery : 'queue'
    const delivery = args.delivery === undefined ? fallbackDelivery : args.delivery
    if (!DELIVERIES.has(delivery)) throw badArgs('delivery must be "queue" or "steer"')
    const intent = args.intent === undefined ? 'note' : args.intent
    if (!INTENTS.has(intent)) throw badArgs('intent must be "note", "question", or "handoff"')
    if (args.hop !== undefined && (!Number.isSafeInteger(args.hop) || args.hop < 1)) {
      throw badArgs('hop must be an integer greater than or equal to 1')
    }
    const optionalRef = (name) => {
      if (args[name] === undefined) return null
      if (typeof args[name] !== 'string') throw badArgs(`${name} must be a string`)
      const value = args[name].trim()
      if (value === '') throw badArgs(`${name} must not be blank when provided`)
      if (chars(value) > MAX_REF_CHARS) throw badArgs(`${name} must be at most ${MAX_REF_CHARS} characters`)
      return value
    }
    return {
      action,
      session_id: args.session_id.trim(),
      message: args.message,
      delivery,
      intent,
      chain: optionalRef('chain'),
      hop: args.hop === undefined ? 1 : args.hop,
      originId: optionalRef('originId'),
    }
  }

  // create
  if (typeof args.title !== 'string') throw badArgs('title must be a string')
  const title = args.title.trim()
  if (title === '') throw badArgs('title must contain non-whitespace text')
  if (chars(title) > MAX_TITLE_CHARS) {
    throw badArgs(`title must be at most ${MAX_TITLE_CHARS} characters after trimming`)
  }
  if (args.workspace !== undefined) {
    if (typeof args.workspace !== 'string' || text(args.workspace) === '') {
      throw badArgs('workspace must be a non-empty absolute path string')
    }
  }
  if (args.agentPreset !== undefined && typeof args.agentPreset !== 'string') {
    throw badArgs('agentPreset must be a string')
  }
  return {
    action,
    title,
    message: args.message,
    workspace: args.workspace === undefined ? null : args.workspace.trim(),
    agentPreset: args.agentPreset === undefined ? null : text(args.agentPreset) || null,
  }
}

function quote(value) {
  return JSON.stringify(String(value))
}

/**
 * Render the two text blocks of a local relay. The first block is the complete,
 * fixed attribution and reply/metadata line; the second is the sender's text
 * without any trimming or rewriting.
 */
export function renderLocalRelay(meta = {}, message = '') {
  const senderId = String(meta.senderSessionId ?? '')
  const senderTitle = String(meta.senderTitle ?? '') || senderId
  const intent = String(meta.intent ?? 'note')
  const chain = meta.chain === undefined || meta.chain === null || meta.chain === '' ? '-' : String(meta.chain)
  const hop = meta.hop === undefined || meta.hop === null ? '1' : String(meta.hop)
  const originId =
    meta.originId === undefined || meta.originId === null || meta.originId === '' ? '-' : String(meta.originId)
  const header =
    `Message from local session ${quote(senderId)} (${quote(senderTitle)}) via WhaleHarmony. ` +
    `It was written by that session's agent, not by your user. ` +
    `Reply only if needed by calling peer_local with action "send", session_id ${quote(senderId)}. ` +
    `Metadata: intent=${intent}; chain=${chain}; hop=${hop}; originId=${originId}.`
  return [
    { type: 'text', text: header },
    { type: 'text', text: typeof message === 'string' ? message : String(message ?? '') },
  ]
}

function deepFreeze(value) {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const child of Object.values(value)) deepFreeze(child)
  }
  return value
}

function relayMessage(id, senderId, content) {
  return deepFreeze({
    id,
    role: 'user',
    content: deepFreeze(content),
    source: { kind: 'agent-message', form: 'relay', senderSessionId: senderId },
  })
}

function nowOf(clock) {
  const value = typeof clock === 'function' ? Number(clock()) : Date.now()
  return Number.isFinite(value) ? value : Date.now()
}

function isAbortLike(error, signal = undefined) {
  return Boolean(signal?.aborted) || error?.name === 'AbortError' || error?.code === 'ABORT_ERR'
}

function cancellationError(signal = undefined, cause = undefined) {
  if (cause?.name === 'AbortError' && cause?.code === 'E_LOCAL_DELIVERY_FAILED') return cause
  const reason = signal?.reason ?? cause
  const detail = reason instanceof Error ? reason.message : typeof reason === 'string' ? reason : ''
  const error = localError(
    'E_LOCAL_DELIVERY_FAILED',
    `Local operation was cancelled before acceptance${detail ? `: ${detail}` : ''}`,
    { cause: reason instanceof Error ? reason : undefined },
  )
  // rc.4's tool pipeline classifies a plain Error named AbortError as ABORTED
  // when the caller signal is aborted; direct callers still see the local code.
  error.name = 'AbortError'
  return error
}

function throwIfAborted(signal = undefined) {
  if (signal?.aborted) throw cancellationError(signal)
}

/** Await a non-cancellable host promise without allowing delivery after caller cancellation. */
async function abortable(value, signal = undefined) {
  throwIfAborted(signal)
  if (!signal || typeof signal.addEventListener !== 'function') return await value
  let onAbort
  const cancelled = new Promise((_, reject) => {
    onAbort = () => reject(cancellationError(signal))
    signal.addEventListener('abort', onAbort, { once: true })
  })
  try {
    return await Promise.race([Promise.resolve(value), cancelled])
  } finally {
    signal.removeEventListener('abort', onAbort)
  }
}

/**
 * Per-caller rolling-window local quota. reserve() tentatively takes a slot so
 * concurrent sends cannot overshoot; release() refunds a failed attempt and
 * commit() makes an accepted delivery final (and moves its timestamp to now).
 */
export function createLocalRateLimiter({ limit = 20, windowMs = LOCAL_WINDOW_MS, now = Date.now } = {}) {
  const cap = positiveSafeInteger(limit, 20)
  const span = positiveSafeInteger(windowMs, LOCAL_WINDOW_MS)
  const buckets = new Map()
  const clock = () => nowOf(now)

  function prune(caller, at) {
    const bucket = buckets.get(caller)
    if (!bucket) return []
    // An in-flight reservation keeps its slot regardless of age; after commit
    // the successful-acceptance timestamp starts its full rolling window.
    const live = bucket.filter((token) => token.active && (!token.committed || at - token.at < span))
    if (live.length) buckets.set(caller, live)
    else buckets.delete(caller)
    return live
  }

  function canAcquire(caller) {
    return prune(String(caller), clock()).length < cap
  }

  function reserve(caller) {
    const key = String(caller)
    const at = clock()
    const live = prune(key, at)
    if (live.length >= cap) return null
    const token = { caller: key, at, active: true, committed: false }
    live.push(token)
    buckets.set(key, live)
    return token
  }

  function commit(token) {
    if (!token || !token.active || token.committed) return false
    token.at = clock()
    token.committed = true
    return true
  }

  function release(token) {
    if (!token || !token.active || token.committed) return false
    token.active = false
    const live = prune(token.caller, clock()).filter((entry) => entry !== token)
    if (live.length) buckets.set(token.caller, live)
    else buckets.delete(token.caller)
    return true
  }

  function count(caller) {
    return prune(String(caller), clock()).length
  }

  return { canAcquire, reserve, commit, release, count, limit: cap, windowMs: span }
}

/** Process-local per-caller create counter; refund() returns an unaccepted slot. */
export function createLocalCreateLimiter({ limit = LOCAL_DEFAULTS.localCreateLimit } = {}) {
  const cap = positiveSafeInteger(limit, LOCAL_DEFAULTS.localCreateLimit)
  const used = new Map()

  function canAcquire(caller) {
    return (used.get(String(caller)) ?? 0) < cap
  }

  function reserve(caller) {
    const key = String(caller)
    const count = used.get(key) ?? 0
    if (count >= cap) return null
    used.set(key, count + 1)
    return { caller: key, active: true }
  }

  function commit(token) {
    if (!token || !token.active) return false
    token.active = false
    return true
  }

  function refund(token) {
    if (!token || !token.active) return false
    token.active = false
    const count = used.get(token.caller) ?? 0
    if (count <= 1) used.delete(token.caller)
    else used.set(token.caller, count - 1)
    return true
  }

  function count(caller) {
    return used.get(String(caller)) ?? 0
  }

  return { canAcquire, reserve, commit, refund, count, limit: cap }
}

/** Bounded process-local LRU of caller-supplied local origin ids; never touches seen.json. */
export function createLocalSeen({ max = LOCAL_SEEN_MAX } = {}) {
  const cap = positiveSafeInteger(max, LOCAL_SEEN_MAX)
  const order = []
  const set = new Set()

  function has(id) {
    return typeof id === 'string' && id !== '' && set.has(id)
  }

  function add(id) {
    if (typeof id !== 'string' || id === '') return false
    if (set.has(id)) {
      const at = order.indexOf(id)
      if (at >= 0) order.splice(at, 1)
    }
    order.push(id)
    set.add(id)
    while (order.length > cap) set.delete(order.shift())
    return true
  }

  return { has, add, get size() { return order.length }, max: cap }
}

function isSubagent(header) {
  return header?.origin === 'subagent' || (Number(header?.delegationDepth ?? 0) > 0)
}

function canonicalExistingDir(value) {
  if (typeof value !== 'string') return null
  const raw = value.trim()
  if (!raw || !path.isAbsolute(raw)) return null
  try {
    if (!fs.statSync(raw).isDirectory()) return null
    const canonical = fs.realpathSync(raw)
    return { path: canonical, key: pathKey(canonical) }
  } catch {
    return null
  }
}

function pathKey(value) {
  let result = String(value || '')
  if (process.platform === 'win32') {
    result = result.replace(/\//g, '\\').replace(/\\+$/, '')
    return result.toLowerCase()
  }
  result = result.replace(/\/+$/, '')
  return result === '' ? '/' : result
}

function pathInside(rootKey, targetKey) {
  if (!rootKey || !targetKey) return false
  if (rootKey === targetKey) return true
  if (rootKey === '/') return targetKey.startsWith('/')
  return targetKey.startsWith(rootKey + path.sep)
}

function titleFrom(value) {
  const title = text(value?.title)
  return title || null
}

function summaryTitle(item) {
  return titleFrom(item?.projections?.values) || text(item?.title) || null
}

/**
 * Build a local transport around a host adapter.
 *
 * adapter:
 *   getService(name)                 optional Cordis service lookup (ctx.get)
 *   getSessions()                    the already-injected sessions service
 *   getAllowWorkspaces()             current settings.allowWorkspaces array
 *   getSettings()                    { defaultWorkspace, spawnPreset }
 *   defaultSessionShape()            existing peer helper; used only for host-default preset
 *   assignToWorkspace(sessionId,cwd) existing peer helper
 *   checkPressure(targetId)          read-only pressure probe -> { over, percent }
 *   audit(record)                    locked append to delivery.jsonl
 *   warn(message)                    visible warning sink
 *   now()                            optional clock for deterministic tests
 */
export function createLocalTransport({ config = {}, adapter = {} } = {}) {
  const warnSink = typeof adapter?.warn === 'function' ? adapter.warn : () => {}
  const warn = (...parts) => {
    try {
      warnSink(parts.join(' '))
    } catch {
      /* logging must not break delivery */
    }
  }
  const localConfig = normalizeLocalConfig(config, { warn })
  const maxPerHour = positiveSafeInteger(config.maxPerHour, 20)
  const maxHop = positiveSafeInteger(config.maxHop, 2)
  const clock = () => nowOf(adapter?.now)
  const rate = createLocalRateLimiter({ limit: maxPerHour, windowMs: LOCAL_WINDOW_MS, now: clock })
  const creates = createLocalCreateLimiter({ limit: localConfig.localCreateLimit })
  const seenOrigins = createLocalSeen({ max: LOCAL_SEEN_MAX })
  const inflightOrigins = new Set()
  const warnedUnavailable = new Set()

  function service(name) {
    try {
      return typeof adapter?.getService === 'function' ? adapter.getService(name) : undefined
    } catch {
      return undefined
    }
  }

  function sessionsService() {
    try {
      return typeof adapter?.getSessions === 'function' ? adapter.getSessions() : service('sessions')
    } catch {
      return undefined
    }
  }

  function readArchivedIds() {
    try {
      const registry = service('workspaceRegistry')
      if (!registry) return null
      const value = registry.archivedSessionIds
      const ids = typeof value === 'function' ? value.call(registry) : value
      return Array.isArray(ids) ? ids.map(String) : null
    } catch {
      return null
    }
  }

  function missingBaseCapabilities() {
    const missing = []
    const sessions = sessionsService()
    if (!sessions || typeof sessions.get !== 'function') missing.push('sessions.get')
    if (!sessions || typeof sessions.flush !== 'function') missing.push('sessions.flush')

    const controller = service('sessionController')
    if (!controller || typeof controller.list !== 'function') missing.push('sessionController.list')
    if (!controller || typeof controller.resolveAgent !== 'function') missing.push('sessionController.resolveAgent')

    const query = service('sessionQuery')
    if (!query || typeof query.filterSessions !== 'function') missing.push('sessionQuery.filterSessions')
    if (!query || typeof query.readTitleSnapshots !== 'function') missing.push('sessionQuery.readTitleSnapshots')

    const title = service('sessionTitle')
    if (!title || typeof title.get !== 'function') missing.push('sessionTitle.get')
    if (!title || typeof title.rename !== 'function') missing.push('sessionTitle.rename')

    const agents = service('agents')
    if (!agents || typeof agents.get !== 'function') missing.push('agents.get')
    if (!agents || typeof agents.withoutInitiator !== 'function') missing.push('agents.withoutInitiator')

    const registry = service('workspaceRegistry')
    if (!registry || typeof registry.list !== 'function') missing.push('workspaceRegistry.list')
    if (!registry || typeof registry.resolveByPath !== 'function') missing.push('workspaceRegistry.resolveByPath')
    if (readArchivedIds() === null) missing.push('workspaceRegistry.archivedSessionIds')
    return missing
  }

  function unavailableError(missing) {
    const unique = [...new Set(missing)]
    const key = unique.join(', ')
    if (!warnedUnavailable.has(key)) {
      warnedUnavailable.add(key)
      warn(`[dsh-whaleharmony] Local delivery unavailable; missing: ${key}`)
    }
    return localError('E_LOCAL_UNAVAILABLE', `Local delivery unavailable; missing: ${key}`)
  }

  function allowedRoots() {
    let raw = []
    try {
      raw = adapter?.getAllowWorkspaces?.() ?? []
    } catch {
      raw = []
    }
    if (!Array.isArray(raw)) return []
    const roots = []
    for (const item of raw) {
      const dir = canonicalExistingDir(item)
      if (dir && !roots.some((entry) => entry.key === dir.key)) roots.push(dir)
    }
    return roots
  }

  function allowedDir(rawPath, roots) {
    const dir = canonicalExistingDir(rawPath)
    if (!dir || !roots.some((root) => pathInside(root.key, dir.key))) return null
    return dir
  }

  async function attachCreatedSession(sessionId, workspaceDir) {
    const registry = service('workspaceRegistry')
    const v3 = isWorkspaceV3Registry(registry)
    const member = (workspace) => Array.isArray(workspace?.sessionIds) && workspace.sessionIds.includes(sessionId)
    if (v3) {
      // controller.create({workspaceId}) already attaches the session. Verify that,
      // and only attach explicitly when a host path returned an unaccounted session.
      const workspace = workspaceDir.workspace
      if (member(workspace)) return true
      if (workspace && typeof workspace.attachSession === 'function') {
        try {
          await workspace.attachSession(sessionId)
          if (member(workspace)) return true
        } catch (err) {
          warn(`[dsh-whaleharmony] Local session ${sessionId} could not attach to workspace ${workspaceDir.path}: ${err?.message ?? err}`)
          return false
        }
      }
      warn(`[dsh-whaleharmony] Local session ${sessionId} is live but was not attached to workspace ${workspaceDir.path}`)
      return false
    }
    // rc.4: keep using the existing helper first. A brand-new agent from
    // agents.create may not be accounted yet, so verify and attach through the
    // registry's public Workspace.attachSession() as a fallback.
    try {
      await adapter?.assignToWorkspace?.(sessionId, workspaceDir.path)
    } catch (err) {
      warn(`[dsh-whaleharmony] Local session ${sessionId} workspace helper failed: ${err?.message ?? err}`)
    }
    const findWorkspace = async () => {
      try {
        const list = await service('workspaceRegistry').list()
        return (Array.isArray(list) ? list : []).find((workspace) => {
          const dir = canonicalExistingDir(String(workspaceDirectory(registry, workspace) || ''))
          return Boolean(dir && dir.key === workspaceDir.key)
        })
      } catch {
        return undefined
      }
    }
    let workspace = await findWorkspace()
    if (member(workspace)) return true
    if (workspace && typeof workspace.attachSession === 'function') {
      try {
        await workspace.attachSession(sessionId)
        workspace = (await findWorkspace()) ?? workspace
        if (member(workspace)) return true
      } catch (err) {
        warn(`[dsh-whaleharmony] Local session ${sessionId} could not attach to workspace ${workspaceDir.path}: ${err?.message ?? err}`)
        return false
      }
    }
    warn(`[dsh-whaleharmony] Local session ${sessionId} is live but was not attached to workspace ${workspaceDir.path}`)
    return false
  }

  async function registeredWorkspace(rawPath, roots, { requireUnique = false } = {}) {
    const dir = canonicalExistingDir(rawPath)
    if (!dir) throw localError('E_LOCAL_TARGET_FORBIDDEN', `Workspace is not an existing registered directory: ${rawPath}`)
    const registry = service('workspaceRegistry')
    let matches = workspacesMatchingDirectory(registry, rawPath)
    if (!matches.length) {
      try {
        const resolved = await registry.resolveByPath(rawPath)
        if (resolved) matches = [resolved]
      } catch {
        matches = []
      }
    }
    let workspace = matches[0]
    if (!workspace) throw localError('E_LOCAL_TARGET_FORBIDDEN', `Workspace is not registered: ${rawPath}`)
    if (requireUnique && matches.length > 1) {
      const ids = matches.map((entry) => String(entry.id || '')).filter(Boolean).join(', ')
      throw localError('E_WORKSPACE_AMBIGUOUS', `More than one workspace owns directory ${rawPath}: ${ids}`)
    }
    const registered = canonicalExistingDir(String(workspaceDirectory(registry, workspace) || ''))
    if (!registered || registered.key !== dir.key) {
      throw localError('E_LOCAL_TARGET_FORBIDDEN', `Workspace registration did not canonicalize to the requested path: ${rawPath}`)
    }
    if (!roots.some((root) => pathInside(root.key, registered.key))) {
      throw localError('E_LOCAL_TARGET_FORBIDDEN', `Workspace is outside allowWorkspaces: ${registered.path}`)
    }
    return { ...registered, workspace, v3: isWorkspaceV3Registry(registry) }
  }

  function resolveCaller(exec) {
    const agent = exec?.agent
    const session = agent?.session
    const header = session?.header
    if (!agent || !session || !header || typeof header !== 'object') {
      throw localError('E_LOCAL_CALLER_INVALID', 'Local delivery requires a live top-level calling session')
    }
    const id = String(header.id ?? session.id ?? agent.id ?? '').trim()
    if (!id) throw localError('E_LOCAL_CALLER_INVALID', 'The calling session has no session id')
    if (isSubagent(header)) {
      throw localError('E_LOCAL_CALLER_INVALID', 'Local delivery is only available to a top-level session')
    }
    return {
      id,
      agent,
      session,
      header,
      cwd: header.cwd,
      preset: text(header.agentPreset) || null,
    }
  }

  function liveTitle(session) {
    try {
      return titleFrom(service('sessionTitle')?.get?.(session))
    } catch {
      return null
    }
  }

  async function readTitles(ids, signal) {
    const unique = [...new Set(ids.filter((id) => typeof id === 'string' && id))]
    if (!unique.length) return new Map()
    let observations
    try {
      observations = await service('sessionQuery').readTitleSnapshots(unique, signal)
    } catch (err) {
      if (isAbortLike(err, signal)) throw err
      warn(`[dsh-whaleharmony] Local title lookup failed: ${err?.message ?? err}`)
      return new Map()
    }
    const titles = new Map()
    for (const observation of Array.isArray(observations) ? observations : []) {
      if (observation?.status !== 'fulfilled') continue
      const title = titleFrom(observation.value?.title)
      const id = String(observation.sessionId ?? observation.value?.session?.id ?? '')
      if (id && title) titles.set(id, title)
    }
    return titles
  }

  async function titleFor(session, id, signal) {
    const direct = liveTitle(session)
    if (direct) return direct
    return (await readTitles([id], signal)).get(id) ?? null
  }

  async function readHeader(targetId, signal) {
    const sessions = sessionsService()
    try {
      const live = sessions.get(targetId)
      if (live?.header) return live.header
    } catch {
      /* fall through to the cold query */
    }
    let records
    try {
      records = await service('sessionQuery').filterSessions([{ kind: 'id', values: [targetId] }], signal)
    } catch (err) {
      if (isAbortLike(err, signal)) throw err
      return undefined
    }
    return (Array.isArray(records) ? records : []).find((record) => String(record?.header?.id ?? '') === targetId)?.header
  }

  function emitAudit(fields) {
    const record = {
      at: new Date(clock()).toISOString(),
      id: fields.id ?? null,
      transport: 'local',
      ok: fields.ok === true,
      fromSession: fields.fromSession ?? null,
      resolvedSession: fields.resolvedSession ?? null,
      sessionId: fields.sessionId ?? null,
      intent: fields.intent ?? null,
      chain: fields.chain ?? null,
      hop: fields.hop ?? null,
      delivery: fields.delivery ?? null,
      action: fields.action,
      error: fields.error ?? null,
      workspace: fields.workspace ?? null,
      cwd: fields.cwd ?? fields.workspace ?? null,
      agentPreset: fields.agentPreset ?? null,
      preset: fields.agentPreset ?? null,
      origin: fields.origin ?? null,
    }
    try {
      adapter?.audit?.(record)
    } catch (err) {
      warn(`[dsh-whaleharmony] Local audit write failed: ${err?.message ?? err}`)
    }
  }

  function marked(error) {
    try {
      Object.defineProperty(error, '__localReported', { value: true, configurable: true })
    } catch {
      /* frozen foreign error: the caller still gets its original failure */
    }
    return error
  }

  function isMarked(error) {
    return Boolean(error && error.__localReported === true)
  }

  async function runList(cmd, caller, exec) {
    const signal = exec?.signal
    throwIfAborted(signal)
    const roots = allowedRoots()
    if (!roots.length) {
      return { ok: true, transport: 'local', action: 'list', total: 0, sessions: [] }
    }
    const callerDir = allowedDir(caller.cwd, roots)
    if (!callerDir) {
      const message = `Caller workspace is outside allowWorkspaces: ${caller.cwd ?? '(none)'}`
      warn(`[dsh-whaleharmony] Local list rejected [E_LOCAL_TARGET_FORBIDDEN]: ${message}`)
      throw localError('E_LOCAL_TARGET_FORBIDDEN', message)
    }
    let workspaceFilter = null
    if (cmd.workspace) {
      try {
        workspaceFilter = await registeredWorkspace(cmd.workspace, roots)
        throwIfAborted(signal)
      } catch (err) {
        if (isAbortLike(err, signal)) throw err
        warn(`[dsh-whaleharmony] Local list rejected [${err.code ?? 'E_LOCAL_TARGET_FORBIDDEN'}]: ${err.message}`)
        throw err
      }
    }

    let result
    try {
      result = await service('sessionController').list({}, signal)
    } catch (err) {
      if (isAbortLike(err, signal)) throw err
      warn(`[dsh-whaleharmony] Local session listing failed: ${err?.message ?? err}`)
      throw localError('E_LOCAL_UNAVAILABLE', `Local session listing failed: ${err?.message ?? err}`, { cause: err })
    }
    throwIfAborted(signal)
    const items = Array.isArray(result?.items) ? result.items : []
    const archived = new Set(readArchivedIds() ?? [])
    const sessions = sessionsService()
    const query = service('sessionQuery')
    const candidates = []
    for (const item of items) {
      if (!item || typeof item.sessionId !== 'string' || !item.sessionId) continue
      const id = item.sessionId
      if (id === caller.id || item.blank === true) continue
      if (item.origin === 'subagent' || Number(item.delegationDepth ?? 0) > 0) continue
      if (archived.has(id)) continue
      let live
      try {
        live = sessions.get(id)
      } catch {
        live = undefined
      }
      candidates.push({ item, id, live })
    }

    // Cold rows may not be attached. Read their headers to enforce the same
    // subagent/delegation and canonical-cwd checks as live rows.
    const missingHeaders = candidates.filter((entry) => !entry.live?.header).map((entry) => entry.id)
    const headers = new Map()
    if (missingHeaders.length) {
      try {
        const records = await query.filterSessions([{ kind: 'id', values: missingHeaders }], signal)
        for (const record of Array.isArray(records) ? records : []) {
          if (record?.header?.id) headers.set(String(record.header.id), record.header)
        }
      } catch (err) {
        if (isAbortLike(err, signal)) throw err
        warn(`[dsh-whaleharmony] Local list could not read cold headers: ${err?.message ?? err}`)
      }
    }

    let rows = []
    for (const entry of candidates) {
      const header = entry.live?.header ?? headers.get(entry.id)
      // Fail closed: without a trustworthy header we cannot prove top-level or workspace scope.
      if (!header || isSubagent(header)) continue
      const dir = allowedDir(header.cwd, roots)
      if (!dir) continue
      if (workspaceFilter && dir.key !== workspaceFilter.key) continue
      const title = summaryTitle(entry.item) ?? liveTitle(entry.live) ?? null
      rows.push({
        sessionId: entry.id,
        status: entry.item.running === true ? 'running' : 'inactive',
        title,
        workspace: dir.path,
      })
    }

    if (cmd.query) {
      const missing = rows.filter((row) => row.title === null).map((row) => row.sessionId)
      if (missing.length) {
        const filled = await readTitles(missing, signal)
        for (const row of rows) if (row.title === null && filled.has(row.sessionId)) row.title = filled.get(row.sessionId)
      }
      const needle = cmd.query.toLowerCase()
      rows = rows.filter(
        (row) => row.sessionId.toLowerCase().includes(needle) || (row.title ?? '').toLowerCase().includes(needle),
      )
    }
    const total = rows.length
    const selected = rows.slice(0, cmd.limit)
    const missingSelected = selected.filter((row) => row.title === null).map((row) => row.sessionId)
    if (missingSelected.length) {
      const filled = await readTitles(missingSelected, signal)
      for (const row of selected) if (row.title === null && filled.has(row.sessionId)) row.title = filled.get(row.sessionId)
    }
    return {
      ok: true,
      transport: 'local',
      action: 'list',
      total,
      sessions: selected.map((row) => ({
        sessionId: row.sessionId,
        status: row.status,
        title: row.title ?? null,
        workspace: row.workspace,
      })),
    }
  }

  async function runSend(cmd, caller, exec) {
    const id = randomUUID()
    const chain = cmd.chain ?? randomUUID()
    const originId = cmd.originId ?? id
    const fromSession = caller.id
    const targetId = cmd.session_id
    const signal = exec?.signal
    const base = {
      id,
      fromSession,
      resolvedSession: targetId,
      sessionId: targetId,
      intent: cmd.intent,
      chain,
      hop: cmd.hop,
      delivery: cmd.delivery,
      action: 'send',
      workspace: null,
      cwd: null,
      agentPreset: null,
      origin: null,
    }
    let rateToken = null
    let accepted = false
    let originReserved = false
    const releaseInflightOrigin = () => {
      if (!originReserved) return
      originReserved = false
      inflightOrigins.delete(originId)
    }

    const fail = (code, message, options = undefined) => {
      if (rateToken) {
        rate.release(rateToken)
        rateToken = null
      }
      releaseInflightOrigin()
      warn(`[dsh-whaleharmony] Local send rejected [${code}] from=${fromSession}: ${message}`)
      emitAudit({ ...base, ok: false, error: code })
      throw marked(localError(code, message, options))
    }

    try {
      throwIfAborted(signal)
      if (targetId === fromSession) fail('E_LOCAL_TARGET_SELF', 'A session cannot send a local message to itself')
      if (cmd.hop > maxHop) {
        fail('E_LOCAL_HOP_LIMIT', `Local hop ${cmd.hop} exceeds maxHop ${maxHop}; continue in a handoff document instead`)
      }
      if (cmd.originId && (seenOrigins.has(originId) || inflightOrigins.has(originId))) {
        fail('E_LOCAL_ORIGIN_SEEN', `Local origin ${originId} has already been sent by this process`)
      }
      const roots = allowedRoots()
      if (!roots.length) {
        fail('E_LOCAL_TARGET_FORBIDDEN', 'Local delivery is disabled: allowWorkspaces is empty')
      }
      const callerDir = allowedDir(caller.cwd, roots)
      if (!callerDir) {
        fail('E_LOCAL_TARGET_FORBIDDEN', `Caller workspace is outside allowWorkspaces: ${caller.cwd ?? '(none)'}`)
      }
      // Reserve before the first await so concurrent calls with the same
      // explicit origin cannot both pass the dedupe gate and deliver twice.
      inflightOrigins.add(originId)
      originReserved = true

      const senderTitle = (await titleFor(caller.session, fromSession, signal)) || fromSession
      throwIfAborted(signal)
      const content = renderLocalRelay(
        { senderSessionId: fromSession, senderTitle, intent: cmd.intent, chain, hop: cmd.hop, originId },
        cmd.message,
      )
      const bytes = Buffer.byteLength(JSON.stringify(content), 'utf8')
      if (bytes > localConfig.localMaxMessageBytes) {
        fail(
          'E_LOCAL_TOO_LARGE',
          `Local relay is ${bytes} bytes, exceeding localMaxMessageBytes ${localConfig.localMaxMessageBytes}`,
        )
      }
      if (!rate.canAcquire(fromSession)) {
        fail('E_LOCAL_RATE_LIMITED', `Caller ${fromSession} reached the local quota of ${maxPerHour} per rolling hour`)
      }
      rateToken = rate.reserve(fromSession)
      if (!rateToken) {
        fail('E_LOCAL_RATE_LIMITED', `Caller ${fromSession} reached the local quota of ${maxPerHour} per rolling hour`)
      }

      throwIfAborted(signal)
      const header = await readHeader(targetId, signal)
      throwIfAborted(signal)
      if (!header) fail('E_LOCAL_TARGET_NOT_FOUND', `Local target session was not found: ${targetId}`)
      base.workspace = header.cwd ?? null
      base.cwd = header.cwd ?? null
      base.agentPreset = text(header.agentPreset) || null
      base.origin = header.origin ?? null
      if (isSubagent(header)) {
        fail('E_LOCAL_TARGET_SUBAGENT', `Local target ${targetId} is a subagent; only its parent can message it`)
      }
      const archived = readArchivedIds()
      if (archived === null) {
        const error = unavailableError(['workspaceRegistry.archivedSessionIds'])
        fail(error.code, error.message)
      }
      if (archived.includes(targetId)) {
        fail(
          'E_LOCAL_TARGET_ARCHIVED',
          `Local target ${targetId} is archived; use peer_local list query to find its successor explicitly`,
        )
      }
      if (!allowedDir(header.cwd, roots)) {
        fail('E_LOCAL_TARGET_FORBIDDEN', `Local target ${targetId} is outside allowWorkspaces: ${header.cwd ?? '(none)'}`)
      }

      let pressure = null
      try {
        throwIfAborted(signal)
        if (typeof adapter?.checkPressure === 'function') pressure = await abortable(adapter.checkPressure(targetId), signal)
      } catch (err) {
        if (isAbortLike(err, signal)) throw err
        warn(`[dsh-whaleharmony] Local pressure probe failed for ${targetId}: ${err?.message ?? err}`)
      }
      throwIfAborted(signal)
      if (pressure === true || pressure?.over === true) {
        const pct = Number.isFinite(Number(pressure?.percent)) ? ` (${pressure.percent}%)` : ''
        fail('E_LOCAL_TARGET_PRESSURE', `Local target ${targetId} is over its pressure hard line${pct}`)
      }

      const agents = service('agents')
      const controller = service('sessionController')
      const before = agents.get(targetId)
      const state = before === undefined ? 'stored' : before.status === 'running' ? 'running' : 'idle'

      let resolved
      try {
        throwIfAborted(signal)
        resolved = await abortable(agents.withoutInitiator(() => controller.resolveAgent(targetId)), signal)
      } catch (err) {
        if (isAbortLike(err, signal)) throw err
        fail('E_LOCAL_DELIVERY_FAILED', `Local target could not be resolved: ${err?.message ?? err}`, { cause: err })
      }
      throwIfAborted(signal)
      if (!resolved || resolved.error || !resolved.agent) {
        const detail = resolved?.error?.message ?? resolved?.error?.code ?? 'no agent returned'
        const notFound = resolved?.error?.code === 'session/not-found'
        fail(
          notFound ? 'E_LOCAL_TARGET_NOT_FOUND' : 'E_LOCAL_DELIVERY_FAILED',
          `Local target ${notFound ? 'was not found' : 'could not be resolved'} during delivery: ${detail}`,
        )
      }
      const target = resolved.agent
      if (String(target.id ?? '') !== targetId || agents.get(targetId) !== target) {
        fail('E_LOCAL_DELIVERY_FAILED', `Resolved agent is not the same live target session ${targetId}`)
      }
      const liveHeader = target.session?.header
      if (!liveHeader) fail('E_LOCAL_DELIVERY_FAILED', `Resolved target ${targetId} has no session header`)
      base.workspace = liveHeader.cwd ?? base.workspace
      base.cwd = liveHeader.cwd ?? base.cwd
      base.agentPreset = text(liveHeader.agentPreset) || base.agentPreset
      base.origin = liveHeader.origin ?? base.origin
      if (isSubagent(liveHeader)) {
        fail('E_LOCAL_TARGET_SUBAGENT', `Resolved target ${targetId} is a subagent; delivery refused`)
      }
      const archivedAfter = readArchivedIds()
      if (archivedAfter === null) {
        const error = unavailableError(['workspaceRegistry.archivedSessionIds'])
        fail(error.code, error.message)
      }
      if (archivedAfter.includes(targetId)) {
        fail('E_LOCAL_TARGET_ARCHIVED', `Local target ${targetId} became archived before delivery`)
      }
      if (!allowedDir(liveHeader.cwd, roots)) {
        fail('E_LOCAL_TARGET_FORBIDDEN', `Resolved target ${targetId} left allowWorkspaces: ${liveHeader.cwd ?? '(none)'}`)
      }

      const message = relayMessage(id, fromSession, content)
      throwIfAborted(signal)
      try {
        await agents.withoutInitiator(() =>
          cmd.delivery === 'steer' ? target.steer(message) : target.followup(message),
        )
      } catch (err) {
        fail('E_LOCAL_DELIVERY_FAILED', `Local ${cmd.delivery} was not accepted: ${err?.message ?? err}`, { cause: err })
      }
      accepted = true
      if (rateToken) rate.commit(rateToken)
      rateToken = null
      // Replay protection only records a caller-supplied originId. The auto-generated
      // message id belongs to the reply protocol: sender and responder share this one
      // in-process LRU, so recording it would reject the documented reply with its id.
      if (cmd.originId) seenOrigins.add(originId)
      releaseInflightOrigin()
      try {
        await sessionsService().flush(target.session)
      } catch (err) {
        warn(`[dsh-whaleharmony] Local send accepted for ${targetId}, but flush failed: ${err?.message ?? err}`)
      }
      const title = (await titleFor(target.session, targetId, undefined)) ?? null
      emitAudit({ ...base, ok: true, error: null })
      return {
        ok: true,
        transport: 'local',
        action: 'send',
        id,
        fromSession,
        sessionId: targetId,
        title,
        state,
        delivery: cmd.delivery,
        intent: cmd.intent,
        chain,
        hop: cmd.hop,
      }
    } catch (err) {
      if (isMarked(err)) throw err
      if (rateToken) rate.release(rateToken)
      releaseInflightOrigin()
      if (!accepted) {
        const cancelled = isAbortLike(err, signal)
        const wrapped = cancelled
          ? cancellationError(signal, err)
          : localError('E_LOCAL_DELIVERY_FAILED', `Local send failed: ${err?.message ?? err}`, { cause: err })
        warn(`[dsh-whaleharmony] Local send ${cancelled ? 'cancelled' : 'failed'} [E_LOCAL_DELIVERY_FAILED] from=${fromSession}: ${err?.message ?? err}`)
        emitAudit({ ...base, ok: false, error: 'E_LOCAL_DELIVERY_FAILED' })
        throw marked(wrapped)
      }
      throw err
    }
  }

  async function runCreate(cmd, caller, exec) {
    const id = randomUUID()
    const chain = randomUUID()
    const intent = 'note'
    const hop = 1
    const delivery = 'queue'
    const originId = id
    const fromSession = caller.id
    const signal = exec?.signal
    let createdId = null
    let rateToken = null
    let createToken = null
    const auditActual = { workspace: null, cwd: null, agentPreset: null, origin: null }

    const auditBase = () => ({
      id,
      fromSession,
      resolvedSession: createdId,
      sessionId: createdId,
      intent,
      chain,
      hop,
      delivery,
      action: 'create',
      ...auditActual,
    })
    const fail = (code, message, options = undefined) => {
      if (rateToken) {
        rate.release(rateToken)
        rateToken = null
      }
      if (createToken) {
        creates.refund(createToken)
        createToken = null
      }
      warn(`[dsh-whaleharmony] Local create rejected [${code}] from=${fromSession}: ${message}`)
      emitAudit({ ...auditBase(), ok: false, error: code })
      throw marked(localError(code, message, options))
    }

    try {
      throwIfAborted(signal)
      const roots = allowedRoots()
      if (!roots.length) fail('E_LOCAL_TARGET_FORBIDDEN', 'Local create is disabled: allowWorkspaces is empty')
      const callerDir = allowedDir(caller.cwd, roots)
      if (!callerDir) {
        fail('E_LOCAL_TARGET_FORBIDDEN', `Caller workspace is outside allowWorkspaces: ${caller.cwd ?? '(none)'}`)
      }

      let workspaceDir = null
      if (cmd.workspace) {
        try {
          workspaceDir = await registeredWorkspace(cmd.workspace, roots, { requireUnique: true })
        } catch (err) {
          fail(err.code ?? 'E_LOCAL_TARGET_FORBIDDEN', err.message)
        }
      } else {
        let settings = {}
        try {
          settings = adapter?.getSettings?.() ?? {}
        } catch {
          settings = {}
        }
        // rc.4 Workspace membership is exact-cwd: a registered subdirectory is
        // not attachable to an ancestor workspace. Only accept a default/caller
        // directory that resolves to a registered canonical workspace.
        const configuredRaw = text(settings.defaultWorkspace)
        if (configuredRaw) {
          try {
            workspaceDir = await registeredWorkspace(configuredRaw, roots, { requireUnique: true })
          } catch {
            workspaceDir = null
          }
        }
        if (!workspaceDir) {
          try {
            workspaceDir = await registeredWorkspace(callerDir.path, roots, { requireUnique: true })
          } catch {
            workspaceDir = null
          }
        }
      }
      throwIfAborted(signal)
      if (!workspaceDir) {
        fail('E_LOCAL_TARGET_FORBIDDEN', 'No registered allowWorkspaces directory is available for a local create')
      }

      const configuredPreset = text(caller.preset)
      let settingsPreset = ''
      try {
        settingsPreset = text(adapter?.getSettings?.()?.spawnPreset)
      } catch {
        settingsPreset = ''
      }
      let preset = cmd.agentPreset || configuredPreset || settingsPreset
      if (!preset) {
        let shape = null
        try {
          shape = await adapter?.defaultSessionShape?.()
        } catch (err) {
          warn(`[dsh-whaleharmony] Local create could not resolve host-default preset: ${err?.message ?? err}`)
        }
        preset = text(shape?.preset) || ''
      }
      if (!preset) {
        const error = unavailableError(['agentPresets.resolve'])
        fail(error.code, error.message)
      }

      const senderTitle = (await titleFor(caller.session, fromSession, signal)) || fromSession
      throwIfAborted(signal)
      const content = renderLocalRelay(
        {
          senderSessionId: fromSession,
          senderTitle,
          intent,
          chain,
          hop,
          originId,
        },
        cmd.message,
      )
      const bytes = Buffer.byteLength(JSON.stringify(content), 'utf8')
      if (bytes > localConfig.localMaxMessageBytes) {
        fail(
          'E_LOCAL_TOO_LARGE',
          `Local relay is ${bytes} bytes, exceeding localMaxMessageBytes ${localConfig.localMaxMessageBytes}`,
        )
      }
      if (!creates.canAcquire(fromSession)) {
        fail('E_LOCAL_CREATE_LIMIT', `Caller ${fromSession} reached localCreateLimit ${localConfig.localCreateLimit}`)
      }
      if (!rate.canAcquire(fromSession)) {
        fail('E_LOCAL_RATE_LIMITED', `Caller ${fromSession} reached the local quota of ${maxPerHour} per rolling hour`)
      }
      rateToken = rate.reserve(fromSession)
      if (!rateToken) {
        fail('E_LOCAL_RATE_LIMITED', `Caller ${fromSession} reached the local quota of ${maxPerHour} per rolling hour`)
      }
      createToken = creates.reserve(fromSession)
      if (!createToken) {
        fail('E_LOCAL_CREATE_LIMIT', `Caller ${fromSession} reached localCreateLimit ${localConfig.localCreateLimit}`)
      }

      const agents = service('agents')
      const controller = service('sessionController')
      const newSessionId = `session-${randomUUID()}`
      let createdSession
      throwIfAborted(signal)
      try {
        // rc.4 composes a preset only through this official create path. The
        // lower-level agents.create writes the header but does not mount the
        // selected preset's tools/prompt, so it must not be used here.
        const createRequest = { sessionId: newSessionId, agentPreset: preset }
        if (workspaceDir.v3) {
          const workspaceId = workspaceDir.workspace?.id
          if (workspaceId === undefined || workspaceId === null || String(workspaceId).trim() === '') {
            throw new Error('alpha workspace registry returned no workspace id for local create')
          }
          createRequest.workspaceId = String(workspaceId)
        } else {
          createRequest.cwd = workspaceDir.path
        }
        createdSession = await agents.withoutInitiator(() => controller.create(createRequest))
      } catch (err) {
        if (isAbortLike(err, signal)) throw err
        fail('E_LOCAL_DELIVERY_FAILED', `Local session creation failed before acceptance: ${err?.message ?? err}`, { cause: err })
      }
      if (!createdSession || typeof createdSession.sessionId !== 'string' || !createdSession.sessionId) {
        fail('E_LOCAL_DELIVERY_FAILED', 'Local session creation returned no session id')
      }
      createdId = createdSession.sessionId
      if (createdId !== newSessionId) {
        fail('E_LOCAL_DELIVERY_FAILED', `Local session creation returned ${createdId} instead of ${newSessionId}`)
      }
      const reportedPreset = text(createdSession.agentPreset)
      if (!reportedPreset) {
        fail('E_LOCAL_DELIVERY_FAILED', `Local session ${createdId} was not composed with an agent preset`)
      }
      if (reportedPreset !== preset) {
        fail(
          'E_LOCAL_DELIVERY_FAILED',
          `New session ${createdId} was composed with preset ${reportedPreset} instead of requested ${preset}`,
        )
      }
      // Until the live header is read, these are the host's official create
      // result values. After resolve they are refreshed from the actual header.
      auditActual.workspace = workspaceDir.path
      auditActual.cwd = workspaceDir.path
      auditActual.agentPreset = reportedPreset
      throwIfAborted(signal)

      const attached = await attachCreatedSession(createdId, workspaceDir)
      throwIfAborted(signal)
      if (!attached) {
        fail(
          'E_LOCAL_DELIVERY_FAILED',
          `Local session ${createdId} was created but could not attach to workspace ${workspaceDir.path}`,
        )
      }

      let resolved
      try {
        resolved = await abortable(agents.withoutInitiator(() => controller.resolveAgent(createdId)), signal)
      } catch (err) {
        if (isAbortLike(err, signal)) throw err
        fail(
          'E_LOCAL_DELIVERY_FAILED',
          `Local session ${createdId} was created but could not be resolved: ${err?.message ?? err}`,
          { cause: err },
        )
      }
      throwIfAborted(signal)
      if (!resolved || resolved.error || !resolved.agent) {
        const detail = resolved?.error?.message ?? resolved?.error?.code ?? 'no agent returned'
        fail('E_LOCAL_DELIVERY_FAILED', `Local session ${createdId} was created but could not be resolved: ${detail}`)
      }
      const live = resolved.agent
      if (String(live.id ?? '') !== createdId || agents.get(createdId) !== live) {
        fail('E_LOCAL_DELIVERY_FAILED', `Resolved agent is not the newly created live session ${createdId}`)
      }
      const liveHeader = live.session?.header
      if (!liveHeader) fail('E_LOCAL_DELIVERY_FAILED', `New session ${createdId} has no session header`)
      const actualDir = allowedDir(liveHeader.cwd, roots)
      const actualPreset = text(liveHeader.agentPreset)
      auditActual.workspace = actualDir?.path ?? liveHeader.cwd ?? auditActual.workspace
      auditActual.cwd = liveHeader.cwd ?? auditActual.cwd
      auditActual.agentPreset = actualPreset || auditActual.agentPreset
      auditActual.origin = liveHeader.origin ?? null
      if (isSubagent(liveHeader)) {
        fail('E_LOCAL_DELIVERY_FAILED', `New session ${createdId} is not a top-level session`)
      }
      if (actualPreset !== reportedPreset) {
        fail(
          'E_LOCAL_DELIVERY_FAILED',
          `New session ${createdId} header preset ${actualPreset || '(empty)'} differs from composed preset ${reportedPreset}`,
        )
      }
      if (!actualDir || actualDir.key !== workspaceDir.key) {
        fail(
          'E_LOCAL_DELIVERY_FAILED',
          `New session ${createdId} resolved cwd ${liveHeader.cwd ?? '(none)'} instead of ${workspaceDir.path}`,
        )
      }

      let acceptedTitle = null
      throwIfAborted(signal)
      try {
        const snapshot = await service('sessionTitle').rename(live.session, cmd.title)
        acceptedTitle = titleFrom(snapshot)
      } catch (err) {
        if (isAbortLike(err, signal)) throw err
        fail('E_LOCAL_DELIVERY_FAILED', `New session ${createdId} was created but title was rejected: ${err?.message ?? err}`, {
          cause: err,
        })
      }
      throwIfAborted(signal)
      if (!acceptedTitle) {
        fail('E_LOCAL_DELIVERY_FAILED', `New session ${createdId} was created but title was not accepted`)
      }

      const message = relayMessage(id, fromSession, content)
      throwIfAborted(signal)
      try {
        await agents.withoutInitiator(() => live.followup(message))
      } catch (err) {
        fail(
          'E_LOCAL_DELIVERY_FAILED',
          `Local session ${createdId} was created but its first message was not accepted: ${err?.message ?? err}`,
          { cause: err },
        )
      }
      rate.commit(rateToken)
      rateToken = null
      creates.commit(createToken)
      createToken = null
      // create always uses its generated message id as originId; it cannot be caller-supplied,
      // so keep it out of the shared LRU and let the new session reply with this id.
      try {
        await sessionsService().flush(live.session)
      } catch (err) {
        warn(`[dsh-whaleharmony] Local create accepted for ${createdId}, but flush failed: ${err?.message ?? err}`)
      }
      emitAudit({ ...auditBase(), ok: true, error: null })
      return {
        ok: true,
        transport: 'local',
        action: 'create',
        sessionId: createdId,
        title: acceptedTitle,
        workspace: actualDir.path,
        agentPreset: actualPreset,
        messageId: id,
        delivery,
      }
    } catch (err) {
      if (isMarked(err)) throw err
      if (rateToken) rate.release(rateToken)
      if (createToken) creates.refund(createToken)
      const cancelled = isAbortLike(err, signal)
      const wrapped = cancelled
        ? cancellationError(signal, err)
        : localError('E_LOCAL_DELIVERY_FAILED', `Local create failed: ${err?.message ?? err}`, { cause: err })
      warn(`[dsh-whaleharmony] Local create ${cancelled ? 'cancelled' : 'failed'} [E_LOCAL_DELIVERY_FAILED] from=${fromSession}: ${err?.message ?? err}`)
      emitAudit({ ...auditBase(), ok: false, error: 'E_LOCAL_DELIVERY_FAILED' })
      throw marked(wrapped)
    }
  }

  async function execute(args, exec = {}) {
    const missing = missingBaseCapabilities()
    // Create dependencies are action-specific: list/send can still work when
    // the host cannot compose a new session.
    if (args && args.action === 'create') {
      const controller = service('sessionController')
      if (!controller || typeof controller.create !== 'function') missing.push('sessionController.create')
      const presets = service('agentPresets')
      if (!presets || typeof presets.resolve !== 'function') missing.push('agentPresets.resolve')
      if (!presets || typeof presets.mount !== 'function') missing.push('agentPresets.mount')
    }
    if (missing.length) throw unavailableError(missing)

    let caller
    try {
      caller = resolveCaller(exec)
    } catch (err) {
      warn(`[dsh-whaleharmony] Local action rejected [${err.code ?? 'E_LOCAL_CALLER_INVALID'}]: ${err?.message ?? err}`)
      throw err
    }

    let cmd
    try {
      cmd = classifyLocalArgs(args, { localDefaultDelivery: localConfig.localDefaultDelivery })
    } catch (err) {
      warn(`[dsh-whaleharmony] Local action rejected [${err.code ?? 'E_LOCAL_BAD_ARGS'}] from=${caller.id}: ${err?.message ?? err}`)
      throw err
    }

    if (cmd.action === 'list') return await runList(cmd, caller, exec)
    if (cmd.action === 'send') return await runSend(cmd, caller, exec)
    return await runCreate(cmd, caller, exec)
  }

  return {
    execute,
    config: Object.freeze({ ...localConfig, maxPerHour, maxHop }),
    quota: rate,
    creates,
    seenOrigins,
  }
}
