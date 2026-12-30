// Chorus dashboard activity state store (1.1.0 phase 2).
// Pure, dependency-free, in-memory projection of harness events into a small per-session
// status record. The session log stays the source of truth; this cache is rebuilt on every
// host start (and unknown until events or an explicit initial status arrive).

export const CHORUS_STATE_TTL_MS = 15000
export const CHORUS_STATE_MAX_SESSIONS = 2000

export const CHORUS_STATES = Object.freeze({
  IDLE: 'idle',
  THINKING: 'thinking',
  STREAMING: 'streaming',
  TOOL: 'tool',
  WAITING: 'waiting',
  UNKNOWN: 'unknown',
})

const NO_DETAIL = Object.freeze({ toolName: null, waitKind: null, since: null })

function isoAt(ms) {
  return new Date(ms).toISOString()
}

function agentIdOf(payload) {
  const raw = payload && typeof payload === 'object' ? payload.agent : payload
  const id = raw && typeof raw === 'object' ? raw.id : raw
  return typeof id === 'string' ? id.trim() : ''
}

function finiteSeq(value) {
  const n = Number(value)
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : null
}

/**
 * @param {object} [options]
 * @param {number} [options.ttlMs] activity older than this becomes unknown
 * @param {number} [options.maxSessions] bounded LRU
 * @param {() => number} [options.now]
 */
export function createChorusStateStore(options = {}) {
  const ttlMs = Number.isFinite(Number(options.ttlMs)) && Number(options.ttlMs) > 0
    ? Number(options.ttlMs)
    : CHORUS_STATE_TTL_MS
  const maxSessions = Number.isFinite(Number(options.maxSessions)) && Number(options.maxSessions) > 0
    ? Math.floor(Number(options.maxSessions))
    : CHORUS_STATE_MAX_SESSIONS
  const now = typeof options.now === 'function' ? options.now : () => Date.now()
  const sessions = new Map()

  function ensure(id, at = now()) {
    let rec = sessions.get(id)
    if (!rec) {
      rec = {
        status: null,
        pauses: new Set(),
        tools: new Map(),
        streamKind: null,
        streamTool: null,
        pendingApproval: 0,
        pendingQuestion: 0,
        lastSeq: null,
        updatedAt: at,
        lastState: null,
        stateSince: at,
        lastToolName: null,
      }
      sessions.set(id, rec)
    } else {
      // refresh LRU position
      sessions.delete(id)
      sessions.set(id, rec)
    }
    // evict oldest (Map iteration is insertion order)
    while (sessions.size > maxSessions) {
      const first = sessions.keys().next().value
      sessions.delete(first)
    }
    return rec
  }

  function known(id) {
    const rec = sessions.get(id)
    if (!rec) return false
    // touch so active sessions stay
    sessions.delete(id)
    sessions.set(id, rec)
    return true
  }

  function touch(rec, at = now()) {
    rec.updatedAt = at
  }

  /** Initial status for a live agent when the host starts (nowhere to infer from). */
  function setInitial(id, status) {
    const sid = String(id || '').trim()
    if (!sid || sessions.has(sid)) return false
    const st = status === 'running' || status === 'idle' ? status : null
    const rec = ensure(sid)
    rec.status = st
    touch(rec)
    return true
  }

  function recordAgentStatus(payload) {
    const id = agentIdOf(payload)
    if (!id) return false
    const status = payload && typeof payload === 'object' ? String(payload.status || '') : ''
    if (status !== 'running' && status !== 'idle') return false
    const rec = ensure(id)
    rec.status = status
    touch(rec)
    return true
  }

  function recordAgentPaused(payload) {
    const id = agentIdOf(payload)
    if (!id) return false
    const pauseId = payload && typeof payload === 'object' && payload.id != null ? String(payload.id) : ''
    const rec = ensure(id)
    rec.pauses.add(pauseId || 'pause')
    touch(rec)
    return true
  }

  function recordAgentResumed(payload) {
    const id = agentIdOf(payload)
    if (!id) return false
    const pauseId = payload && typeof payload === 'object' && payload.id != null ? String(payload.id) : ''
    const rec = sessions.get(id)
    if (!rec) return false
    if (pauseId) rec.pauses.delete(pauseId)
    else rec.pauses.clear()
    touch(rec)
    return true
  }

  function recordAssistantStream(payload) {
    const id = agentIdOf(payload)
    if (!id) return false
    const frame = payload && typeof payload === 'object' ? payload.frame : null
    if (!frame || typeof frame !== 'object') return false
    const rec = ensure(id)
    if (frame.type === 'start') {
      rec.streamKind = null
      rec.streamTool = null
    } else if (frame.type === 'chunk') {
      const chunk = frame.chunk && typeof frame.chunk === 'object' ? frame.chunk : null
      if (chunk) {
        if (chunk.type === 'reasoning-delta') rec.streamKind = 'reasoning'
        else if (chunk.type === 'text-delta') rec.streamKind = 'text'
        else if (chunk.type === 'tool-call-delta') {
          rec.streamKind = 'tool'
          if (typeof chunk.name === 'string' && chunk.name) rec.streamTool = chunk.name
        } else if (chunk.type === 'block-start' && chunk.blockType === 'tool-call') {
          rec.streamKind = 'tool'
        }
      }
    } else if (frame.type === 'end') {
      rec.streamKind = null
      rec.streamTool = null
    }
    touch(rec)
    return true
  }

  function recordSessionEvent(session, event) {
    const sid = typeof session === 'string' ? session : String(session?.id || '')
    if (!sid || !event || typeof event !== 'object') return false
    const rec = ensure(sid)
    const seq = finiteSeq(event.seq)
    if (seq != null) rec.lastSeq = seq
    const data = event.data && typeof event.data === 'object' ? event.data : {}
    if (event.type === 'tool/call') {
      const callId = String(data.callId ?? data.id ?? data.toolCallId ?? '') || `call-${seq ?? rec.tools.size}`
      const name = String(data.name ?? data.toolName ?? data.tool?.name ?? '') || 'tool'
      rec.tools.set(callId, { name, at: now() })
      rec.lastToolName = name
    } else if (event.type === 'tool/result') {
      // Real session events carry the paired id on the result message; synthetic
      // test shapes may put it at the top level.
      const callId = String(data.message?.toolCallId ?? data.callId ?? data.id ?? data.toolCallId ?? '')
      if (callId) rec.tools.delete(callId)
      else if (rec.tools.size) rec.tools.delete(rec.tools.keys().next().value)
    } else if (event.type === 'assistant/message') {
      rec.streamKind = null
      rec.streamTool = null
    } else if (event.type === 'turn/end') {
      rec.streamKind = null
      rec.streamTool = null
      rec.tools.clear()
    }
    touch(rec)
    return true
  }

  /** Track an in-flight approval/question waterfall so waiting detail can tell them apart. */
  function markRequest(agentId, kind, delta) {
    const id = String(agentId || '').trim()
    if (!id || (kind !== 'approval' && kind !== 'question')) return false
    const rec = ensure(id)
    const step = delta === -1 ? -1 : 1
    if (kind === 'approval') rec.pendingApproval = Math.max(0, rec.pendingApproval + step)
    else rec.pendingQuestion = Math.max(0, rec.pendingQuestion + step)
    return true
  }

  function stateOfRecord(rec, at) {
    if (!rec) return CHORUS_STATES.UNKNOWN
    if (at - rec.updatedAt > ttlMs) return CHORUS_STATES.UNKNOWN
    if (rec.pauses.size > 0) return CHORUS_STATES.WAITING
    if (rec.tools.size > 0) return CHORUS_STATES.TOOL
    if (rec.streamKind === 'tool') return CHORUS_STATES.TOOL
    if (rec.streamKind === 'reasoning') return CHORUS_STATES.THINKING
    if (rec.streamKind === 'text') return CHORUS_STATES.STREAMING
    if (rec.status === 'running') return CHORUS_STATES.THINKING
    if (rec.status === 'idle') return CHORUS_STATES.IDLE
    return CHORUS_STATES.UNKNOWN
  }

  function detailOfRecord(rec, state) {
    let toolName = null
    let waitKind = null
    if (rec.tools.size > 0) {
      // most recent tool call
      let last = null
      for (const item of rec.tools.values()) last = item
      toolName = last ? last.name : rec.lastToolName
    } else if (state === CHORUS_STATES.TOOL) {
      toolName = rec.streamTool || rec.lastToolName
    }
    if (state === CHORUS_STATES.WAITING) {
      if (rec.pendingApproval > 0) waitKind = 'approval'
      else if (rec.pendingQuestion > 0) waitKind = 'question'
    }
    return { toolName, waitKind }
  }

  /**
   * Snapshot for one session. Never throws; unknown for anything we cannot prove.
   */
  function snapshot(id, at = now()) {
    const sid = String(id || '')
    const rec = sid ? sessions.get(sid) : null
    const atMs = Number.isFinite(Number(at)) ? Number(at) : now()
    if (!rec) {
      return {
        state: CHORUS_STATES.UNKNOWN,
        detail: { toolName: null, waitKind: null, since: null },
        asOf: isoAt(atMs),
        seq: null,
        stale: true,
      }
    }
    const state = stateOfRecord(rec, atMs)
    const stale = atMs - rec.updatedAt > ttlMs
    if (rec.lastState !== state) {
      rec.lastState = state
      rec.stateSince = atMs
    }
    const detail = state === CHORUS_STATES.UNKNOWN
      ? { toolName: null, waitKind: null, since: isoAt(rec.stateSince) }
      : { ...detailOfRecord(rec, state), since: isoAt(rec.stateSince) }
    // touch LRU without changing updatedAt (the TTL clock must reflect the last event)
    if (sessions.has(sid)) {
      sessions.delete(sid)
      sessions.set(sid, rec)
    }
    return {
      state,
      detail,
      asOf: isoAt(atMs),
      seq: rec.lastSeq,
      stale,
    }
  }

  function remove(id) {
    return sessions.delete(String(id || ''))
  }

  function clear() {
    sessions.clear()
  }

  return {
    ttlMs,
    maxSessions,
    has: known,
    size: () => sessions.size,
    setInitial,
    recordAgentStatus,
    recordAgentPaused,
    recordAgentResumed,
    recordAssistantStream,
    recordSessionEvent,
    markRequest,
    snapshot,
    remove,
    clear,
  }
}

export { NO_DETAIL as CHORUS_EMPTY_DETAIL }
