#!/bin/bash
set -e
cd /work
git init -q
git config user.email a@b.c
git config user.name a
echo '{"name":"t","type":"module"}' > package.json
echo PILOT_CLAUDE_MD > CLAUDE.md
echo PILOT_AGENTS_MD > AGENTS.md
git add -A
git commit -qm base
