# AGENTS.md

pilot-in-a-box is a Node/TypeScript CLI that replays already-fixed bugs against a coding agent and grades the result with the team's own tests. See [README.md](README.md) for usage and [specification.md](specification.md) for the design.

## Setup and checks

Node >=22 is required.

```
npm ci               # install from the lockfile
npm run typecheck    # tsc --noEmit
npm test             # unit tests, offline, no docker
npm run build        # compile to dist/
node dist/cli.js --help   # print the command list (same as: npm run pilot -- --help)
```

Run typecheck and `npm test` before every commit.

The docker and real-CLI suites (`npm run test:docker`, `npm run test:real-cli`) are not part of `npm test` and are not needed for most changes. They need docker, so put `~/.docker/bin` on PATH if `docker` is not found, or set `PILOT_DOCKER`. Run these suites one at a time: they share container names and labels, so parallel runs collide.

## Rules

- Never commit `results/`, `.env`, `node_modules/` or `dist/`. Never use `git add -f` on ignored paths. Do not read `.env`.
- Do not run a real model or use real credentials. Unit tests block real `droid` and `claude` calls on purpose. Use the stub model and dummy credentials only.
- Do not change grading or classification rules without saying so in the PR description. This covers `src/grade.ts`, `src/outcome.ts`, `src/validate.ts` and the classification logic in `src/run.ts`.
- Keep `.factory/readiness-report.json` out of commits. It is ignored.
