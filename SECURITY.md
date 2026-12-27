# Security policy

## Reporting a vulnerability

**Do not open a public issue.** Use GitHub's private vulnerability reporting (Security → Report a vulnerability) on the repository, or contact the maintainer privately.

Please include:

- plugin version (the `version` field of `/hello`) and DSH version;
- steps to reproduce, expected result, actual result;
- relevant logs (**remove tokens, internal addresses and session content first**).

## Attack surface we acknowledge

| Surface | Current state | Recommendation |
| --- | --- | --- |
| No TLS | plain HTTP | use only on a trusted LAN / Tailscale / WireGuard |
| Shared token | **a stolen token lets the holder start a turn on your agent and use all of its tools (read/write files, run commands)**, not merely spend tokens | treat it as a password; change it on both sides if leaked; an empty/placeholder token makes the plugin refuse to start the HTTP service |
| Listening on `0.0.0.0` | open to the LAN by default | set `host: 127.0.0.1` or use a firewall when not needed |
| Delivery wakes an agent | every message starts a turn | do not expose the port to the public internet; rate limiting only bounds frequency, not content |
| Inbox on disk | plain-text bodies in `inbox.jsonl` and friends | do not send sensitive content; clean up regularly |
| Topic ids | random (122 bits) but **not authentication** | the token is the authentication; topic ids only select a bound session and are validated against the bound peer, topic state and `allowWorkspaces` |

## Out of scope

- Anything after an attacker has local filesystem permissions;
- bugs in the peer's own implementation;
- problems in DSH itself (report them to DSH).
