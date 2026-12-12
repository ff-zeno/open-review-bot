package b

// Limit caps Helper input.
const Limit = 10

func Helper(n int) int {
	if n > Limit {
		return Limit
	}
	return n
}

type Thing struct{ n int }

func (t *Thing) flush() int { return t.n }

func (t *Thing) Run() int {
	return t.flush()
}
