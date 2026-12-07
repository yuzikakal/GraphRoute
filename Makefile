# Build a single self-contained binary that serves the static site.
#   make build                                  -> native target
#   make build BUN_TARGET=bun-linux-x64-musl    -> Alpine (servertunnel)
BUN_TARGET ?=
BIN := build/graphroute

.PHONY: build site embed clean

build: embed
	mkdir -p build
	bun build --compile --minify $(if $(BUN_TARGET),--target=$(BUN_TARGET)) server/main.ts --outfile $(BIN)

site:
	npm run build

embed: site
	node scripts/gen-embed.mjs

clean:
	rm -rf build dist server/assets.gen.ts
