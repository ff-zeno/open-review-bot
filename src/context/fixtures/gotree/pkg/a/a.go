package a

import (
	"fmt"

	bb "example.com/fx/pkg/b"
)

type Store struct{ items []int }

func Compute(n int) int {
	v := bb.Helper(n)
	return double(v)
}

func double(v int) int { return v * 2 }

func (s *Store) Save(v int) error {
	s.items = append(s.items, Compute(v))
	if s.flush() < 0 {
		return fmt.Errorf("negative")
	}
	return nil
}

func (s *Store) flush() int { return len(s.items) }

type Cache struct{ n int }

func (c *Cache) flush() int { return c.n }

func (c *Cache) Reset() int { return c.flush() }
