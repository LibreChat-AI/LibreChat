package main

import (
	"bytes"
	"context"
	"encoding/base64"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"slices"
	"sync"
	"syscall"
	"testing"
	"time"

	tracepb "go.opentelemetry.io/proto/otlp/collector/trace/v1"
	commonv1 "go.opentelemetry.io/proto/otlp/common/v1"
	tracev1 "go.opentelemetry.io/proto/otlp/trace/v1"
	"google.golang.org/protobuf/proto"
)

func TestCollectorTenantIsolation(t *testing.T) {
	binary := os.Getenv("LANGFUSE_TEST_COLLECTOR")
	if binary == "" {
		t.Skip("set LANGFUSE_TEST_COLLECTOR to the path of otelcol-contrib")
	}

	type project struct{ receiver, auth string }
	basic := func(project string) string {
		return "Basic " + base64.StdEncoding.EncodeToString([]byte("pk-test-"+project+":sk-test-"+project))
	}
	central := project{"central", basic("central")}
	a := project{"eu", basic("a")}
	b := project{"eu", basic("b")}

	var mu sync.Mutex
	got := map[project][]*tracev1.Span{}
	failed := map[project][]*tracev1.Span{}
	outage := true
	changed := make(chan struct{}, 1)
	wait := func(phase string, ready func() bool) {
		t.Helper()
		timer := time.NewTimer(10 * time.Second)
		defer timer.Stop()
		for {
			mu.Lock()
			ok := ready()
			mu.Unlock()
			if ok {
				return
			}
			select {
			case <-changed:
			case <-timer.C:
				t.Fatalf("timed out waiting for %s", phase)
			}
		}
	}
	receiver := func(name string) *httptest.Server {
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.Method != http.MethodPost || r.URL.Path != otelTracePath ||
				r.Header.Get("Content-Type") != "application/x-protobuf" ||
				r.Header.Get("x-langfuse-ingestion-version") != "4" {
				t.Errorf("%s received unexpected export: %s %s, content type %q, ingestion version %q",
					name, r.Method, r.URL.Path, r.Header.Get("Content-Type"), r.Header.Get("x-langfuse-ingestion-version"))
			}
			body, err := readMaybeGzip(r)
			var export tracepb.ExportTraceServiceRequest
			if err == nil {
				err = proto.Unmarshal(body, &export)
			}
			if err != nil {
				t.Errorf("decode %s export: %v", name, err)
			}
			if len(r.Header.Values("Authorization")) != 1 {
				t.Errorf("%s export must carry exactly one Authorization header", name)
			}
			key := project{name, r.Header.Get("Authorization")}
			mu.Lock()
			status := http.StatusOK
			spans := collectorSpans(&export)
			if name == "eu" && outage {
				failed[key] = append(failed[key], spans...)
				status = http.StatusServiceUnavailable
			} else {
				got[key] = append(got[key], spans...)
			}
			w.Header().Set("Content-Type", "application/x-protobuf")
			w.WriteHeader(status)
			mu.Unlock()
			select {
			case changed <- struct{}{}:
			default:
			}
		}))
		t.Cleanup(server.Close)
		return server
	}
	centralReceiver, tenantReceiver := receiver("central"), receiver("eu")
	jpReceiver, usReceiver := receiver("jp"), receiver("us")
	stop, endpoint := startTestCollector(t, binary, map[string]string{
		"CENTRAL_BASE_URL":           centralReceiver.URL,
		"CENTRAL_AUTH_HEADER":        central.auth,
		"TENANT_EU_BASE_URL":         tenantReceiver.URL,
		"TENANT_JP_BASE_URL":         jpReceiver.URL,
		"TENANT_US_BASE_URL":         usReceiver.URL,
		"MEMORY_LIMIT_MIB":           "256",
		"MEMORY_SPIKE_LIMIT_MIB":     "64",
		"BATCH_TIMEOUT":              "1m",
		"BATCH_SEND_SIZE":            "2",
		"METADATA_CARDINALITY_LIMIT": "10",
	}, 35*time.Second)
	gateway := newTestGatewayWithCollector(endpoint)

	const centralExport = "librechat.langfuse.central_export.enabled"
	want := map[project]map[string]*tracev1.Span{}
	sequence := 0
	send := func(name string, tenant project, allowCentral bool) {
		t.Helper()
		sequence++
		span := &tracev1.Span{
			Name:       name,
			TraceId:    fmt.Appendf(nil, "%016d", sequence),
			SpanId:     fmt.Appendf(nil, "%08d", sequence),
			Status:     &tracev1.Status{},
			Attributes: []*commonv1.KeyValue{{Key: "test.payload", Value: stringAnyValue(name)}},
		}
		path := otelTracePath
		if tenant != (project{}) {
			path = tenantPrefix + "eu" + path
		}
		for _, dest := range []project{tenant, central} {
			if dest == (project{}) || (dest == central && !allowCentral) {
				continue
			}
			if want[dest] == nil {
				want[dest] = map[string]*tracev1.Span{}
			}
			want[dest][name] = proto.CloneOf(span)
		}
		upsertSpanStringAttribute(span, centralExport, fmt.Sprint(allowCentral))
		if tenant == (project{}) {
			upsertSpanStringAttribute(span, tenantDestAttribute, "eu")
			upsertSpanStringAttribute(span, tenantExportAttribute, "false")
		}
		body, err := proto.Marshal(&tracepb.ExportTraceServiceRequest{ResourceSpans: []*tracev1.ResourceSpans{{
			ScopeSpans: []*tracev1.ScopeSpans{{Spans: []*tracev1.Span{span}}},
		}}})
		if err != nil {
			t.Fatal(err)
		}
		req := httptest.NewRequest(http.MethodPost, path, bytes.NewReader(body))
		req.Header.Set("Content-Type", "application/x-protobuf")
		auth := tenant.auth
		if auth == "" {
			// A usable credential makes an accidental tenant export observable.
			auth = a.auth
		}
		req.Header.Set("Authorization", auth)
		resp := httptest.NewRecorder()
		gateway.handle(resp, req)
		var accepted tracepb.ExportTraceServiceResponse
		if resp.Code != http.StatusOK || proto.Unmarshal(resp.Body.Bytes(), &accepted) != nil ||
			accepted.GetPartialSuccess().GetRejectedSpans() != 0 {
			t.Fatalf("gateway did not accept %s: HTTP %d, response %q", name, resp.Code, resp.Body.Bytes())
		}
	}

	const (
		dual        = "outage-dual"
		tenantOnly  = "outage-tenant-only"
		centralOnly = "outage-central-only"
	)
	has := func(spans []*tracev1.Span, name string) bool {
		return slices.ContainsFunc(spans, func(span *tracev1.Span) bool { return span.Name == name })
	}
	// Fill the EU batch under one project so the real exporter attempts it before recovery.
	send(dual, a, true)
	send(tenantOnly, a, false)
	wait("EU receiver rejection", func() bool {
		return has(failed[a], dual) && has(failed[a], tenantOnly)
	})

	// Fill the independent central batch while EU is still returning 503.
	send(centralOnly, project{}, true)
	wait("central delivery during the EU outage", func() bool {
		return has(got[central], dual) && has(got[central], centralOnly)
	})
	mu.Lock()
	outage = false
	mu.Unlock()
	wait("retry delivery to the original EU project", func() bool {
		return has(got[a], dual) && has(got[a], tenantOnly)
	})

	// Different projects in the same region would share a batch without authorization partitioning.
	send("a-dual", a, true)
	send("b-dual", b, true)
	send("a-tenant-only", a, false)
	send("b-dual-2", b, true)
	send("central-only", project{}, true)

	// Drain pending batches and exporter queues before checking negative assertions.
	stop()
	mu.Lock()
	defer mu.Unlock()
	for dest, spans := range failed {
		for _, span := range spans {
			if dest != a || (span.Name != dual && span.Name != tenantOnly) ||
				!proto.Equal(span, want[a][span.Name]) {
				t.Errorf("unexpected failed export of %q at %s under %q", span.Name, dest.receiver, dest.auth)
			}
		}
	}
	for dest, spans := range got {
		if _, ok := want[dest]; !ok {
			t.Errorf("unexpected project authorization %q at %s receiver (%d spans)", dest.auth, dest.receiver, len(spans))
			continue
		}
		for _, span := range spans {
			expected, ok := want[dest][span.Name]
			if !ok {
				t.Errorf("unexpected or duplicate span %q at %s under %q", span.Name, dest.receiver, dest.auth)
				continue
			}
			if !proto.Equal(span, expected) {
				t.Errorf("exported %q at %s under %q: got %v; want %v", span.Name, dest.receiver, dest.auth, span, expected)
			}
			delete(want[dest], span.Name)
		}
	}
	for dest, spans := range want {
		for name := range spans {
			t.Errorf("missing span %q at %s under %q", name, dest.receiver, dest.auth)
		}
	}
}

func collectorSpans(export *tracepb.ExportTraceServiceRequest) []*tracev1.Span {
	var spans []*tracev1.Span
	for _, resource := range export.ResourceSpans {
		for _, scope := range resource.ScopeSpans {
			spans = append(spans, scope.Spans...)
		}
	}
	return spans
}

func startTestCollector(t *testing.T, binary string, env map[string]string, timeout time.Duration) (stop func(), endpoint string) {
	t.Helper()
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	addr := listener.Addr().String()
	if err := listener.Close(); err != nil {
		t.Fatal(err)
	}
	env["OTEL_RECEIVER_ENDPOINT"] = addr

	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	t.Cleanup(cancel)
	cmd := exec.CommandContext(ctx, binary, "--config=../../otelcol.yaml")
	// Do not inherit endpoint, credentials, proxy settings, or other collector configuration.
	cmd.Env = []string{"HOME=" + t.TempDir()}
	for key, value := range env {
		cmd.Env = append(cmd.Env, "LANGFUSE_FANOUT_"+key+"="+value)
	}
	var log bytes.Buffer
	cmd.Stdout, cmd.Stderr = &log, &log
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	done := make(chan error, 1)
	go func() { done <- cmd.Wait() }()
	stop = sync.OnceFunc(func() {
		_ = cmd.Process.Signal(syscall.SIGTERM)
		if err := <-done; err != nil {
			t.Errorf("collector exit: %v\n%s", err, log.String())
		}
	})
	t.Cleanup(func() {
		stop()
		if t.Failed() {
			t.Log(log.String())
		}
	})

	ready := time.NewTimer(10 * time.Second)
	defer ready.Stop()
	for {
		conn, err := net.DialTimeout("tcp", addr, 100*time.Millisecond)
		if err == nil {
			_ = conn.Close()
			return stop, "http://" + addr
		}
		select {
		case err := <-done:
			done <- err
			t.Fatalf("collector exited before readiness: %v\n%s", err, log.String())
		case <-ready.C:
			t.Fatalf("collector did not listen on %s", addr)
		case <-time.After(20 * time.Millisecond):
		}
	}
}
