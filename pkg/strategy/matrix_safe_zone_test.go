package strategy

import (
	"encoding/json"
	"strings"
	"testing"
)

func TestMatrixLevelSafeZoneBlocksReentryInsidePreviousFillBand(t *testing.T) {
	zone := 1.5
	level := MatrixLevel{SafeZonePct: &zone}

	if !matrixSafeZoneBlocksReentry(level, 100, 100.8) {
		t.Fatal("price inside the configured fill band must block re-entry")
	}
	if matrixSafeZoneBlocksReentry(level, 100, 101.5) {
		t.Fatal("the strict band boundary must not block re-entry")
	}
}

func TestMatrixLevelSafeZoneAbsentOrInvalidDoesNotBlock(t *testing.T) {
	if matrixSafeZoneBlocksReentry(MatrixLevel{}, 100, 100) {
		t.Fatal("an absent per-level safe zone must preserve existing behavior")
	}
	zero := 0.0
	if matrixSafeZoneBlocksReentry(MatrixLevel{SafeZonePct: &zero}, 100, 100) {
		t.Fatal("a zero per-level safe zone must preserve existing behavior")
	}
	zone := 1.5
	if matrixSafeZoneBlocksReentry(MatrixLevel{SafeZonePct: &zone}, 0, 100) {
		t.Fatal("missing prior fill price must not block re-entry")
	}
}

func TestMatrixLevelSafeZoneJSONIsOptionalAndRoundTrips(t *testing.T) {
	zone := 1.5
	encoded, err := json.Marshal(MatrixLevel{Direction: "above", SafeZonePct: &zone})
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(encoded), `"safe_zone_pct":1.5`) {
		t.Fatalf("safe_zone_pct missing from serialized matrix level: %s", encoded)
	}

	var decoded MatrixLevel
	if err := json.Unmarshal(encoded, &decoded); err != nil {
		t.Fatal(err)
	}
	if decoded.SafeZonePct == nil || *decoded.SafeZonePct != zone {
		t.Fatalf("round-trip SafeZonePct = %v, want %v", decoded.SafeZonePct, zone)
	}

	var legacy MatrixLevel
	if err := json.Unmarshal([]byte(`{"direction":"above","price_step_pct":2,"size_pct":15}`), &legacy); err != nil {
		t.Fatal(err)
	}
	if legacy.SafeZonePct != nil {
		t.Fatalf("legacy matrix JSON should leave per-level safe zone unset, got %v", *legacy.SafeZonePct)
	}
}
