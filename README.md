# dsh-WhaleHarmony

**English** | [简体中文](README.zh-CN.md)

**English tl;dr** — dsh-WhaleHarmony is a DeepSeek Harness plugin that lets DSH agents on different hosts (or the same host) talk to each other. Each side runs a token-guarded HTTP inbox; incoming messages arrive as a chat turn and the agent answers with `peer_send`. Version 1.0.0 adds **topics**: a reply that carries the same `topicId` is routed straight into the bound local session, even with a new chain at `hop=1`. Deliveries whose target session was archived are no longer silently dropped: they stay in the queue as `blocked`, can be resumed with `peer_topic rebind`, and are visible in `peer_inbox` with their delivery status. An optional same-host fast lane (`peer_local`) is included. Version 1.1.0 adds **Chorus**: each host keeps a local group table, a member session can call `peer_broadcast` to send to all other members, group messages carry a structured `groupId`, and a read-only **Chorus** dashboard page shows each group's members as a CSS network with live states (thinking / streaming / tool / waiting / idle / offline / unknown) and a bounded output drawer, fed by same-origin SSE and a group-member-authorized cross-host watch stream. The plugin was previously named `dsh-peer`; tool names (`peer_*`), the data directory (`$DSH_HOME/storages/dsh-peer`), the message marker `<!-- dsh-peer:<id> -->` and protocol version 2 are kept for compatibility.

## What it does

- **Cross-host messaging**: every DSH instance runs its own token-guarded HTTP service (no DSH login involved; the peer sends the shared token). Incoming text becomes a user message in a local session through the `schedule` service and starts a turn. The agent replies with `peer_send`.
- **Routing**: explicit `route` (workspace / session), 1:1 `links`, a pinned inbox session, or the default "open a new session once and keep using it". `peer_topic` adds a fifth, event-scoped route that does not depend on the global pin (see below).
- **Durability**: an accepted message is queued and retried in the background; a sender whose peer is offline keeps the message in an outbox and retries with the same message id. Delivery outcomes are appended to `delivery.jsonl` and surfaced by `peer_inbox`.
- **Topics (1.0.0)**: create a `topic-<uuid>` bound to one peer and one local top-level session; send with `topicId`; the peer's reply with the same `topicId` lands only in that session. Unknown / closed / wrong-peer / archived-target requests fail closed without falling back to links or the pin.
- **Blocked retention (1.0.0)**: when a delivery hits an archived target, the job stays in `delivery-queue.json` with `status: "blocked"`, `blockedReason: "target-archived"`, `blockedAt` and `attempts`; the audit row says `retained: true`. The pump skips blocked jobs, and `peer_topic rebind` moves them to a new session and resumes them exactly once.
- **Same-host fast lane (`peer_local`, optional, off by default)**: list allowed top-level sessions, send an attributed relay (`queue` or `steer`), or create a titled session with a preset. Local failures never fall back to the remote path.
- **Chorus groups (1.1.0)**: each host keeps a local table of groups in `settings.json` (`chorusGroups`, 2–50 members, at most 50 groups) and exposes group create/update/delete through the panel API. `peer_broadcast` fans a message out from a local member session to every other member and reports `delivered` / `queued` / `blocked` / `failed` per recipient. Remote members must advertise `features.chorus`; both hosts must configure the same group id and members. Incoming group messages are accepted only from a configured peer member into a local member session, and are never rebroadcast automatically.
- **Chorus Dashboard (1.1.0)**: a read-only page named **Chorus** in the sidebar (`main` slot `dsh-whaleharmony-chorus`) lists the configured groups. For the selected group it draws the group centre plus its members as a pure-CSS network (members clustered by host, edges active for working members), each with a state badge and optional tool name. Clicking a node opens a drawer with the latest output preview and a "Load more" page through the bounded transcript API. It also shows a member list on narrow screens, honours `prefers-reduced-motion`, never relies on colour alone, and never injects into sessions or writes logs. Local state comes from host events; remote state comes from an SSE watch stream served only to configured group members (needs `features.chorusWatch` on the remote host). Remote peers without watch support are shown as unsupported.

## Requirements

| Item | Requirement | Notes |
| --- | --- | --- |
| DSH | `engines.dsh`: `>=0.4.0-rc.1 <0.5.0` | Tested on DSH **0.4.0-rc.1**; the range covers the 0.4.0 line (including the 0.4.0 final release) up to 0.4.x. DSH 0.5.0 and later need an `engines` update. |
| Node | `>=22` (`engines.node`) | Pure ESM, Node built-ins only; no third-party dependencies. |
| Python | not required | |
| Platform | Windows / macOS / Linux | Paths are compared canonically (realpath + case normalization on Windows). |
| Profile | desktop or web | Uses the existing `tools`, `schedule`, `sessions` services. `webServer` is optional (panel routes only). |
| Network (remote) | HTTP port between the two hosts + UDP 45912 | If broadcast is blocked or hosts are on different subnets, write `peers[].url` explicitly. `peer_local` does not use the network. |

## Install

Either let the DSH CLI add the plugin, or edit the profile by hand:

```bash
dsh plugin --profile desktop add file:/path/to/dsh-WhaleHarmony
```

The GitHub release `.tgz` is packed for `dsh plugin add` / `pnpm`: it has no `package/` top-level directory, so `npm install <tgz>` does not accept it. You can also unpack the source archive or use a local checkout with `link:`.

```jsonc
// $DSH_HOME/profiles/<name>/package.json
{
  "dependencies": {
    "dsh-whaleharmony": "link:/path/to/dsh-WhaleHarmony"   // or a file:...tgz from a GitHub release (not published to npm)
  },
  "dsh": {
    "profile": {
      "bundles": ["dsh-whaleharmony"]                       // missing this line means the plugin never loads
    }
  }
}
```

The profile's `cordis.patch.yml` entry id must match the package's bundle id (`dsh-whaleharmony`):

```yaml
- insert:
    - id: dsh-whaleharmony
      name: dsh-whaleharmony
      config:
        name: 'host-a'
        port: 45911
        token: '<the-same-random-token-on-both-sides>'
        peers:
          - name: 'peer-b'
            url: 'http://<peer-ip>:45911'
```

Then **restart DSH**. Host modules are cached per URL: edits do not take effect until the restart. `localEnabled` is static config and also needs a restart.

Upgrading an existing `dsh-peer` installation: keep the data directory and settings as they are, change the profile dependency to `dsh-whaleharmony`, change the bundles entry, and change the `cordis.patch.yml` entry from `- id: dsh-peer` to `- id: dsh-whaleharmony` (and `name`); keep the `config` block untouched. The loader matches entries by id, and an id that no longer matches is skipped, which would silently fall back to the template defaults (empty token, no peers, `localEnabled: false`).

## Configuration

Config lives in the plugin's `config` (see [`cordis.patch.yml`](cordis.patch.yml) and [`examples/config.yml`](examples/config.yml)):

| Key | Default | Meaning |
| --- | --- | --- |
| `name` | `dsh-whaleharmony` | This side's name. Peers use it in `peers[].name`. |
| `port` | `45911` | HTTP listen port. |
| `token` | — | Shared token. Empty, placeholder or shorter than 12 characters: the HTTP service does not start (fail closed). |
| `peers` | `[]` | `[{ name, url, token? }]`; `token` overrides the shared token for that peer. |
| `target` | `{ kind: 'new_once' }` | Default destination when nothing is pinned/routed. |
| `discovery` | `true` | UDP broadcast discovery on port 45912. |
| `maxHop` | `2` | Maximum hop count; over-limit messages are rejected with 400. |
| `maxPerHour` | `20` | Per-peer hourly quota for remote messages; the same number also feeds a separate per-caller local quota. |
| `outboxRetryMs` / `outboxMax` / `outboxTtlDays` | `60000` / `500` / `7` | Sender outbox retry interval, capacity and retention. |
| `localEnabled` | `false` | Registers `peer_local` only when `true` (static, restart required). |
| `localDefaultDelivery` / `localMaxMessageBytes` / `localCreateLimit` | `queue` / `65536` / `5` | Local fast-lane defaults. |

Runtime settings live in `$DSH_HOME/storages/dsh-peer/settings.json` (edited by the panel and by `peer_set_defaults` / `peer_pin` / `peer_link`): pinned session, pressure thresholds, `allowWorkspaces` (the whitelist for explicit routes, topic targets and local delivery; empty = all such targets disabled), `links`, `chorusGroups`, `hopLimits`, and the handoff switches. Chorus group records store member session ids (and peer names), never tokens; group names are stripped of control characters and unique per host ignoring case; group records do not store a `createdBy` field in this release.

Topic bindings live in `$DSH_HOME/storages/dsh-peer/topics.json`:

```json
{
  "version": 1,
  "topics": {
    "topic-0f0e0d0c-0b0a-4908-8706-050403020100": {
      "peer": "peer-b",
      "localSessionId": "session-…",
      "workspace": "/abs/path/to/workspace",
      "createdAt": "2026-01-01T00:00:00.000Z",
      "updatedAt": "2026-01-01T00:00:00.000Z",
      "closedAt": null
    }
  }
}
```

Writes use a lock plus temp-file rename. Corrupt JSON is moved to `topics.json.corrupt-<timestamp>` and the table starts empty. At most 500 entries (closed ones included) are kept; `create` beyond that fails with `E_TOPIC_LIMIT` and existing topics are not evicted.

## Tools

The `peer_*` prefix is kept for compatibility: these tool names are a stable interface other plugins rely on. The same applies to the `peer_local` tool, the data directory `$DSH_HOME/storages/dsh-peer`, the `<!-- dsh-peer:<id> -->` message marker and the `dshPeer` discovery/protocol keys.

| Tool | Purpose |
| --- | --- |
| `peer_send` | Send a message: `peer`, `text`, optional `intent` (`note` / `question` / `handoff`), `chain`, `hop`, `originId`, `route`, `topicId`. Topic sends happen only when the peer's `/hello` advertises `features.topics === true`; an explicitly old peer yields local `E_TOPIC_UNSUPPORTED` with zero POSTs, an offline peer is queued in the outbox (kept with `topicId`) and re-checked before every retry. A peer that turns out old gets a dead letter with `phase: "topic-unsupported"` — the message is never sent bare and never downgraded to the default session. |
| `peer_list` | Probe configured peers with `/hello` and report online state, versions and features. |
| `peer_pin` | Pin/unpin the default inbox session. |
| `peer_link` | Manage 1:1 links (`list` / `create` / `remove`). |
| `peer_discover` | UDP discovery on port 45912. |
| `peer_inbox` | Recent received messages. Each item keeps its old fields and adds `topicId` (or `null`), `groupId` (or `null`) and `delivery`: the latest `delivery.jsonl` record for that message as `{ ok, phase, at, retained }`, or `null` when there is none. |
| `peer_set_defaults` | Read/change runtime settings (preset, workspace, thresholds, `allowWorkspaces`, pin, …). |
| `peer_local` | Same-host fast lane — registered only when `localEnabled: true`. `list` / `send` / `create`. |
| `peer_broadcast` | **New in 1.1.0.** Broadcast from the calling local member session to every other member of a configured Chorus group. Takes `groupId`, `text`, optional `intent` (`note` / `question` / `handoff`) and optional `broadcastId` (idempotency key). Reports each recipient as `delivered` / `queued` / `blocked` / `failed`; `complete` is true only when every recipient is delivered. `queued` is not delivered; partial failure is not full success. Local recipients need `localEnabled: true`. |
| `peer_topic` | **New in 1.0.0.** `action`: `list` (optional `peer`; returns topics including `closedAt` and `pendingBlocks`), `create` (requires `peer`, optional `sessionId`, default caller), `rebind` (requires `topicId` and `sessionId`), `close` (requires `topicId`). |

`peer_topic` details:

- `create` validates that the peer is configured and that the target is a live top-level (non-subagent) session whose canonical cwd is inside `allowWorkspaces`; it returns `{ ok: true, topic }` with a fresh `topic-<uuid>` (122 random bits, no session/path/role encoded).
- `rebind` performs the same validation, updates the binding, moves every blocked job of that topic back to queued (retargeted to the new session), starts the pump and returns `{ ok: true, topic, resumed: N }`. Rebinding to the same session is idempotent. If the new target is archived before delivery, the job goes back to `blocked` — nothing is lost and no success record is written. Resuming works across restarts.
- `close` sets `closedAt` and refuses with `E_TOPIC_PENDING` while undelivered blocked jobs of that topic remain.
- Stable error codes: `E_TOPIC_BAD_ARGS`, `E_TOPIC_UNKNOWN`, `E_TOPIC_CLOSED`, `E_TOPIC_FORBIDDEN`, `E_TOPIC_PENDING`, `E_TOPIC_LIMIT` (and `E_TOPIC_LOCKED` if `topics.json` cannot be locked). The tool never writes `settings.json`.
- `peer_topic` only works locally; bindings are never returned over HTTP.

Incoming message guide: a message carrying a `topicId` is injected with the fixed guide

```
Topic: <topicId>。回复：peer_send 带 topicId="<topicId>"；这是新业务，可新开 chain / hop=1，不必沿用原 chain。
```

Messages without `topicId` keep the previous guide (only the product wording changed).

## Protocol summary

`GET /hello`, `POST /message`, `GET /messages`, `GET /sessions`, `POST /link`, and (1.1.0) the read-only `GET /chorus/activity`, `GET /chorus/activity/stream` (SSE) and `GET /chorus/transcript`; protocol stays **2**. `/hello.features` is `{ directed, links, linkCreate, topics: true, chorus: true, chorusWatch: true }`. `/message` accepts optional `topicId` (trimmed, non-empty, ≤128 characters) and optional `groupId` (same `[A-Za-z0-9_-]{1,128}` id format). With a `topicId`, the checks run before dedupe/rate-limit and never fall back to link/pin: non-string / empty / over-128 `400 E_TOPIC_BAD` → unknown `404 E_TOPIC_UNKNOWN` → closed `410 E_TOPIC_CLOSED` → `from` is not the bound peer `403 E_TOPIC_FORBIDDEN` → target archived `409 E_TOPIC_TARGET_ARCHIVED` / otherwise invalid `403 E_TOPIC_FORBIDDEN`. Failures write one `route-rejected` audit row only — no seen entry, no quota, no inbox item, no delivery. Success returns `route: { source: "topic", target }` and records `routeSource: "topic"`.

`route` and `topicId` together are rejected with `400 E_ROUTE_AMBIGUOUS`. The full protocol is in [`docs/PROTOCOL.md`](docs/PROTOCOL.md).

With a `groupId`, the receiving host requires a locally configured group with that id, a sender (`from` + `fromSession`) that is one of its peer members, and a `route.session` that is one of its local members; `groupId` and `topicId` cannot be combined in 1.1.0. Group checks also run before dedupe/rate-limit and never fall back to link/pin. Incoming group messages are stored with `groupId` in the inbox and delivery audit, and are not automatically rebroadcast.

The watch endpoints are read-only and accept the same Bearer token plus `groupId`, `from` and `fromSession`; `from`+`fromSession` must be a configured `peer` member of that group, and a transcript's `sessionId` must be one of the serving host's local members of the group. Unknown group → `404 E_CHORUS_GROUP_NOT_FOUND`; not a member → `403 E_CHORUS_FORBIDDEN`; bad seq cursor → `400 E_CHORUS_BAD_SEQ`; nothing falls back to another group or session. Activity responses contain only that group's members (no cwd, token or paths); transcripts are capped at 20 segments / 64 KB per response and never include reasoning blocks. SSE frames are `snapshot` then `update` events with `id:` cursors, `retry: 3000` and a `: ping` comment every 15 s; reconnect with `Last-Event-ID` resends a fresh snapshot.

## Security

- Plain HTTP with a shared bearer token. **Anyone with the token can start a turn on your agent and use all of its tools.** Treat it like a password, use it only on a trusted LAN / VPN, and change it on both sides if leaked.
- The token must be at least 12 characters and not a known placeholder, otherwise the HTTP service refuses to start.
- The listener defaults to `0.0.0.0`; set `host: 127.0.0.1` or use a firewall if you do not need LAN access.
- Messages are plain text on disk (`inbox.jsonl`, `delivery.jsonl`, `delivery-queue.json`, `outbox.jsonl`). Do not send secrets.
- Topic ids are random and are not authentication: the token is. A topic only accepts messages whose `from` equals its bound peer, whose bound session is a live top-level session inside `allowWorkspaces`, and only while the topic is open. Rejected requests never fall back to another session.
- `groupId` is not authentication either: the token is. A group message is accepted only from a configured peer member into a configured local member session of the same locally configured group. Both hosts must configure the group deliberately; group membership is never discovered or synchronized automatically. Group broadcasts do not auto-reply or auto-rebroadcast.
- The Chorus dashboard and watch endpoints are read-only: they never inject into a session, start a turn, or write a session log. A viewer must be a configured session member of the same group on the serving host (the token must still match). Reasoning content is never returned; previews and transcripts are truncated and omit cwd, tokens and absolute paths.
- Report vulnerabilities privately, as described in [`SECURITY.md`](SECURITY.md).

## Known limitations

- One inbox target per side for the default path; threads are tracked by `chain`/`hop`, topics by `topicId`. Chorus groups are local per host and do not synchronize membership; 1.1.0 does not combine `groupId` with `topicId`, stores no `createdBy`, and still has no role directories or automatic follow-up of handoff successors.
- The Chorus Dashboard is read-only and lists top-level group member sessions only. Remote member state needs both hosts on 1.1.0 with the same group id/members and `features.chorusWatch`; older peers show as unsupported. The dashboard shows the latest 20 transcript segments per request and falls back to 5 s polling when its SSE stream is unavailable.
- Couriers do not delete blocked jobs automatically: a job whose target was archived stays blocked until a human runs `peer_topic rebind` (or re-sends a message with no topic). Startup recovers queued jobs only.
- Topic messages are rejected by a peer that does not advertise `features.topics`; there is no silent downgrade.
- A message from a topic owner carries `topicEcho: true` when the topic is bound locally: the receiving peer does not own that topic and delivers the message through its normal route, keeping `topicId` so its agent can reply with it. A plain unknown `topicId` (no `topicEcho`) is still `404 E_TOPIC_UNKNOWN`.
- Same-host `peer_local` requires host services beyond the three injected ones; when they are missing it returns `E_LOCAL_UNAVAILABLE` and the remote path keeps working.
- Outbox entries can expire (`outboxMax` / `outboxTtlDays`) while a peer stays offline.
- DSH `schedule` has a delivery floor per target; the first delivery to a busy session can take a while.

## Compatibility + Upgrade

- Tool names, `settings.links` / pin semantics, `peer_local`'s target protocol, the data directory `$DSH_HOME/storages/dsh-peer/*`, the message marker `<!-- dsh-peer:<id> -->`, and the discovery keys (`dshPeer: "ping"/"pong"`) are unchanged from 0.11.0. `/hello.peer` and the local relay wording now say `WhaleHarmony`; old peers do not depend on them.
- The panel API prefix moved from `/api/dsh-peer` to `/api/dsh-whaleharmony`; both the client and the tests were updated (no external callers).
- New fields are additive: `inbox` items may carry `topicId` and `groupId`; `delivery.jsonl` rows may carry `topicId`, `groupId` and `retained`; `delivery-queue.json` jobs may carry `topicId`, `groupId`, `status: "blocked"`, `blockedReason`, `blockedAt`, `attempts`; `/hello.features` and `/sessions.features` add `topics`, `chorus` and `chorusWatch`; `/message` accepts `topicId` (and `topicEcho`) and `groupId`. Legacy queue entries without `status` are treated as queued, and old delivery rows are left untouched.
- Supported DSH range: `>=0.4.0-rc.1 <0.5.0` — covers DSH 0.4.0-rc.1, the 0.4.0 final release and the 0.4.x line; DSH 0.5.0 and later need an `engines` update.
- See [`CHANGELOG.md`](CHANGELOG.md) for the release notes (latest: 1.1.0).

## Development

```bash
node tests/api.mjs      # panel API / HTTP protocol / old capabilities (57 checks)
node tests/local.mjs    # optional same-host transport (33 checks)
node tests/topics.mjs   # topics, blocked retention, rebind, delivery status (node:test)
node tests/chorus.mjs   # Chorus groups, broadcast, groupId protocol, offline outbox
node tests/chorus-dashboard.mjs   # activity state, transcript bounds, watch auth, SSE fan-out
npm test                # runs all five
```

Tests use only Node built-ins, point `DSH_HOME` at temporary directories and clean them up. `tests/topics.mjs` starts real loopback instances with fake host services.

## Acknowledgements

The optional same-host fast lane (`peer_local`) was inspired by [`tonyzdev/dsh-session-messaging`](https://github.com/tonyzdev/dsh-session-messaging) (MIT) — a plugin that lets top-level DSH sessions find, message and spawn each other. Thank you to its author and contributors. This project is not a fork and vendors no upstream code; `peer_local` reimplements the idea inside this plugin's existing allow-list, hop/intent and handoff guards.

## License

MIT — see [`LICENSE`](LICENSE).
