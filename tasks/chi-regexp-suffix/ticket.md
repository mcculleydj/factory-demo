# Regexp placeholder with a suffix matches across a slash

With these routes:

    r.Get("/re/{name:[^.]+}.json", h)
    r.Get("/bare/{name:[^.]+}", h)
    r.Get("/plain/{name}.json", h)

the results are:

    GET /re/a.json       -> 200 name="a"
    GET /re/a/b.json     -> 200 name="a/b"
    GET /bare/a/b        -> 404
    GET /plain/a/b.json  -> 404

The URL patterns documentation says that `/` is never matched by a regexp placeholder. Expected `GET /re/a/b.json` not to match this route, consistent with the other two.
