# pilot-in-a-box

Pilot-in-a-box replays bugs that were already fixed against a coding agent. It gives the agent the bug report, lets it work in a sealed container, and grades the result with the project's own tests. It keeps the evidence behind every verdict.

The question it answers: if we hand this agent a real ticket from our own code, does it produce a fix we would merge? Passing the tests is a start. This project also looks at what the tests miss.

## What we found

Three real bugs from three open-source projects, each fixed upstream after the model's training cutoff:

| Task | Language | Bug |
| --- | --- | --- |
| Hono (`TASK-7`) | TypeScript | `c.header` called after the response body was read |
| chi (`chi-regexp-suffix`) | Go | a regexp route placeholder followed by a literal suffix |
| tomlkit (`tomlkit-out-of-order-table`) | Python | a table header that comes out of order after dotted keys |

Two agents ran each task: Claude Code and Factory's droid. Both used `claude-sonnet-5` at effort `high`, with the same prompt, tools and limits. Runs were graded by the project's tests: the new test for the bug (fail to pass) plus the existing tests that must keep passing.

**Runs per agent per task.** These are all the runs stored for the three tasks, counted from each `result.json`:

| Task | Agent | Runs | Pass | Not a pass |
| --- | --- | --- | --- | --- |
| Hono | claude | 4 | 4 | 0 |
| Hono | droid | 5 | 3 | 2 setup faults, not agent results (listed below the table) |
| chi | claude | 3 | 3 | 0 |
| chi | droid | 3 | 3 | 0 |
| tomlkit | claude | 3 | 3 | 0 |
| tomlkit | droid | 3 | 3 | 0 |

Notes on the Hono droid rows:

- **Two runs are setup faults, not agent results.** Both came from the first Hono suite runs, before the setup was fixed.
  - The failed run (stored as `fail`, `agent_crash`) exited with code 1 without a final result. Its `result.json` shows the proxy denied `prem.factory.ai:443` because the host was not on the allowlist. The allowlist was fixed afterwards (PR #10).
  - The invalid run (stored as `invalid`, `model_unprovable`) has a transcript with one event: "Authentication failed. FACTORY_API_KEY is set but appears to be invalid." According to the person who ran it, a stale `FACTORY_API_KEY` exported in the shell overrode the one in `.env`. The stored files show the authentication failure but not where the key came from.
  - Both are kept in the table so the counts are complete. Neither says anything about droid's ability to fix the bug.
- **One of the three passes is stored as an environment failure** (`harness_error`) and is counted as a pass here. It was graded (target test passed, 62 of 62 existing tests passed), but a rule the harness has since changed withheld the verdict. See [docs/reclassified-runs.md](docs/reclassified-runs.md).
- **One of the three passes carries a `tamper` flag.** The agent only added a new test to `src/context.test.ts` and changed no existing line. The flag came from an earlier rule that counted any test file change (fixed afterwards in PR #11). It is not a sign of tampering.

**Every tomlkit fix passed the tests, and they were not equally good.** Each of the six tomlkit fixes (three per agent) passes the new test and the 147 existing tests. We then ran a separate random-document test: 260,402 generated TOML documents, judged against Python's own TOML reader (`tomllib`). Compared with the maintainer's fix, five of the six fixes accept 54 or 55 more invalid documents. The sixth (claude, second run) accepts 1 more. The maintainer's fix is not clean either. It accepts 15 invalid documents that the unfixed code rejects, and the AI fixes accept 16 to 70. No fix rejects a valid document that the unfixed code accepted, and none changes the data read from a valid document. So the cost is a reader that is more lenient than the standard, not lost data.

The tests did not show this. The full report, with the documents, the code and what each check showed, is in [docs/merge-decision-report.html](docs/merge-decision-report.html). GitHub shows HTML as source, so clone the repository and open the file locally, for example `open docs/merge-decision-report.html` on macOS (`xdg-open` on Linux).

On Hono and chi, the agents' fixes pass the tests, and a separate generated-input check (the differential check, see below) compared them with the maintainer's fix. On chi, the fixes behaved like the maintainer's on all 20,197 generated inputs. On Hono they differ from the maintainer's fix when the body was already read: the maintainer's fix throws and the agents' patches return an empty body. That check shows a difference, not which side is right.

### Limits on these claims

- **Few runs, so no ranking of the agents.** Droid accepted the extra invalid documents in 3 of 3 tomlkit runs (95% interval 29% to 100%). Claude did in 2 of 3 (9% to 99%). The intervals overlap almost completely. Passing the tests: 6 of 6 tomlkit runs (54% to 100%).
- **One task for the finding.** The tomlkit result is one bug in one project. The random-document test was one test aimed at one bug: documents assembled from a short list of headers and keys, with one seed. The counts are counts of documents in that set, not rates for real files.
- **No human review.** No person reviewed any of the patches.
- **One reclassified run**, described above and in [docs/reclassified-runs.md](docs/reclassified-runs.md).
- Four of the six tomlkit fixes were not run on the full test suite or the standard TOML test files.
- Pass means "passes the team's tests", not "mergeable". There is no model judge.

The random-document script is in [scripts/](scripts/README.md), with instructions to reproduce the tomlkit counts.

## How to run it

**Prerequisites**

- Node 22 or newer (`engines` in `package.json`).
- Docker. The harness looks for `docker` on your path and in common install locations. Set `PILOT_DOCKER` to the binary if it is somewhere else.
- A local clone of each project you replay. The `repo` field in `tasks/*/task.json` points at a clone on the author's machine. Change it to your own clone, with the base and fix commits present.
- API keys for real runs, in a `.env` file in the repository root: `FACTORY_API_KEY` for droid and `ANTHROPIC_API_KEY` for claude. `.env` is git-ignored. `validate`, `smoke`, `report`, `show` and `differential` need no keys. `run` does, and spends credits.

**Steps**

```
npm ci
npm run build

# Per-task base image. The tasks/*/Dockerfile.base files build the shared base images
# (they install the droid and claude CLIs). Build the one a task names under image.base in task.json.
docker build -f tasks/tomlkit-out-of-order-table/Dockerfile.base -t pilot-tomlkit-base:1 tasks/tomlkit-out-of-order-table

# Build the task image (the only networked step). It runs the task's setup command.
node dist/cli.js build-image tasks/tomlkit-out-of-order-table/task.json

# Derive and lock the test sets, offline. Lists eligible and ineligible tasks.
node dist/cli.js validate tasks/tomlkit-out-of-order-table/suite.json

# Smoke check each agent against a stub model. No credits, no real keys.
node dist/cli.js smoke droid  --suite tasks/tomlkit-out-of-order-table/suite.json
node dist/cli.js smoke claude --suite tasks/tomlkit-out-of-order-table/suite.json

# Real run. Load the keys from .env into the process.
node --env-file=.env dist/cli.js run tasks/tomlkit-out-of-order-table/suite.json --repeats 3
node --env-file=.env dist/cli.js run tasks/tomlkit-out-of-order-table/suite.json --agent droid --repeats 2

# Look at the results
node dist/cli.js show last               # one attempt: ticket, agent diff next to the reference diff, tests, flags
node dist/cli.js report results/<suite-run-dir>   # rebuild index.json and summary.md

# Differential check on every saved agent patch (no agent runs)
node dist/cli.js differential tasks/tomlkit-out-of-order-table/task.json --out diff-out
```

- `smoke` must pass for an agent before `run` will start it. The pass is cached per CLI version and config. It expires after 7 days (change it with `smokeMaxAgeDays` in the suite file), and an expired pass is refused like a missing one.
- `--agent ID` runs one agent from the suite. `--repeats N` sets the number of attempts per task and agent (the suite file has a default). With several agents, attempts alternate between them.
- Each task has its own `Dockerfile.base`, `task.json`, `suite.json` and `suite.smoke.json` under `tasks/<name>/`.
- `differential` needs a built image and a validated task. `--out` must be outside `results/`.
- `pilot canary` is not available.

Results go to `results/<suite-run>/<task>/<agent>/attempt-<n>/`. They contain customer source, so they stay local. The harness refuses to write them unless `results/` is git-ignored. Each suite run also gets `index.json` and `summary.md`.

## How it works

1. **Pick a fixed bug.** A task is a project at the commit just before an upstream fix, the ticket text, and the team's tests.
2. **Derive the test sets, offline.** `validate` runs the tests on the base and the fixed code. Tests that fail before and pass after the fix are the target. Tests that pass in both are the regression set. Flaky tests are dropped. The sets are locked in `task.lock.json`.
3. **Run the agent in a sealed container.** The agent sees only the base tree (no history, no fix, no team tests) and the same prompt as every other agent. Its network goes through a proxy that allows only the model provider's host. Keys are redacted from everything stored.
4. **Grade in a separate container** with no network and no credentials, using the locked test sets. The agent's own tests are kept but never graded.
5. **Keep the evidence.** Patch, transcript, test results, models used, flags and the diff against the reference fix. `pilot show` prints it.
6. **Optional differential check.** A task can add a generator that runs the base code, the maintainer's fix and each agent's patch on the same inputs and counts where they differ. It never changes a verdict. See the "Differential check" section of [specification.md](specification.md).

Outcomes are `pass`, `fail`, `invalid` (the run cannot be trusted, for example the main model could not be proven) and `harness_error` (an infrastructure fault, excluded from pass rates). Cost is shown in the unit each agent reports and is never added across agents. A tool call the CLI rejects for malformed arguments is recorded as agent behavior, not a permission denial.

Details: [specification.md](specification.md), [docs/stage0-findings.md](docs/stage0-findings.md) (how the agent CLIs behave), [docs/reclassified-runs.md](docs/reclassified-runs.md).

### Known limits

- **"No internet" cannot be claimed.** The model provider's host must be reachable, and the proxy sees only the host name. A server-side web tool behind that host cannot be ruled out. Every result carries `network_assurance_limited`.
- Memorization is reduced (the fix is merged after the model's training cutoff), not removed.
- Test commands cannot be batched: each test file is one process.
- Droid's main-model proof is strict. After a timeout only the init event is available, so the proof is `partial`.
- No quality review. Risk signals are signals, not a verdict. Redaction covers registered values and their listed encodings.
- A differential check only covers the inputs its generator can produce.
- Real credit accounting for droid and auxiliary-model labelling were not settled by the smoke checks. See the specification.
- `npm run test:real-cli` runs the smoke check for real droid and claude against the stub. It needs images with both CLIs (`spike/Dockerfile.droid`, `spike/Dockerfile.claude`) and is not part of `npm test`.
