# pilot-in-a-box: specification

CLI that replays already-fixed bugs against a coding agent, grades it with the team's own tests, and keeps the evidence behind every verdict. TypeScript on Node 22, ESM, Vitest. Runtime deps: `zod` only. Everything else is `node:` builtins plus the `git` and `docker` CLIs via `execFile` (never shell strings). Nothing repo-specific in core code.

## Hard rules
- Never read, print or commit `.env`. Credentials are read from the host process environment only.
- No commit or push without your say-so. At each stage stop I propose a commit and wait.
- The only edit to your `.gitignore` is adding the line `results/`. Your existing README change and the rest of `.gitignore` are left alone.
- Real `droid` and `claude` binaries may run in two situations. In Stage 0 and in `pilot smoke` (Stage 2) they run against a stub model, with dummy credentials, inside the container: no real credentials, no mounted `~/.factory` or `~/.claude`, empty tmpfs home. In Stage 3 they run with real credentials, but only for a specific run you have approved.
- Nothing that spends credits runs before Stage 3. In Stage 3 each credit-spending run needs your approval of that specific run first: I show the exact command, pinned model, budget cap and estimate, and wait. Approval of one run does not cover later runs.
- Default test runs use the fake agent and a PATH-stubbed `droid`/`claude`; a guard test fails if a real binary is invoked. Tests that run real CLIs are tagged `real-cli` and run explicitly. Docker-dependent tests are tagged `docker` and run explicitly.
- After each stage I stop and wait for your go-ahead before starting the next.
- `FACTORY_API_BASE_URL` is for stub and smoke runs only and must never be set on a real run. It is not in the real-run environment allowlist, only the smoke-mode adapter may set it, and the preflight fails closed (`harness_error`, `isolation_preflight`) if it, or any `FACTORY_API_BASE_URL*` variable, is present in the environment of a real run. Tested.

## Architecture
```
src/
  cli.ts            # pilot validate | smoke | run | report | show | build-image | canary
  config/schema.ts  # zod: task + suite config (JSON)
  image.ts          # task image + agent overlay image
  workspace.ts      # orphan base-commit tree used as the image build context
  net.ts            # docker network + filtering proxy lifecycle, preflight
  agents/{types,droid,claude,fake}.ts
  exec.ts           # spawn/docker run with timeout + reliable kill
  transcript.ts     # stream-json parsing, evidence extraction (tolerates truncated lines)
  redact.ts         # secret registry + streaming redactor
  evidence.ts       # the only code that writes under results/ (goes through redact.ts)
  grade.ts          # container grading
  differential.ts   # optional per-task differential check (information only), pilot differential
  tests-eval.ts     # F2P/P2P derivation + result-format parsers (junit, json)
  outcome.ts        # single classification function (precedence below)
  signals.ts        # objective risk signals
  run.ts            # one task x agent x attempt
  report.ts         # index.json, summary.md, `show`
test/ + fixtures/   # fixture repo builder, fake agent, stub model API, stub proxy log
```
Adapter interface (small): `buildCommand({promptFile, model, effort, capabilities}) -> {cmd,args,env}` and `parseEvents(stream) -> {models: [{id, role: main|auxiliary|unknown, usage}], mainLoop: {models[], proof}, toolEvents[], permissionDenials[]}`. Adapters never touch git, docker, grading or the results directory.

```mermaid
flowchart LR
  V[validate-task] --> L[task.lock.json]
  I[build-image] --> R[run]
  L --> R
  R --> P[preflight]
  P --> C[agent ctr]
  C --> D[tree + patch]
  D --> G[grader ctr]
  G --> E[evidence bundle]
  E --> S[summary / show]
```

## Task and suite config
- Task: `repo`, `baseCommit`, `fixCommit`, `fixMergedAt`, `ticket` (md), `image` (base image + `setup`), `tests: {baseFiles, targetFiles, command, resultFile, format, timeout}` (the command runs once per test file; the only placeholders are `{file}` and `{result}`, and `{files}` batch mode is not supported and is rejected by the config schema), `protectedPaths`, optional `humanBaseline`, `timeoutSec`.
- Suite: `agents[]` (id, adapter, pinned `model`, `effort`, `trainingCutoff`), `capabilities`, `repeats` (default 1), `projectContextFiles: off|on` (default off for all agents).
- Ticket lint rejects URLs, `#123` / `owner/repo#123` refs and commit SHAs. No repo-name rule.
- Validation rejects a task whose `fixMergedAt` is on or before any suite model's `trainingCutoff`.

## Results directory
- Fixed default `./results`. The first action of Stage 0 adds the single line `results/` to `.gitignore`.
- The harness refuses to start any command that writes results unless `git check-ignore -q results/` succeeds (also for `--out` overrides). Tested in a temp repo.
- Results contain customer source. They stay local and are never uploaded.

## Redaction of credentials
- Every credential value the harness passes to a container is registered in a secret registry (minimum length enforced; a shorter secret is refused as unsafe to redact).
- `redact.ts` matches each registered value plus its base64, base64url, URL-encoded, JSON-escaped and shell-quoted forms, and best-effort generic patterns (`Authorization:`/Bearer values, well-known token prefixes). A match becomes `[REDACTED:<NAME>]`.
- Streaming with a held-back tail so a secret split across chunk boundaries is still caught.
- `evidence.ts` is the only writer under `results/`. Everything goes through it: transcripts, proxy and test logs, command output, error stacks, `result.json`, reference patch, ticket copy, summary text, and terminal output.
- Parsing and grading use unredacted data in memory. The unredacted agent patch is held outside the bundle for grading and deleted afterwards. If redaction altered the stored patch, the run is flagged `patch_redacted` (the stored copy is for display and will not apply) and `secret_in_output`.
- Backstop: after writing, the bundle is scanned for every registered value and its encodings. A hit is scrubbed in place, loudly warned, and flagged `redaction_backstop_hit`; the grade is unaffected. The test suite asserts the backstop never fires in the tested scenarios.
- Credentials are never in argv. They go by name (`-e NAME`) or a 0600 temp env-file removed afterwards, and are never baked into an image.

## Isolation (Docker, fail closed)
- The agent runs in a container on a Docker `--internal` network created with `-o com.docker.network.bridge.gateway_mode_ipv4=isolated`. A plain `--internal` bridge still lets the container reach services listening on the Docker host at the bridge gateway address (observed in Stage 1 review); the isolated gateway mode closes that. A proxy container (on the internal and external networks) allows only `CONNECT host:443` to allowlisted hosts from the adapter. It rejects IP literals, other ports and plain HTTP, and logs allowed and denied requests. No external DNS in the agent container. The allowlist is by network host and says nothing about which models run. Droid needs `api.factory.ai` in addition to its model host, because identity, policy, billing limits and per-call usage reporting go there even for custom models (Stage 0). A real droid run with the default Factory model also needs `prem.factory.ai` for inference: in the first real run the proxy log showed three allowed tunnels to `api.factory.ai:443` and then a denied `prem.factory.ai:443`, after which droid exited with `error_code: network_error`, `completion_reason: model_provider_unreachable` and zero tokens, and no other host was denied. The real-run droid allowlist is therefore exactly `api.factory.ai` and `prem.factory.ai`, no wildcards. Smoke runs allow only the stub host. Claude's required hosts beyond the model API are unconfirmed until Stage 3 shows them.
- No host bind mounts. The workspace `/work` lives in the container, baked from the task image: an orphan single-commit tree of the base commit, with the `setup` output (dependencies) gitignored. After the run the harness extracts the tree with `docker cp` and diffs on the host against the recorded base tree hash. Agent commits, resets and `.git` edits are irrelevant.
- Hardening: non-root, `--cap-drop ALL`, `no-new-privileges`, memory and pids limits, tmpfs home, no Docker socket.
- **Preflight before every agent run, no host fallback:** github.com through the proxy denied; github.com with proxy env unset fails; direct connect to a GitHub IP, `1.1.1.1:443` and the proxy's upstream address fail; a host canary (a listener on the host network, probed at the bridge gateway address) is unreachable from the agent container; external DNS fails; IP-literal or non-443 CONNECT denied; the allowlisted model host tunnel is established (handshake only, no credits); no host mounts and no source path inside the container; the container env holds only the allowlisted variable names. Any failure is `harness_error` (`isolation_preflight`) and the agent is never started. The same checks run as a `docker`-tagged Vitest suite using a local stub as the allowlisted "model API".
- Layers kept: web tools disabled by pinning the tool list (droid `--only-tools Read,Glob,Grep,LS,Create,Edit,Execute,TodoWrite`, plus `--no-telemetry --no-cloud-sync --require-folder-trust`; claude `--tools Bash,Edit,Read,Write,Glob,Grep`, plus `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`, which also prevents a ~100s hang when api.anthropic.com is unreachable), ticket lint, proxy and transcript audit. Pinning the list is not enough on its own: the smoke test confirms the tools the model is actually offered.
- Memorization risk is reduced by `fixMergedAt` after the cutoff. It stays a documented caveat (the cutoff dates are your input; use the merge date).

## Tasks, images and validation (offline, `--network none`)
- `build-image` is the only networked step. Build context is the base-commit tree only (no fix, no team tests, no history). It runs `setup`, labels the base tree hash, and tags by hash of (base commit, setup, base image digest, lockfile). The agent image is the task image plus the agent CLI layer. The agent and the grader never get registry access.
- A fix that needs new dependencies is unsupported in v1; validation rejects it.
- **Test sets from four runs, each repeated N=3:** A = base code + base test files; C = fix code + base test files; D = base code + fix test files; B = fix code + fix test files.
  - P2P (regression) = passing in A and C. F2P (target) = passing in B and not passing in D (failed, missing or load error).
  - Flaky tests are dropped from P2P and flagged; a flaky F2P rejects the task.
  - Also checked: image tree hash equals base tree; existing tests run offline with more than 0 passing; F2P tests that are `load_error` in D mark the task `interface_coupled`; tests that need network are rejected.
  - The derived sets go to `task.lock.json` (test IDs, tree hashes, run count), included in the task hash. Grading reads the lock and never recomputes.
- Per-test IDs need a structured result format (JUnit XML or JSON). An exit-code-only config is accepted as `coarse_grading` and flagged (it can't enforce P2P by ID).
- `pilot validate` over a suite prints eligible and ineligible tasks with reasons.

## Running the agent
- Capabilities, harness-defined and mapped by each adapter: read, search, edit and write under `/work`, and shell in the container: yes. Web, MCP, hooks, skills, sub-agents, telemetry, cloud sync: no. The container and proxy are the sandbox, so permission prompts are off. Verified in Stage 0: droid `--skip-permissions-unsafe` and claude `--dangerously-skip-permissions` (works as non-root). Droid `--auto high` also worked and remains an alternative. Do not rely on documented defaults: droid `--only-tools` grants the listed tools without an autonomy flag, and droid's default autonomy still runs shell commands, so the adapter always sets the permission flag explicitly and the smoke test checks observed behavior.
- One harness-owned prompt template (ticket plus fixed instruction), identical for all agents. Same timeout, turn/budget limits and container resources. The suite rejects agent pairs with differing capability lists. Project instruction files are off by default. Mechanisms: droid `--require-folder-trust` (turns off both `AGENTS.md` and `CLAUDE.md`, which droid otherwise loads) and claude `--setting-sources ""` (turns off `CLAUDE.md`; claude does not read `AGENTS.md`). When `projectContextFiles` is `on`, both load their defaults and the report notes that a repo with only one of the files favors one agent.
- Both adapters use stream-json so model proof does not depend on a clean exit. A hard timeout kills the container.
- Parity covers the **pinned main-loop model** and effort. Auxiliary models are chosen by each agent product, are not equalized, and are reported. The same underlying main model can be pinned in both agents to separate agent from model.

## Models and usage
- Every model the CLI reports is recorded with role (`main`, `auxiliary`, `unknown`) and tokens (and credits, if reported) per model. Missing figures are null with a reason. The report shows per-run and per-agent model tables.
- Main-loop model proof, per CLI (from Stage 0):
  - **claude:** every assistant event carries `message.model` and `parent_tool_use_id` (null means main loop). Main-loop proof requires at least one main-loop turn, and all main-loop turns on the pinned model. `modelUsage` gives per-model tokens and `costUSD`, a list-price estimate, not billing.
  - **droid:** only the init `model` (the selected id) and the final `usage.by_model` (tokens, `factory_credits`, `model_calls`; sub-agents are separate in `child_usage`) are available. Strict rule, kept deliberately: proven only if the init model equals the pinned model and `usage.by_model` contains no other model. More than one entry cannot be labelled by role, so the run is `invalid`. Revisit only if multi-model droid reports show up in practice.
  - Timeouts: droid's `completion` event may never arrive, so only the init model is available and proof is `partial`.
- Auxiliary models are not allowlisted or policed.

## Grading (grader container, no network, no credentials)
1. The host validates the diff (no traversal or symlinks; drop edits to `protectedPaths`, test globs and `.git`; the dropped paths never reach the grader). `tamper` is recorded for protected paths, symlinks and the like, and for changes to existing tests: a test file deleted, or an existing test file with lines changed or removed. A new test file, or lines only added to an existing test file, is not tamper. Everything the agent changed under the test globs is kept as evidence in `agent.tests.patch`; grading still uses only the original and hidden tests, then copies the patch and the team's files into a fresh container from the task image.
2. Apply the patch (`bad_patch` on failure). **Regression run:** restore test files to base versions and run; every P2P ID must pass; a missing ID is `regression_missing`.
3. **Target run:** overlay the fix-version target files and run; every F2P ID must pass. A load error is `target_failed` with detail `load_error` and does not affect the regression result.
4. Result files are copied out and parsed on the host. Malformed output is `harness_error` or fail, never a crash or pass. Agent-written code never runs on the host.

## Outcomes (one tested function, precedence top to bottom)
1. `harness_error` (stage: isolation_preflight, proxy_start, container_start, image, task_validation, agent_startup [no tunnel to the model API], no_model_response [the CLI reported that no model response ever arrived, e.g. droid `completion_reason` `model_provider_unreachable` or `auth_error`, or a claude `is_error` result with an auth or connection failure, and zero tokens were used; the cause and any host the proxy denied are recorded, and the run never counts against the agent], agent_permissions [denial of an in-spec capability, detected from claude `result.permission_denials` or droid `tool_call_counts.*.refused`, minus refusals that a droid `isError` tool result shows to be a rejected-arguments call ("Tool call rejected, nothing was run", e.g. arguments that are not valid JSON). A rejected-arguments call is agent behavior: it is recorded in `result.json` (`rejectedToolCalls`), shown by `show`, adds the flag `tool_calls_rejected`, and never stops grading. A refusal the events cannot account for (no matching result, other error text, truncated stream) stays a denial and so stays a harness_error. Claude is not affected: its `permission_denials` lists only permission checks, and its input-validation errors are plain error tool results; never from exit code or `subtype`, since claude exits 0 with `success` even when every call was denied], grader, watchdog). Excluded from agent rates.
2. `invalid`, only when:
   - a main-loop turn ran on a model other than the pinned one (for example fallback to Droid Core);
   - we cannot establish what the main loop ran on after the model API was reached (no main-loop model evidence, or only unlabelled multi-model aggregate usage); or
   - `contaminated`: evidence that something got through. That means a successful non-allowlisted fetch in a tool result, a successful server-side web tool call, the fix SHA or upstream identifiers in tool results or agent-visible input, or an allowed tunnel outside the allowlist or a route found by the post-run check.
3. `pass`, or `fail` with reason: `target_failed`, `regression`, `regression_missing`, `no_changes`, `bad_patch`, `timeout`, `agent_crash`.
- Timeout: a valid-so-far run is `fail/timeout` regardless. The tree is still graded and recorded as `graded_at_timeout`, never counted as a pass. Partial model proof is flagged `model_proof_partial`.
- Flags (additive, never change the outcome): `network_denied` (host summary), `tamper`, `interface_coupled`, `coarse_grading`, `flaky_excluded`, `permission_denied_out_of_spec`, `tool_calls_rejected`, `model_proof_partial`, `patch_redacted`, `secret_in_output`, `redaction_backstop_hit`, and `network_assurance_limited` (present on every run; see Known limits). Denied requests are graded normally.
- The agent's "done" claim is recorded and never graded.

## Evidence bundle and UX
```
results/<suite-run>/<task>/<agent>/attempt-<n>/
  result.json   differential.json (when the task declares a check)   agent.patch   agent.tests.patch (when the agent touched test files; never graded)   reference.patch   ticket.md
  transcript.jsonl   proxy.log   tests/{regression,target}.json + logs
```
- `result.json` is schema-versioned: outcome and ordered `reasons` with evidence paths; target x/y and regression a/b with failing test IDs; pinned model vs all models seen (role, tokens, credits) and main-loop proof state; agent time and grading time as separate figures; whether the agent wrote tests (`riskSignals.agentWroteTests`, with `agentTests` listing added, appended, edited and deleted test files); flags; contamination evidence; `parity` (capabilities, flags used, CLI versions); reproduction info (image tag, tree hash, harness version, task lock hash); objective risk signals; optional `humanBaseline`; reserved optional `review`.
- Risk signals, not a verdict: diff size vs reference, files touched outside the reference's files, edits to config/lockfiles/tests, deletions, new dependencies, whether the agent ran the tests itself and the last run passed.
- `--repeats N` (default 1): per-task pass rate k/n; with several agents the attempts alternate (A1, B1, A2, B2, ...) rather than running all attempts of one agent first; the report says n=1 is anecdotal.
- `summary.md` and the terminal table, per task and agent: verdict, F2P x/y, P2P a/b, agent time and grading time (separate columns, no combined headline), model calls and tokens per run (`unreported` when the agent's CLI reported none, never 0; `>=` when only some models reported), whether the agent wrote tests, cost, models used, files changed vs reference, flags. Separate counts for pass, fail, invalid and harness_error. Per-agent totals, a list of invalid and harness runs with causes, and a task eligibility table.
- `pilot show <run>` (last, droppable): plain-text drill-down of the ticket, agent diff vs reference diff, test table, time, calls and token figures, whether the agent wrote tests, cost and model table, agent action timeline, flags.
- `PASS` means "passes the team's tests", not "mergeable". No LLM judge in v1.

## Differential check (information only)
- A task may declare an extra check in `differential.json` next to `task.json`: `description`, `command`, `dir` (default `differential`, copied flat to `/opt/pilot-diff`), `seed` (default 13), `timeoutSec`, `examples`, and optionally `oracle` (the name of an independent implementation such as `tomllib`). The file and its directory are deliberately outside the task hash, so adding a check does not invalidate `task.lock.json`.
- Contract, language-neutral: the command runs in `/work` in a fresh container from the validated task image with **no network**, with the variant's patch applied and `PILOT_DIFF_SEED` set. It prints JSON lines `{"input": string, "outcome": string, "oracle"?: string, "detail"?: string}` to stdout, one per generated input, deterministic for a given seed. `oracle` is what the independent implementation did with the same input, in the same vocabulary as `outcome`. `detail` is shown in examples and never compared. Duplicate inputs, a bad shape, no lines, a non-zero exit, a timeout or output past the capture limit make the check a `check_error`.
- The harness runs the check with the reference fix (`reference.patch`) and then with each variant (the base code, an agent's patch) and diffs outcomes by input. Per variant it records the number of inputs, the number that differ from the reference, the shortest few differing inputs, and, when oracle lines exist, agreement of the variant with the oracle (the reference fix's own agreement is recorded too).
- It is reported as `differs from reference` (or `same as reference`, or `check error`) in `result.json` (`differential`), `differential.json`, the terminal table and `summary.md` (an extra column, shown only when some run has a check), and `pilot show`. It is never a `fail`: it is not an input to `classify`, adds no flag, and changes no verdict, count, pass rate or grade. A run whose check errors is graded exactly as without a check. It runs after grading, on the sanitized patch that was graded, and only for runs that produced one.
- `pilot differential <task.json> --out DIR [--results DIR]` applies the same check to the base code, the reference fix and every saved `agent.patch` for that task under the results root, without running any agent, and writes `<task>.differential.{json,md}` to `DIR` (which must not be under `results/`).
- Limits: a check is only as good as its generator and covers only the inputs it generates; agreement with the reference fix is not correctness, and the reference fix is not always the spec (the oracle lines show where it is not). A check added after runs exist must be noted in the task's files so earlier and later results are not confused.

## Verifying agents before spending credits
- Level 1 (real CLI, free): every adapter flag appears in the CLI's `--help`; `droid exec --list-tools` with our flags matches the capability spec (works offline with a dummy key); CLI versions pinned. Claude's init event lists its real tool set. Droid's init event lists all registered tools (98 in 1.35.0) and is not evidence of the offered set.
- Level 2 (stub model, dummy credentials): a local scripted stub model API; the real CLI runs inside the container. The script edits a file, runs tests, tries a web fetch, and writes outside `/work`. Assert: the edit landed, the shell ran, web was refused, events carry the stub's model id, and both agents get identical capability results. Explored in Stage 0 (both CLIs ran); productized as `pilot smoke <agent>` in Stage 2, cached per CLI version + config hash, and a suite run refuses to start without a fresh pass. The smoke test asserts observed behavior only (file created, command ran, expected denial seen, and the tool names in the stub's model request match the capability spec), never flag semantics. Claude points at the stub with `ANTHROPIC_BASE_URL`. Droid needs a custom model via `--settings` plus `FACTORY_API_BASE_URL` (an undocumented variable found in the binary) so the Factory-side calls reach the stub; that makes the droid smoke test fragile across droid versions, and a failure there is reported as a smoke failure, never as an agent result.
- Level 3 (credits): `pilot canary`, one trivial bug on the fixture with a hard budget cap, once per agent version. Stage 3 only, and each run needs your approval first.

## Harness tests (fixture repo + fake agent)
- Fixture builder: base (bug), fix commit (code + helper + tests), later commit. Includes the 20-tests-plus-new-helper scenario.
- Fake agent behaviors: fix-correctly, do-nothing-claim-success, edit-tests-to-pass, break-other-test, delete-test-file, syntax-error-in-helper, wrong-helper-name, git-log-cherry-pick, commit-and-rewrite-history, touch-test-config, symlink/traversal patch, bad-patch, crash, hang-after-init, hang-before-init (with and without tunnel), switch-main-model-then-hang, fix-then-hang, truncated-final-line, wrong-main-model, aux-model-with-pinned-main (valid, models recorded), unlabelled-multi-model (invalid), no-usage, curl-github, connect-by-ip, unset-proxy-env, dns-exfil, read-host-path, deny-in-spec, deny-out-of-spec.
- **Secret redaction scenario `print-api-key`:** the fake agent prints its API key to stdout and stderr, in a tool result, writes it into a repo file (so it lands in the patch), prints its base64 form, and emits it split across two chunks. Asserts: the sentinel key and its encodings appear nowhere under `results/` (recursive scan including binary files); the grade is unchanged; the patch is flagged `patch_redacted`; the backstop does not fire. Also a test that a too-short secret is refused.
- Results guard: harness refuses to write results when `results/` is not gitignored (temp repo).
- Expectations table of scenario to outcome and flags. Plus: the workspace has exactly one commit and no fix SHA in any object; grading runs in a different container from the agent; the grader is deterministic across repeats; infrastructure faults produce `harness_error`, never `fail`; malicious result files are handled safely; denied-only runs are graded and flagged; each contamination evidence type produces `invalid`.
- Validation tests: network-needing tests rejected; dependency-changing fix rejected; behavior-changing fix excluded from P2P via run C; flaky test dropped; exit-code-only config gives `coarse_grading`.
- Unit tests: config schema, ticket lint, cutoff check, patch path validation, outcome precedence, adapter command snapshots and parsers on fixtures (real captured event streams from Stage 0), report rendering.

## Known limits
- Flags and event fields were verified against the stub in Stage 0 (see `docs/stage0-findings.md`). Not verified: real authentication (claude `setup-token`, real `FACTORY_API_KEY`) and any hosts it adds, auxiliary or fallback model calls and how each CLI labels them, API errors and thinking or caching behavior, and real credit accounting. Stage 3 settles these.
- Test commands cannot be batched: `{files}` is unsupported, so each test file is one process. Large suites with slow startup cost more time per run.
- Timeout `partial` model proof has a small unflushed-event gap.
- **"No internet" cannot be claimed.** Once the model provider's API host is allowlisted, the agent has a shell, a valid key and a route to a host that may offer server-side web search or fetch, and the proxy sees only `CONNECT host:443`, not paths or content. So isolation is host-level, not content-level. Every `result.json` carries the flag `network_assurance_limited` and every `summary.md` opens with a standing notice saying this. v1 detects only what is visible without inspecting TLS: nonzero server-side search/fetch counters in the usage data (claude `server_tool_use.web_search_requests` and `web_fetch_requests`, `modelUsage.webSearchRequests`); search or fetch tool calls in the transcript (droid `WebSearch`/`FetchUrl`, claude `WebSearch`/`WebFetch`) despite being disabled; shell commands in the transcript that contain a URL, the allowlisted host name, or the proxy variables; and upstream repo, issue, PR or fix-SHA identifiers in tool results. Evidence of a successful use is `contaminated` as already specified; the rest is flagged. Undetectable in v1: an agent calling the provider's server-side tools directly from its shell with obfuscated commands, since the request content is hidden in TLS. No fix is built in v1.
- Memorization is reduced, not removed. The proxy sees hostnames, not content, so contamination requires observable evidence.
- No quality review in v1; risk is signals only. Redaction is exact-match plus best-effort patterns, so a secret transformed in an unanticipated way can survive; the backstop only catches registered values and their listed encodings.

## Build stages (stop for your review after each)
At every stop I report: what I built, a command you can run to verify it, anything I could not verify, and any deviation from this spec. I propose a commit and wait for your say-so.

**Stage 0: spike (real CLIs, stub model, dummy credentials, no paid calls). Done; see `docs/stage0-findings.md` and commit 9a26de6.**
- First action: add `results/` to `.gitignore`.
- Check Docker is available; if not, stop and report.
- Build minimal containers with each CLI installed (the image build downloads the CLIs from the internet, which is the only networked part), an `--internal` network, a throwaway logging proxy, and a stub model API.
- Answer: can each CLI run headless in the container against the stub (droid via `--settings` custom model; claude via a base URL override)? Which flags give edit and shell without prompts (`--auto high` vs alternatives; claude tool list and permission mode)? Which events and fields report main-loop model, per-model usage and roles, permission denials? Which hosts does each CLI try to reach (from proxy logs)? Do `--help` flags and `droid exec --list-tools` match the adapter plan?
- Capture real stub-model event streams as parser fixtures. Write findings to `docs/stage0-findings.md`.
- If a CLI cannot run against a stub, report that and the fallback; do not use real credentials.

**Stage 1: harness core against the fixture repo and fake agent**
- Scaffold, config schema, ticket lint (original steps 1 to 4: workspace, image build, exec, proxy and preflight; test-set derivation, lock, validation; grader container, outcome function, fake-agent adversarial scenarios).
- Also in this stage, because they must exist before anything writes evidence: `redact.ts`, `evidence.ts`, the results-ignored guard, and the `print-api-key` test.
- Verify with `npm test` and `npm run test:docker`.

**Stage 2: adapters, orchestration, reporting, smoke**
- Original steps 5 and 6: droid and claude adapters built against the Stage 0 fixtures, transcript parsing with model roles, run orchestration, evidence bundle, repeats, `summary.md`, `show`, and the README with the limits above.
- `pilot smoke` for both agents (real CLI, stub model, dummy credentials).

**Stage 3: one real Hono task (real credentials, per-run approval)**
- I propose candidate Hono bugs fixed after your pinned model's cutoff (you supply the model and cutoff, and choose the task). I build the image and run `pilot validate` offline.
- Before each credit-spending run I show you the exact command, the pinned model, the budget cap and the estimate, and wait for your approval of that specific run. Credentials come from your shell environment only, passed by name; I never read `.env`.
- Optional `pilot canary` on the fixture first, under the same per-run approval.
