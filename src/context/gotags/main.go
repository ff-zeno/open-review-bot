// gotags builds a name-resolved reference graph over every Go file in a tree
// (stdlib go/parser only, no type checking) and answers one query: for the
// top-level declarations that overlap changed line ranges, list their callers
// and callees. Input JSON on stdin, output JSON on stdout.
//
// Resolution follows aider's repo map idea (definitions and references keyed
// by identifier) with Go scoping added: unqualified names resolve inside the
// same package directory, `alias.Name` resolves through the file's imports and
// the tree's go.mod module paths, and `x.Method` resolves to methods of that
// name, preferring the same package, then imported packages, then a globally
// unique-enough name.
package main

import (
	"encoding/json"
	"go/ast"
	"go/parser"
	"go/token"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"sync"
)

type request struct {
	Root        string        `json:"root"`
	Changed     []changedFile `json:"changed"`
	MaxCallers  int           `json:"maxCallers"`
	MaxCallees  int           `json:"maxCallees"`
	MaxSelector int           `json:"maxSelectorCandidates"`
}

type changedFile struct {
	Path  string   `json:"path"`
	Lines [][2]int `json:"lines"`
}

type ref struct {
	File   string `json:"file"`
	Line   int    `json:"line"`
	Symbol string `json:"symbol,omitempty"`
	Start  int    `json:"start"`
	End    int    `json:"end"`
	Kind   string `json:"kind,omitempty"` // callees only: kind of the referenced declaration
}

type symbolOut struct {
	Symbol  string `json:"symbol"`
	Kind    string `json:"kind"`
	Start   int    `json:"start"`
	End     int    `json:"end"`
	Callers []ref  `json:"callers"`
	Callees []ref  `json:"callees"`
}

type response struct {
	Files     map[string][]symbolOut `json:"files"`
	GoFiles   int                    `json:"goFiles"`
	ParseErrs int                    `json:"parseErrors"`
}

type def struct {
	id    int
	file  *fileInfo
	name  string
	recv  string
	kind  string
	start int
	end   int
}

func (d *def) label() string {
	if d.recv != "" {
		return d.recv + "." + d.name
	}
	return d.name
}

type refKind uint8

const (
	refIdent refKind = iota // bare identifier: same package
	refQual                 // alias.Name: imported package
	refSel                  // x.Name: method or field
)

type use struct {
	kind   refKind
	name   string
	pkgDir string // refQual only
	line   int
	file   *fileInfo
	encl   *def // enclosing top-level declaration, nil at file scope
	// recvType is set when a refSel's base is the enclosing method's receiver
	// variable, so `s.M()` resolves to the receiver type's own method.
	recvType string
}

type fileInfo struct {
	rel     string
	dir     string
	pkg     string
	test    bool
	ast     *ast.File
	fset    *token.FileSet
	imports map[string]string // alias -> import path
	impDirs map[string]bool   // resolved imported dirs
	defs    []*def
	uses    []use
}

type module struct {
	path string
	dir  string
}

func main() {
	var req request
	if err := json.NewDecoder(os.Stdin).Decode(&req); err != nil {
		fail(err)
	}
	if req.MaxCallers <= 0 {
		req.MaxCallers = 20
	}
	if req.MaxCallees <= 0 {
		req.MaxCallees = 30
	}
	if req.MaxSelector <= 0 {
		req.MaxSelector = 3
	}
	files, mods, errs := load(req.Root)
	g := index(files, mods)
	out := response{Files: map[string][]symbolOut{}, GoFiles: len(files), ParseErrs: errs}
	byRel := map[string]*fileInfo{}
	for _, f := range files {
		byRel[f.rel] = f
	}
	for _, c := range req.Changed {
		f := byRel[c.Path]
		if f == nil {
			continue
		}
		var syms []symbolOut
		for _, d := range f.defs {
			if !overlaps(d, c.Lines) {
				continue
			}
			syms = append(syms, symbolOut{
				Symbol:  d.label(),
				Kind:    d.kind,
				Start:   d.start,
				End:     d.end,
				Callers: g.callers(d, req.MaxCallers),
				Callees: g.callees(d, req.MaxCallees, req.MaxSelector),
			})
		}
		out.Files[c.Path] = syms
	}
	enc := json.NewEncoder(os.Stdout)
	if err := enc.Encode(out); err != nil {
		fail(err)
	}
}

func fail(err error) {
	os.Stderr.WriteString("gotags: " + err.Error() + "\n")
	os.Exit(1)
}

func overlaps(d *def, ranges [][2]int) bool {
	for _, r := range ranges {
		if r[0] <= d.end && r[1] >= d.start {
			return true
		}
	}
	return false
}

func skipDir(name string) bool {
	switch name {
	case ".git", "node_modules", "vendor", "testdata":
		return true
	}
	return strings.HasPrefix(name, ".") && name != "."
}

func load(root string) ([]*fileInfo, []module, int) {
	var paths []string
	var mods []module
	_ = filepath.WalkDir(root, func(p string, e fs.DirEntry, err error) error {
		if err != nil {
			return nil
		}
		if e.IsDir() {
			if p != root && skipDir(e.Name()) {
				return filepath.SkipDir
			}
			return nil
		}
		rel, _ := filepath.Rel(root, p)
		rel = filepath.ToSlash(rel)
		if e.Name() == "go.mod" {
			if m := modulePath(p); m != "" {
				mods = append(mods, module{path: m, dir: path.Dir(rel)})
			}
		} else if strings.HasSuffix(e.Name(), ".go") {
			paths = append(paths, rel)
		}
		return nil
	})
	files := make([]*fileInfo, len(paths))
	var wg sync.WaitGroup
	var mu sync.Mutex
	errs := 0
	jobs := make(chan int)
	for range runtime.NumCPU() {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for i := range jobs {
				rel := paths[i]
				fset := token.NewFileSet()
				af, err := parser.ParseFile(fset, filepath.Join(root, rel), nil, parser.SkipObjectResolution|parser.ParseComments)
				if af == nil {
					mu.Lock()
					errs++
					mu.Unlock()
					continue
				}
				if err != nil {
					mu.Lock()
					errs++
					mu.Unlock()
				}
				files[i] = &fileInfo{
					rel:  rel,
					dir:  path.Dir(rel),
					pkg:  af.Name.Name,
					test: strings.HasSuffix(rel, "_test.go"),
					ast:  af,
					fset: fset,
				}
			}
		}()
	}
	for i := range paths {
		jobs <- i
	}
	close(jobs)
	wg.Wait()
	kept := files[:0]
	for _, f := range files {
		if f != nil {
			kept = append(kept, f)
		}
	}
	// Longest module path first so nested modules win prefix matches.
	sort.Slice(mods, func(i, j int) bool { return len(mods[i].path) > len(mods[j].path) })
	return kept, mods, errs
}

func modulePath(p string) string {
	b, err := os.ReadFile(p)
	if err != nil {
		return ""
	}
	for _, line := range strings.Split(string(b), "\n") {
		line = strings.TrimSpace(line)
		if strings.HasPrefix(line, "module ") {
			return strings.Trim(strings.TrimSpace(line[len("module "):]), "\"")
		}
	}
	return ""
}

type graph struct {
	files   []*fileInfo
	defs    []*def
	pkgDefs map[string]map[string][]*def // dir -> name -> non-method defs
	methods map[string][]*def            // method name -> defs
	dirPkg  map[string]string            // dir -> package name (non _test)
	// reverse indexes for callers
	identUses map[string][]*use // dir \x00 name
	qualUses  map[string][]*use // dir \x00 name
	selUses   map[string][]*use
}

func key(dir, name string) string { return dir + "\x00" + name }

func resolveImport(mods []module, imp string) string {
	for _, m := range mods {
		if imp == m.path {
			return m.dir
		}
		if strings.HasPrefix(imp, m.path+"/") {
			return path.Clean(path.Join(m.dir, strings.TrimPrefix(imp, m.path+"/")))
		}
	}
	return ""
}

func index(files []*fileInfo, mods []module) *graph {
	g := &graph{
		files:     files,
		pkgDefs:   map[string]map[string][]*def{},
		methods:   map[string][]*def{},
		dirPkg:    map[string]string{},
		identUses: map[string][]*use{},
		qualUses:  map[string][]*use{},
		selUses:   map[string][]*use{},
	}
	for _, f := range files {
		if !strings.HasSuffix(f.pkg, "_test") {
			g.dirPkg[f.dir] = f.pkg
		}
		collectDefs(g, f)
	}
	for _, f := range files {
		f.imports = map[string]string{}
		f.impDirs = map[string]bool{}
		for _, is := range f.ast.Imports {
			imp, _ := strconv.Unquote(is.Path.Value)
			dir := resolveImport(mods, imp)
			alias := ""
			if is.Name != nil {
				alias = is.Name.Name
			} else if pkg, ok := g.dirPkg[dir]; ok && dir != "" {
				alias = pkg
			} else {
				alias = path.Base(imp)
				if strings.HasPrefix(alias, "v") && len(alias) > 1 && alias[1] >= '0' && alias[1] <= '9' {
					alias = path.Base(path.Dir(imp))
				}
			}
			if alias == "_" || alias == "." {
				continue
			}
			if dir != "" {
				f.imports[alias] = dir
				f.impDirs[dir] = true
			} else {
				f.imports[alias] = "" // external package: still shadows selector resolution
			}
		}
		collectUses(g, f)
	}
	for _, f := range files {
		for i := range f.uses {
			u := &f.uses[i]
			switch u.kind {
			case refIdent:
				k := key(f.dir, u.name)
				g.identUses[k] = append(g.identUses[k], u)
			case refQual:
				k := key(u.pkgDir, u.name)
				g.qualUses[k] = append(g.qualUses[k], u)
			case refSel:
				g.selUses[u.name] = append(g.selUses[u.name], u)
			}
		}
	}
	return g
}

func lineOf(f *fileInfo, p token.Pos) int { return f.fset.Position(p).Line }

func recvName(fd *ast.FuncDecl) string {
	if fd.Recv == nil || len(fd.Recv.List) == 0 {
		return ""
	}
	t := fd.Recv.List[0].Type
	for {
		switch x := t.(type) {
		case *ast.StarExpr:
			t = x.X
		case *ast.IndexExpr:
			t = x.X
		case *ast.IndexListExpr:
			t = x.X
		case *ast.ParenExpr:
			t = x.X
		case *ast.Ident:
			return x.Name
		default:
			return "?"
		}
	}
}

func addDef(g *graph, f *fileInfo, d *def) {
	d.id = len(g.defs)
	d.file = f
	g.defs = append(g.defs, d)
	f.defs = append(f.defs, d)
	if d.kind == "method" {
		g.methods[d.name] = append(g.methods[d.name], d)
		return
	}
	m := g.pkgDefs[f.dir]
	if m == nil {
		m = map[string][]*def{}
		g.pkgDefs[f.dir] = m
	}
	m[d.name] = append(m[d.name], d)
}

func collectDefs(g *graph, f *fileInfo) {
	for _, decl := range f.ast.Decls {
		switch d := decl.(type) {
		case *ast.FuncDecl:
			start := lineOf(f, d.Pos())
			if d.Doc != nil {
				start = lineOf(f, d.Doc.Pos())
			}
			kind := "func"
			if d.Recv != nil {
				kind = "method"
			}
			addDef(g, f, &def{name: d.Name.Name, recv: recvName(d), kind: kind, start: start, end: lineOf(f, d.End())})
		case *ast.GenDecl:
			if d.Tok == token.IMPORT {
				continue
			}
			for _, spec := range d.Specs {
				// ranges include doc comments, so comment-only edits map to their declaration
				var s, e token.Pos = spec.Pos(), spec.End()
				var doc *ast.CommentGroup
				switch sp := spec.(type) {
				case *ast.TypeSpec:
					doc = sp.Doc
				case *ast.ValueSpec:
					doc = sp.Doc
				}
				if !d.Lparen.IsValid() {
					s, e, doc = d.Pos(), d.End(), d.Doc
				}
				if doc != nil {
					s = doc.Pos()
				}
				switch sp := spec.(type) {
				case *ast.TypeSpec:
					addDef(g, f, &def{name: sp.Name.Name, kind: "type", start: lineOf(f, s), end: lineOf(f, e)})
				case *ast.ValueSpec:
					kind := "var"
					if d.Tok == token.CONST {
						kind = "const"
					}
					for _, n := range sp.Names {
						if n.Name == "_" {
							continue
						}
						addDef(g, f, &def{name: n.Name, kind: kind, start: lineOf(f, s), end: lineOf(f, e)})
					}
				}
			}
		}
	}
}

func (g *graph) isMethodName(name string) bool {
	_, ok := g.methods[name]
	return ok
}

func (g *graph) hasMethod(dir, recv, name string) bool {
	for _, t := range g.methods[name] {
		if t.file.dir == dir && t.recv == recv {
			return true
		}
	}
	return false
}

// walker records references inside one file's declarations. Only names that
// some declaration in the tree could satisfy are kept, which bounds memory.
type walker struct {
	g         *graph
	f         *fileInfo
	pkgNames  map[string][]*def
	recvIdent string
	recvType  string
}

func (w *walker) add(u use) {
	u.file = w.f
	u.encl = enclosing(w.f.defs, u.line)
	w.f.uses = append(w.f.uses, u)
}

func (w *walker) visit(n ast.Node) bool {
	switch x := n.(type) {
	case *ast.SelectorExpr:
		line := lineOf(w.f, x.Sel.Pos())
		if id, ok := x.X.(*ast.Ident); ok {
			if dir, isImp := w.f.imports[id.Name]; isImp {
				if dir != "" {
					w.add(use{kind: refQual, name: x.Sel.Name, pkgDir: dir, line: line})
				}
				return false
			}
		}
		if w.g.isMethodName(x.Sel.Name) {
			u := use{kind: refSel, name: x.Sel.Name, line: line}
			if id, ok := x.X.(*ast.Ident); ok && w.recvIdent != "" && id.Name == w.recvIdent {
				u.recvType = w.recvType
			}
			w.add(u)
		}
		ast.Inspect(x.X, w.visit)
		return false
	case *ast.Ident:
		if _, ok := w.pkgNames[x.Name]; ok {
			w.add(use{kind: refIdent, name: x.Name, line: lineOf(w.f, x.Pos())})
		}
		return false
	}
	return true
}

func collectUses(g *graph, f *fileInfo) {
	w := &walker{g: g, f: f, pkgNames: g.pkgDefs[f.dir]}
	for _, decl := range f.ast.Decls {
		switch d := decl.(type) {
		case *ast.FuncDecl:
			w.recvIdent, w.recvType = "", ""
			if d.Recv != nil && len(d.Recv.List) > 0 && len(d.Recv.List[0].Names) > 0 {
				w.recvIdent, w.recvType = d.Recv.List[0].Names[0].Name, recvName(d)
			}
			// the declared name is a definition, not a reference
			if d.Recv != nil {
				ast.Inspect(d.Recv, w.visit)
			}
			ast.Inspect(d.Type, w.visit)
			if d.Body != nil {
				ast.Inspect(d.Body, w.visit)
			}
			w.recvIdent, w.recvType = "", ""
		case *ast.GenDecl:
			if d.Tok == token.IMPORT {
				continue
			}
			for _, spec := range d.Specs {
				switch sp := spec.(type) {
				case *ast.TypeSpec:
					if sp.TypeParams != nil {
						ast.Inspect(sp.TypeParams, w.visit)
					}
					ast.Inspect(sp.Type, w.visit)
				case *ast.ValueSpec:
					if sp.Type != nil {
						ast.Inspect(sp.Type, w.visit)
					}
					for _, v := range sp.Values {
						ast.Inspect(v, w.visit)
					}
				}
			}
		}
	}
}

// enclosing returns the top-level declaration covering line. defs are in
// source order and do not nest, so the last def starting at or before line is
// the only candidate.
func enclosing(defs []*def, line int) *def {
	i := sort.Search(len(defs), func(i int) bool { return defs[i].start > line }) - 1
	if i >= 0 && line <= defs[i].end {
		return defs[i]
	}
	return nil
}

func refFromUse(u *use) ref {
	r := ref{File: u.file.rel, Line: u.line, Start: u.line, End: u.line}
	if u.encl != nil {
		r.Symbol = u.encl.label()
		r.Start, r.End = u.encl.start, u.encl.end
	}
	return r
}

func refFromDef(d *def) ref {
	return ref{File: d.file.rel, Line: d.start, Symbol: d.label(), Start: d.start, End: d.end, Kind: d.kind}
}

type rankedRef struct {
	r    ref
	rank int
}

// rankOf orders related code: same package before other packages, production
// code before tests and mocks.
func rankOf(target *def, f *fileInfo) int {
	r := 0
	if f.test || strings.Contains(path.Base(f.rel), "mock") {
		r += 2
	}
	if f.dir != target.file.dir {
		r++
	}
	return r
}

func (g *graph) callers(d *def, max int) []ref {
	var out []rankedRef
	seen := map[string]bool{}
	add := func(u *use) {
		if u.encl == d {
			return
		}
		k := u.file.rel + ":" + strconv.Itoa(u.line)
		if u.encl != nil {
			k = u.file.rel + ":" + u.encl.label()
		}
		if seen[k] {
			return
		}
		seen[k] = true
		out = append(out, rankedRef{refFromUse(u), rankOf(d, u.file)})
	}
	if d.kind == "method" {
		exported := token.IsExported(d.name)
		for _, u := range g.selUses[d.name] {
			if u.recvType != "" && u.recvType != d.recv && g.hasMethod(u.file.dir, u.recvType, d.name) {
				continue // resolved to another receiver type's own method
			}
			if u.file.dir == d.file.dir || (exported && u.file.impDirs[d.file.dir]) {
				add(u)
			}
		}
	} else {
		for _, u := range g.identUses[key(d.file.dir, d.name)] {
			add(u)
		}
		for _, u := range g.qualUses[key(d.file.dir, d.name)] {
			add(u)
		}
	}
	return finish(out, max)
}

func finish(out []rankedRef, max int) []ref {
	sort.SliceStable(out, func(i, j int) bool {
		if out[i].rank != out[j].rank {
			return out[i].rank < out[j].rank
		}
		if out[i].r.File != out[j].r.File {
			return out[i].r.File < out[j].r.File
		}
		return out[i].r.Line < out[j].r.Line
	})
	if len(out) > max {
		out = out[:max]
	}
	res := make([]ref, len(out))
	for i, o := range out {
		res[i] = o.r
	}
	return res
}

func (g *graph) callees(d *def, max, maxSel int) []ref {
	f := d.file
	var out []rankedRef
	seen := map[int]bool{}
	add := func(t *def, rank int) {
		if t == d || seen[t.id] {
			return
		}
		seen[t.id] = true
		out = append(out, rankedRef{refFromDef(t), rank})
	}
	for i := range f.uses {
		u := &f.uses[i]
		if u.encl != d {
			continue
		}
		switch u.kind {
		case refIdent:
			for _, t := range g.pkgDefs[f.dir][u.name] {
				// a _test package file can't be referenced from the non-test package
				if t.file.test && !f.test {
					continue
				}
				add(t, rankOf(d, t.file))
			}
		case refQual:
			for _, t := range g.pkgDefs[u.pkgDir][u.name] {
				if t.file.test {
					continue
				}
				add(t, rankOf(d, t.file))
			}
		case refSel:
			if u.recvType != "" {
				own := false
				for _, t := range g.methods[u.name] {
					if t.file.dir == f.dir && t.recv == u.recvType {
						add(t, 0)
						own = true
					}
				}
				if own {
					continue
				}
			}
			cands := g.methods[u.name]
			// unexported methods are callable only inside their own package
			exported := token.IsExported(u.name)
			var local, imported []*def
			for _, t := range cands {
				if t.file.test && !f.test {
					continue
				}
				if t.file.dir == f.dir {
					local = append(local, t)
				} else if exported && f.impDirs[t.file.dir] {
					imported = append(imported, t)
				}
			}
			switch {
			case len(local) > 0:
				for _, t := range local {
					add(t, 0)
				}
			case len(imported) > 0 && len(imported) <= maxSel:
				for _, t := range imported {
					add(t, 1)
				}
			case exported && len(cands) <= maxSel:
				for _, t := range cands {
					if !t.file.test {
						add(t, 2)
					}
				}
			}
		}
	}
	return finish(out, max)
}
