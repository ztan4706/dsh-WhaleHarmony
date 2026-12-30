# dsh-WhaleHarmony protocol (protocol 2)

Goal: two independent implementations of dsh-WhaleHarmony can interoperate by reading only this page. The plugin version (`version`, string) and the protocol number (`protocol`, integer) are separate: the plugin can release new versions while the protocol stays at 2 until a breaking change.

Examples use the generic hosts `host-a` and `peer-b`, generic workspace paths and synthetic session ids such as `session-00000001-0000-4000-8000-000000000001`.

## Conventions

- Transport: plain HTTP/1.1, JSON body (`content-type: application/json`).
- Auth: `Authorization: Bearer <token>`; `?token=<token>` is also accepted. A wrong or missing token returns `401 {"ok":false,"error":"unauthorized"}`.
- Time: ISO 8601 UTC.
- **Adding fields is compatible**: old implementations must ignore unknown fields. Removing fields, changing their meaning or changing routes is a protocol break.
- `version` is the plugin version (string); `protocol` is the protocol number (integer). Historically (before 0.2.0) `version` held the integer 1; treat a numeric `version` as a very old peer.
- Lossless JSON: optional fields that are absent in responses are `null` or omitted, never `undefined`.

## GET /hello

Liveness probe and self-introduction. Read-only; safe to call often.

**200**

```json
{
  "ok": true,
  "name": "peer-b",
  "peer": "dsh-whaleharmony",
  "version": "1.1.0",
  "protocol": 2,
  "features": { "directed": true, "links": true, "linkCreate": true, "topics": true, "chorus": true, "chorusWatch": true },
  "sessions": 1,
  "inbox": 5,
  "outbox": 2,
  "host": "5f3a9c21",
  "maxHop": 2,
  "port": 45911,
  "started": "2026-01-01T00:00:00.000Z",
  "pinned": "session-00000001-0000-4000-8000-000000000001",
  "hopLimit": 2,
  "handoff": { "enabled": true, "mode": "auto", "why": "…" },
  "time": "2026-01-01T00:00:00.000Z"
}
```

| Field | Required | Meaning |
| --- | --- | --- |
| `ok` | yes | `true` |
| `name` | yes | This side's name; peers match it against `peers[].name`. |
| `peer` | no | Product identifier; `dsh-whaleharmony` in 1.0.0 (older releases said `dsh-peer`). |
| `version` | yes | Plugin version string. |
| `protocol` | 0.4.0+ | Protocol number; absent = 1. |
| `features` | 0.5.0+ | Capability table. `directed` (explicit route), `links` (link routing), `linkCreate` (peer-initiated link creation), `topics` (1.0.0: topic routing), `chorus` (1.1.0: Chorus group messages with a structured `groupId`), `chorusWatch` (1.1.0: read-only Chorus activity/transcript watch endpoints and SSE). Missing = old peer: directed sends degrade locally, the link page refuses, topic/group sends are never attempted bare, and the dashboard marks the peer as unsupported for watch. |
| `sessions` | yes | Number of live sessions. |
| `inbox` | yes | Inbox size. |
| `outbox` | 0.4.21+ | Outbox entries waiting for retry. |
| `host` | 0.4.22+ | Short host process id. |
| `maxHop` | 0.2.0+ | Global hop limit. |
| `port` / `started` / `pinned` | 0.4.2+ | Listen port / plugin start time / pinned inbox session id (empty string when none). |
| `hopLimit` | 0.4.11+ | Effective hop limit for the pinned session. |

Readers must tolerate missing fields.

## POST /message

Hand one message to the peer; the peer delivers it into a session and starts a turn.

**Request**

```json
{
  "from": "host-a",
  "text": "message body, at most 24k characters",
  "id": "uuid, optional; the same id is a duplicate (dedupe survives restarts)",
  "originId": "optional; origin of a forwarded chain, loops back are dropped",
  "intent": "note | question | handoff",
  "chain": "uuid of the thread",
  "hop": 1,
  "fromSession": "session-… (optional, sender session code)",
  "route": { "workspace": "/abs/path or omitted", "session": "\"new\" or <sessionId>" },
  "topicId": "topic-<uuid>, optional",
  "topicEcho": true,
  "groupId": "group-1, optional (1.1.0)"
}
```

- `intent` defaults to `note`; `question` asks for a reply, `handoff` asks for a short acknowledgement.
- `chain` + `hop` limit ping-pong: `hop > hopLimit` → `400 {"ok":false,"error":"…"}`.
- A duplicate `id` is not delivered again but still returns `200` (idempotent).
- `id` is generated once by the sender and stays the same across outbox retries.
- `originId` (optional): a forwarded/looped message keeps its origin; a receiver that has seen the origin acknowledges with `"duplicate": true, "reason": "origin-seen"`.

### Routing priority

1. `groupId` present:
   - `topicId` also present → `400 E_CHORUS_BAD_GROUP`; nothing is delivered.
   - Format: string, trimmed, `[A-Za-z0-9_-]{1,128}` → else `400 E_CHORUS_BAD_GROUP`.
   - Look up the group in the receiver's `settings.chorusGroups`:
     - Not found → `404 E_CHORUS_GROUP_NOT_FOUND`.
     - Missing `fromSession`, or `from` + `fromSession` is not one of the group's `peer` members → `403 E_CHORUS_FORBIDDEN`.
     - Missing `route.session`, or it is not one of the group's `local` members → `400 E_CHORUS_BAD_GROUP` / `403 E_CHORUS_FORBIDDEN`.
   - Valid group messages then pass through the normal explicit-route checks (`resolveRoute`: allowWorkspaces, live session, archive state). They never fall back to a link or the pin. All group rejections happen before dedupe/rate limiting, write a `route-rejected` audit row with the group id, and write no seen entry, quota, inbox item or queued job.
2. Otherwise, `route` (object) **and** `topicId` (non-empty string) together → `400 E_ROUTE_AMBIGUOUS`, nothing is delivered.
3. Otherwise, if `topicId` is present:
   - Format: must be a string; trimmed non-empty; at most 128 characters → else `400 E_TOPIC_BAD`.
   - Look the topic up in the receiver's `topics.json`:
     - Found: closed → `410 E_TOPIC_CLOSED`; `from` is not the bound `peer` → `403 E_TOPIC_FORBIDDEN`; bound session archived → `409 E_TOPIC_TARGET_ARCHIVED`; bound session not live / not top-level / subagent / canonical cwd outside `settings.allowWorkspaces` → `403 E_TOPIC_FORBIDDEN`. Success: the target is fixed to the bound session, `routeSource: "topic"`.
     - Not found **and** `topicEcho === true`: the sender owns the topic; the receiver delivers the message through its normal route (link → pin/default) and keeps the `topicId` in the inbox item and injected prompt so its agent can reply with the same ticket. This is how a topic owner asks a peer for an answer.
     - Not found otherwise: `404 E_TOPIC_UNKNOWN`.
   - Every rejection above happens **before** dedupe and rate limiting: it writes one `delivery.jsonl` row with `phase: "route-rejected"` and the error `code` (plus `topicId` when known), and writes no seen entry, consumes no quota, adds no inbox item, enqueues no delivery and never falls back to a link or the pin.
4. Neither `groupId` nor `topicId`: the 0.11.0 order is unchanged — explicit `route` → `link(from, fromSession)` → pinned inbox → default target (`new_once` or configured session).

### Injected prompt guide

A message with a `topicId` (routed or echoed) is delivered with this fixed line, and without the hop+1/limit advice:

```
Topic: <topicId>。回复：peer_send 带 topicId="<topicId>"；这是新业务，可新开 chain / hop=1，不必沿用原 chain。
```

A group message (with `groupId`) is delivered with this advice instead:

```
Chorus group: <groupId>。这是群广播；不要自动转发；确需在群里回复时用 peer_broadcast 带 groupId="<groupId>"。
```

Messages without `topicId` or `groupId` keep the previous chain guidance (reply with the same chain and `hop + 1`, or write to a shared directory / handoff document at the limit).

**200**

```json
{
  "ok": true,
  "id": "…",
  "intent": "note",
  "chain": "…",
  "hop": 1,
  "name": "peer-b",
  "queued": false,
  "route": { "source": "topic", "target": { "kind": "session", "sessionId": "session-00000001-0000-4000-8000-000000000001" } },
  "topicId": "topic-0f0e0d0c-0b0a-4908-8706-050403020100",
  "groupId": null
}
```

- `queued: true` means the target session is busy and the message is queued (not a failure; do not resend).
- Duplicates return `200` with `duplicate: true` and `reason` (`id-seen` / `origin-seen`), `queued: false`.
- `route.source` is one of `default`, `link`, `explicit`, `topic`. `topicId` and `groupId` are `null` when none was sent (a group message still uses `route.source: "explicit"`).
- `429` = rate limit (per source, default 20 per hour); do not retry immediately.

## GET /messages?limit=10

Recent inbox items (in-memory copy of `inbox.jsonl`, at most 100).

```json
{ "ok": true, "items": [ { "id": "…", "from": "…", "text": "…", "intent": "…", "chain": "…", "hop": 1, "at": "…", "topicId": "topic-…", "groupId": "team-1" } ] }
```

`topicId` and `groupId` are present only when the message carried one. Items sent before 1.0.0 stay unchanged. `peer_inbox` also exposes both as `null` when absent.

## GET /sessions

Live sessions on this side (used by the link page). Only peers with `features.linkCreate === true` call it.

```json
{
  "ok": true,
  "name": "peer-b",
  "version": "1.1.0",
  "features": { "directed": true, "links": true, "linkCreate": true, "chorus": true, "chorusWatch": true },
  "sessions": [
    { "id": "session-00000001-0000-4000-8000-000000000001", "short": "00000001", "title": "Review", "preset": "standard", "busy": false, "links": [] }
  ]
}
```

Only live sessions are listed; archived sessions cannot be linked.

## POST /link

Create a 1:1 link between one session on each side.

```json
{ "from": "peer-b", "fromSession": "00000002-0000-4000-8000-000000000002", "action": "new", "title": "Review" }
{ "from": "peer-b", "fromSession": "00000002-0000-4000-8000-000000000002", "action": "bind", "session": "00000001" }
```

- `action: "new"` creates an empty session dedicated to the link.
- `action: "bind"` binds an existing local live session (full id or 8-char short code).
- `title` is used for the new session's name and for display only.

Response: `{ "ok": true, "link": { id, peer, local, remoteHint }, "session": { id, short, title } }`.

Errors: `400 E_NO_FROM_SESSION`, `400 E_ACTION`, `404 E_SESSION_NOT_FOUND`, `500 E_CREATE_FAILED`. Repeated requests for the same `(peer, local, remoteHint)` are idempotent.

## Read-only Chorus watch endpoints (1.1.0)

These endpoints expose bounded, read-only state and output of a configured Chorus group. They never inject into a session, start a turn, write a session log, or return reasoning content.

All three require the normal bearer token (or query `token`) and the query parameters `groupId`, `from` and `fromSession`:

| Check (in order) | Failure |
| --- | --- |
| `groupId` matches `[A-Za-z0-9_-]{1,128}` | `400 E_CHORUS_BAD_GROUP` |
| This host has a group with that id | `404 E_CHORUS_GROUP_NOT_FOUND` |
| `from` + `fromSession` is a `kind: "peer"` member of that group | `403 E_CHORUS_FORBIDDEN` |
| (transcript only) `sessionId` is a `kind: "local"` member of that group | `404 E_CHORUS_SESSION_NOT_FOUND` |

Nothing falls back to another group or session. Non-GET methods on these paths return `405` with `Allow: GET`.

### GET /chorus/activity

Snapshot of this host's local members of that group:

```json
{
  "ok": true,
  "groupId": "review-team",
  "asOf": "2026-12-30T04:00:05.000Z",
  "ttlMs": 15000,
  "members": [
    {
      "kind": "local", "peer": null, "sessionId": "session-…", "short": "…", "title": "…", "host": "host-b",
      "presence": "online", "state": "tool",
      "detail": { "toolName": "pwsh", "waitKind": null, "since": "2026-12-30T04:00:00.000Z" },
      "asOf": "2026-12-30T04:00:05.000Z", "seq": 123, "stale": false,
      "preview": { "role": "assistant", "text": "…", "truncated": true, "at": "…" }
    }
  ]
}
```

`state` is one of `thinking`, `streaming`, `tool`, `waiting`, `idle`, `unknown` (and `offline` when a local member session is not live). Priority: `offline/unknown` > `waiting` > `tool` > `thinking/streaming` > `idle` > `unknown`. Activity older than `ttlMs` (default 15000 ms) is reported as `unknown` with `stale: true`; after a host restart nothing is assumed idle. `detail.waitKind` is `approval` or `question` when observable, otherwise `null`. `preview` is the latest transcript segment only (truncated to 240 characters). No cwd, token or path is returned.

### GET /chorus/activity/stream

Same authorization as `/chorus/activity`; returns `text/event-stream; charset=utf-8` after all checks pass (failures return JSON status codes before any stream headers). Frames:

- `retry: 3000`
- `event: snapshot` — same shape as `/chorus/activity`, sent on connect and after a reconnect.
- `event: update` — `{ ok, groupId, asOf, members: [changed…], removed: [memberKey…] }` plus an `id:` cursor. Member keys are `local:<sessionId>` / `peer:<peer>:<sessionId>`; `removed` lists keys.
- Comment heartbeat `: ping` every 15 s.

Concurrency limits: at most 64 streams served per host (`503 E_CHORUS_BUSY` beyond that). The stream ends when the client closes the connection or the plugin unloads.

### GET /chorus/transcript

Query: `groupId`, `sessionId`, `from`, `fromSession`, optional `sinceSeq` **or** `beforeSeq` (non-negative integer seq, mutually exclusive), optional `limit` (default and maximum 20). Bad seq → `400 E_CHORUS_BAD_SEQ`.

```json
{
  "ok": true,
  "groupId": "review-team",
  "sessionId": "session-…",
  "segments": [
    { "seq": 12, "role": "assistant", "text": "…", "at": "2026-12-30T04:00:00.000Z" },
    { "seq": 13, "role": "tool", "text": "pwsh", "toolName": "pwsh", "at": "…" }
  ],
  "nextSeq": 13,
  "hasMore": true,
  "truncated": false
}
```

Only `user/message` text, `assistant/message` text and tool-call names are extracted. Reasoning blocks are dropped before anything is serialized. Each response is capped at 20 segments and 64 KB; `truncated: true` means a segment or the window was clipped. `sinceSeq` returns segments newer than the cursor (oldest first), `beforeSeq` the latest segments older than the cursor (oldest first); without a cursor the latest `limit` segments are returned.

### Panel-side equivalents (same-origin, webServer auth required)

- `GET /api/dsh-whaleharmony/chorus/activity?groupId=…` — group view including local members and cached remote members; also returns `peers: [{ name, online, chorusWatch, error }]`.
- `GET /api/dsh-whaleharmony/chorus/stream?groupId=…` — SSE `snapshot` / `update` for the whole group; the host opens at most one upstream watch stream per (group, peer) and fans changes out to local subscribers. At most 32 dashboard streams per host (`503 E_CHORUS_BUSY`).
- `GET /api/dsh-whaleharmony/chorus/transcript?groupId=…&sessionId=…` — local member read, or an authorized proxy call to the member's peer (using this host's first local member of the group as `fromSession`).

Viewers are configured group-member sessions on the serving host; a peer without `features.chorusWatch` is shown as unsupported and is never asked to stream.

## Delivery semantics

After accepting `/message`, the receiver must turn the text into a turn in a session (not just write a file):

1. Route as described above.
2. Busy target: return `200` with `queued: true` (never 500) and retry in the background for up to the retry window.
3. If the target session was archived, the accepted message is **not dropped**: the job stays in `delivery-queue.json` with `status: "blocked"`, `blockedReason: "target-archived"`, `blockedAt` and `attempts`; a delivery row `{ ok: false, phase: "target-archived", retained: true }` is appended; later queued jobs keep flowing. A local `peer_topic rebind` (or an equivalent manual action) retargets and resumes it exactly once. Blocked jobs are not retried automatically on startup.
4. Delivery results are appended to `delivery.jsonl` (one JSON object per line, `id` matching the message id); `peer_inbox` summarizes the latest record per message as `{ ok, phase, at, retained }`. Group messages also carry `groupId` in the inbox item, delivery audit, delivery queue and sender outbox; retries keep the same message id.

## Versioning and compatibility

- Adding fields and routes is allowed; readers must ignore unknown fields.
- Removing fields, changing field meaning, changing routes or auth requires a new `protocol` number and a breaking-change note.
- `peer_*` tool names, the data directory `$DSH_HOME/storages/dsh-peer`, the `<!-- dsh-peer:<id> -->` marker and the `dshPeer` discovery keys are stable compatibility identifiers.
- The panel API prefix is `/api/dsh-whaleharmony` since 1.0.0 (it was `/api/dsh-peer` before; no external callers).
