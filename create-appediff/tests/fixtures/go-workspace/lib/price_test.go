package catalog

import (
	"os"
	"path/filepath"
	"testing"

	"example.test/catalog/mock"
)

func TestPrice(t *testing.T) {
	path := os.Getenv("PROJECT_PATH")
	if path == "" || !filepath.IsAbs(path) {
		t.Fatal("PROJECT_PATH must be the module directory")
	}
	raw, err := os.ReadFile(filepath.Join(path, "price.txt"))
	if err != nil || len(raw) == 0 || mock.Minimum > Price() {
		t.Fatalf("invalid price fixture: %q, %v", raw, err)
	}
}
