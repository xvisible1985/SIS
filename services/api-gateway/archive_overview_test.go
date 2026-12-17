package main

import "testing"

func TestArchiveCycleParameterAcceptsOverview(t *testing.T) {
	for _, raw := range []string{"all", "0", "1"} {
		cycle, ok := archiveCycleFilter(raw)
		if !ok || (raw == "all") != (cycle == nil) {
			t.Fatalf("unexpected archive cycle filter for %q: %v, %v", raw, cycle, ok)
		}
	}
	for _, raw := range []string{"", "-1", "unknown", "2147483648"} {
		if _, ok := archiveCycleFilter(raw); ok {
			t.Fatalf("unexpected cycle filter for %q", raw)
		}
	}
}
