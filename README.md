# H2R multiplayer relay

A tiny room-based WebSocket relay for the Kawasaki Ninja H2R game. It is the
server that passes player positions between browsers so friends can race
together.

## Why this exists

The game itself is a static page (hosted free on Netlify / GitHub Pages).
Netlify and GitHub Pages only serve files — they cannot run a live server, so
they cannot pass positions between players. This relay is that server. It runs
separately, on a free host that runs code (Render free tier first), and the
game talks to it over WebSocket.

## What it does

- **Rooms, private by link.** A room is created by the first player who joins
  its code, and deleted when its last player leaves. There is **no public
  room list** — a room exists only by its code, so only people with the room
  link can enter it.
- **Keeps only the latest state per player** (name, vehicle, x/y/z, heading,
  speed) and broadcasts each room's player list to everyone in that room
  about 20 times per second.
- **Drops silent players.** A player that stops sending state for ~5 seconds
  (or disconnects, or sends `leave`) is removed and the room is told with a
  `left` message.

## Protocol

The game client implements the same protocol.

Client → server:

```json
{"type": "join", "room": "CODE", "name": "Rahim", "vehicle": "h2r"}
{"type": "state", "room": "CODE", "name": "Rahim", "vehicle": "h2r",
 "x": 10.5, "y": 0, "z": 20.1, "heading": 1.5, "speed": 42}
{"type": "leave"}
```

`state` is sent about 15–20 times per second while racing. Room codes are
upper-cased by the server, so `ab12cd` and `AB12CD` are the same room.

Server → client:

```json
{"type": "joined", "room": "CODE", "players": [{"name": "...", "vehicle": "h2r",
  "x": 0, "y": 0, "z": 0, "heading": 0, "speed": 0}]}
{"type": "players", "players": [{"name": "...", "vehicle": "...",
  "x": 0, "y": 0, "z": 0, "heading": 0, "speed": 0}]}
{"type": "left", "name": "Rahim"}
{"type": "error", "message": "Room is full"}
```

`players` is broadcast to everyone in the room about 20 times per second and
includes every player currently in the room (the client ignores its own name).
A room holds at most 24 players.

## Run it locally

```bash
npm install
npm start          # listens on http://localhost:8080 (or $PORT)
```

`GET /` answers `{"ok":true,"service":"h2r-relay","rooms":0,"players":0}` — a
quick way to see it is up.

Test it (spawns the server itself, no cloud involved):

```bash
npm test
```

It connects two clients to the same room and checks they see each other, a
third client in a different room sees nobody from the first, and a disconnect
sends a `left` message.

## Deploy it free on Render (first choice)

Render's free tier runs this as a Web Service for $0. One service uses part
of the 750 free instance hours Render gives each workspace per month.

1. **Put this folder in a GitHub repo.** Create a repo (for example
   `h2r-relay`) and push this folder's contents into it. If the repo holds
   other things too, note the folder path — you will set it as the Root
   Directory in step 3.
2. **Render → New → Web Service.** Sign in at render.com, click **New +**,
   choose **Web Service**, and connect the GitHub repo.
3. **Settings:**
   - **Name:** `h2r-relay` (the URL is built from this name)
   - **Region:** pick the closest to you (Singapore is nearest to Bangladesh)
   - **Branch:** `main`
   - **Root Directory:** `relay-server` — only if the repo root is not this
     folder; leave blank if this folder *is* the repo root
   - **Runtime:** Node
   - **Build Command:** `npm install`
   - **Start Command:** `npm start`
   - **Instance Type:** **Free**
   - No environment variables are needed. Render sets `PORT` itself and the
     server reads it.
4. **Deploy.** Click **Create Web Service**. The first deploy takes a couple
   of minutes. When it is live, the dashboard shows a URL like:

   ```
   https://h2r-relay.onrender.com
   ```

   Open that URL in a browser — it should answer
   `{"ok":true,"service":"h2r-relay",...}`.
5. **The game uses the `wss://` version of that URL:**

   ```
   wss://h2r-relay.onrender.com
   ```

## How the game points at it

One constant in the game code:

```js
const RELAY_URL = "wss://h2r-relay.onrender.com";
```

For local testing, point it at the local server instead:

```js
const RELAY_URL = "ws://localhost:8080";
```

## The free-tier sleep caveat — read this

Render **spins a free web service down after 15 minutes without inbound
traffic** (HTTP requests and WebSocket messages both count). The next visit
**wakes it up, which takes about a minute**. So:

- The first player to open a room after a quiet spell waits ~a minute for the
  relay to wake. The game must handle a slow first connect gracefully: show
  "Connecting to race server…" (not an error), keep retrying, and only fall
  back to single-player if the relay still does not answer after ~60 seconds.
- While a race is running, the players' state messages keep the relay awake,
  so it does not fall asleep mid-race.
- If you want it always awake, Render's Starter instance is $7/month and
  never sleeps. That is optional — the free tier works, it just wakes slowly.

## Alternatives to Render

The same folder deploys unchanged anywhere that runs a Node server:

- **Railway** — connect the same GitHub repo, it detects Node and runs
  `npm start`. Its free trial is a small one-time credit, then it is
  usage-based, so it is not free forever like Render's tier.
- **Fly.io** — `fly launch` in this folder, then `fly deploy`. It has a free
  allowance for small machines, but setup is command-line only and a payment
  method may be required.

Render is the first choice because it is free every month, needs no command
line, and the game only needs the one `wss://` URL.

## Files

- `server.js` — the whole relay (HTTP status page + WebSocket server).
- `package.json` — `ws` is the only dependency; `npm start` runs the server.
- `test-local.mjs` — the local test (`npm test`).
- `.gitignore` — keeps `node_modules/` out of the repo.
