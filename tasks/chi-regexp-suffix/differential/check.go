// Differential check for the regexp-placeholder-with-suffix ticket.
//
// Route sets and request paths are generated from chi's documented URL pattern grammar
// ({name}, {name:regexp}, literal text around placeholders, a trailing *), with the documented rule
// that a placeholder never matches a "/". Nothing here is derived from any patch.
//
// Outcome: "200 <matched pattern> <param=value,...>", "404", "405" or "panic: ...".
// There is no independent oracle for chi routing, so no "oracle" field is emitted.
package main

import (
	"bufio"
	"encoding/json"
	"fmt"
	"math/rand"
	"net/http"
	"net/http/httptest"
	"os"
	"sort"
	"strconv"
	"strings"

	"github.com/go-chi/chi/v5"
)

const routeSets = 3500

var statics = []string{"a", "b", "re", "x", "files", "v1"}

var regexps = []string{
	"[^.]+", "[^.]*", "[a-z]+", "[a-z0-9-]+", "\\d+", "[0-9]{2}", ".+", ".*", "[^/]+", "[a-z/]+", "a|b|c", "(a|b)", "[^-]+", "[A-Za-z]+",
}

var literals = []string{".json", ".html", "-x", ".tar.gz", "_v"}

var fills = []string{"a", "b", "ab", "1", "12", "a.json", "a.b", "a-x", "x-y", "a/b", "a/b/c", "a.b.json", "a.json.json", "a/b.json", "", "A", "007", "a.tar.gz", "b_v"}

type gen struct{ rng *rand.Rand }

func (g gen) pick(xs []string) string { return xs[g.rng.Intn(len(xs))] }

// segment returns a pattern segment, allocating parameter names from *n.
func (g gen) segment(n *int) string {
	name := func() string { *n++; return "p" + strconv.Itoa(*n) }
	ph := func() string {
		if g.rng.Intn(3) == 0 {
			return "{" + name() + "}"
		}
		return "{" + name() + ":" + g.pick(regexps) + "}"
	}
	switch g.rng.Intn(9) {
	case 0, 1:
		return g.pick(statics)
	case 2:
		return ph()
	case 3, 4:
		return ph() + g.pick(literals)
	case 5:
		return g.pick(statics) + "-" + ph()
	case 6:
		return ph() + g.pick(literals) + g.pick(literals)
	case 7:
		a := ph()
		return a + "." + ph()
	default:
		return g.pick(statics) + ph() + g.pick(literals)
	}
}

func (g gen) pattern() string {
	n := 0
	segs := []string{}
	for i := 0; i < 1+g.rng.Intn(3); i++ {
		segs = append(segs, g.segment(&n))
	}
	p := "/" + strings.Join(segs, "/")
	if g.rng.Intn(8) == 0 {
		p += "/*"
	}
	return p
}

// instantiate replaces each placeholder with a fill that may itself contain slashes.
func (g gen) instantiate(p string) string {
	var b strings.Builder
	for i := 0; i < len(p); i++ {
		if p[i] == '{' {
			depth := 0
			j := i
			for ; j < len(p); j++ {
				if p[j] == '{' {
					depth++
				} else if p[j] == '}' {
					depth--
					if depth == 0 {
						break
					}
				}
			}
			b.WriteString(g.pick(fills))
			i = j
			continue
		}
		if p[i] == '*' {
			b.WriteString(g.pick(fills))
			continue
		}
		b.WriteByte(p[i])
	}
	return b.String()
}

func (g gen) randomPath() string {
	segs := []string{}
	for i := 0; i < 1+g.rng.Intn(4); i++ {
		if g.rng.Intn(2) == 0 {
			segs = append(segs, g.pick(statics))
		} else {
			segs = append(segs, g.pick(fills))
		}
	}
	return "/" + strings.Join(segs, "/")
}

func evaluate(patterns []string, path string) (out string) {
	defer func() {
		if r := recover(); r != nil {
			out = fmt.Sprintf("panic: %v", r)
		}
	}()
	r := chi.NewRouter()
	for _, p := range patterns {
		p := p
		r.Get(p, func(w http.ResponseWriter, req *http.Request) {
			rc := chi.RouteContext(req.Context())
			keys := append([]string{}, rc.URLParams.Keys...)
			vals := append([]string{}, rc.URLParams.Values...)
			parts := []string{}
			for i := range keys {
				parts = append(parts, keys[i]+"="+vals[i])
			}
			sort.Strings(parts)
			fmt.Fprintf(w, "200 %s %s", rc.RoutePattern(), strings.Join(parts, ","))
		})
	}
	req := httptest.NewRequest("GET", "http://example.com/", nil)
	req.URL.Path = path
	req.URL.RawPath = ""
	rec := httptest.NewRecorder()
	r.ServeHTTP(rec, req)
	if rec.Code == 200 {
		return rec.Body.String()
	}
	return strconv.Itoa(rec.Code)
}

func main() {
	seed := int64(13)
	if s := os.Getenv("PILOT_DIFF_SEED"); s != "" {
		v, err := strconv.ParseInt(s, 10, 64)
		if err != nil {
			panic(err)
		}
		seed = v
	}
	g := gen{rand.New(rand.NewSource(seed))}
	w := bufio.NewWriter(os.Stdout)
	defer w.Flush()
	seen := map[string]bool{}
	emit := func(patterns []string, path string) {
		input := path + "\n" + strings.Join(patterns, "\n")
		if seen[input] {
			return
		}
		seen[input] = true
		b, _ := json.Marshal(map[string]string{"input": input, "outcome": evaluate(patterns, path)})
		w.Write(b)
		w.WriteByte('\n')
	}
	// The ticket's own route set with the requests it lists, then variations.
	ticket := []string{"/re/{name:[^.]+}.json", "/bare/{name:[^.]+}", "/plain/{name}.json"}
	for _, p := range []string{"/re/a.json", "/re/a/b.json", "/bare/a/b", "/plain/a/b.json", "/re/a.b.json", "/re/.json", "/bare/a.b", "/plain/a.json"} {
		emit(ticket, p)
	}
	for i := 0; i < routeSets; i++ {
		patterns := []string{}
		for j := 0; j < 1+g.rng.Intn(3); j++ {
			patterns = append(patterns, g.pattern())
		}
		for k := 0; k < 3; k++ {
			emit(patterns, g.instantiate(g.pick(patterns)))
		}
		for k := 0; k < 3; k++ {
			emit(patterns, g.randomPath())
		}
	}
}
