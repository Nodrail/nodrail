package transport

import (
	"bytes"
	"context"
	"crypto/x509"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"strconv"
	"strings"
	"time"
	"unicode"

	collectlogs "go.opentelemetry.io/proto/otlp/collector/logs/v1"
	collectmetrics "go.opentelemetry.io/proto/otlp/collector/metrics/v1"
	collecttrace "go.opentelemetry.io/proto/otlp/collector/trace/v1"
	"google.golang.org/protobuf/proto"
	"nodrail.local/observe/internal/config"
)

const MaxResponseBytes = 4 << 20
const RequestTimeout = 3 * time.Second

type Sender struct {
	endpoint *url.URL
	client   *http.Client
}
type Result struct {
	Class      string
	Retryable  bool
	Rejected   int64
	Warning    bool
	RetryAfter time.Duration
	StatusCode int
}

// New creates a sender for an OTLP base URL. Redirects are always rejected.
func New(endpoint string, client *http.Client) (*Sender, error) {
	u, err := config.Endpoint(endpoint)
	if err != nil {
		return nil, fmt.Errorf("invalid OTLP endpoint")
	}
	if client == nil {
		client = http.DefaultClient
	}
	c := *client
	c.CheckRedirect = func(req *http.Request, via []*http.Request) error {
		return http.ErrUseLastResponse
	}
	if u.Scheme == "http" {
		var transport *http.Transport
		if c.Transport == nil {
			transport = http.DefaultTransport.(*http.Transport).Clone()
		} else if configured, ok := c.Transport.(*http.Transport); ok {
			transport = configured.Clone()
		}
		if transport != nil {
			transport.Proxy = nil
			c.Transport = transport
		}
	}
	if c.Timeout == 0 || c.Timeout > RequestTimeout {
		c.Timeout = RequestTimeout
	}
	return &Sender{endpoint: u, client: &c}, nil
}

// Post sends one already-encoded OTLP protobuf request and decodes its response.
func (s *Sender) Post(ctx context.Context, signal string, payload []byte) (Result, error) {
	if s == nil || s.endpoint == nil {
		return Result{Class: "invalid_request"}, fmt.Errorf("invalid sender")
	}
	if signal != "logs" && signal != "traces" && signal != "metrics" {
		return Result{Class: "invalid_request"}, fmt.Errorf("invalid signal")
	}
	u := *s.endpoint
	u.Path = strings.TrimRight(u.Path, "/") + "/v1/" + signal
	u.RawPath = ""
	requestCtx, cancel := context.WithTimeout(ctx, RequestTimeout)
	defer cancel()
	req, err := http.NewRequestWithContext(requestCtx, http.MethodPost, u.String(), bytes.NewReader(payload))
	if err != nil {
		return Result{Class: "invalid_request"}, fmt.Errorf("invalid request")
	}
	req.Header.Set("Content-Type", "application/x-protobuf")
	req.Header.Set("Accept", "application/x-protobuf")
	if u.Scheme == "https" {
		token := os.Getenv("NODRAIL_OTLP_TOKEN")
		if strings.IndexFunc(token, unicode.IsControl) >= 0 {
			return Result{Class: "invalid_request"}, fmt.Errorf("invalid credential")
		}
		if token != "" {
			req.Header.Set("Authorization", "Bearer "+token)
		}
	}
	resp, err := s.client.Do(req)
	if err != nil {
		var unknownAuthority x509.UnknownAuthorityError
		var hostname x509.HostnameError
		var invalid x509.CertificateInvalidError
		if errors.As(err, &unknownAuthority) || errors.As(err, &hostname) || errors.As(err, &invalid) {
			return Result{Class: "invalid_tls"}, nil
		}
		return Result{Class: "network_error", Retryable: true}, nil
	}
	defer resp.Body.Close()
	result := Result{StatusCode: resp.StatusCode}
	if resp.StatusCode >= 300 && resp.StatusCode < 400 {
		result.Class = "redirect"
		return result, nil
	}
	if resp.StatusCode != http.StatusOK {
		result.Retryable = resp.StatusCode == 429 || resp.StatusCode == 502 || resp.StatusCode == 503 || resp.StatusCode == 504
		if result.Retryable {
			result.Class = "retryable_http"
			result.RetryAfter = parseRetryAfter(resp.Header.Get("Retry-After"), time.Now())
		} else {
			result.Class = "permanent_http"
		}
		return result, nil
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, MaxResponseBytes+1))
	if err != nil {
		result.Class = "network_error"
		result.Retryable = true
		return result, nil
	}
	if len(body) > MaxResponseBytes {
		result.Class = "response_too_large"
		return result, nil
	}
	var rejected int64
	var warning bool
	var decodeErr error
	switch signal {
	case "logs":
		m := new(collectlogs.ExportLogsServiceResponse)
		decodeErr = proto.Unmarshal(body, m)
		if decodeErr == nil && m.PartialSuccess != nil {
			rejected = m.PartialSuccess.RejectedLogRecords
			warning = m.PartialSuccess.ErrorMessage != ""
		}
	case "traces":
		m := new(collecttrace.ExportTraceServiceResponse)
		decodeErr = proto.Unmarshal(body, m)
		if decodeErr == nil && m.PartialSuccess != nil {
			rejected = m.PartialSuccess.RejectedSpans
			warning = m.PartialSuccess.ErrorMessage != ""
		}
	case "metrics":
		m := new(collectmetrics.ExportMetricsServiceResponse)
		decodeErr = proto.Unmarshal(body, m)
		if decodeErr == nil && m.PartialSuccess != nil {
			rejected = m.PartialSuccess.RejectedDataPoints
			warning = m.PartialSuccess.ErrorMessage != ""
		}
	}
	if decodeErr != nil {
		result.Class = "malformed_success"
		return result, nil
	}
	if rejected < 0 {
		result.Class = "malformed_success"
		return result, nil
	}
	result.Rejected, result.Warning = rejected, warning
	if rejected > 0 {
		result.Class = "partial"
	} else if warning {
		result.Class = "warning"
	} else {
		result.Class = "accepted"
	}
	return result, nil
}

func parseRetryAfter(value string, now time.Time) time.Duration {
	if value == "" {
		return 0
	}
	if n, err := strconv.ParseInt(strings.TrimSpace(value), 10, 64); err == nil && n >= 0 && n <= int64((1<<63-1)/int64(time.Second)) {
		return time.Duration(n) * time.Second
	}
	if at, err := http.ParseTime(value); err == nil && at.After(now) {
		return at.Sub(now)
	}
	return 0
}
