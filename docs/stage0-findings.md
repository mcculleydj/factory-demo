# Stage 0 findings

Spike: can each CLI run headless in a container against a stub model, with dummy credentials and no paid calls?

Environment: Docker 29.10.2 (Docker Desktop, linux/arm64), node:22-bookworm-slim, claude 2.1.348, droid 1.35.0 (npm `@factory/cli`). Spike code is in `spike/`; captured event streams are in `test/fixtures/stage0/` (stub-generated, dummy credentials only).

Setup: an `--internal` Docker network (no gateway) holding one infra container: a scripted Anthropic Messages stub on :8080 and a deny-all logging proxy on :3128. Agent containers get an empty tmpfs home, no host mounts, dummy keys, and `HTTP(S)_PROXY` pointing at the proxy.

## Answers

| Question | claude | droid |
|---|---|---|
| Runs headless in the container against the stub? | Yes, with `ANTHROPIC_BASE_URL` + dummy `ANTHROPIC_API_KEY` | Only with `FACTORY_API_BASE_URL` pointed at the stub (undocumented, found by scanning the binary). Without it droid hangs on `api.factory.ai` until killed |
| Edit + shell without prompts | `--dangerously-skip-permissions` works as non-root in the container | `--skip-permissions-unsafe` works. `--auto low` and `--auto high` also worked against the stub |
| Tool set pinned | `--tools Bash,Edit,Read,Write,Glob,Grep` (init lists exactly these) | `--only-tools ...` (model request carried 7 tools). The init event lists all 98 registered tools, so it is not evidence of the real set |
| Model reported | init `model`; every assistant event has `message.model` and `parent_tool_use_id` (null = main loop); result `modelUsage` per model | init `model` (the selected id); completion `usage.by_model` per model with `model_calls`; sub-agents in a separate `child_usage`; no per-turn model |
| Usage / cost | result `usage`, `modelUsage` with `costUSD` (`costBasis: "list"`, a list-price estimate, not billing) | completion `usage` incl. `factory_credits` (0 against the stub) |
| Permission denial evidence | result `permission_denials[]` (tool, input) plus `is_error` tool results; the run still exits 0 with `subtype: success` | tool result `isError` and completion `tool_call_counts[tool].refused`; at default autonomy edit tools are not offered to the model at all |
| Hosts the CLI tried to reach | api.anthropic.com (direct, ignoring the base URL override) unless `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1` is set; github.com only from the agent's own curl | api.factory.ai at startup; with `FACTORY_API_BASE_URL` the same calls went to the stub: managed-settings, feature-flags, whoami, connectors/tools/list, billing/limits, and `POST /api/llm/custom/usage` after every model call |
| Context files | loads `CLAUDE.md` by default, not `AGENTS.md`; `--setting-sources ""` stops it | loads both `AGENTS.md` and `CLAUDE.md` by default; `--require-folder-trust` stops both |

## Surprises that affect the spec

1. **`--only-tools` grants permission.** With `-o text`, default autonomy and no `--only-tools`, droid created no file (run Y1b). Adding `--only-tools` with Create in the list made it create the file (Y1d). Documented defaults do not describe what the flags do together, so the smoke test has to probe actual behavior.
2. **Droid default autonomy still ran shell commands.** With no flags, `Execute` ran a `curl` and a redirect write to `/tmp` (Y1c). Only edit tools were withheld. "Read-only" is not "cannot change anything".
3. **Droid needs Factory reachable even for a custom model.** Docs and the stub run agree: identity, policy, feature flags, billing limits and per-call usage reporting go to api.factory.ai. `--no-telemetry --no-cloud-sync` did not stop the usage POST. `FACTORY_AIRGAP_ENABLED=1` is refused by the public build.
4. **Droid main-loop proof is weaker than claude's.** Claude exposes the model per assistant turn plus whether it came from the main loop. Droid exposes only the selected model at init and aggregate per-model usage at the end. A fallback to another model would show up as an extra `by_model` entry, but with no role label.
5. **Claude reports success when every tool call was denied.** Classification must read `permission_denials`, not the exit code or `subtype`.
6. **Claude hangs for about 100s if it cannot reach api.anthropic.com** and `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1` is not set. That variable alone was enough in the tests. `DISABLE_TELEMETRY=1` alone was not.
7. **`--bare` removes Write**, so it is not usable for parity.

## What this did not verify

- Real authentication. Dummy keys only. Claude with a `setup-token` OAuth token and droid with a real `FACTORY_API_KEY` may contact other hosts, which the Stage 3 proxy log will show.
- Real model behavior: auxiliary or fallback model calls, extended thinking, prompt caching, API errors and overload handling. The stub speaks only the Anthropic streaming shape and always returns the same script. No auxiliary-model call was ever made, so how each CLI labels auxiliary usage is still unknown.
- Droid's Factory-side flows beyond what the stub returned (it accepted empty 404 bodies). `FACTORY_API_BASE_URL` is undocumented and may change between versions, so a droid smoke test built on it is fragile.
- The allowlist proxy. Stage 0 used deny-all; the allowlist is Stage 1.
- Credit accounting. Both CLIs reported numbers computed against the stub; real credits are unverified.

## Proposed spec changes (not applied; for your review)

- Droid allowlist must include api.factory.ai in addition to the model host. Add the claude equivalent after Stage 3 shows the real hosts.
- Permission flags: droid `--skip-permissions-unsafe` (verified in the container), claude `--dangerously-skip-permissions`. The spec's "or `--auto high`" for droid stays an alternative.
- Denial classification inputs: claude `result.permission_denials`; droid `tool_call_counts.*.refused` and `isError` results.
- Main-loop proof rule for droid: init `model` equals the pinned model and `usage.by_model` has no other entry. Multiple entries in `by_model` cannot be labelled, so under the current spec such a run is `invalid`. That may be stricter than you want.
- The smoke test asserts observed behavior (file created, command ran, denial seen when expected), never flag semantics.
