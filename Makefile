# Build a single, fully static binary that serves the built Astro site.
#   make build              -> linux/amd64 (servertunnel)
#   make build GOARCH=arm64 -> e.g. Orange Pi
GOOS ?= linux
GOARCH ?= amd64
BIN := build/graphroute

.PHONY: build site clean

build: site
	rm -rf server/dist && cp -r dist server/dist
	mkdir -p build
	cd server && CGO_ENABLED=0 GOOS=$(GOOS) GOARCH=$(GOARCH) go build -trimpath -ldflags="-s -w" -o ../$(BIN) .

site:
	npm run build

clean:
	rm -rf build dist server/dist
