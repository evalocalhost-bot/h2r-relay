// H2R multiplayer relay — room-based WebSocket server.
//
// Plain Node.js + `ws`. No framework, no database, no accounts.
// The game itself is a static page (Netlify / GitHub Pages) and cannot run
// server code, so this tiny relay is the server that passes player positions
// between browsers. One process, in-memory rooms only: a room is created by
// the first player who joins its code, and deleted when its last player
// leaves. There is NO public room list — a room exists only by its code, so
// only people with the room link can enter.
//
// Protocol (the game client implements the same):
//   Client -> server:
//     {"type":"join","room":"CODE","name":"...","vehicle":"h2r"}
//     {"type":"state","room":"CODE","name":"...","vehicle":"...",
//      "x":0,"y":0,"z":0,"heading":0,"speed":0}   (~15-20x per second)
//     {"type":"start","room":"CODE","id":1}  (room creator starts the race)
//     {"type":"leave"}
//   Server -> client:
//     {"type":"joined","room":"CODE","players":[...]}            (on join)
//     {"type":"players","players":[{name,vehicle,x,y,z,heading,speed}]}
//                                                            (~20x per second)
//     {"type":"start","by":"...","id":1}  (broadcast to the whole room,
//                                          sender included, when any
//                                          joined player sends "start")
//     {"type":"left","name":"..."}      (when a player leaves / disconnects)
//     {"type":"error","message":"..."}  (e.g. room full)
//
// The game points at this server with one constant:
//   const RELAY_URL = "wss://h2r-relay.onrender.com";
// For local testing use "ws://localhost:8080".
'use strict';

const http = require('http');
const { WebSocketServer } = require('ws');

const PORT = Number(process.env.PORT) || 8080;
const BROADCAST_MS = 50;            // ~20 broadcasts per second
const STALE_MS = 5000;              // drop a player silent for ~5 s
const MAX_NAME = 24;
const MAX_ROOM = 32;
const MAX_VEHICLE = 32;
const MAX_PLAYERS_PER_ROOM = 24;

// rooms: Map<roomCode, Map<playerId, player>>
// player: { ws, name, vehicle, x, y, z, heading, speed, lastSeen }
const rooms = new Map();
let nextPlayerId = 1;

function cleanStr(value, max, fallback) {
  if (typeof value !== 'string') return fallback;
  const s = value.trim().slice(0, max);
  return s.length ? s : fallback;
}

function cleanNum(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

function snapshot(room) {
  const players = [];
  for (const p of room.values()) {
    players.push({
      name: p.name,
      vehicle: p.vehicle,
      x: p.x,
      y: p.y,
      z: p.z,
      heading: p.heading,
      speed: p.speed,
    });
  }
  return players;
}

function send(ws, obj) {
  if (ws.readyState === ws.OPEN) {
    try {
      ws.send(JSON.stringify(obj));
    } catch (err) {
      // The close handler cleans the player up; never crash on a send.
    }
  }
}

function broadcastToRoom(room, obj) {
  for (const p of room.values()) send(p.ws, obj);
}

// Remove a socket from whatever room it is in. Broadcasts a "left" to the
// players who remain, and deletes the room when it becomes empty.
function removePlayer(ws) {
  const roomCode = ws._roomCode;
  const playerId = ws._playerId;
  if (!roomCode || !playerId) return;
  const room = rooms.get(roomCode);
  if (!room) return;
  const player = room.get(playerId);
  room.delete(playerId);
  ws._roomCode = null;
  ws._playerId = null;
  if (player) {
    console.log(`[leave] ${player.name} left room ${roomCode} (${room.size} left)`);
    if (room.size > 0) {
      broadcastToRoom(room, { type: 'left', name: player.name });
    }
  }
  if (room.size === 0) rooms.delete(roomCode);
}

function handleJoin(ws, msg) {
  const roomCode = cleanStr(msg.room, MAX_ROOM, '').toUpperCase();
  if (!roomCode) {
    send(ws, { type: 'error', message: 'join needs a room code' });
    return;
  }
  // Re-joining (new room, new name) leaves the old room first.
  if (ws._roomCode) removePlayer(ws);

  let room = rooms.get(roomCode);
  if (!room) {
    room = new Map();
    rooms.set(roomCode, room);
    console.log(`[room] created ${roomCode}`);
  }
  if (room.size >= MAX_PLAYERS_PER_ROOM) {
    send(ws, { type: 'error', message: 'Room is full' });
    return;
  }

  const player = {
    ws,
    name: cleanStr(msg.name, MAX_NAME, 'Player'),
    vehicle: cleanStr(msg.vehicle, MAX_VEHICLE, 'h2r'),
    x: 0,
    y: 0,
    z: 0,
    heading: 0,
    speed: 0,
    lastSeen: Date.now(),
  };
  const playerId = nextPlayerId++;
  room.set(playerId, player);
  ws._roomCode = roomCode;
  ws._playerId = playerId;

  console.log(`[join] ${player.name} (${player.vehicle}) joined room ${roomCode} (${room.size} in room)`);
  send(ws, { type: 'joined', room: roomCode, players: snapshot(room) });
}

// v30: forward a race-start signal to the whole room. The game client
// sends {"type":"start","id":N} when the room creator presses START
// RACE; every player in the room (sender included) receives
// {"type":"start","by":<name>,"id":N} and runs the same 5-4-3-2-1
// countdown locally. Only a socket that has joined a room can start one.
function handleStart(ws, msg) {
  const roomCode = ws._roomCode;
  const playerId = ws._playerId;
  if (!roomCode || !playerId) return; // must join before starting a race
  const room = rooms.get(roomCode);
  if (!room) return;
  const player = room.get(playerId);
  if (!player) return;
  console.log(`[start] ${player.name} started the race in room ${roomCode}`);
  broadcastToRoom(room, { type: 'start', by: player.name, id: cleanNum(msg.id) });
}

function handleState(ws, msg) {
  const roomCode = ws._roomCode;
  const playerId = ws._playerId;
  if (!roomCode || !playerId) return; // must join before sending state
  const room = rooms.get(roomCode);
  if (!room) return;
  const player = room.get(playerId);
  if (!player) return;

  // Keep only the latest state per player. Name/vehicle may be re-sent with
  // every state message; accept them (sanitized) so a client can change
  // vehicle without re-joining.
  if (typeof msg.name === 'string') player.name = cleanStr(msg.name, MAX_NAME, player.name);
  if (typeof msg.vehicle === 'string') player.vehicle = cleanStr(msg.vehicle, MAX_VEHICLE, player.vehicle);
  player.x = cleanNum(msg.x);
  player.y = cleanNum(msg.y);
  player.z = cleanNum(msg.z);
  player.heading = cleanNum(msg.heading);
  player.speed = cleanNum(msg.speed);
  player.lastSeen = Date.now();
}

// --- HTTP server: only a tiny status page (handy for Render health checks
// and for a human to see the relay is up). All game traffic is WebSocket.
const server = http.createServer((req, res) => {
  if (req.url === '/' || req.url === '/health') {
    let players = 0;
    for (const room of rooms.values()) players += room.size;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, service: 'h2r-relay', rooms: rooms.size, players }));
  } else {
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('not found\n');
  }
});

const wss = new WebSocketServer({ server });

wss.on('connection', (ws) => {
  ws._roomCode = null;
  ws._playerId = null;

  ws.on('message', (data) => {
    let msg;
    try {
      msg = JSON.parse(data.toString());
    } catch (err) {
      return; // malformed message: ignore, never crash
    }
    if (!msg || typeof msg.type !== 'string') return;
    if (msg.type === 'join') handleJoin(ws, msg);
    else if (msg.type === 'state') handleState(ws, msg);
    else if (msg.type === 'start') handleStart(ws, msg);
    else if (msg.type === 'leave') removePlayer(ws);
    // Unknown message types are ignored.
  });

  ws.on('close', () => removePlayer(ws));
  ws.on('error', () => removePlayer(ws));
});

// Broadcast every room's player list ~20 times per second.
setInterval(() => {
  for (const room of rooms.values()) {
    if (room.size === 0) continue;
    broadcastToRoom(room, { type: 'players', players: snapshot(room) });
  }
}, BROADCAST_MS);

// Drop players that stopped sending state (~5 s of silence), once a second.
setInterval(() => {
  const now = Date.now();
  for (const [roomCode, room] of rooms) {
    const dropped = [];
    for (const [playerId, player] of room) {
      if (now - player.lastSeen > STALE_MS) {
        room.delete(playerId);
        dropped.push(player.name);
        console.log(`[timeout] ${player.name} dropped from room ${roomCode} (silent >5s)`);
      }
    }
    for (const name of dropped) {
      if (room.size > 0) broadcastToRoom(room, { type: 'left', name });
    }
    if (room.size === 0) rooms.delete(roomCode);
  }
}, 1000);

server.listen(PORT, () => {
  console.log(`h2r-relay listening on port ${PORT}`);
});

function shutdown(signal) {
  console.log(`received ${signal}, shutting down`);
  clearInterval();
  wss.close(() => server.close(() => process.exit(0)));
  // Force exit if connections linger.
  setTimeout(() => process.exit(0), 3000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
