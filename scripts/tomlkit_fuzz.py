# Random-document test for tomlkit: compares tomlkit with Python's tomllib.
#
# usage: python3 tomlkit_fuzz.py <dir containing the tomlkit package> <output.json>
#
# Needs Python 3.11 or newer (for tomllib). Offline; no third-party packages.
# The documents are fixed by the seed (7), so the same input gives the same output.
# See scripts/README.md.
import sys, random, tomllib, json
sys.path.insert(0, sys.argv[1])
import tomlkit
H = ["[a]", "[x]", "[a.b]", "[a.b.e]", "[a.b.c]", "[a.e]", "[[a]]", "[[a.b]]", "[[a.b.e]]", "[b]"]
K = ["b.c = 1", "b.d = 2", "b = 1", "c = 1", "d = 1", "e.f = 1", "b.e.f = 1", "a.b = 1", "b.c.d = 1", "b = {}", "e = []", "f = 3"]
def docs(n):
    rng = random.Random(7); seen = set()
    for _ in range(n):
        lines = []
        for _ in range(rng.randint(2, 5)):
            if rng.random() < 0.85: lines.append(rng.choice(H))
            for _ in range(rng.randint(0, 2)): lines.append(rng.choice(K))
        d = "\n".join(lines) + "\n"
        if d not in seen: seen.add(d); yield d
res = {"total": 0, "valid": 0, "wrong": {}}
for d in docs(300000):
    res["total"] += 1
    try: want = tomllib.loads(d)
    except Exception: want = None
    res["valid"] += want is not None
    try:
        p = tomlkit.parse(d); kind = None
        if want is None: kind = "accepts_invalid"
        elif p.unwrap() != want: kind = "wrong_data"
        elif tomlkit.dumps(p) != d: kind = "changed_on_dump"
    except Exception as e:
        kind = None if want is None else "rejects_valid"
    if kind: res["wrong"].setdefault(kind, []).append(d)
json.dump(res, open(sys.argv[2], "w"))
