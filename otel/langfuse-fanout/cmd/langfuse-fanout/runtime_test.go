package main

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/hex"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"slices"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	tracepb "go.opentelemetry.io/proto/otlp/collector/trace/v1"
	"google.golang.org/protobuf/proto"
)

func TestRuntimeTraceLogs(t *testing.T) {
	binary, redisURI := runtimeSettings(t)

	const canary = "synthetic-private-payload"
	authA := "Basic " + base64.StdEncoding.EncodeToString([]byte("pk-test-a:sk-test-a"))
	authB := "Basic " + base64.StdEncoding.EncodeToString([]byte("pk-test-b:sk-test-b"))
	type export struct {
		tenant, auth, route, enabled, payload, trace string
	}
	var mu sync.Mutex
	var seen []export
	outage := true
	collector := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, err := io.ReadAll(r.Body)
		var request tracepb.ExportTraceServiceRequest
		if r.Method != http.MethodPost || r.URL.Path != otelTracePath ||
			r.Header.Get("Content-Type") != "application/x-protobuf" || err != nil || proto.Unmarshal(body, &request) != nil {
			t.Error("unexpected request to synthetic Collector")
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		spans := collectorSpans(&request)
		if len(spans) != 1 || len(r.Header.Values("Authorization")) != 1 {
			t.Error("expected one span and one project credential")
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		fields := map[string]string{}
		for _, attr := range spans[0].Attributes {
			fields[attr.Key] = attr.Value.GetStringValue()
		}
		mu.Lock()
		defer mu.Unlock()
		tenant := fields[tenantIDAttribute]
		seen = append(seen, export{
			tenant, r.Header.Get("Authorization"), fields[tenantDestAttribute],
			fields[tenantExportAttribute], fields["fixture.payload"], hex.EncodeToString(spans[0].TraceId),
		})
		if tenant == "tenant-a" && outage {
			http.Error(w, canary, http.StatusServiceUnavailable)
			return
		}
		w.WriteHeader(http.StatusOK)
	}))
	defer collector.Close()

	central := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		t.Error("unexpected request to disabled central media destination")
		w.WriteHeader(http.StatusBadRequest)
	}))
	defer central.Close()
	tenant := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || r.URL.Path != mediaPath || r.Header.Get("Authorization") != authA {
			t.Error("unexpected request to synthetic tenant media destination")
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		writeJSON(w, http.StatusCreated, mediaUploadResponse{MediaID: "synthetic-media-id"})
	}))
	defer tenant.Close()

	ctx, cancel := context.WithTimeout(t.Context(), 20*time.Second)
	defer cancel()
	env := []string{
		"LANGFUSE_FANOUT_CENTRAL_BASE_URL=" + central.URL,
		"LANGFUSE_FANOUT_CENTRAL_AUTH_HEADER=Basic synthetic-central",
		"LANGFUSE_FANOUT_CENTRAL_MEDIA_EXPORT_DISABLED=true",
		"LANGFUSE_FANOUT_TRACE_COLLECTOR_URL=" + collector.URL,
		"LANGFUSE_FANOUT_TENANT_DESTINATIONS=eu=" + tenant.URL,
		"LANGFUSE_FANOUT_TRACE_DESTINATION_KEYS=eu",
		"LANGFUSE_FANOUT_REDIS_URI=" + redisURI,
		"LANGFUSE_FANOUT_UPSTREAM_TIMEOUT=2s",
	}
	client := &http.Client{
		Transport:     &http.Transport{},
		Timeout:       3 * time.Second,
		CheckRedirect: func(_ *http.Request, _ []*http.Request) error { return http.ErrUseLastResponse },
	}
	t.Cleanup(client.CloseIdleConnections)
	gw := startRuntimeGateway(t, ctx, binary, client, env)
	base := gw.base

	post := func(path, contentType, auth string, body []byte, status int, want string) {
		t.Helper()
		req, err := http.NewRequestWithContext(ctx, http.MethodPost, base+path, bytes.NewReader(body))
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Authorization", auth)
		req.Header.Set("Content-Type", contentType)
		resp, err := client.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		out, err := io.ReadAll(resp.Body)
		if err != nil || resp.StatusCode != status || strings.TrimSpace(string(out)) != want {
			t.Fatalf("POST %s: HTTP %d, body %q, read error %v", path, resp.StatusCode, out, err)
		}
	}
	post("/api/public/unsupported", "text/plain", authA, []byte(canary), http.StatusNotImplemented,
		"langfuse fanout gateway only supports OTLP traces and media upload APIs")
	media := []byte(`{"contentLength":1}`)
	post(mediaPath, "application/json", authA, media, http.StatusBadGateway, "no media destinations configured")
	post(tenantPrefix+"jp"+mediaPath, "application/json", authB, media, http.StatusBadGateway, "no media destinations configured")
	post(tenantPrefix+"eu"+mediaPath, "application/json", authA, media, http.StatusCreated,
		`{"uploadUrl":null,"mediaId":"synthetic-media-id"}`)

	path := tenantPrefix + "eu" + otelTracePath
	a := buildTraceRequest(t, map[string]string{tenantIDAttribute: "tenant-a", "fixture.payload": canary})
	var traceB tracepb.ExportTraceServiceRequest
	if err := proto.Unmarshal(buildTraceRequest(t, map[string]string{
		tenantIDAttribute: "tenant-b", "fixture.payload": "synthetic-tenant-b",
	}), &traceB); err != nil {
		t.Fatal(err)
	}
	collectorSpans(&traceB)[0].TraceId = []byte("2345678901234567")
	b, err := proto.Marshal(&traceB)
	if err != nil {
		t.Fatal(err)
	}
	// Retry at the gateway ingress; exporter-managed retry is covered by the real Collector test.
	post(path, "application/x-protobuf", authA, a, http.StatusBadGateway, "trace collector export failed")
	post(path, "application/x-protobuf", authB, b, http.StatusOK, "")
	mu.Lock()
	outage = false
	mu.Unlock()
	post(path, "application/x-protobuf", authA, a, http.StatusOK, "")

	if err := gw.stop(); err != nil {
		t.Fatal(err)
	}
	mu.Lock()
	defer mu.Unlock()
	want := []export{
		{"tenant-a", authA, "eu", "true", canary, hex.EncodeToString([]byte("1234567890123456"))},
		{"tenant-b", authB, "eu", "true", "synthetic-tenant-b", hex.EncodeToString([]byte("2345678901234567"))},
		{"tenant-a", authA, "eu", "true", canary, hex.EncodeToString([]byte("1234567890123456"))},
	}
	if !slices.Equal(seen, want) {
		t.Errorf("Collector received %+v, want %+v", seen, want)
	}
	output := gw.logs.String()
	for _, forbidden := range []string{canary, "synthetic-tenant-b", authA, authB, "sk-test-a", "sk-test-b", "synthetic-central"} {
		if strings.Contains(output, forbidden) {
			t.Error("gateway logs exposed synthetic payload or credentials")
		}
	}
	wantLogs := []string{
		`method=POST path=/api/public/media operation=media_create destination=central status=502`,
		`method=POST path=/tenant/#destination/api/public/media operation=media_create destination=tenant_jp status=502`,
		`method=POST path=/tenant/#destination/api/public/otel/v1/traces operation=trace_collector destination=tenant_eu status=502 error="upstream status 503"`,
	}
	for _, line := range wantLogs {
		if strings.Count(output, line) != 1 {
			t.Errorf("expected one emitted diagnostic containing %s", line)
		}
	}
	if n := strings.Count(output, "langfuse fanout gateway request failed"); n != len(wantLogs) {
		t.Errorf("got %d failure logs, want %d", n, len(wantLogs))
	}
}

func runtimeSettings(t *testing.T) (string, string) {
	t.Helper()
	binary := os.Getenv("LANGFUSE_TEST_GATEWAY_BINARY")
	if binary == "" {
		t.Skip("set LANGFUSE_TEST_GATEWAY_BINARY to a built gateway and LANGFUSE_TEST_REDIS_PORT to a local test Redis port")
	}
	port := os.Getenv("LANGFUSE_TEST_REDIS_PORT")
	n, err := strconv.ParseUint(port, 10, 16)
	if err != nil || n == 0 {
		t.Fatal("LANGFUSE_TEST_REDIS_PORT must be a local test Redis port")
	}

	return binary, "redis://127.0.0.1:" + port
}

type runtimeGateway struct {
	base string
	cmd  *exec.Cmd
	logs bytes.Buffer
	wait func() error
}

func (g *runtimeGateway) stop() error {
	_ = g.cmd.Process.Signal(syscall.SIGTERM)
	return g.wait()
}

func startRuntimeGateway(t *testing.T, ctx context.Context, binary string, client *http.Client, env []string) *runtimeGateway {
	t.Helper()
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	addr := listener.Addr().String()
	if err := listener.Close(); err != nil {
		t.Fatal(err)
	}
	base := "http://" + addr
	cmd := exec.CommandContext(ctx, binary)
	cmd.Env = append(slices.Clone(env), "LANGFUSE_FANOUT_LISTEN_ADDR="+addr, "LANGFUSE_FANOUT_PUBLIC_URL="+base)
	gw := &runtimeGateway{base: base, cmd: cmd}
	cmd.Stdout, cmd.Stderr = &gw.logs, &gw.logs
	cmd.WaitDelay = 3 * time.Second
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	gw.wait = sync.OnceValue(cmd.Wait)
	t.Cleanup(func() {
		_ = gw.stop()
		if t.Failed() {
			t.Log(gw.logs.String())
		}
	})
	for {
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, base+"/healthz", nil)
		if err != nil {
			t.Fatal(err)
		}
		resp, err := client.Do(req)
		if err == nil {
			resp.Body.Close()
			if resp.StatusCode == http.StatusOK {
				break
			}
		}
		select {
		case <-ctx.Done():
			t.Fatal("gateway did not become ready")
		case <-time.After(20 * time.Millisecond):
		}
	}

	return gw
}
