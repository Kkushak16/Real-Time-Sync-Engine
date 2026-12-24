package main

import (
	"crypto/ed25519"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/Kkushak16/Real-Time-Sync-Engine/relay/internal/protocol"
)

func tokenReq(t *testing.T, h http.Handler, ip, body string) *httptest.ResponseRecorder {
	t.Helper()
	r := httptest.NewRequest(http.MethodPost, "/demo/token", strings.NewReader(body))
	r.Header.Set("Fly-Client-IP", ip)
	w := httptest.NewRecorder()
	h.ServeHTTP(w, r)
	return w
}

func TestIssuerScopesTokensToOneWorkspace(t *testing.T) {
	pub, priv, _ := ed25519.GenerateKey(nil)
	dev, _, _ := ed25519.GenerateKey(nil)
	iss := newIssuer(priv, time.Hour)
	ws := strings.Repeat("ab", 16)

	w := tokenReq(t, iss, "1.1.1.1", `{"sub":"`+hex.EncodeToString(dev)+`","ws":"`+ws+`"}`)
	if w.Code != http.StatusOK || w.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("status %d, cache %q: %s", w.Code, w.Header().Get("Cache-Control"), w.Body)
	}
	var out struct{ Token string }
	json.NewDecoder(w.Body).Decode(&out)
	raw, _ := base64.StdEncoding.DecodeString(out.Token)
	c, err := protocol.VerifyToken(raw, pub, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	if c.Kind != "human" || len(c.Docs) != 1 || c.Docs[0] != ws+"/*" || !c.Allows("write:main", ws+"/x") || c.Allows("read", "other/x") || c.Allows("admin", ws+"/x") {
		t.Fatalf("claims too broad or wrong: %+v", c)
	}
	if c.Exp > time.Now().Add(time.Hour+time.Minute).Unix() {
		t.Fatalf("token outlives its ttl: %d", c.Exp)
	}
}

func TestIssuerRejectsBadRequests(t *testing.T) {
	_, priv, _ := ed25519.GenerateKey(nil)
	iss := newIssuer(priv, time.Hour)
	sub := strings.Repeat("0", 64)
	for name, body := range map[string]string{
		"wildcard ws":   `{"sub":"` + sub + `","ws":"*"}`,
		"short ws":      `{"sub":"` + sub + `","ws":"abcd"}`,
		"upper hex ws":  `{"sub":"` + sub + `","ws":"` + strings.Repeat("AB", 16) + `"}`,
		"slash in ws":   `{"sub":"` + sub + `","ws":"` + strings.Repeat("a", 31) + `/"}`,
		"short sub":     `{"sub":"abcd","ws":"` + strings.Repeat("a", 32) + `"}`,
		"unknown field": `{"sub":"` + sub + `","ws":"` + strings.Repeat("a", 32) + `","can":["admin"]}`,
		"not json":      `sub=1`,
	} {
		if w := tokenReq(t, iss, "2.2.2.2", body); w.Code != http.StatusBadRequest {
			t.Errorf("%s: status %d", name, w.Code)
		}
	}
	w := httptest.NewRecorder()
	iss.ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/demo/token", nil))
	if w.Code != http.StatusMethodNotAllowed {
		t.Errorf("GET: status %d", w.Code)
	}
}

func TestIssuerRateLimitsPerIP(t *testing.T) {
	_, priv, _ := ed25519.GenerateKey(nil)
	iss := newIssuer(priv, time.Hour)
	now := time.Unix(1_000_000, 0)
	iss.now = func() time.Time { return now }
	body := `{"sub":"` + strings.Repeat("0", 64) + `","ws":"` + strings.Repeat("a", 32) + `"}`
	for i := 0; i < issuePerMinute; i++ {
		if w := tokenReq(t, iss, "3.3.3.3", body); w.Code != http.StatusOK {
			t.Fatalf("request %d: %d", i, w.Code)
		}
	}
	w := tokenReq(t, iss, "3.3.3.3", body)
	if w.Code != http.StatusTooManyRequests || w.Header().Get("Retry-After") == "" {
		t.Fatalf("over the limit: %d, Retry-After %q", w.Code, w.Header().Get("Retry-After"))
	}
	if w := tokenReq(t, iss, "4.4.4.4", body); w.Code != http.StatusOK {
		t.Fatalf("another IP is limited separately: %d", w.Code)
	}
	now = now.Add(time.Minute)
	if w := tokenReq(t, iss, "3.3.3.3", body); w.Code != http.StatusOK {
		t.Fatalf("the window resets: %d", w.Code)
	}
}

func TestFrontRoutesAndStaticFiles(t *testing.T) {
	dir := t.TempDir()
	os.WriteFile(filepath.Join(dir, "index.html"), []byte("<p>plain</p>"), 0o644)
	os.WriteFile(filepath.Join(dir, "index.html.br"), []byte("BROTLI"), 0o644)
	os.WriteFile(filepath.Join(filepath.Dir(dir), "secret.txt"), []byte("outside"), 0o644)
	relay := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.Write([]byte("relay")) })
	h := front(relay, dir, nil)
	get := func(path string, hdr map[string]string) *httptest.ResponseRecorder {
		r := httptest.NewRequest(http.MethodGet, path, nil)
		for k, v := range hdr {
			r.Header.Set(k, v)
		}
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		return w
	}
	if w := get("/", map[string]string{"Accept-Encoding": "gzip, br"}); w.Body.String() != "BROTLI" || w.Header().Get("Content-Encoding") != "br" || !strings.HasPrefix(w.Header().Get("Content-Type"), "text/html") {
		t.Fatalf("brotli: %q %v", w.Body, w.Header())
	}
	if w := get("/", nil); w.Body.String() != "<p>plain</p>" || w.Header().Get("Content-Encoding") != "" || !strings.Contains(w.Header().Get("Content-Security-Policy"), "default-src 'self'") {
		t.Fatalf("plain: %q %v", w.Body, w.Header())
	}
	if w := get("/../secret.txt", nil); strings.Contains(w.Body.String(), "outside") {
		t.Fatal("served a file outside the web directory")
	}
	if w := get("/", map[string]string{"Upgrade": "websocket"}); w.Body.String() != "relay" {
		t.Fatal("WebSocket upgrades go to the relay")
	}
	if w := get("/healthz", nil); w.Body.String() != "relay" {
		t.Fatal("/healthz goes to the relay")
	}
	if w := get("/demo/token", nil); w.Body.String() == "relay" || w.Code == http.StatusOK && strings.Contains(w.Body.String(), "token") {
		t.Fatal("no issuer configured: /demo/token must not mint")
	}
}
