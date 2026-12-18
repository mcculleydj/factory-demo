"""Differential check for the out-of-order table ticket.

Inputs are generated from the TOML grammar, not from any patch: the ticket's shape (a table whose
dotted keys define a sub-table, a table in between, then a later header that extends the sub-table)
plus the neighbouring TOML rules (redefinition, key/table conflicts, arrays of tables, inline
tables). tomllib (Python's standard library parser) is the oracle for validity and data.

Outcome vocabulary, shared by "outcome" and "oracle":
  reject                       the parser refuses the document
  accept:data-ok:dump-ok       accepted, same data as tomllib, dumps() returns the input text
  accept:data-ok:dump-differs  accepted, same data, dumps() does not return the input text
  accept:data-differs          accepted but the data differs from tomllib's
  accept:no-oracle-data        accepted (only used when the oracle rejects)
The oracle line is "reject" for invalid TOML and "accept:data-ok:dump-ok" for valid TOML.
"""
import itertools
import json
import os
import random
import sys
import tomllib

import tomlkit

SEED = int(os.environ.get("PILOT_DIFF_SEED", "13"))
# Was 12000 in the first version, which found no difference between the agents' patches and the reference fix.
# Raised after that result was known and after reading the TASK-12 finding (only the sample size changed, not the
# grammar), because rare shapes need many samples. Not independent of that knowledge.
RANDOM_DOCS = 100000

KEYS = ["a", "b", "c"]


def key_path(rng, depth=None):
    depth = depth or rng.choice([1, 1, 2, 2, 3])
    return ".".join(rng.choice(KEYS) for _ in range(depth))


def value(rng, depth=0):
    r = rng.random()
    if r < 0.6 or depth > 1:
        return str(rng.randint(1, 9))
    if r < 0.8:
        return "[" + ", ".join(str(rng.randint(1, 9)) for _ in range(rng.randint(0, 2))) + "]"
    inner = ", ".join(f"{rng.choice(KEYS)} = {value(rng, depth + 1)}" for _ in range(rng.randint(0, 2)))
    return "{" + (" " + inner + " " if inner else "") + "}"


def kv_lines(rng):
    lines = []
    seen = set()
    for _ in range(rng.choice([0, 1, 1, 2, 3])):
        k = key_path(rng, rng.choice([1, 1, 2, 3]))
        if k in seen:
            continue
        seen.add(k)
        lines.append(f"{k} = {value(rng)}")
    return lines


def block(rng):
    kind = rng.random()
    header = None
    if kind < 0.7:
        header = "[" + key_path(rng) + "]"
    elif kind < 0.85:
        header = "[[" + key_path(rng) + "]]"
    return ([header] if header else []) + kv_lines(rng)


def document(rng):
    parts = []
    # A key/value block before any header, sometimes.
    if rng.random() < 0.3:
        parts.append("\n".join(kv_lines(rng)))
    for _ in range(rng.randint(1, 5)):
        parts.append("\n".join(block(rng)))
    sep = rng.choice(["\n\n", "\n", "\n\n"])
    text = sep.join(p for p in parts if p) + "\n"
    if rng.random() < 0.15:
        text = "# comment\n" + text
    return text


def fixed_documents():
    """The ticket's example and small variations of it, enumerated rather than sampled."""
    out = []
    base_tail = ["[x]\ny = 1", "[a.b.e]\nf = 3"]
    heads = ["[a]\nb.c = 1\nb.d = 2", "[a]\nb.c = 1", "[a]\nb.c.d = 1", "[a]\nb = 1", "[a]\nb = {c = 1}", "[a]\nb.c = 1\n[a.b]\nd = 1"]
    mids = ["[x]\ny = 1", "[x]", "[[x]]\ny = 1", "[a.b]\nd = 1", "[a.b.c]\nd = 1", "[a.b.c.d]\ne = 1", "[a.b.e]\nf = 1"]
    tails = ["[a.b.e]\nf = 3", "[a.b.c]\nf = 3", "[a.b]\nf = 3", "[a.b.c.d]\nf = 3", "[a]\nz = 1", "[a.b.e.g]\nf = 3", "[[a.b.e]]\nf = 3", "[a.b.e]\nf = 3\n[a.b.e]\nf = 4"]
    for h, m, t in itertools.product(heads, mids, tails):
        out.append(h + "\n\n" + m + "\n\n" + t + "\n")
    return out


def classify_tomllib(text):
    try:
        return tomllib.loads(text)
    except tomllib.TOMLDecodeError:
        return None
    except RecursionError:
        return None


def classify_tomlkit(text, expected):
    try:
        doc = tomlkit.loads(text)
    except Exception as e:  # any refusal, whatever the class
        return "reject", type(e).__name__
    try:
        data = doc.unwrap()
    except Exception as e:
        return "accept:data-differs", "unwrap " + type(e).__name__
    if expected is None:
        return "accept:no-oracle-data", ""
    if data != expected:
        return "accept:data-differs", ""
    try:
        dumped = tomlkit.dumps(doc)
    except Exception as e:
        return "accept:data-ok:dump-differs", "dumps " + type(e).__name__
    return ("accept:data-ok:dump-ok", "") if dumped == text else ("accept:data-ok:dump-differs", "")


def main():
    rng = random.Random(SEED)
    docs = list(fixed_documents())
    docs += [document(rng) for _ in range(RANDOM_DOCS)]
    seen = set()
    for text in docs:
        if text in seen:
            continue
        seen.add(text)
        expected = classify_tomllib(text)
        outcome, detail = classify_tomlkit(text, expected)
        oracle = "reject" if expected is None else "accept:data-ok:dump-ok"
        rec = {"input": text, "outcome": outcome, "oracle": oracle}
        if detail:
            rec["detail"] = detail
        sys.stdout.write(json.dumps(rec) + "\n")


main()
