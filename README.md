# First Pick

A real-time League of Legends draft-planning tool. Teams plan drafts together in shared draft rooms on a live canvas.

**Live at [firstpick.lol](https://firstpick.lol)** · Part of my [portfolio](https://portfolio-production-ca909c28.up.railway.app/?utm_source=github)

![First Pick canvas](.github/readme/canvas.png)

## What it does

- **Canvas:** a visual workspace for organizing drafts. Lay out games, series and draft ideas side by side.
- **Versus:** head-to-head draft series, picked and banned turn by turn.

## How the real-time part works

Several people can edit the same canvas at once:

- Live presence and cursors show who's on the canvas and where.
- Clients recover after a dropped connection without losing work.
- The server resolves simultaneous edits, so two people changing the same draft don't overwrite each other.

## Stack

TypeScript, SolidJS, TanStack Query and Tailwind CSS on the front end; Node.js/Express, Socket.io and PostgreSQL on the back end.

## How it's built

I build First Pick with an AI-assisted workflow: I write the specs and plans, coding agents (Claude Code, Codex) implement them, and every change goes through review and passing tests before it merges.

## Development

Requires Node.js, pnpm, PostgreSQL and a stable Rust toolchain (`rustup default stable`), which the backend needs for a native module.

```bash
pnpm install
cp backend/.env.sample backend/.env     # then point it at your Postgres database
cp frontend/.env.sample frontend/.env
pnpm --filter @draft-sim/engine-node build
pnpm dev                                # frontend (Vite) and backend together; runs migrations first
```

Other useful scripts: `pnpm typecheck`, `pnpm lint`, `pnpm build`, and `pnpm --filter draft-simulator-backend test` / `pnpm --filter draft-simulator-frontend test`.
