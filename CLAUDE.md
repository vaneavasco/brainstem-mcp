@AGENTS.md

## Claude Code

- Use plan mode before changing anything under `src/auth/` or `src/storage/path-policy.ts`.
- Run `npm test` before reporting a task done; if `rg` is missing locally, say so — the ripgrep-only tests skip unless `rg` is on `PATH` or `npm run vendor:ripgrep -- --host` has fetched one.
