# Collab Editor

A real-time collaborative text editor. Several people type in the same document at once, and everyone ends up with exactly the same text, even if someone was offline for a while. The merge logic is a **sequence CRDT written from scratch** (no Yjs, no Automerge), on top of a Node.js server with accounts, sharing, rate limiting and persistence in PostgreSQL.

**Live demo:** https://crdt-collab-editor-2qoa.onrender.com
(Hosted on a free plan: if nobody has used it for a while, the first page load takes about a minute while the server wakes up.)

<!--
  Add these when you have them, then delete this comment:

  ![Two people typing in the same document](docs/demo.gif)

  | Log in | Your documents | Editor with sharing |
  |---|---|---|
  | ![](docs/screenshots/login.png) | ![](docs/screenshots/documents.png) | ![](docs/screenshots/editor.png) |
-->

## What it does

- **Live editing:** text typed in one browser appears in the others within milliseconds, with each person's cursor and name shown.
- **Offline editing:** edits made without a connection are kept in the browser (IndexedDB) and merged when the connection returns. Nothing is overwritten.
- **Accounts and sharing:** sign up with email and password, or **Sign in with Google**. Share a document by email as *can edit* or *can view*.
- **Persistence:** every change is saved in PostgreSQL. A server restart loses nothing that was already saved.
- **Operations:** structured logs, health checks, Prometheus-style metrics and a load-test tool.

## How the CRDT works

A document is a list of **letters**. Every letter has a permanent, unique id `[author, counter]` and remembers which letter it was typed after. Two kinds of operations exist:

- `insert { id, char, afterId }`
- `remove { id }`

Rules that make every replica converge:

1. **Insert after an anchor.** A new letter goes right after the letter it was typed after. If several people typed after the *same* letter at the same moment, the letter with the larger `(counter, author)` goes first. Everybody applies the same rule, so everybody gets the same order.
2. **Deletes are tombstones.** A removed letter is only marked `deleted`, never dropped, so later inserts that point at it still find their anchor.
3. **Operations are idempotent.** Receiving the same op twice changes nothing.
4. **Operations can arrive in any order.** An op whose anchor has not arrived yet waits in a `pending` list and is applied as soon as the anchor shows up.

Because of rules 3 and 4, the network may duplicate, delay or reorder messages and every replica still converges. This is checked by randomized tests: replicas make random edits, ops are delivered shuffled and duplicated, and the test asserts that all replicas end up identical. The fast implementation (a lookup `Map` plus a position hint) is also tested against a deliberately simple reference implementation, `core/slow-reference.js`.

`core/crdt.js` has no dependencies and runs unchanged in the browser and on the server.

## Architecture

```mermaid
flowchart LR
  subgraph Browser
    UI[Textarea editor]
    R1[CRDT replica]
    OB[Outbox + IndexedDB copy]
    UI --> R1 --> OB
  end
  subgraph Server["Node.js server (Express + ws)"]
    HTTP[HTTP API: auth, documents, sharing]
    WS[WebSocket rooms]
    R2[One CRDT replica per open document]
    SAVER[Batched writer]
    WS --> R2 --> SAVER
  end
  DB[(PostgreSQL)]
  G[Google sign-in]
  OB <-- ops over wss --> WS
  UI -- HTTPS --> HTTP
  HTTP --> DB
  SAVER --> DB
  HTTP <-- OpenID Connect --> G
```

**Editing path.** The browser applies a change to its own replica immediately and puts the resulting ops in an outbox. The outbox sends them over a WebSocket. The server validates each op, applies it to the document's replica, broadcasts it to the other clients, and queues it for saving. A writer saves queued ops to PostgreSQL in batches (up to 500 ops in one statement, with retries).

**Opening a document.** The server loads the newest snapshot and replays only the ops saved after it. A snapshot is taken every 500 saved ops. The browser merges the server's copy into its own, and whatever the server lacks (edits made offline) is sent back.

**Data model** (PostgreSQL): `users`, `sessions`, `documents`, `document_members`, `ops` (the append-only operation log), `snapshots`.

## Security

- **Passwords** are hashed with scrypt (N=32768, r=8, p=3, random salt). Login takes the same time for unknown emails as for wrong passwords, and failures are rate limited per email and per IP.
- **Sessions** use a random 32-byte token in an `HttpOnly`, `SameSite=Lax` cookie (`Secure` in production). Only a SHA-256 hash of the token is stored, so a database leak does not reveal usable sessions. Sessions can be ended on one device or on all devices.
- **The server never trusts the client.** Who is connected comes from the session cookie, never from a message. Every WebSocket message is validated (shape, size, ids), and an insert is refused unless its id starts with the sender's own user id. Roles are checked on every edit: viewers cannot edit, and a role change or removal takes effect on open connections.
- **WebSocket hardening:** the `Origin` must be this site, messages are limited to 1 KB, documents to 200,000 letters, users to 20 open sockets, and a client that keeps sending invalid messages is disconnected.
- **Rate limiting** uses token buckets per IP, per user or per email: logins, registrations, document creation, sharing, WebSocket connections, edits and cursor updates.
- **Sign in with Google** uses the OpenID Connect authorization-code flow with `state`, `nonce` and PKCE. The code is exchanged on the server with the client secret, and the ID token is checked for issuer, audience, expiry, nonce and `email_verified`. Linking a Google login to an existing email deletes the old password and ends old sessions, because email ownership was never proven at sign-up.
- **Secrets** (database URL, Google client secret, metrics token) are environment variables, never in the repository.

## Performance

A load test (`loadtest/run.js`) starts real WebSocket clients using the real CRDT code, types into shared documents, and checks three things: latency until other users receive a letter, whether every op arrived everywhere, and whether all users end with identical text. It also waits until PostgreSQL has every op.

One run, **5 documents with 5 users each** (125 ops/s in total, 4,375 ops), with the server and the test on one laptop and the database on Neon:

| Result | Value |
|---|---|
| Delivery latency p50 / p95 / p99 | 0.8 ms / 1.5 ms / 2.0 ms |
| Ops lost | 0 |
| Documents where all users ended identical | 5 of 5 |
| Ops still unsaved at the end | 0 |

These latencies are measured on one machine, so they show the server's own cost, not what a user far away would experience over the internet. `node loadtest/crdt-bench.js` measures the CRDT alone (applying an op, diffing a keystroke, opening a large document) without a server or database.

## Operations

- **Logs:** one line per event; JSON in production, readable in development. Emails, tokens and passwords are never logged.
- **`/healthz`** says the process is alive. **`/readyz`** says it can reach the database, and reports not ready while shutting down.
- **`/metrics`** exposes counters and latency histograms (ops, sockets, unsaved ops, rate-limit refusals, database pool). It only exists when `METRICS_TOKEN` is set and needs `Authorization: Bearer <token>`.
- **Graceful shutdown:** on a stop signal the server stops accepting connections, flushes unsaved ops to the database, then exits.
- **Heartbeat:** the server pings every WebSocket every 30 seconds and drops dead connections.

## Run it locally

You need Node.js 20.6 or newer and a PostgreSQL database (a free [Neon](https://neon.tech) database works).

```bash
git clone https://github.com/mrinali123/crdt-collab-editor.git
cd crdt-collab-editor
npm install
cp .env.example .env        # then fill in DATABASE_URL
node --env-file=.env db/setup.js   # creates the tables
npm start                   # http://localhost:8080
npm test
```

On Windows PowerShell use `Copy-Item .env.example .env` instead of `cp`.

To see two people editing, open the site in a normal window and a private window, create two accounts, share a document from one to the other, and type in both.

### Environment variables

| Name | Needed | Meaning |
|---|---|---|
| `DATABASE_URL` | yes | PostgreSQL connection string |
| `PORT` | no | Port to listen on (default 8080; hosting platforms set it) |
| `NODE_ENV` | no | `production` switches to JSON logs and `Secure` cookies |
| `TRUST_PROXY` | no | Number of proxies in front of the server (`1` on Render), so the real client IP is used |
| `METRICS_TOKEN` | no | At least 16 characters; enables `/metrics` |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `PUBLIC_URL` | no | All three enable Sign in with Google; `PUBLIC_URL` is the site address without a trailing slash |
| `RATE_LIMITS` | no | `off` disables rate limits. For load tests on your own machine only |

### Load test

```bash
# start the server with rate limits off (PowerShell: $env:RATE_LIMITS="off"; npm start)
node --env-file=.env loadtest/run.js --docs 5 --users 5
node --env-file=.env loadtest/cleanup.js          # dry run: lists the test data it would delete
node --env-file=.env loadtest/cleanup.js --yes    # deletes it
```

## Deployment

The app runs as one Node.js process on Render's free plan, with PostgreSQL on Neon. Render provides HTTPS, so the browser uses `wss://`. The start command is `npm run start:prod` and the health check path is `/healthz`.

## Known limitations

These are choices and trade-offs I know about, not surprises:

- **One server instance.** Open documents live in the server's memory, so two instances would not see each other's edits. Scaling out would need a message bus such as Redis pub/sub, or sticky routing of each document to one instance.
- **Tombstones are never removed**, so a document that has seen a lot of deleting keeps growing. A safe cleanup needs a coordination step between the server and clients (a "generation" number), which I designed but have not built.
- **Some operations are O(n)** in the length of the document: inserting into the middle of the array, and diffing the text box on every keystroke. Fine for documents of tens of thousands of letters, but this is not how a production editor for huge documents would work.
- **A server crash can lose ops that were received but not yet written.** Clients that are still open re-send what the server is missing when they reconnect, but a tab that was closed cannot.
- **Plain text only.** No rich text, no undo history shared between users.
- **No password reset and no email verification** at sign-up. (That is why linking a Google login to an existing email removes the old password.)
- **Free hosting:** the server sleeps when idle, and the Google sign-in screen may show a warning while the app is in testing mode.

## Project layout

```
core/       CRDT (shared by browser and server), tests, simple reference version
server/     Express app, WebSocket rooms, auth, Google sign-in, rate limits, logs, metrics
db/         schema and query functions
client/     pages, editor, offline storage, styles (no build step, no framework)
loadtest/   load tester, CRDT benchmark, test-data cleanup
```

The only runtime dependencies are `express`, `pg` and `ws`.