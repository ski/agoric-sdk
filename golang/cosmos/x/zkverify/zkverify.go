package zkverify

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"

	"github.com/Agoric/agoric-sdk/golang/cosmos/vm"
)

// message is the swingset bridge payload (ADR 0184 shape). VkId is the circuit-id string — the
// VK registry lives INSIDE the hash-pinned wasm artifact (one circuit per version;
// pq_verify_id dispatches on it), so nothing binary crosses the bridge. PubJson is the browser
// prover's public inputs as JSON; Proof is the base64 proof the prover emits, passed through
// verbatim (the artifact decodes base64 internally).
type message struct {
	Type    string `json:"type"`
	VkId    string `json:"vkId"`
	PubJson string `json:"pubJson"`
	Proof   string `json:"proof"`
}

type verifyResult struct {
	Ok bool `json:"ok"`
	// Public echoes the exact public-input bytes the artifact verified, on Ok only — a contract
	// binds its ledger to what actually verified, not the caller's claim. (v1 echoed the gnark
	// witness; here the artifact's own parse of pubJson is the authentication.)
	Public string `json:"public,omitempty"`
}

// VerifyPqStark is the only supported message type (ADR 0184: Winterfell pq-STARK; the v1
// VERIFY_GROTH16_BN254 family is retired with gnark).
const VerifyPqStark = "VERIFY_PQ_STARK"

var _ vm.PortHandler = portHandler{}

// portHandler is stateless — a deterministic pure verify, no keeper, no chain state read/written.
type portHandler struct{}

// NewReceiver returns the zkVerify bridge port handler (registered in app.go as port "zkVerify").
func NewReceiver() portHandler { return portHandler{} }

// Receive runs the Winterfell verify OFF the XS computron meter and ON consensus
// (deterministic). A well-formed-but-invalid proof returns {ok:false} (a normal negative the
// contract branches on — fail closed, never a tx abort). A malformed request (bad json, bad
// base64, unknown type) is a caller bug and surfaces as a bridge error.
func (portHandler) Receive(_ context.Context, str string) (string, error) {
	var msg message
	if err := json.Unmarshal([]byte(str), &msg); err != nil {
		return "", fmt.Errorf("zkVerify: bad request json: %w", err)
	}
	switch msg.Type {
	case VerifyPqStark:
		// The artifact decodes the proof's base64 itself, but a malformed encoding is a caller
		// bug, not a verdict — keep v1's contract: surface it as an error, not a silent ok:false.
		if _, err := base64.StdEncoding.DecodeString(msg.Proof); err != nil {
			return "", fmt.Errorf("zkVerify: bad proof base64: %w", err)
		}
		// fail closed: any verify failure (soundness OR malformed artifact) collapses to ok:false.
		ok, _ := verifyPqStark(msg.VkId, msg.PubJson, msg.Proof)
		res := verifyResult{Ok: ok}
		if ok {
			// safe: the artifact just verified against exactly these bytes.
			res.Public = msg.PubJson
		}
		bz, err := json.Marshal(res)
		if err != nil {
			return "", err
		}
		return string(bz), nil
	default:
		return "", fmt.Errorf("zkVerify: unknown message type %q", msg.Type)
	}
}
