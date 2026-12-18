# Runs reclassified by the rejected-tool-call rule

The rule "a malformed or rejected-arguments tool call is not a permission denial" was added after the first results were seen (TASK-15). Stored `result.json` files were not rewritten. This note records what the new rule gives for the one stored run it affects.

## 20261218-015229-dxsd / TASK-7 / droid / attempt-1

| | Stored result.json | New rule |
|---|---|---|
| Verdict | `harness_error` (`agent_permissions`: "a capability the spec grants was denied: Read") | `pass` |
| Cause | droid's summary counted one rejected Read call ("Tool call rejected, nothing was run ... not valid JSON") as `refused` | recorded as a rejected call, not a denial |

The run was graded at the time: target passed, regression 62 of 62 (none failing or missing), main model `claude-sonnet-5` as pinned, no contamination. The verdict was withheld by the classifier, not by a missing grade.

**(a) Re-classification from the stored grade.** The new droid adapter over the stored transcript, plus the stored grade summary and contamination list, through the current `classify()`: `pass` ("target tests pass and no regression"). The agent exit code was taken as 0 (the run completed). Read-only; nothing under results/ was changed.

**(b) Offline re-grade.** The stored `agent.patch` (699 bytes) was graded again with the existing `grade()` in a fresh network-none grader container, in the validated image `pilot-task-task-7:2c73cb05872828f5` (the same image and base tree as the run, from the lock), with the same fix-version target tests. No model, no agent rerun. Result: target passed, regression passed 62 of 62, none failing or missing, **identical to the stored grade**, and the per-test results match the stored `tests/target.json` and `tests/regression.json` exactly.

The stored result.json is unchanged and still says `harness_error`. Treat the run as a `pass` under the new rule when reading the suite, and keep this note with the first results. The differential check and flags were not re-run.
