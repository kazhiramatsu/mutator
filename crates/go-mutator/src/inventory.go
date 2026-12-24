// The Rust CLI embeds this standard-library helper. Go selects the build files
// and provides physical byte offsets even when a file has //line directives.
package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"go/ast"
	"go/format"
	"go/parser"
	"go/token"
	"io"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
)

type pkg struct {
	Dir, ImportPath, Name                        string
	GoFiles, CgoFiles, TestGoFiles, XTestGoFiles []string
	Deps, TestImports, XTestImports              []string
	Sites                                        []site
	Scopes                                       map[string][]span
}

type position struct {
	Line   int `json:"line"`
	Column int `json:"column"`
}
type span struct {
	Start position `json:"start"`
	End   position `json:"end"`
}
type function struct {
	Name string `json:"function_name"`
	Span span   `json:"span"`
}
type site struct {
	Package             string   `json:"package"`
	File                string   `json:"file"`
	Name                string   `json:"name"`
	Genre               string   `json:"genre"`
	Replacement         string   `json:"replacement"`
	Span                span     `json:"span"`
	Function            function `json:"function"`
	Original            string
	Offset, First, Last int
}

var binary = map[token.Token]string{
	token.ADD: "-", token.SUB: "+", token.MUL: "/", token.QUO: "*", token.REM: "*",
	token.LAND: "||", token.LOR: "&&", token.EQL: "!=", token.NEQ: "==",
	token.LSS: "<=", token.LEQ: "<", token.GTR: ">=", token.GEQ: ">",
	token.AND: "|", token.OR: "&", token.SHL: ">>", token.SHR: "<<",
}

func (p *pkg) inspect(path string) error {
	fs := token.NewFileSet()
	file, err := parser.ParseFile(fs, path, nil, parser.ParseComments|parser.SkipObjectResolution)
	if err != nil {
		return err
	}
	if ast.IsGenerated(file) {
		return nil
	}
	loc := func(pos token.Pos) token.Position { return fs.PositionFor(pos, false) }
	pos := func(at token.Pos) position {
		l := loc(at)
		return position{l.Line, l.Column}
	}
	for _, decl := range file.Decls {
		f, ok := decl.(*ast.FuncDecl)
		if !ok || f.Body == nil {
			continue
		}
		if p.Scopes != nil {
			fileName := filepath.ToSlash(path)
			p.Scopes[fileName] = append(p.Scopes[fileName], span{pos(f.Pos()), pos(f.End())})
			continue
		}
		name := f.Name.Name
		if f.Recv != nil {
			var receiver bytes.Buffer
			if err := format.Node(&receiver, fs, f.Recv.List[0].Type); err != nil {
				return err
			}
			name = receiver.String() + "." + name
		}
		add := func(at token.Pos, original, replacement, genre string) {
			start := pos(at)
			description := fmt.Sprintf("replace %s with %s", original, replacement)
			if replacement == "" {
				description = "delete " + original
			}
			p.Sites = append(p.Sites, site{
				Package: p.ImportPath, File: filepath.ToSlash(path),
				Name:  fmt.Sprintf("%s:%d:%d: %s in %s", filepath.ToSlash(path), start.Line, start.Column, description, name),
				Genre: genre, Replacement: replacement, Original: original,
				Span:     span{start, pos(at + token.Pos(len(original)))},
				Function: function{name, span{pos(f.Pos()), pos(f.End())}},
				Offset:   loc(at).Offset, First: loc(f.Body.Lbrace).Offset + 1, Last: loc(f.Body.Rbrace).Offset,
			})
		}
		// Only substitute a bare value in a single return. Removing other
		// statements can make imports or local variables unused in Go.
		if len(f.Body.List) == 1 && f.Type.Results != nil && len(f.Type.Results.List) == 1 {
			ret, single := f.Body.List[0].(*ast.ReturnStmt)
			typ, basic := f.Type.Results.List[0].Type.(*ast.Ident)
			if single && basic && len(ret.Results) == 1 {
				var original string
				switch x := ret.Results[0].(type) {
				case *ast.Ident:
					original = x.Name
				case *ast.BasicLit:
					if x.Kind == token.INT || x.Kind == token.FLOAT {
						original = x.Value
					}
				}
				if original != "" {
					for _, value := range scalarValues(typ.Name) {
						if original != value {
							add(ret.Results[0].Pos(), original, value, "FnValue")
						}
					}
				}
			}
		}
		ast.Inspect(f.Body, func(n ast.Node) bool {
			switch e := n.(type) {
			case *ast.BinaryExpr:
				if replacement, ok := binary[e.Op]; ok {
					add(e.OpPos, e.Op.String(), replacement, "BinaryOperator")
				}
			case *ast.UnaryExpr:
				if e.Op == token.NOT {
					add(e.OpPos, "!", "", "UnaryOperator")
				}
			}
			return true
		})
	}
	return nil
}

func scalarValues(typ string) []string {
	switch typ {
	case "bool":
		return []string{"true", "false"}
	case "int", "int8", "int16", "int32", "int64", "rune", "float32", "float64":
		return []string{"0", "1", "-1"}
	case "uint", "uint8", "uint16", "uint32", "uint64", "uintptr", "byte":
		return []string{"0", "1"}
	}
	return nil
}

func main() {
	cmd := exec.Command("go", "list", "-json", "./...")
	cmd.Stderr = os.Stderr
	data, err := cmd.Output()
	if err != nil {
		log.Fatal(err)
	}
	cwd, err := os.Getwd()
	if err != nil {
		log.Fatal(err)
	}
	decoder := json.NewDecoder(bytes.NewReader(data))
	out := json.NewEncoder(os.Stdout)
	for {
		var p pkg
		if err := decoder.Decode(&p); err == io.EOF {
			break
		} else if err != nil {
			log.Fatal(err)
		}
		p.Dir, err = filepath.Rel(cwd, p.Dir)
		if err != nil || p.Dir == ".." || strings.HasPrefix(p.Dir, ".."+string(os.PathSeparator)) {
			log.Fatalf("package outside module: %s", p.ImportPath)
		}
		p.Sites = []site{}
		if len(os.Args) == 2 && os.Args[1] == "--scopes" {
			p.Scopes = make(map[string][]span)
		}
		for _, name := range append(p.GoFiles, p.CgoFiles...) {
			if err := p.inspect(filepath.Join(p.Dir, name)); err != nil {
				log.Fatal(err)
			}
		}
		if err := out.Encode(p); err != nil {
			log.Fatal(err)
		}
	}
}
