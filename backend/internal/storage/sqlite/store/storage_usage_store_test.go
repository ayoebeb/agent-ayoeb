package store_test

import (
	"context"
	"testing"
)

func TestStorageUsageEstimatesEveryTableBiggestFirst(t *testing.T) {
	s := newTestStore(t)
	usage, err := s.StorageUsage(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if len(usage.Tables) == 0 {
		t.Fatal("no tables listed")
	}
	var filled bool
	for i, table := range usage.Tables {
		if i > 0 && table.ApproxBytes > usage.Tables[i-1].ApproxBytes {
			t.Fatalf("not ordered biggest first: %+v", usage.Tables)
		}
		// The migration ledger always has rows.
		if table.Name == "goose_db_version" {
			filled = table.Rows > 0 && table.ApproxBytes > 0
		}
	}
	if !filled {
		t.Fatalf("goose_db_version has no estimate: %+v", usage.Tables)
	}
}
