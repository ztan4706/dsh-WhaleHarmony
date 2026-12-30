# Changelog

All notable changes to dsh-WhaleHarmony are documented here. The project was previously named `dsh-peer`; this changelog starts with the first public release, 1.0.0.

## 1.1.0 — 2026-12-30

### Added — Chorus groups and broadcast

- New optional group layer (Chorus phase 1; the phase-2 dashboard is listed below). Groups are local to each host and stored in `$DSH_HOME/storages/dsh-peer/settings.json` under `chorusGroups`: `{ id, name, createdAt, updatedAt, members: [{ kind: "local"|"peer", peer?, sessionId }] }`. Limits: 2–50 members, at most 50 groups. IDs match `[A-Za-z0-9_-]{1,128}`; names are trimmed, control characters removed, 1–64 characters, and unique per host ignoring case. Writes use the existing settings lock and atomic rename; network probing happens outside the settings lock.
- Group API under `/api/dsh-whaleharmony` (same auth as the panel): `GET /chorus` returns groups plus live local candidates and Chorus-capable peer sessions; `POST /chorus/groups` supports `create` / `update` / `delete`. A group needs 2–50 members; local members must be live top-level sessions inside `allowWorkspaces`, remote members must be online peers advertising `chorus` + `directed` and list the session in `/sessions`.
- New `peer_broadcast({ groupId, text, intent?, broadcastId? })` tool. Only a local member session may call it. It sends to every other member: local recipients through `peer_local`'s transport (requires `localEnabled: true`), remote recipients through the normal peer transport with `route.session`. Each recipient is reported separately with `status` in `delivered` / `queued` / `blocked` / `failed`; `counts` are truthful, `ok` requires no failed/blocked recipient, and `complete` requires every recipient to be delivered (`queued` is not delivered). Partial failure is never reported as full success.
- `broadcastId` is an idempotency key. Per-recipient message ids are derived deterministically (`bc-` + first 32 hex chars of sha256(`broadcastId|kind|peer|sessionId`)); replaying the same key reuses the same ids. Local duplicate attempts are reported as `duplicate: true`; remote retries rely on the receiver's existing id dedupe. A reused key with a different body follows first-write wins and does not create a second copy.
- Incoming group messages carry `groupId` through `POST /message` to the inbox item, `peer_inbox` (`groupId`, or `null` for old items), delivery audit and queue/outbox entries. A group message must come from a peer member of a group configured on the receiving host, and its `route.session` must be a local member of that group; unknown group, non-member sender/target, missing route or `groupId`+`topicId` together are rejected before dedupe/rate limiting and never fall back to link/pin. Receiving a group message never triggers an automatic broadcast.
- `/hello.features` adds `chorus: true`. Group sends require a peer that advertises `chorus` + `directed`: explicitly unsupported peers fail locally with `E_CHORUS_UNSUPPORTED` and zero POSTs; offline/unknown capability is queued in the outbox with `groupId` and the same message id, re-checked before every retry; a peer that turns out old gets a dead letter with `phase: "chorus-unsupported"` and is never sent bare.
- New `chorus.js` helper module (Node built-ins only) with group normalization, validation, message formatting and deterministic ids. `tests/chorus.mjs` covers group API/validation/persistence, local+remote fan-out, partial failure, incoming membership checks, lock boundary, offline outbox/restart, idempotency and capability dead letters.

### Added — Chorus dashboard and read-only watch (phase 2)

- New **Chorus** page in the Web UI (`main` slot `dsh-whaleharmony-chorus`, sidebar entry order 31): pick a configured group, see its member sessions as a pure-CSS network (group centre, members clustered by host, animated edges for active members), per-member state badges (`thinking` / `streaming` / `tool` / `waiting` / `idle` / `offline` / `unknown`), and click a node to open the read-only output drawer. The page respects `prefers-reduced-motion`, never relies on colour alone (text + shape + ARIA), is keyboard focusable, falls back to a list on narrow screens, uses only `--dsw-alias-*` theme tokens and Client locale labels (zh/en). It never injects into sessions or writes logs.
- New `chorus-state.js` (in-memory, bounded to 2000 sessions): folds `agent/status`, `agent/paused` / `agent/resumed`, `agent/assistant-stream` and live `session/event` records (`tool/call`, `tool/result`, `assistant/message`, `turn/start`, `turn/end`) into one of the state names above. Priority: `offline/unknown` > `waiting` > `tool` > `thinking/streaming` > `idle` > `unknown`. Activity older than 15 s becomes `unknown`; after a host restart everything starts as `unknown` (never assumed idle). `waitKind` distinguishes awaiting approval vs awaiting a user answer when the corresponding waterfall is observable, otherwise it is `null` ("needs a human").
- New panel API (same auth as the rest of `/api/dsh-whaleharmony`): `GET /api/dsh-whaleharmony/chorus/activity?groupId=...` returns only that group's members (local state + cached remote members + peer capability summary); `GET /api/dsh-whaleharmony/chorus/stream?groupId=...` is an SSE stream (`snapshot` then `update` with `id:`, `retry: 3000` and a `: ping` heartbeat every 15 s); `GET /api/dsh-whaleharmony/chorus/transcript?groupId=...&sessionId=...` returns bounded segments (default/max 20 per response, ≤ 64 KB, `sinceSeq` / `beforeSeq`, `truncated`, `hasMore`). Reasoning blocks are dropped everywhere; only visible text and tool names leave the host. An unknown group or non-member session returns 404; bad cursors return 400.
- New cross-host read-only protocol: `/hello.features` and `/sessions` add `chorusWatch: true`; the peer HTTP server gains `GET /chorus/activity`, `GET /chorus/activity/stream` (SSE) and `GET /chorus/transcript`, protected by the existing Bearer token plus `from` + `fromSession`, which must identify a `peer` member of the same group on the serving host (the transcript's `sessionId` must be one of that host's local members of the group). Missing/invalid group or caller → 400/403/404, never falling back to another group/session. Peers without `chorusWatch` are shown as unsupported and are never asked for a stream.
- Upstream watch streams are shared per (group, peer), reconnected with 1/2/5/10 s backoff carrying `Last-Event-ID`, and fanned out to local dashboard subscribers with a 250 ms coalescing window. Limits: 32 downstream panel streams per host, 64 upstream streams per host, one upstream stream per (group, peer). If the dashboard stream fails, the page falls back to 5 s polling of `/chorus/activity` while visible; polling pauses when the tab is hidden. `GET /api/dsh-whaleharmony/chorus` now caches `/hello` probes for 5 s with one in-flight request.
- New `chorus-watch.js` helper module (pure validation, transcript windowing, SSE frame formatting) and `tests/chorus-dashboard.mjs` (state machine, transcript rules, authorization, panel/peer endpoints and SSE snapshot/update fan-out).
- `client.js`: registers the new Chorus page and sidebar icon, plus a zh/en Client locale dictionary.

### Changed

- `package.json`: version `1.1.0`; `files` includes `chorus.js`, `chorus-state.js` and `chorus-watch.js`; `scripts.test` runs `api`, `local`, `topics`, `chorus` and `chorus-dashboard`.
- `README.md` / `README.zh-CN.md` / `docs/PROTOCOL.md`: document Chorus groups, `peer_broadcast`, `groupId`, `features.chorus`, the dashboard page, `features.chorusWatch`, the read-only watch endpoints and SSE events, the dual-host group configuration requirement and current limitations.
- `/hello.features` now also advertises `chorus` and `chorusWatch`; older additive fields are unchanged. Protocol stays **2**.

### Compatibility

- Existing 1:1 tools, links, topics, blocked retention, `peer_local` and outbox semantics are unchanged. `groupId` and the new fields are additive; old peers ignore them. Group broadcast requires both hosts to configure the same group id/members; there is no group membership synchronization or server.
- Group names do not carry `createdBy`; audit traces can be added in a later phase if needed. Groups do not combine with `topicId` in this release. 1.1.0 ships both Chorus phases together: groups/broadcast (phase 1) and the read-only dashboard/SSE watch (phase 2). Dashboard output is read-only and truncated; reasoning never leaves the host.
- Supported DSH range is unchanged: `>=0.4.0-rc.1 <0.5.0`.

### Tests

- `tests/api.mjs` 57/57, `tests/local.mjs` 33/33, `tests/topics.mjs` 10/10, `tests/chorus.mjs` 5/5, `tests/chorus-dashboard.mjs` 7/7 (node:test cases; multiple assertions each). Both Chorus suites were also run against the earlier tree as a red baseline and failed before the implementation. The 1.1.0 tree was reviewed in two tiers (internal code review plus independent external QA) before release.

### Fixed

- Transcript and preview extraction now reads real `user/message` events, whose `data` is the UserMessage itself (`data.content`; DSH 0.4.x has no `data.message`). A legacy nested `data.message.content` shape is still accepted. The older `/api/dsh-whaleharmony/transcript` reader had the same shape bug and is fixed too. Test fixtures now use the real shape. Known behavior: when the persistence `stat()` reports no `eventCount`, the recent-window read falls back to reading the whole session log (returned output is still bounded to 20 segments / 64 KB).

### Upgrade notes

- Restart DSH after upgrading (modules are cached per URL).
- Both hosts need 1.1.0 for group broadcast. Configure the same group id and matching members on both hosts (each host keeps its own `chorusGroups`); a remote member needs `features.chorus` and `features.directed`.
- Local group recipients require `localEnabled: true`; without it those recipients are reported as failed with `E_CHORUS_LOCAL_DISABLED` while remote recipients can still be delivered.
- The Chorus page reads through same-origin SSE (`/api/dsh-whaleharmony/chorus/stream`). If a reverse proxy sits in front of DSH, allow `text/event-stream` and disable response buffering for that path.
- For remote members to show status, both hosts must run 1.1.0 and configure the same group id/members; the viewing host also needs at least one local member session in that group.

## 1.0.2 — 2026-12-28

### Changed

- README (English and Chinese): added an Acknowledgements section thanking [`tonyzdev/dsh-session-messaging`](https://github.com/tonyzdev/dsh-session-messaging) (MIT), whose same-host session messaging inspired the optional `peer_local` fast lane. Documentation only; no code change.

## 1.0.1 — 2026-12-28

Documentation and metadata patch; no runtime behavior change.

### Changed

- `engines.dsh` corrected to `>=0.4.0-rc.1 <0.5.0`. It covers DSH 0.4.0-rc.1 (the host it was tested on), the 0.4.0 final release and the 0.4.x line; DSH 0.5.0 and later need an `engines` update. The older range (`>=0.2.2-rc.1 <0.3.0 || 0.4.0-alpha.1 || 0.4.0-rc.1`) was inherited from older releases of the previously named dsh-peer and did not match what this release was built and tested for.
- README: added a Simplified Chinese translation (`README.zh-CN.md`) with a language switcher; fixed the DSH requirement row, whose `||` characters were splitting the Markdown table; the DSH range text now matches `engines.dsh`.
- README: the GitHub release `.tgz` is packed for `dsh plugin add` / `pnpm` (no `package/` top-level directory, so `npm install <tgz>` does not accept it); noted in Install.
- README / this file: `/message` `topicId` validation wording now matches the code — non-string, empty after trim, or over 128 characters → `400 E_TOPIC_BAD`; any other string that is not a known topic → `404 E_TOPIC_UNKNOWN`.

### Fixed

- `client.js`: a comment example containing a real short session-id prefix was replaced with a synthetic one (`session-00000001`); comment only, no behavior change.
- `tests/local.mjs`: case-insensitive workspace-path aliases are now built only on Windows (`process.platform === 'win32'`). On case-sensitive filesystems (Linux/macOS), where `WS1.toUpperCase()` is a different, non-existent directory, the old fixture made two tests fail (31/33); with the fix the suite passes 33/33 on every platform. No product code changed.

## 1.0.0 — 2026-12-28

The first public release of **dsh-WhaleHarmony**. Project renamed to WhaleHarmony; the package name is `dsh-whaleharmony`, the repository is `ztan4706/dsh-WhaleHarmony`, the plugin export name is `dsh-whaleharmony`, the client module loader id is `dsh-whaleharmony`, and the fresh-install `cordis.patch.yml` entry uses `id: dsh-whaleharmony` / `name: dsh-whaleharmony`. The panel API prefix moved to `/api/dsh-whaleharmony` (server registration, client fetches and tests updated).

### Added — topics (reply routing)

- New `peer_topic` tool (`list` / `create` / `rebind` / `close`) with `additionalProperties: false` and `required: ["action"]`.
  - `create` binds one configured peer and one local top-level session (default: the calling session) to a fresh `topic-<uuid>` (122 random bits, no session/path/role encoded). The session must be live, top-level, not a subagent, and its canonical cwd must be inside `settings.allowWorkspaces` (realpath + case-normalized).
  - `list` returns topics with `closedAt` and `pendingBlocks`, optionally filtered by `peer`.
  - `rebind` updates the binding, re-targets and resumes that topic's blocked jobs and returns `{ ok: true, topic, resumed: N }`; invalid targets are refused without touching the binding; rebinding to the same session is idempotent.
  - `close` sets `closedAt`; it returns `E_TOPIC_PENDING` (and does not close) while undelivered blocked jobs of the topic remain.
  - Stable error codes: `E_TOPIC_BAD_ARGS`, `E_TOPIC_UNKNOWN`, `E_TOPIC_CLOSED`, `E_TOPIC_FORBIDDEN`, `E_TOPIC_PENDING`, `E_TOPIC_LIMIT` (plus `E_TOPIC_LOCKED` if the store cannot be locked). The tool never writes `settings.json`.
- New `topics.js` module: topic id generation/validation, whole-document shape validation, pure lookup/update helpers and error-code constants (Node built-ins only).
- `topics.json` in `$DSH_HOME/storages/dsh-peer/topics.json` with `{ version: 1, topics: { "topic-<uuid>": { peer, localSessionId, workspace, createdAt, updatedAt, closedAt } } }`; file lock + temp file + atomic rename; corrupt JSON is backed up as `topics.json.corrupt-<ts>` and the table starts empty; limit of 500 entries including closed ones (`E_TOPIC_LIMIT`, no eviction).
- `GET /hello`: `features.topics: true`; `/hello.peer` is `dsh-whaleharmony` (protocol stays 2).
- `POST /message`: optional `topicId` (trimmed, non-empty, ≤128 characters). `route` + `topicId` → `400 E_ROUTE_AMBIGUOUS`. Topic validation runs before dedupe and rate limiting and never falls back to link/pin: non-string / empty / over-128 `400 E_TOPIC_BAD` → unknown `404 E_TOPIC_UNKNOWN` → closed `410 E_TOPIC_CLOSED` → `from` is not the topic's peer `403 E_TOPIC_FORBIDDEN` → archived target `409 E_TOPIC_TARGET_ARCHIVED` or otherwise invalid target `403 E_TOPIC_FORBIDDEN`. Failures write one `route-rejected` audit row only: no seen entry, no quota, no inbox item, no delivery. Success returns `route: { source: "topic", target }` and records `routeSource: "topic"`, `resolvedSession`.
- `peer_send.topicId`: the message and outbox entry carry the value; retries keep the same message id. Before any POST the sender checks `/hello.features.topics === true`: explicitly unsupported → local `E_TOPIC_UNSUPPORTED` with zero POSTs; offline/unknown → outbox (with `topicId`), and every retry re-checks `/hello`; a peer that turns out old gets a dead letter with `phase: "topic-unsupported"` and is never sent bare or downgraded.
- A topic owner forwards its ticket with `topicEcho: true` (added by `peer_send` when the topic is bound locally): the receiving peer does not own that topic and delivers the message through its normal route, keeping the `topicId` in the inbox item and injected prompt so its agent can reply with it. A plain unknown `topicId` is still `404 E_TOPIC_UNKNOWN`.
- Incoming messages with a `topicId` are injected with the fixed guide `Topic: <topicId>。回复：peer_send 带 topicId="<topicId>"；这是新业务，可新开 chain / hop=1，不必沿用原 chain。` — no hop+1 / limit advice. Messages without `topicId` keep the previous guide text (the internal-channel wording was replaced with "a shared directory or handoff document").
- `inbox` items and `GET /messages` carry the optional `topicId`.

### Added — retained (blocked) deliveries and delivery status

- `delivery-queue.json` jobs may carry `topicId`, `status` (`"blocked"` only; queued is the default and omitted), `blockedReason`, `blockedAt`, `attempts`. Legacy entries without the new fields load as queued.
- When delivery hits `peer_target_archived`, the job is kept and marked `status: "blocked"`, `blockedReason: "target-archived"`, `blockedAt`, `attempts`; `delivery.jsonl` records `ok: false, phase: "target-archived", retained: true` (plus `topicId` when present); the topic is never deleted. Jobs without a topic are retained and visible too, and are never auto-rerouted.
- `pump` picks the first job whose `status !== "blocked"`: a blocked head never wedges later queued jobs. Startup recovers queued jobs only; blocked jobs stay until a human rebinds or re-sends.
- `peer_topic rebind` moves the topic's blocked jobs to queued (clearing the blocked fields and pointing them at the new session) and pumps. If the new target is archived before delivery the job becomes blocked again — no loss and no second success record.
- `delivery.jsonl` / delivery audit gain optional `topicId` and `retained`; old rows are unchanged.
- `peer_inbox`: each item keeps its old fields and adds `topicId` (or `null`) and `delivery`: the latest `delivery.jsonl` record for that message as `{ ok, phase, at, retained }`, or `null` when there is none.

### Compatibility

- Tool names (`peer_send`, `peer_list`, `peer_pin`, `peer_link`, `peer_discover`, `peer_inbox`, `peer_set_defaults`, `peer_local`), `settings.links` / pin semantics, the data directory `$DSH_HOME/storages/dsh-peer/*`, the message marker `<!-- dsh-peer:<id> -->`, and the discovery/protocol keys `dshPeer` are kept. Protocol is still 2.
- The same-host `peer_local` relay header now says `via WhaleHarmony`; its structure is unchanged. `/hello.peer` is `dsh-whaleharmony`.
- Supported DSH range: `>=0.4.0-rc.1 <0.5.0` — covers DSH 0.4.0-rc.1, the 0.4.0 final release and the 0.4.x line; DSH 0.5.0 and later need an `engines` update. (Corrected in 1.0.1; 1.0.0 shipped the inherited range.)

### Changed

- `package.json`: name `dsh-whaleharmony`, version `1.0.0`, no `private` flag, repository/homepage/bugs point at `ztan4706/dsh-WhaleHarmony`, `files` includes `topics.js` (and `CHANGELOG.md`), `scripts.test` runs `tests/api.mjs && tests/local.mjs && tests/topics.mjs`, engines as above.
- Public documentation rewritten for the public tree: README, this changelog, `docs/PROTOCOL.md`, `docs/DETAIL.md`, `SECURITY.md`, `CONTRIBUTING.md`, issue/PR templates, `examples/config.yml`, `cordis.patch.yml`, locale files, MIT license (copyright holder `ztan4706`). Internal design documents were removed and test fixtures use generic hosts/workspaces/synthetic sessions.

### Tests

- `tests/api.mjs`: 57/57 PASS (renamed API prefix, features and fixtures updated).
- `tests/local.mjs`: 33/33 PASS (relay wording updated).
- `tests/topics.mjs` (new, node:test/assert): 10/10 PASS covering topic lifecycle, the two-instance reply loop, multi-topic isolation, fail-closed validation, capability negotiation, guide text, persistence and limits, blocked retention/pump behavior, rebind exactly-once across a restart, and `peer_inbox` delivery status. Run against the unmodified 0.11.0 code as a red baseline: 10/10 failed.

### Upgrade notes

- Restart DSH after installing/upgrading (modules are cached per URL).
- When migrating a profile from `dsh-peer`, change the dependency and `dsh.profile.bundles` entry and the `cordis.patch.yml` entry `id`/`name` to `dsh-whaleharmony`; keep the `config` block and the data directory unchanged.
- Both peers need 1.0.0 for the topic loop. Sending a topic to a peer that does not advertise topics fails with `E_TOPIC_UNSUPPORTED` instead of being delivered silently.
