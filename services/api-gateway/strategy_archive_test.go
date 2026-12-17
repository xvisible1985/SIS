package main

import (
	"testing"
	"time"
)

func TestArchiveTimeframeCoversCycle(t *testing.T) {
	for _, tt := range []struct {
		duration time.Duration
		want     string
	}{
		{3 * time.Hour, "1m"},
		{48 * time.Hour, "5m"},
		{100 * 24 * time.Hour, "4h"},
	} {
		if got := archiveTimeframe(tt.duration); string(got) != tt.want {
			t.Errorf("%s: got %s, want %s", tt.duration, got, tt.want)
		}
	}
}
