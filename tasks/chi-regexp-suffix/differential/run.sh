#!/bin/sh
# The program must live inside the module to import it; the module cache is offline (GOPROXY=off).
set -e
rm -rf /work/_pilotdiff
mkdir /work/_pilotdiff
cp /opt/pilot-diff/check.go /work/_pilotdiff/main.go
cd /work
go run ./_pilotdiff
