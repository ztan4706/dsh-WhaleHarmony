// dsh-WhaleHarmony topic store helpers. Node built-ins only.
//
// A topic binds one peer + one local session. The document persisted to
// $DSH_HOME/storages/dsh-peer/topics.json looks like:
//   { "version": 1, "topics": { "topic-<uuid>": { peer, localSessionId, workspace,
//     createdAt, updatedAt, closedAt } } }
// The id is `topic-` + crypto.randomUUID() (122 random bits) and never encodes
// a session, a path or a role. These helpers are pure: callers do the file I/O.
import crypto from 'node:crypto'

export const TOPICS_VERSION = 1
export const TOPIC_PREFIX = 'topic-'
export const TOPIC_ID_MAX = 128
export const TOPIC_MAX = 500

export const TOPIC_ERRORS = Object.freeze({
  BAD_ARGS: 'E_TOPIC_BAD_ARGS',
  UNKNOWN: 'E_TOPIC_UNKNOWN',
  CLOSED: 'E_TOPIC_CLOSED',
  FORBIDDEN: 'E_TOPIC_FORBIDDEN',
  PENDING: 'E_TOPIC_PENDING',
  LIMIT: 'E_TOPIC_LIMIT',
})

const TOPIC_ID_RE = /^topic-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

/** Mint a new topic id: `topic-` + a random UUID (122 bits of entropy). */
export function newTopicId() {
  return TOPIC_PREFIX + crypto.randomUUID()
}

/** True when the value has the exact `topic-<uuid>` shape. */
export function isTopicId(value) {
  return typeof value === 'string' && value.length <= TOPIC_ID_MAX && TOPIC_ID_RE.test(value)
}

export function emptyTopicsDoc() {
  return { version: TOPICS_VERSION, topics: {} }
}

function normalizeRecord(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const peer = typeof raw.peer === 'string' ? raw.peer.trim() : ''
  const localSessionId = typeof raw.localSessionId === 'string' ? raw.localSessionId.trim() : ''
  if (!peer || !localSessionId) return null
  if (raw.workspace !== undefined && raw.workspace !== null && typeof raw.workspace !== 'string') return null
  const createdAt = typeof raw.createdAt === 'string' ? raw.createdAt : ''
  const updatedAt = typeof raw.updatedAt === 'string' ? raw.updatedAt : ''
  if (!createdAt || !updatedAt) return null
  if (raw.closedAt !== undefined && raw.closedAt !== null && (typeof raw.closedAt !== 'string' || !raw.closedAt)) return null
  return {
    peer,
    localSessionId,
    workspace: typeof raw.workspace === 'string' && raw.workspace ? raw.workspace : null,
    createdAt,
    updatedAt,
    closedAt: typeof raw.closedAt === 'string' && raw.closedAt ? raw.closedAt : null,
  }
}

/**
 * Validate a whole topics document. Returns a normalized copy, or null when the
 * document is malformed in any way (callers back up the file and start empty).
 */
export function normalizeTopicsDoc(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  if (raw.version !== TOPICS_VERSION) return null
  if (!raw.topics || typeof raw.topics !== 'object' || Array.isArray(raw.topics)) return null
  const topics = {}
  for (const [id, rec] of Object.entries(raw.topics)) {
    if (!isTopicId(id)) return null
    const norm = normalizeRecord(rec)
    if (!norm) return null
    topics[id] = norm
  }
  return { version: TOPICS_VERSION, topics }
}

export function newTopicRecord({ peer, localSessionId, workspace = null, now } = {}) {
  const at = typeof now === 'string' && now ? now : new Date().toISOString()
  return {
    peer: String(peer ?? ''),
    localSessionId: String(localSessionId ?? ''),
    workspace: typeof workspace === 'string' && workspace ? workspace : null,
    createdAt: at,
    updatedAt: at,
    closedAt: null,
  }
}

export function countTopics(doc) {
  return doc && doc.topics ? Object.keys(doc.topics).length : 0
}

/** Look one topic up; returns the stored record or null. */
export function getTopic(doc, id) {
  if (!doc || !doc.topics || typeof id !== 'string' || !id) return null
  return Object.prototype.hasOwnProperty.call(doc.topics, id) ? doc.topics[id] : null
}

/** List topics as `{ id, ...record }`, optionally filtered by peer. Sorted by createdAt then id. */
export function listTopicEntries(doc, { peer } = {}) {
  if (!doc || !doc.topics) return []
  const filter = typeof peer === 'string' && peer ? peer : null
  return Object.entries(doc.topics)
    .filter(([, rec]) => !filter || rec.peer === filter)
    .map(([id, rec]) => ({ id, ...rec }))
    .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)) || a.id.localeCompare(b.id))
}

/** Return a new document with the topic added (no mutation of the input). */
export function addTopic(doc, id, record) {
  return { version: TOPICS_VERSION, topics: { ...(doc?.topics || {}), [id]: record } }
}

/** Return a new document with the topic closed; closing an already closed topic keeps closedAt. */
export function closeTopic(doc, id, now) {
  const cur = getTopic(doc, id)
  if (!cur) return doc
  if (cur.closedAt) return doc
  const at = typeof now === 'string' && now ? now : new Date().toISOString()
  return {
    version: TOPICS_VERSION,
    topics: { ...doc.topics, [id]: { ...cur, closedAt: at, updatedAt: at } },
  }
}

/** Return a new document with the topic bound to a new local session/workspace. */
export function rebindTopic(doc, id, localSessionId, workspace, now) {
  const cur = getTopic(doc, id)
  if (!cur) return doc
  const at = typeof now === 'string' && now ? now : new Date().toISOString()
  const next = { ...cur, localSessionId: String(localSessionId ?? cur.localSessionId), updatedAt: at }
  if (typeof workspace === 'string' && workspace) next.workspace = workspace
  return { version: TOPICS_VERSION, topics: { ...doc.topics, [id]: next } }
}
