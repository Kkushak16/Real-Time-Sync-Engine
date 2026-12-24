// Command relay runs the sync relay, or generates keys and tokens for it.
//
//	relay keygen                                   new workspace root key pair (hex)
//	relay token -root-priv HEX -sub HEX [-docs '*'] [-can read,write:main] [-kind human] [-ttl 24h]
//	relay serve -root-pub HEX [-addr :8787] [-db relay.db] [-compact-every 1000] [-compact-age 0] [-max-offline 720h]
//	relay audit [-db relay.db]                     verify chain + signatures; needs no document keys
package main

import (
	"context"
	"crypto/ed25519"
	"encoding/hex"
	"errors"
	"flag"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/signal"
	"strings"
	"time"

	"github.com/Kkushak16/Real-Time-Sync-Engine/relay/internal/audit"
	"github.com/Kkushak16/Real-Time-Sync-Engine/relay/internal/protocol"
	"github.com/Kkushak16/Real-Time-Sync-Engine/relay/internal/server"
	"github.com/Kkushak16/Real-Time-Sync-Engine/relay/internal/store"
)

func main() {
	cmd := "serve"
	if len(os.Args) > 1 && !strings.HasPrefix(os.Args[1], "-") {
		cmd = os.Args[1] // own statement: append below reuses os.Args' backing array
		os.Args = append(os.Args[:1], os.Args[2:]...)
	}
	var err error
	switch cmd {
	case "serve":
		err = serve()
	case "keygen":
		pub, priv, _ := ed25519.GenerateKey(nil)
		fmt.Printf("root-pub  %x\nroot-priv %x\n", pub, priv)
	case "token":
		err = token()
	case "audit":
		err = auditCmd()
	default:
		err = fmt.Errorf("unknown command %q (serve, keygen, token, audit)", cmd)
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, "relay:", err)
		os.Exit(1)
	}
}

func hexKey(s string, size int, name string) ([]byte, error) {
	b, err := hex.DecodeString(s)
	if err != nil || len(b) != size {
		return nil, fmt.Errorf("-%s must be %d bytes of hex", name, size)
	}
	return b, nil
}

func serve() error {
	addr := flag.String("addr", ":8787", "listen address")
	dbPath := flag.String("db", "relay.db", "SQLite file")
	rootHex := flag.String("root-pub", os.Getenv("RTSE_ROOT_PUB"), "workspace root public key (hex)")
	every := flag.Int("compact-every", 1000, "ask for a snapshot after this many new entries (negative disables)")
	age := flag.Duration("compact-age", 0, "also when the oldest uncompacted entry is this old (retention; 0 = off)")
	offline := flag.Duration("max-offline", 30*24*time.Hour, "replicas silent this long no longer hold compaction back")
	web := flag.String("web", "", "also serve this directory of static files (the demo page) on the same origin")
	issue := flag.Bool("demo-issuer", false, "serve POST /demo/token: a token for one workspace to anyone (public demo; needs RTSE_ROOT_PRIV)")
	tokenTTL := flag.Duration("token-ttl", 12*time.Hour, "lifetime of demo tokens")
	flag.Parse()
	var iss *issuer
	if *issue {
		// From the environment only, never a flag: flags show up in process listings.
		priv, err := hexKey(os.Getenv("RTSE_ROOT_PRIV"), ed25519.PrivateKeySize, "RTSE_ROOT_PRIV")
		if err != nil {
			return err
		}
		iss = newIssuer(ed25519.PrivateKey(priv), *tokenTTL)
		if *rootHex == "" {
			*rootHex = hex.EncodeToString(ed25519.PrivateKey(priv).Public().(ed25519.PublicKey))
		}
	}
	root, err := hexKey(*rootHex, ed25519.PublicKeySize, "root-pub")
	if err != nil {
		return err
	}
	st, err := store.Open(*dbPath)
	if err != nil {
		return err
	}
	defer st.Close()

	srv := &http.Server{Addr: *addr, Handler: front(server.New(st, server.Config{RootKey: root, CompactEvery: *every, CompactAge: *age, MaxOffline: *offline}), *web, iss), ReadHeaderTimeout: 10 * time.Second}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt)
	defer stop()
	go func() {
		<-ctx.Done()
		shut, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		srv.Shutdown(shut)
	}()
	ln, err := net.Listen("tcp", *addr)
	if err != nil {
		return err
	}
	slog.Info("relay listening", "addr", ln.Addr().String(), "db", *dbPath)
	// Printed on its own line so test harnesses can wait for readiness (and learn the port with -addr :0).
	fmt.Println("READY", ln.Addr().String())
	if err := srv.Serve(ln); !errors.Is(err, http.ErrServerClosed) {
		return err
	}
	return nil
}

func token() error {
	privHex := flag.String("root-priv", os.Getenv("RTSE_ROOT_PRIV"), "root private key (hex)")
	subHex := flag.String("sub", "", "device public key (hex)")
	docs := flag.String("docs", "*", "comma-separated doc ids, or *")
	can := flag.String("can", "read,write:main", "comma-separated capabilities")
	kind := flag.String("kind", "human", "human or agent")
	ttl := flag.Duration("ttl", 24*time.Hour, "lifetime")
	flag.Parse()
	priv, err := hexKey(*privHex, ed25519.PrivateKeySize, "root-priv")
	if err != nil {
		return err
	}
	sub, err := hexKey(*subHex, ed25519.PublicKeySize, "sub")
	if err != nil {
		return err
	}
	tok, err := protocol.MintToken(priv, protocol.Claims{
		Sub: sub, Kind: *kind, Docs: strings.Split(*docs, ","), Can: strings.Split(*can, ","),
		Exp: time.Now().Add(*ttl).Unix(),
	})
	if err != nil {
		return err
	}
	fmt.Printf("%x\n", tok)
	return nil
}

func auditCmd() error {
	dbPath := flag.String("db", "relay.db", "SQLite file")
	flag.Parse()
	if _, err := os.Stat(*dbPath); err != nil {
		return err // store.Open would create an empty database
	}
	st, err := store.Open(*dbPath)
	if err != nil {
		return err
	}
	defer st.Close()
	reports, err := audit.All(st)
	for _, r := range reports {
		fmt.Printf("ok  %-40s %6d entries (%d compacted)  %d authors  head %x\n", r.Doc, r.Entries, r.Pruned, r.Authors, r.Head[:8])
	}
	if err != nil {
		return fmt.Errorf("audit FAILED: %w", err)
	}
	fmt.Printf("%d documents verified\n", len(reports))
	return nil
}
