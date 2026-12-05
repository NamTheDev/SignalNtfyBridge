package main

import (
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestGuard(t *testing.T) {
	entries := []struct {
		method, path, data, header string
		want                       int
	}{
		{"POST", "/friend", "", "", 400}, {"PUT", "/friend", " \n ", "", 400},
		{"POST", "/friend/seq", "", "", 400}, {"POST", "/", "{\"topic\":\"friend\",\"message\":\"\"}", "", 400},
		{"POST", "/", "{\"topic\":\"friend\"}", "", 400}, {"GET", "/friend/publish", "", "", 400},
		{"GET", "/friend/trigger?message=+++", "", "", 400}, {"GET", "/friend/send", "", "", 400},
		{"POST", "/friend", "hello", "", 200}, {"POST", "/friend", "", "hello", 200},
		{"GET", "/friend/trigger?message=hello", "", "", 200}, {"POST", "/", "{\"topic\":\"friend\",\"message\":\"hi\"}", "", 200},
		{"POST", "/other", "", "", 200}, {"POST", "/", "{\"topic\":\"other\"}", "", 200},
		{"GET", "/friend/json", "", "", 200}, {"GET", "/friend/ws", "", "", 200}, {"DELETE", "/friend/seq", "", "", 200},
	}
	for _, e := range entries {
		t.Run(e.method+" "+e.path+" "+e.data, func(t *testing.T) {
			r := httptest.NewRequest(e.method, e.path, strings.NewReader(e.data))
			r.Header.Set("Authorization", "Basic fixture")
			if e.header != "" {
				r.Header.Set("X-Message", e.header)
			}
			called := false
			guarded := protect("friend", http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				called = true
				var data []byte
				if r.Body != nil {
					data, _ = io.ReadAll(r.Body)
				}
				if string(data) != e.data || r.Header.Get("Authorization") != "Basic fixture" {
					t.Fatal("request was changed")
				}
				w.WriteHeader(200)
			}))
			w := httptest.NewRecorder()
			guarded.ServeHTTP(w, r)
			if w.Code != e.want || called != (e.want == 200) {
				t.Fatalf("status=%d forwarded=%t", w.Code, called)
			}
		})
	}
}
