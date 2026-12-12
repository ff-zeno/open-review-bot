package main

import (
	"fmt"

	"example.com/fx/pkg/a"
	"example.com/fx/pkg/b"
)

func main() {
	s := &a.Store{}
	_ = s.Save(a.Compute(3))
	t := &b.Thing{}
	fmt.Println(t.Run())
}
