// Static file server for the built Astro site. `make build` copies dist/ into
// server/dist, which is embedded here, so the release is one small, fully
// static binary (no libc dependency) that fits the servertunnel upload limit.
package main

import (
	"embed"
	"io/fs"
	"log"
	"net/http"
	"os"
	"path"
	"strings"
)

//go:embed all:dist
var embedded embed.FS

func main() {
	site, err := fs.Sub(embedded, "dist")
	if err != nil {
		log.Fatal(err)
	}

	port := os.Getenv("PORT")
	if port == "" {
		port = "3000"
	}
	addr := os.Getenv("HOST") + ":" + port

	files := http.FileServer(http.FS(site))
	notFound, _ := fs.ReadFile(site, "404.html")

	mux := http.NewServeMux()
	mux.HandleFunc("/healthz", func(w http.ResponseWriter, r *http.Request) {
		w.Write([]byte("ok"))
	})
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			http.Error(w, "Method Not Allowed", http.StatusMethodNotAllowed)
			return
		}
		p := strings.TrimPrefix(path.Clean(r.URL.Path), "/")
		if p == "" {
			p = "."
		}
		if _, err := fs.Stat(site, p); err != nil {
			if _, err := fs.Stat(site, p+".html"); err == nil {
				r.URL.Path = "/" + p + ".html"
			} else {
				w.Header().Set("Content-Type", "text/html; charset=utf-8")
				w.WriteHeader(http.StatusNotFound)
				if notFound != nil {
					w.Write(notFound)
				} else {
					w.Write([]byte("Not Found"))
				}
				return
			}
		}
		// Astro emits content-hashed files under /_astro/, safe to cache forever.
		if strings.HasPrefix(r.URL.Path, "/_astro/") {
			w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
		} else {
			w.Header().Set("Cache-Control", "public, max-age=0, must-revalidate")
		}
		files.ServeHTTP(w, r)
	})

	log.Printf("GraphRoute listening on %s", addr)
	log.Fatal(http.ListenAndServe(addr, mux))
}
