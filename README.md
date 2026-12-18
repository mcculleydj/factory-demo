Factory Demo

## pilot-in-a-box

Replays already-fixed bugs against a coding agent, grades the result with the team's own tests, and keeps the evidence behind every verdict. See `specification.md`.

### Commands

```
npm run build
node dist/cli.js validate <suite.json>               # derive and lock test sets; lists eligible and ineligible tasks
node dist/cli.js build-image <task.json>             # the only networked step
node dist/cli.js smoke <agent-id> --suite <suite>    # stub-model check, cached per CLI version + config hash
node dist/cli.js run <suite.json> [--repeats N] [--agent ID] [--out DIR]   # --agent runs one agent from the suite
node dist/cli.js report <suite-run-dir>              # rebuild index.json and summary.md
node dist/cli.js show <run-dir|last> [--out DIR]     # drill into one attempt
```

`canary` is Stage 3 only. `run` needs credentials in your shell environment and spends credits; `smoke` never does.

### Results

Results go to `./results/<suite-run>/<task>/<agent>/attempt-<n>/` and contain customer source. They stay local. The harness refuses to write them unless `results/` is git-ignored (also for `--out`).

Each suite run also gets `index.json` and `summary.md`. The summary has a verdict per task and agent (pass rate k/n with `--repeats`), F2P x/y, P2P a/b, agent time and grading time (separate columns), model calls and tokens (`unreported` when the agent reports none), whether the agent wrote tests, cost, models used, files changed vs the reference fix, flags, counts per agent, the invalid and harness_error runs with causes, and a task eligibility table. `harness_error` runs are excluded from pass rates. A run where the agent never got a model response (provider unreachable, rejected credentials, zero tokens) is a `harness_error` (`no_model_response`) with the cause and any denied host, never a fail or invalid.

A tool call the CLI rejects for malformed arguments (for example arguments that are not valid JSON, droid: "Tool call rejected, nothing was run") is not a permission denial. It is recorded as agent behavior (`rejectedToolCalls` in `result.json`, flag `tool_calls_rejected`, a line in `show`) and the run is graded normally. A real denial of an in-spec tool is still a `harness_error` (`agent_permissions`).

**This rule changed after the first results were seen.** Before it, droid's `refused` counter alone decided, so one malformed Read call made a run a `harness_error`. Stored `result.json` files from earlier suite runs were not rewritten. Exactly one stored run is classified differently by the new rule: `20261218-015229-dxsd/TASK-7/droid/attempt-1` (still recorded as `harness_error`). That run was graded (target pass, regression 62/62); the classifier withheld the verdict. Its re-classification and an offline re-grade of its stored patch (same result) are in `docs/reclassified-runs.md`.

`--agent ID` runs only that agent. Its smoke pass is still required, other agents' are not, and the summary and index list only that agent. A single attempt is anecdotal: use `--repeats`. With several agents and repeats, attempts alternate between agents (A1, B1, A2, B2, ...).

Tests the agent adds are not tampering: they are kept in `agent.tests.patch` and never graded. `tamper` is flagged only for deleting a test file or changing or removing existing test lines.

`PASS` means "passes the team's tests", not "mergeable". There is no LLM judge. Risk signals are signals, not a verdict.

`show` prints the ticket, the agent diff next to the reference diff, the test table, models and cost, a best-effort action timeline from the transcript, and flags.

### Smoke gate

A suite run refuses to start for a droid or claude agent unless `pilot smoke` passed for the same CLI version and config (adapter, model, effort, extra args, capabilities, `projectContextFiles`). The record lives in `results/smoke-cache.json`. A smoke failure is reported as a smoke failure, never as an agent result.

A pass expires: it counts for 7 days by default, set `smokeMaxAgeDays` in the suite file to change that. An expired pass is refused like a missing one; run `pilot smoke` again.

`pilot smoke <agent-id> --suite <suite.json> [--out DIR]` runs the real CLI inside the first task's validated image (so the image must have the CLI installed; the CLI version is read from that image), against a scripted stub model API on the host, with dummy credentials and an empty host environment. It checks observed behavior: the prompt reached the model, the model was offered exactly the capability tools and no web tool, the edit landed, the shell ran, a request to a host off the allowlist was denied, the events carry the stub's model id, and the main loop is proven. The stub speaks TLS with a throwaway certificate that only the smoke container trusts. Droid is smoke-tested with a custom `custom:stub` model; claude uses the agent's model name.

### Cost

Cost is shown in the unit each agent reports: droid in Factory credits, claude as the CLI's own USD estimate (`costUSD`, a list-price figure, not billing). The two are never added. If any attempt in a group reported no cost, the figure is shown as a lower bound marked "incomplete", never as a total.

### Real-CLI check

`npm run test:real-cli` runs `pilot smoke` for real droid and claude against the stub. It needs images with both CLIs (`spike/Dockerfile.droid`, `spike/Dockerfile.claude`, default tags `pilot-s0-droid:latest` and `pilot-s0-claude:latest`) and is not part of `npm test`. No real credentials are used.

### Known limits

- **"No internet" cannot be claimed.** Once the model provider's API host is allowlisted, the agent has a shell, a valid key and a route to a host that may offer server-side web search or fetch. The proxy sees only `CONNECT host:443`, so isolation is host-level, not content-level. Every `result.json` carries `network_assurance_limited` and every `summary.md` opens with a notice saying so. v1 detects only what is visible without inspecting TLS: nonzero server-side search/fetch counters, search or fetch tool calls despite being disabled, shell commands containing a URL, the allowlisted host or the proxy variables, and upstream repo, issue, PR or fix-SHA identifiers in tool results. An agent calling server-side tools from its shell with obfuscated commands is undetectable.
- Memorization is reduced (the fix must be merged after the model's training cutoff), not removed.
- Test commands cannot be batched: `{files}` is unsupported, so each test file is one process.
- Droid main-loop model proof is strict: the init model must equal the pinned model and `usage.by_model` must hold no other entry. On a timeout only the init model is available, so proof is `partial`.
- No quality review in v1. Redaction is exact-match plus best-effort patterns; the backstop catches only registered values and their listed encodings.
- Flags and event fields were verified against a stub in Stage 0 (`docs/stage0-findings.md`). Real authentication, extra hosts it adds, auxiliary or fallback model labelling, and real credit accounting are settled in Stage 3.
