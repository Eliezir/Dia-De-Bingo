# Realtime worker

Cloudflare Worker with one Durable Object per room (`BingoRoom`). It replaces Supabase Realtime: presence in the waiting rooms and every live event. Supabase is still the database.

- `GET /rooms/:code/ws`: WebSocket for a room. The room code is upper-cased, so `abc` and `ABC` are the same room.
- `GET /health`: `{ "ok": true }`.

## Protocol

Client to server: `{type:'track', key, data}`, `{type:'untrack'}`, `{type:'broadcast', event, payload, ref?, self?}`, `{"type":"ping"}`.
Server to client: `welcome`, `presence:sync` (full list, one entry per key), `presence:join`, `presence:leave`, `broadcast`, `ack` (for a `ref`), `error`, `pong`.

Broadcasts skip the sender unless `self: true`. Events in use: `room:updated`, `player:updated`, `bingo-claim`, `bingo-result`. Whoever writes to Supabase sends the matching event (see `src/lib/realtime/roomSocket.ts`).

## Commands

```sh
bun install
bun run dev        # wrangler dev on :8787
bun run test       # smoke test against a running dev server (WS_URL to override)
bun run typecheck
bun run deploy
```

`ALLOWED_ORIGINS` in `wrangler.jsonc` lists the browser origins that may connect.

The app reads the socket URL from `VITE_WS_URL` (default `ws://localhost:8787`). Production: `wss://dia-de-bingo-realtime.eliezirneto.workers.dev`. Set it in Vercel.
