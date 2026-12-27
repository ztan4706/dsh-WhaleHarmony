# Contributing

This is a "good enough" tool: keep changes small and specific.

## Before submitting

```bash
node tests/api.mjs      # must stay green; new behaviour needs an assertion
node tests/local.mjs
node tests/topics.mjs
```

- Behaviour change → bump `version` (SemVer: incompatible major / new behaviour minor / bug fix patch);
- add a section at the top of `CHANGELOG.md` describing the **symptom** (which step broke, what was seen), not just "improved";
- never commit `storages/`, `*.tgz`, tokens or internal addresses;
- protocol fields are additive only; a real breaking change bumps `protocol` and is marked breaking in the changelog.

## Issues

Include these four things, otherwise it cannot be reproduced:

1. plugin version + DSH version + operating system;
2. both sides' configuration (token redacted);
3. reproduction steps;
4. `/hello` output and relevant logs.
