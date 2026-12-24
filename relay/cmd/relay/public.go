package main

// The public demo front: static files and a token issuer next to the relay, on one origin.
//
// The issuer gives any visitor a short-lived token for one workspace: docs ["<ws>/*"]. The root key
// stays on the server (RTSE_ROOT_PRIV), so a link to the demo carries only the workspace id and its
// document key (in the URL fragment, which browsers never send). Anyone can get a token for a new
// workspace; reading one needs its 128-bit random id, and its content also needs the document key.

import (
	"crypto/ed25519"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"net"
	"net/http"
	"os"
	"path"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/Kkushak16/Real-Time-Sync-Engine/relay/internal/protocol"
)

var wsIDPattern = regexp.MustCompile(`^[0-9a-f]{32}$`) // 128-bit random workspace id

type issuer struct {
	priv  ed25519.PrivateKey
	ttl   time.Duration
	now   func() time.Time
	mu    sync.Mutex
	perIP map[string]*window
}

type window struct {
	start time.Time
	n     int
}

const issuePerMinute = 20 // tokens per client IP per minute

func newIssuer(priv ed25519.PrivateKey, ttl time.Duration) *issuer {
	return &issuer{priv: priv, ttl: ttl, now: time.Now, perIP: map[string]*window{}}
}

// allow is a fixed one-minute window per IP. shortcut: in memory, so it is per instance; move it to a
// shared store before running more than one relay machine.
func (i *issuer) allow(ip string) (bool, time.Duration) {
	i.mu.Lock()
	defer i.mu.Unlock()
	now := i.now()
	if len(i.perIP) > 100_000 { // bound memory under a flood of addresses
		i.perIP = map[string]*window{}
	}
	w := i.perIP[ip]
	if w == nil || now.Sub(w.start) >= time.Minute {
		w = &window{start: now}
		i.perIP[ip] = w
	}
	if w.n >= issuePerMinute {
		return false, time.Minute - now.Sub(w.start)
	}
	w.n++
	return true, 0
}

func clientIP(r *http.Request) string {
	if ip := r.Header.Get("Fly-Client-IP"); ip != "" { // set by Fly's proxy, which clients can't spoof through it
		return ip
	}
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		return r.RemoteAddr
	}
	return host
}

func (i *issuer) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		w.Header().Set("Allow", "POST")
		http.Error(w, "POST only", http.StatusMethodNotAllowed)
		return
	}
	if ok, wait := i.allow(clientIP(r)); !ok {
		w.Header().Set("Retry-After", strconv.Itoa(int(wait.Seconds())+1))
		http.Error(w, "too many tokens; try again shortly", http.StatusTooManyRequests)
		return
	}
	var req struct {
		Sub string `json:"sub"`
		WS  string `json:"ws"`
	}
	dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<10))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&req); err != nil {
		http.Error(w, "body must be {\"sub\": <hex>, \"ws\": <hex>}", http.StatusBadRequest)
		return
	}
	sub, err := hex.DecodeString(req.Sub)
	if err != nil || len(sub) != ed25519.PublicKeySize || !wsIDPattern.MatchString(req.WS) {
		http.Error(w, "sub must be a 32-byte key and ws 16 random bytes, both in lowercase hex", http.StatusBadRequest)
		return
	}
	tok, err := protocol.MintToken(i.priv, protocol.Claims{
		Sub: sub, Kind: "human", Docs: []string{req.WS + "/*"}, Can: []string{"read", "write:main"},
		Exp: i.now().Add(i.ttl).Unix(),
	})
	if err != nil {
		http.Error(w, "could not mint token", http.StatusInternalServerError)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	json.NewEncoder(w).Encode(map[string]string{"token": base64.StdEncoding.EncodeToString(tok)})
}

// staticFiles serves dir with a precompressed .br or .gz sibling when the client accepts it.
func staticFiles(dir string) http.Handler {
	files := http.FileServer(http.Dir(dir))
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		h := w.Header()
		h.Set("X-Content-Type-Options", "nosniff")
		h.Set("Referrer-Policy", "no-referrer")
		h.Set("Content-Security-Policy", "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'")
		if strings.HasPrefix(r.URL.Path, "/assets/") {
			h.Set("Cache-Control", "public, max-age=31536000, immutable") // Vite names them by content hash
		}
		name := path.Clean(r.URL.Path)
		if strings.HasSuffix(name, "/") || name == "/" {
			name = "/index.html"
		}
		accept := r.Header.Get("Accept-Encoding")
		for _, enc := range []struct{ token, ext string }{{"br", ".br"}, {"gzip", ".gz"}} {
			if !strings.Contains(accept, enc.token) {
				continue
			}
			if st, err := os.Stat(dir + name + enc.ext); err == nil && !st.IsDir() {
				if ct := contentType(name); ct != "" {
					h.Set("Content-Type", ct)
				}
				h.Set("Content-Encoding", enc.token)
				h.Add("Vary", "Accept-Encoding")
				http.ServeFile(w, r, dir+name+enc.ext)
				return
			}
		}
		files.ServeHTTP(w, r)
	})
}

func contentType(name string) string {
	switch path.Ext(name) {
	case ".html":
		return "text/html; charset=utf-8"
	case ".js":
		return "text/javascript; charset=utf-8"
	case ".css":
		return "text/css; charset=utf-8"
	case ".wasm":
		return "application/wasm"
	case ".svg":
		return "image/svg+xml"
	}
	return ""
}

// front routes WebSocket upgrades and /healthz to the relay, /demo/token to the issuer (if any),
// and everything else to the static files (if any).
func front(relay http.Handler, web string, iss *issuer) http.Handler {
	var files http.Handler
	if web != "" {
		files = staticFiles(web)
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.URL.Path == "/demo/token" && iss != nil:
			iss.ServeHTTP(w, r)
		case files != nil && r.URL.Path != "/healthz" && !strings.EqualFold(r.Header.Get("Upgrade"), "websocket"):
			files.ServeHTTP(w, r)
		default:
			relay.ServeHTTP(w, r)
		}
	})
}
