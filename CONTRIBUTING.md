# Contributing to wgdash

Thanks for helping. This file explains how to set up, which checks a change has to pass, and the
conventions the code follows. The project layout and stack are described under
[Development](README.md#development) in the README.

## Set up

You need Go (the version in `go.mod`; `GOTOOLCHAIN=auto` fetches it), Node.js 22 and `make`.

```bash
make web/node_modules   # frontend dependencies
make hooks              # run the pre-commit checks on every commit (once per clone)
WGDASH_DRY_RUN=1 WGDASH_STATE=./dev-state.json go run ./cmd/wgdash set-password
make dev                # Go backend in dry-run on :8080 + Vite with hot reload on :5173
```

Dry-run mode never touches the host. Nothing is written to `ip`, `wg` or `nft`, and
**Routing → Applied plan** shows exactly what would run. `dev-state.json` holds every private key
of your test setup. It is git-ignored, and the pre-commit hook refuses to commit it.

## Checks

| Command       | What it does                                                                 |
| ------------- | ---------------------------------------------------------------------------- |
| `make lint`   | gofmt, `go vet`, Prettier, the TypeScript type check, shell syntax           |
| `make test`   | `go vet`, `go test` (with an `nft -c` syntax check if run as root with nft installed), tsc, Vitest |
| `make check`  | both of the above                                                            |
| `make format` | rewrites Go and frontend sources in the project style                        |

CI runs `make lint` and `make test` on every push and pull request, so if `make check` passes
locally, it passes there too.

### The pre-commit hook

`make hooks` points git at [.githooks/pre-commit](.githooks/pre-commit). The hook looks at the
staged files and runs only the checks that apply to them. It checks the staged content, which is
what you are actually committing, not your working copy.

- Always: it refuses state files (`dev-state.json`, `state.json`), `.env` files, keys and
  certificates, and build output (`bin/`, `dist/`, `web/dist/`).
- Go files: gofmt on each staged file, then `go vet ./...` and `go test ./...` (well under a
  second).
- Frontend files: Prettier on each staged file, then the TypeScript type check.
- Shell scripts: `sh -n`, plus `shellcheck` when it is installed.
- CHANGELOG.md: every `## ` heading must be a version (`## v1.2.3`), because the dashboard and
  the GitHub release find a version's notes by that heading.

If the hook stops a commit, `make format` fixes the formatting failures. To skip it once in an
emergency, use `git commit --no-verify`. CI still runs the same checks.

## Conventions

### Go

- Standard library first. A new dependency needs a good reason.
- `internal/render` stays pure. It turns the state into configs, rules and scripts and never
  touches the host, so it can be tested without root. Everything that runs commands lives in
  `internal/system`.
- Validate input in `internal/store`, where the state model lives, and write errors for the
  person who will read them in the dashboard.
- New behaviour gets a test next to it (`*_test.go` in the same package).

### Frontend

- `src/components/ui` holds the [shadcn/ui](https://ui.shadcn.com) primitives (add new ones with
  `npx shadcn@latest add <component>`). Change them there when the change should apply
  everywhere, and build features from them in `src/components` and `src/pages`.
- Colours come from tokens in [src/index.css](web/src/index.css), defined for light and dark.
  Don't hard-code colours in components. Each colour has one meaning:
  - green, amber and red are statuses (online, idle or warning, error);
  - blue (`public`) means "reachable from the internet" and is never a status;
  - violet (`nav`) marks only the top navigation's current page and focus;
  - the pastel tones (`tint-stone`, `sky`, `mint`, `peach`, `sand`) only separate surfaces.
- Surfaces are told apart by fill, not borders. A `Card` takes a `tone`, and neighbouring panels
  use different tones (`TONE_CYCLE`). Anything nested inside a panel sits on a lighter fill
  (`bg-raised`) or a faint one (`bg-sunk`; small chips use `bg-chip`). Never put a bordered box inside a
  bordered box. Form controls keep their outline so you can see where to type.
- Forms: wrap each control in `Field`, which labels it and links its hint for screen readers.
  Long forms put rarely used settings behind `MoreToggle`. A form that can lose input asks before
  closing.
- Feedback: confirm a change where it happened (`CopyButton`, the undo toasts), state the
  consequences in confirmations, and scale friction to risk. Use `typeToConfirm` only when a
  delete takes public addresses or LANs with it.
- Motion respects `prefers-reduced-motion`. A global rule in `index.css` covers CSS; use
  `motion-safe:` for one-off animations.
- Copy: plain language and sentence case. Name what a control does ("Download .conf", not
  "Submit") and say what happens next. Error messages say what went wrong and how to recover.

### Commits and releases

- Keep commits focused. Write the message the way you would say it to a colleague: one short line,
  about 50 characters, on what changed, for example `Add HTTPS setting` or `Fix sign-in after
  HTTPS off`. Add a body only when the reason is not obvious, and keep it to a line or two. The
  details belong in the changelog.
- For anything a user would notice, add a bullet to the topmost unreleased section of
  [CHANGELOG.md](CHANGELOG.md). Released sections are never edited.
- CI builds a release when a `v*` tag is pushed. That version's CHANGELOG section becomes the
  release notes and is compiled into the binary. Never move or delete a tag that has been pushed.
