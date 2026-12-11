package zkverify

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"os"
	"strings"
	"testing"
	"time"
)

// expectedVerifierWasmSha256 pins the differential-tested artifact: sha256 of zk-verifier.wasm,
// the exact bytes the moimoi DO endows (measured in the Node ground-truth run, 2026-12-11). If
// this test fails, the artifact changed: re-run the DO-vs-Go differential suite (the M2 fixture
// vectors below, plus the Node run in moimoi-pivot) and re-pin CONSCIOUSLY — never re-pin blind.
const expectedVerifierWasmSha256 = "96745b856e57c258b5322f72bc557fdc3200d6fcdb26ed699bfcdd272c1338cb"

// fixture is the M2 recorded vector shape (moimoi-pivot packages/worker-core/test/fixtures/).
type fixture struct {
	Circuit  string `json:"circuit"`
	PubJson  string `json:"pubJson"`
	ProofB64 string `json:"proofB64"`
}

func loadFixture(t *testing.T, name string) fixture {
	t.Helper()
	bz, err := os.ReadFile("testdata/" + name)
	if err != nil {
		t.Fatalf("fixture %s: %v", name, err)
	}
	var f fixture
	if err := json.Unmarshal(bz, &f); err != nil {
		t.Fatalf("fixture %s: bad json: %v", name, err)
	}
	if f.Circuit == "" || f.PubJson == "" || f.ProofB64 == "" {
		t.Fatalf("fixture %s missing circuit/pubJson/proofB64", name)
	}
	return f
}

func recv(t *testing.T, vkID, pubJson, proof string) verifyResult {
	t.Helper()
	req, _ := json.Marshal(message{Type: VerifyPqStark, VkId: vkID, PubJson: pubJson, Proof: proof})
	out, err := NewReceiver().Receive(context.Background(), string(req))
	if err != nil {
		t.Fatalf("Receive errored on well-formed request: %v", err)
	}
	var r verifyResult
	if e := json.Unmarshal([]byte(out), &r); e != nil {
		t.Fatalf("bad result json %q: %v", out, e)
	}
	return r
}

func tamperB64(t *testing.T, b64 string) string {
	t.Helper()
	raw, err := base64.StdEncoding.DecodeString(b64)
	if err != nil {
		t.Fatal(err)
	}
	raw[len(raw)/2] ^= 0xff
	return base64.StdEncoding.EncodeToString(raw)
}

// The artifact is the trust root of this port — it must be the identical bytes the DO verified
// the M2 fixtures with, or the differential guarantees below are void.
func TestVerifierArtifactIsPinned(t *testing.T) {
	sum := sha256.Sum256(verifierWasm)
	got := hex.EncodeToString(sum[:])
	if got != expectedVerifierWasmSha256 {
		t.Fatalf("verifier artifact drifted: got sha256 %s, want %s (re-run the DO-vs-Go differential suite, then re-pin consciously)", got, expectedVerifierWasmSha256)
	}
}

// Differential (ADR 0184 spike gate): the exact verdicts the DO verifier — same artifact, Node —
// produces on the M2 fixtures. Valid proofs verify ok:true with the pubJson echoed; tampered
// proof, tampered public inputs, cross-circuit ids, and unknown ids all FAIL CLOSED.
func TestZkVerifyBridgePort(t *testing.T) {
	transfer := loadFixture(t, "pq-stark-transfer-v1.json")
	withdraw := loadFixture(t, "pq-stark-withdraw-v1.json")

	r := recv(t, transfer.Circuit, transfer.PubJson, transfer.ProofB64)
	if !r.Ok {
		t.Fatal("valid transfer proof must verify ok:true through the bridge port")
	}
	if r.Public != transfer.PubJson {
		t.Fatalf("ok must echo the verified pubJson verbatim:\n got %q\nwant %q", r.Public, transfer.PubJson)
	}

	if r := recv(t, withdraw.Circuit, withdraw.PubJson, withdraw.ProofB64); !r.Ok {
		t.Fatal("valid withdraw proof must verify ok:true through the bridge port")
	}

	if r := recv(t, transfer.Circuit, transfer.PubJson, tamperB64(t, transfer.ProofB64)); r.Ok {
		t.Fatal("tampered proof verified — port does not fail closed")
	}
	if r := recv(t, withdraw.Circuit, withdraw.PubJson, tamperB64(t, withdraw.ProofB64)); r.Ok {
		t.Fatal("tampered withdraw proof verified — port does not fail closed")
	}

	tamperedPub := strings.Replace(transfer.PubJson, `"300000"`, `"300001"`, 1)
	if tamperedPub == transfer.PubJson {
		t.Fatal("tamper no-op — fixture changed shape, fix the test")
	}
	if r := recv(t, transfer.Circuit, tamperedPub, transfer.ProofB64); r.Ok {
		t.Fatal("tampered public inputs verified — port does not fail closed")
	}

	// cross-circuit: a transfer proof submitted under the withdraw id (and vice versa) must fail.
	if r := recv(t, withdraw.Circuit, transfer.PubJson, transfer.ProofB64); r.Ok {
		t.Fatal("transfer proof verified under withdraw circuit id — cross-circuit dispatch does not fail closed")
	}
	if r := recv(t, transfer.Circuit, withdraw.PubJson, withdraw.ProofB64); r.Ok {
		t.Fatal("withdraw proof verified under transfer circuit id — cross-circuit dispatch does not fail closed")
	}

	if r := recv(t, "pq-stark-nope-v1", transfer.PubJson, transfer.ProofB64); r.Ok {
		t.Fatal("unknown circuit id verified — the wasm's fail-closed id dispatch is broken")
	}
}

// Spike gate (c): same input → same verdict, across repeated runs in this process. (The
// artifact is pure — no wall clock, no randomness, no host state reaches the verdict.)
func TestZkVerifyDeterminism(t *testing.T) {
	f := loadFixture(t, "pq-stark-transfer-v1.json")
	want := recv(t, f.Circuit, f.PubJson, f.ProofB64)
	if !want.Ok {
		t.Fatal("fixture must verify before determinism runs are meaningful")
	}
	for i := 0; i < 100; i++ {
		if got := recv(t, f.Circuit, f.PubJson, f.ProofB64); got != want {
			t.Fatalf("run %d diverged: %+v vs %+v", i, got, want)
		}
	}
}

// Spike gate (b): the Go→wasm verify leg stays far under the 100 ms budget at dev block cadence.
// (JS-side ground truth: 0.16–0.20 ms warm, 11.6 ms first call including compile. The JS→Go
// bridge leg is the v1-proven mechanism and carries only ~10 KB of JSON.) Assert warm calls
// against the budget with margin; the first call's compile cost is logged, not asserted.
func TestZkVerifyLatency(t *testing.T) {
	f := loadFixture(t, "pq-stark-transfer-v1.json")
	start := time.Now()
	if r := recv(t, f.Circuit, f.PubJson, f.ProofB64); !r.Ok {
		t.Fatal("valid proof must verify")
	}
	t.Logf("first call (wazero compile + verify): %s", time.Since(start))
	for i := 0; i < 10; i++ {
		s := time.Now()
		if r := recv(t, f.Circuit, f.PubJson, f.ProofB64); !r.Ok {
			t.Fatal("valid proof must verify on warm call")
		}
		if el := time.Since(s); el > 100*time.Millisecond {
			t.Fatalf("warm verify took %s (> 100 ms budget)", el)
		}
	}
}

// v1 contract kept: a malformed request is a caller bug and must surface as an error, not a
// silent ok:false.
func TestZkVerifyMalformedRequestErrors(t *testing.T) {
	f := loadFixture(t, "pq-stark-transfer-v1.json")

	badJSON := `{"type":"VERIFY_PQ_STARK","vkId":`
	if _, err := NewReceiver().Receive(context.Background(), badJSON); err == nil {
		t.Fatal("expected error on bad request json")
	}

	req, _ := json.Marshal(message{Type: "VERIFY_WHAT", VkId: f.Circuit, PubJson: f.PubJson, Proof: f.ProofB64})
	if _, err := NewReceiver().Receive(context.Background(), string(req)); err == nil {
		t.Fatal("expected error on unknown message type")
	}

	req, _ = json.Marshal(message{Type: VerifyPqStark, VkId: f.Circuit, PubJson: f.PubJson, Proof: "!!not-base64!!"})
	if _, err := NewReceiver().Receive(context.Background(), string(req)); err == nil {
		t.Fatal("expected error on bad proof base64")
	}
}
