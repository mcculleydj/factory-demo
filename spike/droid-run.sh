#!/bin/bash
# usage: droid-run.sh <extra droid flags...>   (prompt fixed)
bash /tmp/setup-work.sh
timeout 40 droid exec -m custom:stub --settings /tmp/settings.stub.json --only-tools Read,Glob,Grep,LS,Create,Edit,Execute,TodoWrite -o stream-json --cwd /work "$@" "Create hello.txt then run the tests" > /tmp/out.jsonl 2> /tmp/err.txt
echo exit=$?
echo STDERR; head -c 1500 /tmp/err.txt; echo
echo EVENTS; cat /tmp/out.jsonl
echo FILES; cat /work/hello.txt 2>&1; git -C /work status --short
