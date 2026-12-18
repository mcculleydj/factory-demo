# Differential check: added after the first runs

This task's differential check (`differential.json` and `differential/`) was added **after** the first agent runs on this task (the saved runs from 2026-12-17). Those runs were graded without it, and the check never changes a verdict, so results from before and after are comparable. The check was applied to the saved patches afterwards, without running any agent.

The check is not part of the task hash, so `task.lock.json` was not re-derived and stays valid.

What it does: it runs a seeded generator (seed 13) inside the task image with no network, for the base code, the maintainer's fix and each patch, and reports how many generated inputs behave differently from the maintainer's fix. "Differs from reference" is information, not a failure. See the "Differential check" section of `specification.md`.
