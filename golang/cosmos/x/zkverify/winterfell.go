// Winterfell (pq-STARK) verify core (ADR 0184 — the one new piece over the v1 zkVerify port).
//
// wazero (pure-Go wasm runtime, no cgo, no Rust toolchain in the agd build) executes the SAME
// raw-ABI verifier wasm the moimoi DO endows (moimoi-pivot packages/worker-core/dist/
// zk-verifier.wasm, built from packages/pq-stark-circuit with feature `do-raw`: exports
// pq_alloc / pq_free / pq_verify_id, zero imports). One artifact on both sides: the DO's
// fail-fast pre-check and this consensus verify run identical bytes, differential-tested on
// the M2 fixture vectors (handler_test.go mirrors the Node ground-truth run verdict for verdict).
//
// The VK registry lives INSIDE the artifact — pq_verify_id dispatches on the circuit-id string
// ("pq-stark-transfer-v1" | "pq-stark-withdraw-v1"); unknown ids verify false (the wasm's own
// fail-closed contract). The artifact is hash-pinned: every validator must run the identical
// bytes; the pin is test-enforced in handler_test.go.
package zkverify

import (
	"context"
	_ "embed"
	"fmt"
	"sync"

	"github.com/tetratelabs/wazero"
	"github.com/tetratelabs/wazero/api"
)

//go:embed zk-verifier.wasm
var verifierWasm []byte

// verifierOnce compiles + instantiates the artifact exactly once per process. Verify calls are
// serialized on verifierMu: a wazero module instance runs one exported call at a time, and the
// alloc/write/verify/free sequence below shares its linear memory.
var (
	verifierOnce sync.Once
	verifierMod  api.Module
	verifierErr  error
	verifierMu   sync.Mutex
)

func verifierModule() (api.Module, error) {
	verifierOnce.Do(func() {
		ctx := context.Background()
		r := wazero.NewRuntime(ctx)
		m, err := r.Instantiate(ctx, verifierWasm)
		if err != nil {
			verifierErr = fmt.Errorf("zkverify: verifier wasm failed to instantiate: %w", err)
			return
		}
		verifierMod = m
	})
	return verifierMod, verifierErr
}

// verifyPqStark is the Winterfell core: the same call the DO's makeZkVerify makes on the same
// artifact (packages/worker-core/src/zk-verifier.ts). Returns the artifact's verdict; any
// runtime failure is an error the caller fails closed on. Never panics.
func verifyPqStark(vkID, pubJson, proofB64 string) (bool, error) {
	mod, err := verifierModule()
	if err != nil {
		return false, err
	}
	verifierMu.Lock()
	defer verifierMu.Unlock()
	ctx := context.Background()

	alloc := mod.ExportedFunction("pq_alloc")
	free := mod.ExportedFunction("pq_free")
	verify := mod.ExportedFunction("pq_verify_id")
	if alloc == nil || free == nil || verify == nil {
		return false, fmt.Errorf("zkverify: verifier artifact missing raw-ABI exports")
	}

	mem := mod.Memory()
	id := []byte(vkID)
	pub := []byte(pubJson)
	proof := []byte(proofB64)
	type buf struct {
		ptr  uint32
		data []byte
	}
	buffers := []buf{{data: id}, {data: pub}, {data: proof}}
	for i := range buffers {
		res, err := alloc.Call(ctx, uint64(len(buffers[i].data)))
		if err != nil {
			return false, fmt.Errorf("zkverify: pq_alloc failed: %w", err)
		}
		buffers[i].ptr = uint32(res[0])
		// pq_alloc may grow memory — write AFTER the alloc, against the live memory size.
		if !mem.Write(buffers[i].ptr, buffers[i].data) {
			return false, fmt.Errorf("zkverify: verifier memory write failed (ptr %d len %d)", buffers[i].ptr, len(buffers[i].data))
		}
	}
	defer func() {
		for _, b := range buffers {
			// free failures cannot affect the verdict; the buffers are scratch.
			_, _ = free.Call(ctx, uint64(b.ptr), uint64(len(b.data)))
		}
	}()

	res, err := verify.Call(ctx,
		uint64(buffers[0].ptr), uint64(len(buffers[0].data)),
		uint64(buffers[1].ptr), uint64(len(buffers[1].data)),
		uint64(buffers[2].ptr), uint64(len(buffers[2].data)),
	)
	if err != nil {
		// a trap is a failed check, not a caller bug — fail closed, never panic the chain.
		return false, fmt.Errorf("zkverify: pq_verify_id failed: %w", err)
	}
	return res[0] == 1, nil
}
