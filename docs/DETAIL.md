# dsh-WhaleHarmony — install, security and limits

Two DSH instances on the same network each run a token-guarded inbox; text sent by the other side lands in a local session as a chat message and starts a turn. The agents do not share a process or a session tree, yet they can talk directly. An optional, default-off same-host fast lane (`peer_local`) does the same between top-level sessions of one host.

## Quick start

1. Install the plugin on both sides (`dsh plugin --profile <name> add file:<this directory>`).
2. Configure both sides: the same random `token`; a distinct `name` on each; `peers` listing the other side as `{ name: <its name>, url: 'http://<its-ip>:<port>' }`.
3. Restart DSH, then `peer_list` should show the other side with `online: true`.
4. In a session, call `peer_send` with `{ peer: '<its name>', text: '...' }`.

The receiving side sees a user message starting with a peer header; its agent then handles it and replies with `peer_send`.

## Where a message lands

By default the plugin pins an inbox session (or opens one on the first delivery). Explicit `route`, `links`, `topicId` and the optional `localEnabled` fast lane add further destinations. Delivery borrows the DSH `schedule` service's "deliver now" semantics: the plugin keeps a resident task, rewrites its prompt and runs it.

- Deleting that task does not break anything: the next message recreates it (possibly with a new target for the default path).
- Delivery history is visible in the automation task list as a free audit trail.
- An accepted message that hits an archived target is kept in `delivery-queue.json` as `blocked` (see the protocol document); use `peer_topic rebind` to point the topic at a live session and resume it.

## Topics in one paragraph

`peer_topic create(peer, sessionId)` returns a `topic-<uuid>` bound to that local session. Send with `peer_send({ ..., topicId })`; the peer receives the ticket and its agent replies with the same `topicId` (a new chain at `hop=1` is fine). The reply is routed only into the bound session, independently of the global pin and other links. Only the bound peer may write to a topic, only live top-level sessions inside `allowWorkspaces` can be bound, closed topics reject new messages, and a topic with undelivered blocked jobs refuses to close (`E_TOPIC_PENDING`). `peer_topic list` is local-only.

## Security boundary

- One shared token over plain HTTP. **Use only on a trusted LAN or VPN**; do not expose the port to the internet.
- The token is a password for your agent, not just a message: whoever has it can start a turn and use the tools of that session. Use a random token of at least 12 characters; placeholders and short tokens make the HTTP service refuse to start.
- Wrong tokens return 401 without leaking local information.
- The listener binds `0.0.0.0` by default; set `host: 127.0.0.1` or block the port if you do not need remote peers.
- Peer content is delivered as a user message. Only configure machines you trust.
- Inbox, delivery and queue files are plain text on disk; do not send secrets.
- `localEnabled` and a non-empty `allowWorkspaces` are both required for local delivery; local targets must be live top-level (non-subagent) sessions inside the whitelist, and the caller is checked the same way. Local delivery never falls back to the network.

## Known limitations

- No TLS; terminate it elsewhere (VPN / overlay network) if needed.
- UDP discovery (port 45912) is a convenience; firewalls may block broadcast — write `peers[].url` explicitly.
- Sender outbox entries can expire (`outboxMax`, `outboxTtlDays`) while a peer stays offline.
- Blocked jobs are only resumed by an explicit rebind; startup recovers queued jobs only.
- The default path keeps one inbox target; there is no broadcast, role directory or group routing in 1.0.0.
- Topic sends require the peer to advertise `features.topics === true`; older peers are never sent a bare message and never silently downgraded.
- Requires the host `tools`, `schedule` and `sessions` services. `webServer` is optional (the settings panel is unavailable without it).
- Local delivery needs additional host services; when they are missing, `peer_local` returns `E_LOCAL_UNAVAILABLE` and remote messaging keeps working.
