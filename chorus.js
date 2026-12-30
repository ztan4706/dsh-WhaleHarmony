// Chorus group helpers: pure validation/normalisation and deterministic broadcast ids.
// Kept dependency-free (node:crypto only) so index.js and tests can share one source of truth.
import crypto from 'node:crypto'

export const CHORUS_GROUP_MAX = 50
export const CHORUS_MEMBERS_MAX = 50
export const CHORUS_MEMBERS_MIN = 2
export const CHORUS_ID_MAX = 128
export const CHORUS_NAME_MAX = 64
export const CHORUS_BROADCAST_ID_MAX = 128
export const CHORUS_ID_RE = /^[A-Za-z0-9_-]{1,128}$/

export const CHORUS_ERRORS = {
  BAD_ARGS: 'E_CHORUS_BAD_ARGS',
  BAD_GROUP: 'E_CHORUS_BAD_GROUP',
  GROUP_NOT_FOUND: 'E_CHORUS_GROUP_NOT_FOUND',
  NOT_MEMBER: 'E_CHORUS_NOT_MEMBER',
  FORBIDDEN: 'E_CHORUS_FORBIDDEN',
  LOCAL_DISABLED: 'E_CHORUS_LOCAL_DISABLED',
  UNSUPPORTED: 'E_CHORUS_UNSUPPORTED',
  LIMIT: 'E_CHORUS_LIMIT',
  CONFLICT: 'E_CHORUS_CONFLICT',
}

export function chorusError(code, message) {
  const text = String(message ?? '')
  const err = new Error(text.startsWith(code + ':') ? text : `${code}: ${text}`)
  err.code = code
  return err
}

/** Strip control characters, then trim. Callers still check length/emptiness. */
export function cleanGroupName(value) {
  if (typeof value !== 'string') return ''
  return value.replace(/[\u0000-\u001f\u007f]/g, '').trim()
}

export function isValidGroupId(value) {
  return typeof value === 'string' && CHORUS_ID_RE.test(value)
}

export function memberKey(member) {
  const kind = member?.kind === 'peer' ? 'peer' : 'local'
  const peer = kind === 'peer' ? String(member?.peer ?? '') : ''
  return `${kind}:${peer}:${String(member?.sessionId ?? '')}`
}

/** Return a sanitised member or null. Session ids are kept verbatim (no case folding). */
export function sanitizeMember(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const kind = raw.kind === 'peer' ? 'peer' : raw.kind === 'local' ? 'local' : ''
  if (!kind) return null
  const sessionId = typeof raw.sessionId === 'string' ? raw.sessionId.trim() : ''
  if (!sessionId || sessionId.length > 256) return null
  if (kind === 'peer') {
    const peer = typeof raw.peer === 'string' ? raw.peer.trim() : ''
    if (!peer || peer.length > 128) return null
    return { kind, peer, sessionId }
  }
  return { kind, sessionId }
}

/** Defensive read of settings.chorusGroups: drop malformed rows, dedupe ids/names/members. */
export function sanitizeChorusGroups(raw, maxGroups = CHORUS_GROUP_MAX) {
  if (!Array.isArray(raw)) return []
  const out = []
  const seenIds = new Set()
  const seenNames = new Set()
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const id = typeof item.id === 'string' ? item.id.trim() : ''
    if (!isValidGroupId(id) || seenIds.has(id)) continue
    const name = cleanGroupName(item.name)
    if (!name || name.length > CHORUS_NAME_MAX) continue
    const nameKey = name.toLowerCase()
    if (seenNames.has(nameKey)) continue
    const members = []
    const seenMembers = new Set()
    for (const rawMember of Array.isArray(item.members) ? item.members : []) {
      const member = sanitizeMember(rawMember)
      if (!member) continue
      const key = memberKey(member)
      if (seenMembers.has(key)) continue
      seenMembers.add(key)
      members.push(member)
      if (members.length >= CHORUS_MEMBERS_MAX) break
    }
    out.push({
      id,
      name,
      createdAt: typeof item.createdAt === 'string' ? item.createdAt : '',
      updatedAt: typeof item.updatedAt === 'string' ? item.updatedAt : '',
      members,
    })
    seenIds.add(id)
    seenNames.add(nameKey)
    if (out.length >= maxGroups) break
  }
  return out
}

/** The exact body every Chorus recipient sees. */
export function chorusMessage(group, text) {
  return `[Chorus: ${group.name} | groupId=${group.id}]\n${text}\n\nTo reply to this group, use peer_broadcast with groupId="${group.id}".`
}

/** Deterministic per-recipient id: same broadcastId + recipient => same message id. */
export function deriveBroadcastMessageId(broadcastId, member) {
  const key = [
    String(broadcastId ?? ''),
    member?.kind === 'peer' ? 'peer' : 'local',
    member?.kind === 'peer' ? String(member?.peer ?? '') : '',
    String(member?.sessionId ?? ''),
  ].join('|')
  return 'bc-' + crypto.createHash('sha256').update(key).digest('hex').slice(0, 32)
}

/** Deterministic id used by the outbox/retry tests and by callers who want a stable key. */
export function validBroadcastId(value) {
  if (typeof value !== 'string') return ''
  const id = value.trim()
  if (!id || id.length > CHORUS_BROADCAST_ID_MAX) return ''
  if (/[\u0000-\u001f\u007f]/.test(id)) return ''
  return id
}
