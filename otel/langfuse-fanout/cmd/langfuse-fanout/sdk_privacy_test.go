package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"sync"
	"testing"
	"time"

	tracepb "go.opentelemetry.io/proto/otlp/collector/trace/v1"
	"google.golang.org/protobuf/encoding/protojson"
	"google.golang.org/protobuf/proto"
)

func TestCollectorSDKPrivacy(t *testing.T) {
	binary := os.Getenv("LANGFUSE_TEST_SDK_COLLECTOR")
	if binary == "" {
		t.Skip("set LANGFUSE_TEST_SDK_COLLECTOR to the path of otelcol-contrib")
	}

	var mu sync.Mutex
	receiver := func(name, user, pass string) (*httptest.Server, *[]*tracepb.ExportTraceServiceRequest) {
		var exports []*tracepb.ExportTraceServiceRequest
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.Method != http.MethodPost || r.URL.Path != otelTracePath ||
				r.Header.Get("Content-Type") != "application/x-protobuf" || r.Header.Get("x-langfuse-ingestion-version") != "4" {
				t.Errorf("%s received an unexpected export request", name)
			}
			if u, p, ok := r.BasicAuth(); !ok || u != user || p != pass || len(r.Header.Values("Authorization")) != 1 {
				t.Errorf("%s received incorrect synthetic project credentials", name)
			}
			body, err := readMaybeGzip(r)
			export := new(tracepb.ExportTraceServiceRequest)
			if err == nil {
				err = proto.Unmarshal(body, export)
			}
			if err != nil {
				t.Errorf("decode %s export: %v", name, err)
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			mu.Lock()
			exports = append(exports, export)
			mu.Unlock()
			w.Header().Set("Content-Type", "application/x-protobuf")
			w.WriteHeader(http.StatusOK)
		}))
		t.Cleanup(server.Close)
		return server, &exports
	}
	central, centralExports := receiver("central", "pk-test-central", "sk-test-central")
	tenant, tenantExports := receiver("tenant EU", "pk-test-eu", "sk-test-eu")
	unused := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		t.Error("unexpected export to an unused destination")
		w.WriteHeader(http.StatusBadRequest)
	}))
	t.Cleanup(unused.Close)

	stop, endpoint := startTestCollector(t, binary, map[string]string{
		"CENTRAL_BASE_URL":           central.URL,
		"CENTRAL_AUTH_HEADER":        "Basic " + base64.StdEncoding.EncodeToString([]byte("pk-test-central:sk-test-central")),
		"TENANT_EU_BASE_URL":         tenant.URL,
		"TENANT_JP_BASE_URL":         unused.URL,
		"TENANT_US_BASE_URL":         unused.URL,
		"MEMORY_LIMIT_MIB":           "256",
		"MEMORY_SPIKE_LIMIT_MIB":     "64",
		"BATCH_TIMEOUT":              "100ms",
		"BATCH_SEND_SIZE":            "2",
		"METADATA_CARDINALITY_LIMIT": "10",
	}, 100*time.Second)
	gateway := newTestGateway(central.URL, map[string]string{"eu": tenant.URL})
	gateway.cfg.traceCollectorURL = endpoint
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || r.URL.Path != tenantPrefix+"eu"+otelTracePath || r.Header.Get("Content-Type") != "application/json" {
			t.Errorf("unexpected SDK request: %s %s", r.Method, r.URL.Path)
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		gateway.handle(w, r)
	}))
	t.Cleanup(server.Close)

	ctx, cancel := context.WithTimeout(t.Context(), 80*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, "node", "../../node_modules/jest/bin/jest.js", "--runInBand", "--coverage=false",
		"--runTestsByPath", "src/langfuse/privacy.spec.ts")
	cmd.Dir = "../../../../packages/api"
	tmp := t.TempDir()
	const prompt = "synthetic-private-collector-prompt-5d1c"
	cmd.Env = []string{"HOME=" + tmp, "TMPDIR=" + tmp, "JEST_JUNIT_OUTPUT_DIR=" + tmp,
		"SDK_PRIVACY_TEST_GATEWAY=" + server.URL, "SDK_PRIVACY_TEST_PROMPT=" + prompt}
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("SDK fixture: %v\n%s", err, out)
	}
	// The SDK has flushed; drain all Collector batches before checking either destination.
	stop()

	id := sha256.Sum256([]byte("privacy-collector"))
	mu.Lock()
	defer mu.Unlock()
	for name, exports := range map[string][]*tracepb.ExportTraceServiceRequest{"central": *centralExports, "tenant EU": *tenantExports} {
		var correlated, redacted bool
		for _, export := range exports {
			decoded, err := protojson.Marshal(export)
			if err != nil {
				t.Fatal(err)
			}
			if bytes.Contains(decoded, []byte(prompt)) {
				t.Errorf("%s export contains the unmasked synthetic prompt", name)
			}
			for _, span := range collectorSpans(export) {
				if !bytes.Equal(span.TraceId, id[:16]) {
					t.Errorf("%s received an unexpected trace ID: %x", name, span.TraceId)
					continue
				}
				var user, session string
				for _, attr := range span.Attributes {
					value := attr.Value.GetStringValue()
					switch attr.Key {
					case "user.id":
						user = value
					case "session.id":
						session = value
					case "langfuse.observation.input":
						redacted = redacted || value == "privacy-collector-redacted"
					}
				}
				correlated = correlated || (user == "user-privacy" && session == "privacy-thread")
			}
		}
		if !correlated || !redacted {
			t.Errorf("%s trace %x: correlation controls present=%t, redacted observation present=%t", name, id[:16], correlated, redacted)
		}
	}
}
