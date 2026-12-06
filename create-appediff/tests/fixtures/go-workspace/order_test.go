package orders

import "testing"

func TestTotal(t *testing.T) {
	if Total() <= 0 {
		t.Fatal("total must be positive")
	}
}
