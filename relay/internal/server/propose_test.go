package server

import (
	"bytes"
	"crypto/ed25519"
	"testing"

	"github.com/Kkushak16/Real-Time-Sync-Engine/relay/internal/protocol"
)

func TestAgentsWriteOnlyToForks(t *testing.T) {
	e := newEnv(t, Config{})
	agent := e.connectAs("agent", "read", "fork", "write:main") // write:main is ignored for agents
	agent.subscribe("d", 0, nil)
	agent.send(protocol.TypeUpdate, protocol.Update{Doc: "d", Env: agent.envelope("d", 1, "x")})
	agent.expectError(protocol.CodeForbidden)

	agent.subscribe("d~a", 0, nil)
	agent.send(protocol.TypeUpdate, protocol.Update{Doc: "d~a", Env: agent.envelope("d~a", 1, "x")})
	agent.expect(protocol.TypeAck, &protocol.Ack{})

	reader := e.connect("read")
	reader.subscribe("d~a", 0, nil)
	reader.send(protocol.TypeUpdate, protocol.Update{Doc: "d~a", Env: reader.envelope("d~a", 1, "y")})
	reader.expectError(protocol.CodeForbidden) // a fork needs fork or write:main

	for _, bad := range []string{"d~", "~a", "d~a~b"} {
		reader.send(protocol.TypeSubscribe, protocol.Subscribe{Doc: bad})
		reader.expectError(protocol.CodeMalformed)
	}
}

func TestProposalFlow(t *testing.T) {
	e := newEnv(t, Config{})
	human := e.connect("read", "write:main")
	human.subscribe("d", 0, nil)
	agent := e.connectAs("agent", "read", "fork")
	agent.subscribe("d", 0, nil)
	agentPub := agent.dev.Public().(ed25519.PublicKey)

	// Agent presence is labelled by the relay, from the token.
	agent.send(protocol.TypePresence, protocol.Presence{Doc: "d", Data: []byte("p")})
	var pr protocol.Presence
	human.expect(protocol.TypePresence, &pr)
	if pr.Kind != "agent" || !bytes.Equal(pr.From, agentPub) {
		t.Fatalf("presence: %+v", pr)
	}

	agent.send(protocol.TypePropose, protocol.Propose{Doc: "d", Fork: "e~a", Data: []byte("x")})
	agent.expectError(protocol.CodeMalformed) // not a fork of d
	agent.send(protocol.TypePropose, protocol.Propose{Doc: "d", Fork: "d~a", Data: []byte("sealed")})
	for _, c := range []*client{human, agent} {
		var p protocol.Proposal
		c.expect(protocol.TypeProposal, &p)
		if p.Fork != "d~a" || p.State != "open" || p.Kind != "agent" || !bytes.Equal(p.From, agentPub) || string(p.Data) != "sealed" {
			t.Fatalf("open proposal: %+v", p)
		}
	}

	late := e.connect("read", "write:main")
	late.subscribe("d", 0, nil)
	var p protocol.Proposal
	late.expect(protocol.TypeProposal, &p) // open proposals follow the catch-up
	other := e.connectAs("agent", "read", "fork")
	other.subscribe("d", 0, nil)
	other.expect(protocol.TypeProposal, &p)
	other.send(protocol.TypePropose, protocol.Propose{Doc: "d", Fork: "d~a", Data: []byte("hijack")})
	other.expectError(protocol.CodeForbidden)

	agent.send(protocol.TypeResolve, protocol.Resolve{Doc: "d", Fork: "d~a", State: "accepted"})
	agent.expectError(protocol.CodeForbidden) // agents cannot approve

	human.send(protocol.TypeResolve, protocol.Resolve{Doc: "d", Fork: "d~a", State: "accepted"})
	humanPub := human.dev.Public().(ed25519.PublicKey)
	for _, c := range []*client{human, agent, late} {
		c.expect(protocol.TypeProposal, &p)
		if p.State != "accepted" || !bytes.Equal(p.By, humanPub) {
			t.Fatalf("resolved: %+v", p)
		}
	}
	late.send(protocol.TypeResolve, protocol.Resolve{Doc: "d", Fork: "d~a", State: "rejected"})
	late.expect(protocol.TypeProposal, &p) // too late: told the outcome, no error
	if p.State != "accepted" {
		t.Fatalf("second reviewer: %+v", p)
	}
	agent.send(protocol.TypePropose, protocol.Propose{Doc: "d", Fork: "d~a", Data: []byte("again")})
	agent.expectError(protocol.CodeSeq)

	// Resolved proposals are not replayed to new subscribers.
	fresh := e.connect("read", "write:main")
	fresh.subscribe("d", 0, nil)
	fresh.send(protocol.TypeResolve, protocol.Resolve{Doc: "d", Fork: "d~none", State: "rejected"})
	fresh.expectError(protocol.CodeMalformed) // the next frame is this error, not a PROPOSAL
}
