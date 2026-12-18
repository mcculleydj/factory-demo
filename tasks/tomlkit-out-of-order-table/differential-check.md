# Differential check: added after the first runs

This task's differential check (`differential.json` and `differential/`) was added **after** the first agent runs on this task (the saved runs from 2026-12-17). Those runs were graded without it, and the check never changes a verdict, so results from before and after are comparable. The check was applied to the saved patches afterwards, without running any agent.

For this task the check was also motivated by a finding on those first runs: both agents' fixes accepted TOML that the maintainer's fix rejects. The generator itself was written from the ticket and from tomllib's behavior (see the pull request for how independent it is). Where `tomllib` is available the check also reports agreement with it.

The check is not part of the task hash, so `task.lock.json` was not re-derived and stays valid.

What it does: it runs a seeded generator (seed 13) inside the task image with no network, for the base code, the maintainer's fix and each patch, and reports how many generated inputs behave differently from the maintainer's fix. "Differs from reference" is information, not a failure. See the "Differential check" section of `specification.md`.
