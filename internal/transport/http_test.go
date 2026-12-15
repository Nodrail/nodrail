package transport

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	logs "go.opentelemetry.io/proto/otlp/collector/logs/v1"
	"google.golang.org/protobuf/proto"
)

func TestPostSuccessAndPathJoining(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/base/v1/logs" || r.URL.RawQuery != "" {
			t.Errorf("bad URL: %s", r.URL)
		}
		if r.Method != "POST" || r.Header.Get("Content-Type") != "application/x-protobuf" {
			t.Errorf("bad request headers")
		}
		_, _ = io.ReadAll(r.Body)
		w.Header().Set("Content-Type", "application/x-protobuf")
		_, _ = w.Write([]byte{}) // Empty protobuf response is valid.
	}))
	defer server.Close()
	s, err := New(server.URL+"/base///", server.Client())
	if err != nil {
		t.Fatal(err)
	}
	r, err := s.Post(context.Background(), "logs", []byte{1, 2})
	if err != nil {
		t.Fatal(err)
	}
	if r.Class != "accepted" || r.Retryable {
		t.Fatalf("unexpected result: %+v", r)
	}
}

func TestPartialAndWarningAreTerminal(t *testing.T) {
	for _, tc := range []struct {
		name     string
		rejected int64
		warning  string
		want     string
	}{{"partial", 2, "receiver message", "partial"}, {"warning", 0, "receiver message", "warning"}} {
		t.Run(tc.name, func(t *testing.T) {
			data, err := proto.Marshal(&logs.ExportLogsServiceResponse{PartialSuccess: &logs.ExportLogsPartialSuccess{RejectedLogRecords: tc.rejected, ErrorMessage: tc.warning}})
			if err != nil {
				t.Fatal(err)
			}
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(200); _, _ = w.Write(data) }))
			defer srv.Close()
			s, _ := New(srv.URL, srv.Client())
			got, err := s.Post(context.Background(), "logs", nil)
			if err != nil {
				t.Fatal(err)
			}
			if got.Class != tc.want || got.Retryable || got.Rejected != tc.rejected || got.Warning != true {
				t.Fatalf("unexpected result: %+v", got)
			}
		})
	}
}

func TestFailureMatrix(t *testing.T) {
	cases := []struct {
		code       int
		class      string
		retry      bool
		retryAfter time.Duration
	}{{400, "permanent_http", false, 0}, {401, "permanent_http", false, 0}, {403, "permanent_http", false, 0}, {408, "permanent_http", false, 0}, {413, "permanent_http", false, 0}, {429, "retryable_http", true, 2 * time.Second}, {500, "permanent_http", false, 0}, {502, "retryable_http", true, 0}, {503, "retryable_http", true, 0}, {504, "retryable_http", true, 0}}
	for _, tc := range cases {
		t.Run(http.StatusText(tc.code), func(t *testing.T) {
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Retry-After", "2")
				w.WriteHeader(tc.code)
				_, _ = w.Write([]byte("do not surface receiver text"))
			}))
			defer srv.Close()
			s, _ := New(srv.URL, srv.Client())
			got, err := s.Post(context.Background(), "traces", nil)
			if err != nil {
				t.Fatal(err)
			}
			if got.Class != tc.class || got.Retryable != tc.retry {
				t.Fatalf("got %+v", got)
			}
			if tc.code == 429 && got.RetryAfter != 2*time.Second {
				t.Fatalf("retry-after %s", got.RetryAfter)
			}
		})
	}
}

func TestMalformedTooLargeRedirectAndBadEndpoint(t *testing.T) {
	for _, tc := range []struct {
		name    string
		handler http.HandlerFunc
		want    string
	}{{"malformed", func(w http.ResponseWriter, r *http.Request) { _, _ = w.Write([]byte{0xff}) }, "malformed_success"}, {"large", func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.Copy(w, strings.NewReader(strings.Repeat("x", MaxResponseBytes+1)))
	}, "response_too_large"}} {
		t.Run(tc.name, func(t *testing.T) {
			srv := httptest.NewServer(tc.handler)
			defer srv.Close()
			s, _ := New(srv.URL, srv.Client())
			got, err := s.Post(context.Background(), "metrics", nil)
			if err != nil {
				t.Fatal(err)
			}
			if got.Class != tc.want || got.Retryable {
				t.Fatalf("got %+v", got)
			}
		})
	}
	forwarded := false
	target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { forwarded = true; w.WriteHeader(200) }))
	defer target.Close()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { http.Redirect(w, r, target.URL, http.StatusFound) }))
	defer srv.Close()
	s, _ := New(srv.URL, srv.Client())
	got, err := s.Post(context.Background(), "logs", nil)
	if err != nil {
		t.Fatal(err)
	}
	if got.Class != "redirect" || forwarded {
		t.Fatalf("redirect followed or misclassified: %+v", got)
	}
	for _, bad := range []string{"", "ftp://host", "https://host/path?token=x", "https://host/path#frag", "https://user@host"} {
		if _, err := New(bad, nil); err == nil {
			t.Errorf("accepted endpoint %q", bad)
		}
	}
}

func TestTransportFailureClassifiedRetryable(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {}))
	url := server.URL
	server.Close()
	s, _ := New(url, nil)
	got, err := s.Post(context.Background(), "logs", nil)
	if err != nil {
		t.Fatal(err)
	}
	if got.Class != "network_error" || !got.Retryable {
		t.Fatalf("unexpected result %+v", got)
	}
}

func TestInvalidTLSIdentityIsPermanent(t *testing.T) {
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {}))
	defer srv.Close()
	s, err := New(srv.URL, nil)
	if err != nil {
		t.Fatal(err)
	}
	got, err := s.Post(context.Background(), "logs", nil)
	if err != nil {
		t.Fatal(err)
	}
	if got.Class != "invalid_tls" || got.Retryable {
		t.Fatalf("unexpected result %+v", got)
	}
}

func TestCredentialOnlySentOverHTTPSAndRejectsControls(t *testing.T) {
	t.Setenv("NODRAIL_OTLP_TOKEN", "test-secret")
	var seen string
	secure := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { seen = r.Header.Get("Authorization"); w.WriteHeader(200) }))
	defer secure.Close()
	s, err := New(secure.URL, secure.Client())
	if err != nil {
		t.Fatal(err)
	}
	if _, err = s.Post(context.Background(), "logs", nil); err != nil {
		t.Fatal(err)
	}
	if seen != "Bearer test-secret" {
		t.Fatalf("HTTPS auth header %q", seen)
	}
	seen = ""
	plain := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { seen = r.Header.Get("Authorization"); w.WriteHeader(200) }))
	defer plain.Close()
	s, err = New(plain.URL, plain.Client())
	if err != nil {
		t.Fatal(err)
	}
	if _, err = s.Post(context.Background(), "logs", nil); err != nil {
		t.Fatal(err)
	}
	if seen != "" {
		t.Fatal("credential sent over HTTP")
	}
	t.Setenv("NODRAIL_OTLP_TOKEN", "bad\nvalue")
	s, err = New(secure.URL, secure.Client())
	if err != nil {
		t.Fatal(err)
	}
	if result, err := s.Post(context.Background(), "logs", nil); err == nil || result.Class != "invalid_request" {
		t.Fatalf("control credential accepted: %+v %v", result, err)
	}
}

func TestRequestTimeoutIsBounded(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { <-r.Context().Done() }))
	defer srv.Close()
	s, err := New(srv.URL, srv.Client())
	if err != nil {
		t.Fatal(err)
	}
	start := time.Now()
	result, err := s.Post(context.Background(), "logs", nil)
	if err != nil {
		t.Fatal(err)
	}
	if elapsed := time.Since(start); elapsed > 3500*time.Millisecond {
		t.Fatalf("sender exceeded 3s request limit: %s", elapsed)
	}
	if result.Class != "network_error" || !result.Retryable {
		t.Fatalf("unexpected timeout result: %+v", result)
	}
}

func TestLoopbackEndpointDoesNotUseConfiguredProxy(t *testing.T) {
	proxyCalled := false
	proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { proxyCalled = true; w.WriteHeader(500) }))
	defer proxy.Close()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(200) }))
	defer server.Close()
	t.Setenv("HTTP_PROXY", proxy.URL)
	t.Setenv("http_proxy", proxy.URL)
	s, err := New(server.URL, nil)
	if err != nil {
		t.Fatal(err)
	}
	result, err := s.Post(context.Background(), "logs", nil)
	if err != nil || result.Class != "accepted" || proxyCalled {
		t.Fatalf("loopback proxy behavior result=%+v err=%v proxy=%v", result, err, proxyCalled)
	}
}
