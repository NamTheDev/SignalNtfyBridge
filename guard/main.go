package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"log"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"os"
	"regexp"
	"strings"
	"time"
)

const maxPublishBytes = 2 << 20

var topicName = regexp.MustCompile("^[A-Za-z0-9_-]{1,64}$")

func messageParameter(r *http.Request) bool {
	for _, name := range []string{"x-message", "message", "m"} {
		if strings.TrimSpace(r.Header.Get(name)) != "" || strings.TrimSpace(r.URL.Query().Get(name)) != "" {
			return true
		}
	}
	return false
}

func body(r *http.Request) ([]byte, error) {
	if r.Body == nil {
		return nil, nil
	}
	raw, err := io.ReadAll(io.LimitReader(r.Body, maxPublishBytes+1))
	_ = r.Body.Close()
	if err != nil || len(raw) > maxPublishBytes {
		return nil, errors.New("Invalid or oversized publish body.")
	}
	r.Body = io.NopCloser(bytes.NewReader(raw))
	return raw, nil
}

func reject(w http.ResponseWriter, r *http.Request, status int, reason string) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	// Mirror the standard JSON shape for app errors without exposing request data.
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(map[string]any{"code": status * 100, "http": status, "error": reason})
}

func protect(topic string, next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		target := "/" + topic
		parts := strings.Split(strings.TrimPrefix(r.URL.Path, "/"), "/")
		publishMethod := r.Method == http.MethodPost || r.Method == http.MethodPut
		// POST / is ntfy's JSON publishing API. Check the protected topic's message
		// before ntfy can substitute its default placeholder.
		if publishMethod && r.URL.Path == "/" {
			raw, err := body(r)
			if err != nil {
				reject(w, r, http.StatusRequestEntityTooLarge, "Invalid or oversized publish body.")
				return
			}
			var msg struct {
				Topic   string
				Message string
			}
			if json.Unmarshal(raw, &msg) == nil && msg.Topic == topic && strings.TrimSpace(msg.Message) == "" {
				reject(w, r, http.StatusBadRequest, "Type a message before sending.")
				return
			}
		}
		if publishMethod && (r.URL.Path == target || (len(parts) == 2 && parts[0] == topic && topicName.MatchString(parts[1]))) {
			if !messageParameter(r) {
				raw, err := body(r)
				if err != nil {
					reject(w, r, http.StatusRequestEntityTooLarge, "Invalid or oversized publish body.")
					return
				}
				if len(bytes.TrimSpace(raw)) == 0 {
					reject(w, r, http.StatusBadRequest, "Type a message before sending.")
					return
				}
			}
		}
		if r.Method == http.MethodGet && (r.URL.Path == target+"/publish" || r.URL.Path == target+"/send" || r.URL.Path == target+"/trigger") && !messageParameter(r) {
			reject(w, r, http.StatusBadRequest, "Type a message before sending.")
			return
		}
		next.ServeHTTP(w, r)
	})
}

func loopbackAddress(addr string) bool {
	host, _, err := net.SplitHostPort(addr)
	ip := net.ParseIP(host)
	return err == nil && ip != nil && ip.IsLoopback()
}

func main() {
	addr := os.Getenv("NTFY_GUARD_LISTEN")
	upstream := os.Getenv("NTFY_GUARD_UPSTREAM")
	topic := os.Getenv("NTFY_GUARD_TOPIC")
	if addr == "" {
		addr = "127.0.0.1:8794"
	}
	if upstream == "" {
		upstream = "http://127.0.0.1:8793"
	}
	target, err := url.Parse(upstream)
	if err != nil || target.Scheme != "http" || target.User != nil || !loopbackAddress(target.Host) ||
		target.Path != "" || target.RawQuery != "" || target.Fragment != "" || !loopbackAddress(addr) || !topicName.MatchString(topic) {
		log.Fatal("A valid topic and loopback listen/upstream addresses are required.")
	}
	proxy := &httputil.ReverseProxy{FlushInterval: -1, Rewrite: func(p *httputil.ProxyRequest) {
		p.SetURL(target)
		p.Out.Host = p.In.Host
		// Preserve the forwarded chain from the local Tailscale listener.
		p.Out.Header["X-Forwarded-For"] = append([]string(nil), p.In.Header["X-Forwarded-For"]...)
		p.SetXForwarded()
	}, ErrorHandler: func(w http.ResponseWriter, r *http.Request, _ error) {
		reject(w, r, http.StatusBadGateway, "ntfy is unavailable.")
	}}
	server := &http.Server{Addr: addr, Handler: protect(topic, proxy), ReadHeaderTimeout: 5 * time.Second}
	if err := server.ListenAndServe(); err != nil {
		log.Fatal("ntfy ingress could not listen.")
	}
}
