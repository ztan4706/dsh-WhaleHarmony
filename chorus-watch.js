// Chorus dashboard helpers (1.1.0 phase 2): read-only watch/transcript validation,
// bounded transcript windows and SSE frame formatting. Node built-ins only.
import { isValidGroupId } from './chorus.js'

export const CHORUS_WATCH_ERRORS = Object.freeze({
  BAD_GROUP: 'E_CHORUS_BAD_GROUP',
  GROUP_NOT_FOUND: 'E_CHORUS_GROUP_NOT_FOUND',
  FORBIDDEN: 'E_CHORUS_FORBIDDEN',
  SESSION_NOT_FOUND: 'E_CHORUS_SESSION_NOT_FOUND',
  BAD_SEQ: 'E_CHORUS_BAD_SEQ',
  BUSY: 'E_CHORUS_BUSY',
})

export const CHORUS_TRANSCRIPT_LIMIT_DEFAULT = 20
export const CHORUS_TRANSCRIPT_LIMIT_MAX = 20
export const CHORUS_TRANSCRIPT_MAX_BYTES = 64 * 1024
export const CHORUS_TRANSCRIPT_SEGMENT_MAX_CHARS = 4000
export const CHORUS_TRANSCRIPT_WINDOW_EVENTS = 600
export const CHORUS_SSE_HEARTBEAT_MS = 15000
export const CHORUS_SSE_RETRY_MS = 3000
export const CHORUS_SSE_MAX_DOWNSTREAM = 32
export const CHORUS_SSE_MAX_UPSTREAM = 64

function fail(status, code, message) {
  return { ok: false, status, code, message }
}

/**
 * Validate a cross-host read: the caller must be a configured peer member of the
 * same group on this host. For transcripts, the requested session must be one of
 * this host's local members of that group. Never falls back to another group/session.
 */
export function authorizePeerWatch(groups, params = {}) {
  const groupId = typeof params.groupId === 'string' ? params.groupId.trim() : ''
  if (!isValidGroupId(groupId)) {
    return fail(400, CHORUS_WATCH_ERRORS.BAD_GROUP, 'groupId is invalid')
  }
  const list = Array.isArray(groups) ? groups : []
  const group = list.find((g) => g && g.id === groupId)
  if (!group) return fail(404, CHORUS_WATCH_ERRORS.GROUP_NOT_FOUND, 'no such Chorus group')
  const from = typeof params.from === 'string' ? params.from.trim() : ''
  const fromSession = typeof params.fromSession === 'string' ? params.fromSession.trim() : ''
  if (!from || !fromSession) {
    return fail(403, CHORUS_WATCH_ERRORS.FORBIDDEN, 'from and fromSession are required')
  }
  const caller = (group.members || []).find(
    (m) => m && m.kind === 'peer' && String(m.peer) === from && String(m.sessionId) === fromSession,
  )
  if (!caller) return fail(403, CHORUS_WATCH_ERRORS.FORBIDDEN, 'requester is not a peer member of this group')
  if (params.sessionId != null) {
    const sid = typeof params.sessionId === 'string' ? params.sessionId.trim() : ''
    const local = (group.members || []).find((m) => m && m.kind === 'local' && String(m.sessionId) === sid)
    if (!sid || !local) {
      return fail(404, CHORUS_WATCH_ERRORS.SESSION_NOT_FOUND, 'session is not a local member of this group')
    }
  }
  return { ok: true, group }
}

/** Parse an optional non-negative integer seq cursor. */
export function parseSeqParam(value) {
  if (value === undefined || value === null || value === '') return { ok: true, value: null }
  const n = Number(value)
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < 0 || n > Number.MAX_SAFE_INTEGER) {
    return fail(400, CHORUS_WATCH_ERRORS.BAD_SEQ, 'seq cursor must be a non-negative integer')
  }
  return { ok: true, value: n }
}

export function transcriptLimit(value) {
  const n = Number(value)
  if (!Number.isFinite(n) || n <= 0) return CHORUS_TRANSCRIPT_LIMIT_DEFAULT
  return Math.min(Math.floor(n), CHORUS_TRANSCRIPT_LIMIT_MAX)
}

function textOfContent(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('\n')
}

function timeOf(ev) {
  const raw = ev && ev.time
  if (typeof raw === 'number' && Number.isFinite(raw)) return new Date(raw).toISOString()
  if (typeof raw === 'string' && raw) return raw
  return null
}

function clipSegment(seg) {
  if (typeof seg.text === 'string' && seg.text.length > CHORUS_TRANSCRIPT_SEGMENT_MAX_CHARS) {
    return { ...seg, text: seg.text.slice(0, CHORUS_TRANSCRIPT_SEGMENT_MAX_CHARS), truncated: true }
  }
  return seg
}

/**
 * Extract dashboard segments from raw session events. Reasoning blocks are dropped
 * here on purpose: reasoning never leaves the host and is never rendered.
 */
export function extractSegments(events) {
  const out = []
  for (const ev of Array.isArray(events) ? events : []) {
    if (!ev || typeof ev !== 'object' || !ev.type) continue
    const seq = Number(ev.seq)
    if (!Number.isFinite(seq)) continue
    if (ev.type === 'user/message') {
      // Real user/message events carry the UserMessage itself as `data`
      // ({ id, role, content, source? }); older fixtures/logs nest it under `message`.
      const text = textOfContent(ev.data?.message?.content ?? ev.data?.content)
      if (text.trim()) out.push(clipSegment({ seq, role: 'user', text, at: timeOf(ev) }))
    } else if (ev.type === 'assistant/message') {
      const content = ev.data?.message?.content
      if (typeof content === 'string') {
        if (content.trim()) out.push(clipSegment({ seq, role: 'assistant', text: content, at: timeOf(ev) }))
        continue
      }
      if (!Array.isArray(content)) continue
      for (const b of content) {
        if (!b || typeof b !== 'object') continue
        if (b.type === 'text' && typeof b.text === 'string' && b.text.trim()) {
          out.push(clipSegment({ seq, role: 'assistant', text: b.text, at: timeOf(ev) }))
        } else if (b.type === 'tool-call') {
          const name = String(b.name || 'tool')
          out.push({ seq, role: 'tool', text: name, toolName: name, at: timeOf(ev) })
        }
      }
    }
  }
  return out
}

function byteLen(value) {
  return Buffer.byteLength(JSON.stringify(value), 'utf8')
}

/**
 * Select a bounded transcript window.
 * - sinceSeq: segments newer than the cursor (ascending, first `limit`)
 * - beforeSeq: segments older than the cursor (last `limit`, ascending)
 * - default: the latest `limit` segments
 */
export function sliceTranscript(segments, options = {}) {
  const limit = transcriptLimit(options.limit)
  const sinceSeq = options.sinceSeq === undefined ? null : options.sinceSeq
  const beforeSeq = options.beforeSeq === undefined ? null : options.beforeSeq
  let picked
  let hasMore = false
  if (sinceSeq != null) {
    const after = segments.filter((s) => s.seq > sinceSeq)
    picked = after.slice(0, limit)
    hasMore = after.length > picked.length
  } else if (beforeSeq != null) {
    const older = segments.filter((s) => s.seq < beforeSeq)
    picked = older.slice(-limit)
    hasMore = older.length > picked.length
  } else {
    picked = segments.slice(-limit)
    hasMore = segments.length > picked.length
  }
  let truncated = false
  if (sinceSeq != null) {
    while (picked.length > 1 && byteLen(picked) > CHORUS_TRANSCRIPT_MAX_BYTES) {
      picked = picked.slice(0, -1)
      truncated = true
      hasMore = true
    }
  } else {
    while (picked.length > 1 && byteLen(picked) > CHORUS_TRANSCRIPT_MAX_BYTES) {
      picked = picked.slice(1)
      truncated = true
      hasMore = true
    }
  }
  if (picked.length === 1 && byteLen(picked) > CHORUS_TRANSCRIPT_MAX_BYTES) {
    // A single huge segment: clip to stay inside the byte budget.
    const only = picked[0]
    let text = String(only.text || '')
    while (text.length > 1 && byteLen([{ ...only, text, truncated: true }]) > CHORUS_TRANSCRIPT_MAX_BYTES) {
      text = text.slice(0, Math.floor(text.length * 0.8))
    }
    picked = [{ ...only, text, truncated: true }]
    truncated = true
  }
  const nextSeq = picked.length ? picked[picked.length - 1].seq : (sinceSeq != null ? sinceSeq : null)
  const segTruncated = picked.some((s) => s.truncated === true)
  return { segments: picked, nextSeq, hasMore, truncated: truncated || segTruncated }
}

export function buildTranscript(events, options = {}) {
  return sliceTranscript(extractSegments(events), options)
}

/** Read the recent window of a session's durable log through sessionPersistence (read-only). */
export async function readSessionEvents(svc, sessionId, windowSize = CHORUS_TRANSCRIPT_WINDOW_EVENTS) {
  if (!svc || typeof svc.open !== 'function' || !sessionId) return []
  let handle = null
  try {
    const snap = typeof svc.stat === 'function' ? await svc.stat(sessionId) : null
    const total = Number(snap?.eventCount) || 0
    handle = await svc.open(sessionId, 'read')
    const from = total > 0 ? Math.max(0, total - windowSize) : 0
    const res = await handle.read(from, total > 0 ? total - from : undefined)
    return Array.isArray(res?.events) ? res.events : []
  } finally {
    try {
      if (handle && typeof handle.close === 'function') await handle.close()
    } catch {
      /* ignore */
    }
  }
}

/** `event: <name>\ndata: <json>\n\n` with an optional SSE id line. */
export function sseFrame(event, data, id) {
  const lines = []
  if (id !== undefined && id !== null) lines.push(`id: ${id}`)
  if (event) lines.push(`event: ${event}`)
  lines.push(`data: ${JSON.stringify(data)}`)
  return lines.join('\n') + '\n\n'
}

export function sseComment(text) {
  return `: ${String(text ?? '')}\n\n`
}

export function sseRetry(ms = CHORUS_SSE_RETRY_MS) {
  return `retry: ${Math.max(0, Math.floor(Number(ms) || 0))}\n\n`
}

/**
 * Defensive cap for one SSE frame. Normal payloads never reach the limit; if one does,
 * drop previews first, then titles, and finally the member list, so a single event can
 * never exceed 64 KB.
 */
export function boundSseFrame(event, data, id, maxBytes = 65536) {
  const limit = Math.max(1024, Math.floor(Number(maxBytes) || 65536))
  const fits = (frame) => Buffer.byteLength(frame, 'utf8') <= limit
  let frame = sseFrame(event, data, id)
  if (fits(frame)) return frame
  const stripped = {
    ...data,
    trimmed: true,
    members: Array.isArray(data?.members) ? data.members.map((m) => (m && m.preview ? { ...m, preview: null } : m)) : [],
  }
  frame = sseFrame(event, stripped, id)
  if (fits(frame)) return frame
  const capped = {
    ...stripped,
    members: stripped.members.slice(0, 50).map((m) => ({ ...m, title: String(m?.title ?? '').slice(0, 64) })),
  }
  frame = sseFrame(event, capped, id)
  if (fits(frame)) return frame
  return sseFrame(
    event,
    {
      ok: true,
      groupId: typeof data?.groupId === 'string' ? data.groupId.slice(0, 128) : null,
      asOf: typeof data?.asOf === 'string' ? data.asOf.slice(0, 64) : null,
      ttlMs: Number.isFinite(Number(data?.ttlMs)) ? Number(data.ttlMs) : null,
      members: [],
      trimmed: true,
    },
    id,
  )
}
