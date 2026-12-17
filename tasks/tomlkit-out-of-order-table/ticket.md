# Valid TOML with an out-of-order table header fails to parse

This is valid TOML and loads with the standard library's `tomllib`:

    [a]
    b.c = 1
    b.d = 2

    [x]
    y = 1

    [a.b.e]
    f = 3

`tomlkit.loads` raises:

    ParseError: Key "b" already exists. at line 9 col 0

Expected: tomlkit parses the document, with the same data as tomllib, and dumping it returns the original text.
