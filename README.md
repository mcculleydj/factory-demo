Factory Demo

## pilot-in-a-box

Replays already-fixed bugs against a coding agent, grades the result with the team's own tests, and keeps the evidence behind every verdict. See `specification.md`.

### Commands

```
npm run build
node dist/cli.js validate <suite.json>               # derive and lock test sets; lists eligible and ineligible tasks
node dist/cli.js build-image <task.json>             # the only networked step
node dist/cli.js smoke <agent-id> --suite <suite>    # stub-model check, cached per CLI version + config hash
node dist/cli.js run <suite.json> [--repeats N] [--out DIR]
node dist/cli.js report <suite-run-dir>              # rebuild index.json and summary.md
node dist/cli.js show <run-dir|last> [--out DIR]     # drill into one attempt
```

Status: `run` and `smoke` need a real adapter. The droid and claude adapters are not wired into the CLI yet, so those commands stop with a "not wired" error for now. `canary` is Stage 3 only.

### Results

Results go to `./results/<suite-run>/<task>/<agent>/attempt-<n>/` and contain customer source. They stay local. The harness refuses to write them unless `results/` is git-ignored (also for `--out`).

Each suite run also gets `index.json` and `summary.md`. The summary has a verdict per task and agent (pass rate k/n with `--repeats`), F2P x/y, P2P a/b, wall time, credits, models used, files changed vs the reference fix, flags, counts per agent, the invalid and harness_error runs with causes, and a task eligibility table. `harness_error` runs are excluded from pass rates. A single attempt is anecdotal: use `--repeats`.

`PASS` means "passes the team's tests", not "mergeable". There is no LLM judge. Risk signals are signals, not a verdict.

`show` prints the ticket, the agent diff next to the reference diff, the test table, models and cost, a best-effort action timeline from the transcript, and flags.

### Smoke gate

A suite run refuses to start for a droid or claude agent unless `pilot smoke` passed for the same CLI version and config (adapter, model, effort, extra args, capabilities, `projectContextFiles`). The record lives in `results/smoke-cache.json`. A smoke failure is reported as a smoke failure, never as an agent result.

### Known limits

- **"No internet" cannot be claimed.** Once the model provider's API host is allowlisted, the agent has a shell, a valid key and a route to a host that may offer server-side web search or fetch. The proxy sees only `CONNECT host:443`, so isolation is host-level, not content-level. Every `result.json` carries `network_assurance_limited` and every `summary.md` opens with a notice saying so. v1 detects only what is visible without inspecting TLS: nonzero server-side search/fetch counters, search or fetch tool calls despite being disabled, shell commands containing a URL, the allowlisted host or the proxy variables, and upstream repo, issue, PR or fix-SHA identifiers in tool results. An agent calling server-side tools from its shell with obfuscated commands is undetectable.
- Memorization is reduced (the fix must be merged after the model's training cutoff), not removed.
- Test commands cannot be batched: `{files}` is unsupported, so each test file is one process.
- Droid main-loop model proof is strict: the init model must equal the pinned model and `usage.by_model` must hold no other entry. On a timeout only the init model is available, so proof is `partial`.
- No quality review in v1. Redaction is exact-match plus best-effort patterns; the backstop catches only registered values and their listed encodings.
- Flags and event fields were verified against a stub in Stage 0 (`docs/stage0-findings.md`). Real authentication, extra hosts it adds, auxiliary or fallback model labelling, and real credit accounting are settled in Stage 3.
