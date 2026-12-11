package main

import (
	"context"
	"encoding/json"
	"encoding/pem"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/redis/go-redis/v9"
)

func TestRuntimeUploadRecovery(t *testing.T) {
	binary, uri := runtimeSettings(t)
	ctx, cancel := context.WithTimeout(t.Context(), 20*time.Second)
	defer cancel()
	store := runtimeUploadStore(t, uri)
	const content = "synthetic media bytes"
	const centralAuth = "Basic synthetic-central"
	const tenantAuth = "Basic synthetic-tenant"
	centralWritten := make(chan struct{})
	tenantWriting := make(chan struct{})
	var centralPuts, tenantPuts atomic.Int32
	receiver := func(name, auth string, puts *atomic.Int32, first chan struct{}) *httptest.Server {
		t.Helper()
		s := httptest.NewUnstartedServer(nil)
		path := "/upload/" + name
		rawQuery := "signature=synth%2B" + name
		s.Config.Handler = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.Method == http.MethodPost && r.URL.Path == mediaPath && r.Header.Get("Authorization") == auth {
				uploadURL := s.URL + path + "?" + rawQuery
				writeJSON(w, http.StatusCreated, mediaUploadResponse{MediaID: "synthetic-media", UploadURL: &uploadURL})
				return
			}
			body, err := io.ReadAll(r.Body)
			if r.Method != http.MethodPut || r.URL.Path != path || r.URL.RawQuery != rawQuery ||
				r.Header.Get("Authorization") != "" || r.Header.Get("Content-Type") != "image/png" ||
				err != nil || string(body) != content {
				t.Error("unexpected request to synthetic media destination")
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			if puts.Add(1) == 1 {
				if name == "tenant" {
					close(first)
					select {
					case <-r.Context().Done():
					case <-ctx.Done():
					}
					return
				}
				w.WriteHeader(http.StatusOK)
				w.(http.Flusher).Flush()
				close(first)
				return
			}
			w.WriteHeader(http.StatusOK)
		})
		s.StartTLS()
		t.Cleanup(s.Close)
		return s
	}
	central := receiver("central", centralAuth, &centralPuts, centralWritten)
	tenant := receiver("tenant", tenantAuth, &tenantPuts, tenantWriting)
	certs := filepath.Join(t.TempDir(), "storage.pem")
	cert := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: central.Certificate().Raw})
	cert = append(cert, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: tenant.Certificate().Raw})...)
	if err := os.WriteFile(certs, cert, 0600); err != nil {
		t.Fatal(err)
	}
	client := &http.Client{Transport: &http.Transport{}}
	t.Cleanup(client.CloseIdleConnections)
	env := []string{
		"SSL_CERT_FILE=" + certs,
		"LANGFUSE_FANOUT_CENTRAL_AUTH_HEADER=" + centralAuth,
		"LANGFUSE_FANOUT_REDIS_URI=" + uri,
		"LANGFUSE_FANOUT_REDIS_KEY_PREFIX=" + store.prefix,
		"LANGFUSE_FANOUT_UPSTREAM_TIMEOUT=2s",
	}
	a := startRuntimeGateway(t, ctx, binary, client, append(env,
		"LANGFUSE_FANOUT_CENTRAL_BASE_URL="+central.URL,
		"LANGFUSE_FANOUT_TENANT_DESTINATIONS=eu="+tenant.URL,
		"LANGFUSE_FANOUT_TRACE_DESTINATION_KEYS=eu",
		"LANGFUSE_FANOUT_MEDIA_UPLOAD_V2_ENABLED=true",
	))
	b := startRuntimeGateway(t, ctx, binary, client, append(env,
		"LANGFUSE_FANOUT_CENTRAL_BASE_URL="+central.URL,
	))
	call := func(method, url, body, contentType string) (*http.Response, error) {
		req, err := http.NewRequestWithContext(ctx, method, url, strings.NewReader(body))
		if err != nil {
			return nil, err
		}
		req.Header.Set("Content-Type", contentType)
		if method == http.MethodPost {
			req.Header.Set("Authorization", tenantAuth)
		}
		return client.Do(req)
	}
	create := func(url string) string {
		t.Helper()
		resp, err := call(http.MethodPost, url, `{"contentLength":21}`, "application/json")
		if err != nil {
			t.Fatal(err)
		}
		var created mediaUploadResponse
		decodeErr := json.NewDecoder(resp.Body).Decode(&created)
		resp.Body.Close()
		if resp.StatusCode != http.StatusCreated || decodeErr != nil || created.UploadURL == nil {
			t.Fatalf("create status = %d, decode error = %v, has URL = %t", resp.StatusCode, decodeErr, created.UploadURL != nil)
		}
		return *created.UploadURL
	}
	legacy := create(b.base + mediaPath)
	legacyPath := newUploadURLPath(t, legacy)
	legacyID := strings.TrimPrefix(legacyPath, mediaUploadProxyPath)
	if !validHexUploadID(legacyID) {
		t.Fatal("default gateway did not issue a legacy hex upload ID")
	}
	legacyKey := store.prefix + ":media-upload:" + legacyID
	before, err := store.client.Get(ctx, legacyKey).Result()
	if err != nil {
		t.Fatal(err)
	}
	// An issuance-enabled replica must restore a failed legacy upload where an old replica can take it.
	failed, err := call(http.MethodPut, a.base+legacyPath, content, "unsupported/type")
	if err != nil {
		t.Fatal(err)
	}
	failed.Body.Close()
	if failed.StatusCode != http.StatusBadGateway {
		t.Fatalf("legacy upload with unsupported content type returned %d", failed.StatusCode)
	}
	var legacyPlan uploadPlan
	if err := json.Unmarshal([]byte(before), &legacyPlan); err != nil {
		t.Fatal(err)
	}
	// Legacy SET uses a relative TTL, so allow for the Redis round trip.
	if expiry := redisExpiry(t, store, legacyKey); expiry <= 0 || expiry > legacyPlan.ExpiresAt.Add(time.Second).UnixMilli() {
		t.Fatalf("legacy restore extended the upload deadline: %d", expiry)
	}
	after, err := store.client.GetDel(ctx, legacyKey).Result()
	if err != nil || after != before {
		t.Fatalf("old replica could not destructively take the restored legacy plan: %v", err)
	}
	missing, err := call(http.MethodPut, a.base+legacyPath, content, "image/png")
	if err != nil {
		t.Fatal(err)
	}
	missing.Body.Close()
	if missing.StatusCode != http.StatusNotFound {
		t.Fatalf("legacy upload remained after destructive take: HTTP %d", missing.StatusCode)
	}

	uploadURL := create(a.base + tenantPrefix + "eu" + mediaPath)
	path := newUploadURLPath(t, uploadURL)
	id := strings.TrimPrefix(path, mediaUploadProxyPath)
	if !strings.HasPrefix(id, uploadIDVersion) {
		t.Fatal("enabled gateway did not issue a v2 upload ID")
	}
	key := store.key(id)
	expires := redisExpiry(t, store, key)

	lost := make(chan error, 1)
	go func() {
		resp, err := call(http.MethodPut, uploadURL, content, "image/png")
		if resp != nil {
			resp.Body.Close()
		}
		lost <- err
	}()
	for _, entered := range []chan struct{}{centralWritten, tenantWriting} {
		select {
		case <-entered:
		case err := <-lost:
			t.Fatalf("first upload ended before both destinations received it: %v", err)
		case <-ctx.Done():
			t.Fatal("first upload did not reach both destinations")
		}
	}
	if err := a.cmd.Process.Kill(); err != nil {
		t.Fatal(err)
	}
	var exit *exec.ExitError
	if err := a.wait(); !errors.As(err, &exit) {
		t.Fatalf("expected killed gateway to exit unsuccessfully, got %v", err)
	}
	if err := <-lost; err == nil {
		t.Fatal("killed gateway returned an upload response")
	}

	put := func(want int) {
		t.Helper()
		resp, err := call(http.MethodPut, b.base+path, content, "image/png")
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		if resp.StatusCode != want {
			t.Fatalf("upload status = %d, want %d", resp.StatusCode, want)
		}
		if want == http.StatusServiceUnavailable && resp.Header.Get("Retry-After") == "" {
			t.Fatal("contended PUT did not return Retry-After")
		}
	}
	put(http.StatusServiceUnavailable)
	if got := redisExpiry(t, store, key); got != expires || expires <= time.Now().UnixMilli() {
		t.Fatalf("expected original plan expiry to survive the crash; got %d, want %d", got, expires)
	}
	waitForRedisExpiry(t, ctx, store, key+":claim")
	put(http.StatusOK)
	put(http.StatusNotFound)
	if centralPuts.Load() != 2 || tenantPuts.Load() != 2 {
		t.Fatalf("expected retry of both original presigned destinations, got central=%d tenant=%d", centralPuts.Load(), tenantPuts.Load())
	}
	if err := b.stop(); err != nil {
		t.Fatal(err)
	}
}

func TestRuntimeUploadClaimFencing(t *testing.T) {
	_, uri := runtimeSettings(t)
	store := runtimeUploadStore(t, uri)
	peer, err := newRedisUploadPlanStore(redisConfig{uri: uri, keyPrefix: store.prefix})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = peer.Close() })
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	for _, test := range []string{"acknowledged", "expired"} {
		t.Run(test, func(t *testing.T) {
			id := uploadIDVersion + "abcd"
			plan := uploadPlan{
				ExpiresAt:     time.Now().Add(3 * time.Second).Truncate(time.Millisecond).UTC(),
				ContentLength: 123,
				Destinations:  []uploadDestination{{Name: "central", UploadURL: "https://storage.invalid/ordinary?synthetic=signature"}},
			}
			if err := store.Put(ctx, id, plan); err != nil {
				t.Fatal(err)
			}
			claim := func(s *redisUploadPlanStore, lease time.Duration) uploadClaim {
				t.Helper()
				result, err := s.Claim(ctx, id, lease)
				if err != nil {
					t.Fatal(err)
				}
				return result
			}
			first := claim(store, 350*time.Millisecond)
			if first.token == "" || !reflect.DeepEqual(first.plan, plan) {
				t.Fatal("first claim did not return the original plan")
			}
			if contender := claim(peer, time.Second); contender.token != "" || contender.retryAfter <= 0 {
				t.Fatal("contender acquired an active claim")
			}
			if _, err := store.client.GetDel(ctx, store.prefix+":media-upload:"+id).Result(); !errors.Is(err, redis.Nil) {
				t.Fatalf("legacy take should not see the claimed plan, got %v", err)
			}
			key := store.key(id)
			waitForRedisExpiry(t, ctx, store, key+":claim")
			if ack, err := store.Finish(ctx, id, first.token, true); err != nil || ack {
				t.Fatalf("expired acknowledgement = %t, %v", ack, err)
			}
			second := claim(peer, time.Hour)
			if second.token == "" || second.token == first.token || !reflect.DeepEqual(second.plan, plan) || second.deadline.After(plan.ExpiresAt) {
				t.Fatal("recovery changed the plan, deadline, or reused the claim token")
			}
			for _, ack := range []bool{true, false} {
				if finished, err := store.Finish(ctx, id, first.token, ack); err != nil || finished {
					t.Fatalf("stale finish (ack=%t) = %t, %v", ack, finished, err)
				}
			}
			if got := redisExpiry(t, store, key); got != plan.ExpiresAt.UnixMilli() {
				t.Fatalf("stored expiry = %d, want %d", got, plan.ExpiresAt.UnixMilli())
			}
			if test == "acknowledged" {
				if ack, err := peer.Finish(ctx, id, second.token, true); err != nil || !ack {
					t.Fatalf("current acknowledgement = %t, %v", ack, err)
				}
			} else {
				if got := redisExpiry(t, store, key+":claim"); got > plan.ExpiresAt.UnixMilli() {
					t.Fatalf("claim outlived plan: %d > %d", got, plan.ExpiresAt.UnixMilli())
				}
				waitForRedisExpiry(t, ctx, store, key)
			}
			if again := claim(store, time.Second); again.token != "" || again.retryAfter != 0 {
				t.Fatal("finished or expired plan could still be claimed")
			}
		})
	}
}

func runtimeUploadStore(t *testing.T, uri string) *redisUploadPlanStore {
	t.Helper()
	id, err := randomID()
	if err != nil {
		t.Fatal(err)
	}
	store, err := newRedisUploadPlanStore(redisConfig{uri: uri, keyPrefix: "fixture:" + id})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })
	return store
}

func redisExpiry(t *testing.T, store *redisUploadPlanStore, key string) int64 {
	t.Helper()
	expires, err := store.client.Do(t.Context(), "PEXPIRETIME", key).Int64()
	if err != nil {
		t.Fatal(err)
	}
	return expires
}

func waitForRedisExpiry(t *testing.T, ctx context.Context, store *redisUploadPlanStore, key string) {
	t.Helper()
	for {
		exists, err := store.client.Exists(ctx, key).Result()
		if err != nil {
			t.Fatal(err)
		}
		if exists == 0 {
			return
		}
		select {
		case <-ctx.Done():
			t.Fatal("Redis key did not expire")
		case <-time.After(20 * time.Millisecond):
		}
	}
}
