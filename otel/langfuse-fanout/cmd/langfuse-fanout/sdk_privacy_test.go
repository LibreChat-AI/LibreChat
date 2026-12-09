package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"strings"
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

	const (
		allowed = "privacy-central-allowed"
		denied  = "privacy-central-denied"
	)
	type fixture struct {
		runID string
		body  string
		id    string
	}
	media := map[string]fixture{}
	for _, runID := range []string{allowed, denied} {
		body := "synthetic attachment for " + runID
		hash := sha256.Sum256([]byte(body))
		id := base64.RawURLEncoding.EncodeToString(hash[:])[:22]
		trace := sha256.Sum256([]byte(runID))
		media[hex.EncodeToString(trace[:16])] = fixture{runID: runID, body: body, id: id}
	}
	type event struct{ destination, method, id string }
	var mu sync.Mutex
	seen := map[event]bool{}
	record := func(destination, method, id string) {
		mu.Lock()
		defer mu.Unlock()
		seen[event{destination, method, id}] = true
	}
	storage := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		destination, id, ok := strings.Cut(strings.TrimPrefix(r.URL.Path, "/"), "/")
		if r.Method == http.MethodPut && ok && (destination == "central" || destination == "tenant") {
			body, err := io.ReadAll(r.Body)
			for _, item := range media {
				if item.id == id && err == nil && string(body) == item.body && r.Header.Get("Authorization") == "" {
					record(destination, r.Method, id)
					w.WriteHeader(http.StatusOK)
					return
				}
			}
		}
		t.Error("unexpected synthetic storage upload")
		w.WriteHeader(http.StatusBadRequest)
	}))
	t.Cleanup(storage.Close)
	receiver := func(name, user, pass string) (*httptest.Server, *[]*tracepb.ExportTraceServiceRequest) {
		var exports []*tracepb.ExportTraceServiceRequest
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if u, p, ok := r.BasicAuth(); !ok || u != user || p != pass || len(r.Header.Values("Authorization")) != 1 {
				t.Errorf("%s received incorrect synthetic project credentials", name)
				w.WriteHeader(http.StatusUnauthorized)
				return
			}
			switch {
			case r.Method == http.MethodPost && r.URL.Path == mediaPath:
				var create struct {
					TraceID       string `json:"traceId"`
					ContentType   string `json:"contentType"`
					ContentLength int    `json:"contentLength"`
				}
				err := json.NewDecoder(r.Body).Decode(&create)
				item, ok := media[create.TraceID]
				if err == nil && ok && create.ContentType == "text/plain" && create.ContentLength == len(item.body) {
					record(name, r.Method, item.id)
					url := storage.URL + "/" + name + "/" + item.id
					writeJSON(w, http.StatusCreated, mediaUploadResponse{MediaID: item.id, UploadURL: &url})
					return
				}
			case r.Method == http.MethodPatch && strings.HasPrefix(r.URL.Path, mediaPath+"/"):
				id := strings.TrimPrefix(r.URL.Path, mediaPath+"/")
				var patch struct {
					Status int `json:"uploadHttpStatus"`
				}
				if err := json.NewDecoder(r.Body).Decode(&patch); err == nil && patch.Status == http.StatusOK {
					for _, item := range media {
						if id == item.id {
							record(name, r.Method, id)
							w.WriteHeader(http.StatusNoContent)
							return
						}
					}
				}
			case r.Method == http.MethodPost && r.URL.Path == otelTracePath &&
				r.Header.Get("Content-Type") == "application/x-protobuf" && r.Header.Get("x-langfuse-ingestion-version") == "4":
				body, err := readMaybeGzip(r)
				export := new(tracepb.ExportTraceServiceRequest)
				if err == nil {
					err = proto.Unmarshal(body, export)
				}
				if err == nil {
					mu.Lock()
					exports = append(exports, export)
					mu.Unlock()
					w.Header().Set("Content-Type", "application/x-protobuf")
					w.WriteHeader(http.StatusOK)
					return
				}
				t.Errorf("decode %s export: %v", name, err)
			}
			t.Errorf("%s received an unexpected %s %s", name, r.Method, r.URL.Path)
			w.WriteHeader(http.StatusBadRequest)
		}))
		t.Cleanup(server.Close)
		return server, &exports
	}
	central, centralExports := receiver("central", "pk-test-central", "sk-test-central")
	tenant, tenantExports := receiver("tenant", "pk-test-eu", "sk-test-eu")
	unused := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		t.Error("unexpected export to an unused destination")
		w.WriteHeader(http.StatusBadRequest)
	}))
	t.Cleanup(unused.Close)

	centralAuth := "Basic " + base64.StdEncoding.EncodeToString([]byte("pk-test-central:sk-test-central"))
	stop, endpoint := startTestCollector(t, binary, map[string]string{
		"CENTRAL_BASE_URL":           central.URL,
		"CENTRAL_AUTH_HEADER":        centralAuth,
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
	gateway.cfg.central.authorization = centralAuth
	gateway.cfg.client = storage.Client()
	gateway.cfg.client.Timeout = 5 * time.Second
	server := httptest.NewServer(http.HandlerFunc(gateway.handle))
	gateway.cfg.publicURL = server.URL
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
	for name, exports := range map[string][]*tracepb.ExportTraceServiceRequest{"central": *centralExports, "tenant": *tenantExports} {
		var correlated, redacted bool
		type evidence struct{ correlation, reference bool }
		full := map[string]evidence{}
		for _, export := range exports {
			decoded, err := protojson.Marshal(export)
			if err != nil {
				t.Fatal(err)
			}
			if bytes.Contains(decoded, []byte(prompt)) {
				t.Errorf("%s export contains the unmasked synthetic prompt", name)
			}
			for _, span := range collectorSpans(export) {
				var user, session, input string
				for _, attr := range span.Attributes {
					value := attr.Value.GetStringValue()
					switch attr.Key {
					case "user.id":
						user = value
					case "session.id":
						session = value
					case "langfuse.observation.input":
						input = value
					}
				}
				matches := user == "user-privacy" && session == "privacy-thread"
				if bytes.Equal(span.TraceId, id[:16]) {
					correlated = correlated || matches
					redacted = redacted || input == "privacy-collector-redacted"
					continue
				}
				item, ok := media[hex.EncodeToString(span.TraceId)]
				if !ok || (name == "central" && item.runID == denied) {
					t.Errorf("%s received an unexpected trace ID: %x", name, span.TraceId)
					continue
				}
				decoded, err := protojson.Marshal(span)
				if err != nil {
					t.Fatal(err)
				}
				value := full[item.runID]
				value.reference = value.reference || bytes.Contains(decoded, []byte("@@@langfuseMedia:type=text/plain|id="+item.id+"|"))
				value.correlation = value.correlation || matches
				full[item.runID] = value
			}
		}
		if !correlated || !redacted {
			t.Errorf("%s trace %x: correlation controls present=%t, redacted observation present=%t", name, id[:16], correlated, redacted)
		}
		for _, item := range media {
			want := name == "tenant" || item.runID == allowed
			if got := full[item.runID]; want && (!got.correlation || !got.reference) {
				t.Errorf("%s missing correlated trace or media reference for %s: %+v", name, item.runID, got)
			}
			for _, method := range []string{http.MethodPost, http.MethodPut, http.MethodPatch} {
				if got := seen[event{name, method, item.id}]; got != want {
					t.Errorf("%s %s for %s: received=%t, want=%t", name, method, item.runID, got, want)
				}
			}
		}
	}
}
