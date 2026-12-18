# scripts

## tomlkit_fuzz.py

The random-document test behind the tomlkit numbers in the report. It builds 300,000 random TOML documents (260,402 after removing repeats) from a short list of table headers and keys. The list was aimed at one bug. It reads each document with Python's `tomllib` and with the tomlkit under test, and records where they disagree.

Kinds of disagreement it records, under `wrong` in the output:

- `accepts_invalid`: `tomllib` rejects the document, tomlkit accepts it.
- `rejects_valid`: `tomllib` accepts it, tomlkit rejects it.
- `wrong_data`: both accept it, the data differs.
- `changed_on_dump`: tomlkit accepts it, but writing it back does not give the same text.

### Needs

- Python 3.11 or newer (`tomllib`). No other packages.
- A source tree that holds the `tomlkit` package folder, for each version you want to test.
- No network.

### Run

`tomlkit` comes from the task's repository (the `repo` field of `tasks/tomlkit-out-of-order-table/task.json`). The commits are in `task.json`: `baseCommit` is the unfixed code, `fixCommit` is the maintainer's fix.

```
mkdir -p /tmp/fuzz/base /tmp/fuzz/maintainer /tmp/fuzz/out
git -C <tomlkit clone> archive <baseCommit> | tar -x -C /tmp/fuzz/base
git -C <tomlkit clone> archive <fixCommit> | tar -x -C /tmp/fuzz/maintainer
python3 scripts/tomlkit_fuzz.py /tmp/fuzz/base /tmp/fuzz/out/base.json
python3 scripts/tomlkit_fuzz.py /tmp/fuzz/maintainer /tmp/fuzz/out/maintainer.json
```

To test an agent's fix, apply its `agent.patch` (limited to `tomlkit/`) to a copy of the base tree and run the script on that copy.

If your Python is older than 3.11, run it in a container with no network instead. Any image with Python 3.11 works, for example the task's base image:

```
docker run --rm --network none \
  -v /tmp/fuzz/base:/src:ro -v "$PWD/scripts/tomlkit_fuzz.py":/fuzz.py:ro -v /tmp/fuzz/out:/out \
  pilot-tomlkit-base:1 python3 /fuzz.py /src /out/base.json
```

Each run takes about 40 seconds.

### Expected output

The seed is fixed, so the document set is the same every time: 260,402 documents, 68,988 valid according to `tomllib`. Count the entries per kind:

```
python3 -c "import json,sys; j=json.load(open(sys.argv[1])); print(j['total'], j['valid'], {k: len(v) for k, v in j['wrong'].items()})" /tmp/fuzz/out/base.json
```

| Version | accepts_invalid | rejects_valid | changed_on_dump |
| --- | --- | --- | --- |
| unfixed code | 721 | 1013 | 1927 |
| maintainer fix | 736 | 980 | 1927 |

`wrong_data` does not appear for either. The agent fixes in the report give 737 to 791 for `accepts_invalid`.

### What a rerun showed

The unfixed code and the maintainer fix, run in a no-network container with Python 3.11.2, gave output files byte-identical to the ones behind the report. One agent fix (one droid run) also gave a byte-identical file (780 accepted invalid documents).
