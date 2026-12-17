VERSION ?= $(shell git describe --tags --always --dirty 2>/dev/null || echo dev)
LDFLAGS := -s -w -X main.version=$(VERSION)
GOOS ?= linux
GOARCH ?= $(shell go env GOARCH)

.PHONY: all web build dist test lint check hooks format dev clean

all: build

web/node_modules: web/package.json
	cd web && npm ci || npm install
	@touch $@

web: web/node_modules
	cd web && npm run build
	@touch web/dist/.gitkeep

## build: frontend + static Go binary with the dashboard embedded
build: web
	CGO_ENABLED=0 GOOS=$(GOOS) GOARCH=$(GOARCH) go build -trimpath -ldflags '$(LDFLAGS)' -o bin/wgdash ./cmd/wgdash

## dist: release assets – tarballs for amd64 and arm64, SHA256SUMS and the standalone installer.
## Asset names carry no version (the release tag does), so install.sh and `wgdash update`
## can fetch them from releases/latest/download/.
dist: web
	@rm -rf dist && mkdir -p dist
	@set -e; for arch in amd64 arm64; do \
	  CGO_ENABLED=0 GOOS=linux GOARCH=$$arch go build -trimpath -ldflags '$(LDFLAGS)' -o dist/wgdash-$$arch/wgdash ./cmd/wgdash; \
	  cp deploy/install.sh deploy/wgdash.service README.md LICENSE dist/wgdash-$$arch/; \
	  tar -C dist -czf dist/wgdash-linux-$$arch.tar.gz wgdash-$$arch; \
	done
	@cp deploy/install.sh dist/install.sh
	@cd dist && (sha256sum wgdash-linux-*.tar.gz 2>/dev/null || shasum -a 256 wgdash-linux-*.tar.gz) > SHA256SUMS
	@ls -lh dist/*.tar.gz dist/SHA256SUMS dist/install.sh

test:
	go vet ./...
	go test ./...
	cd web && npm run typecheck
	cd web && npm test

## lint: formatting and static checks only (no tests) – what the pre-commit hook and CI enforce
lint: web/node_modules
	@out=$$(gofmt -l $$(git ls-files '*.go')); if [ -n "$$out" ]; then echo "not gofmt-formatted:"; echo "$$out"; exit 1; fi
	go vet ./...
	cd web && npm run format:check
	cd web && npm run typecheck
	sh -n deploy/install.sh
	sh -n .githooks/pre-commit

## check: lint plus the tests
check: lint
	go test ./...
	cd web && npm test

## format: rewrite Go and frontend sources in the project style
format: web/node_modules
	gofmt -w $$(git ls-files '*.go')
	cd web && npm run format

## hooks: run the pre-commit checks on every commit in this clone
hooks:
	git config core.hooksPath .githooks
	@echo "pre-commit hook installed (.githooks/pre-commit); bypass once with: git commit --no-verify"

## dev: backend in dry-run on :8080 + Vite dev server on :5173 (proxying /api)
dev:
	WGDASH_DRY_RUN=1 WGDASH_STATE=./dev-state.json go run ./cmd/wgdash serve & \
	cd web && npm run dev

clean:
	rm -rf bin dist web/node_modules
	find web/dist -mindepth 1 ! -name .gitkeep -delete
