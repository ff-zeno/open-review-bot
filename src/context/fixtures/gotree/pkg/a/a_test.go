package a

import "testing"

func TestCompute(t *testing.T) {
	if Compute(1) != 2 {
		t.Fatal("bad")
	}
}
