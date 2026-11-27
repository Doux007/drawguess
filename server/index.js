'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');
const { Room, rooms, genCode } = require('./rooms');

const PORT = Number(process.env.PORT || 3000);
const CLIENT_DIR = path.join(__dirname, '..', 'client');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

const server = http.createServer((req, res) => {
  const url = decodeURIComponent((req.url || '/').split('?')[0]);

  if (url === '/health' || url === '/api/health') {
    const body = JSON.stringify({
      ok: true,
      uptime: Math.round(process.uptime()),
      rooms: rooms.size,
      ts: Date.now(),
    });
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    return res.end(body);
  }

  if (url === '/api/rooms') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ count: rooms.size }));
  }

  let filePath = path.join(CLIENT_DIR, url === '/' ? 'index.html' : url);
  if (!filePath.startsWith(CLIENT_DIR)) {
    res.writeHead(403);
    return res.end('forbidden');
  }
  fs.stat(filePath, (err, st) => {
    if (err || !st.isFile()) {
      filePath = path.join(CLIENT_DIR, 'index.html');
    }
    fs.readFile(filePath, (e, data) => {
      if (e) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        return res.end('not found');
      }
      res.writeHead(200, {
        'Content-Type': MIME[path.extname(filePath)] || 'application/octet-stream',
        'Cache-Control': 'no-cache',
      });
      res.end(data);
    });
  });
});

const wss = new WebSocketServer({ server, path: '/ws' });

function send(ws, obj) {
  if (ws.readyState === 1) {
    try {
      ws.send(JSON.stringify(obj));
    } catch (_) {}
  }
}

const ERROR_TEXT = {
  ROOM_NOT_FOUND: '房间不存在，检查一下房间号',
  ROOM_FULL: '房间人满啦',
  NOT_HOST: '只有房主能操作',
  NEED_TWO: '至少需要 2 个人才能开局',
  BAD_INPUT: '消息格式不对',
  TOO_MANY_ROOMS: '服务器有点忙，稍后再试',
};

function fail(ws, code) {
  send(ws, { t: 'error', code, msg: ERROR_TEXT[code] || '出错了' });
}

wss.on('connection', (ws, req) => {
  ws.meta = { roomCode: null, deviceId: null, nick: null, avatar: 0 };
  ws.msgCount = 0;
  ws.bucketStart = Date.now();
  ws.isAlive = true;
  ws.on('pong', () => {
    ws.isAlive = true;
  });

  ws.on('message', (raw) => {
    // 简易限流：每秒最多 100 条
    const now = Date.now();
    if (now - ws.bucketStart > 1000) {
      ws.bucketStart = now;
      ws.msgCount = 0;
    }
    if (++ws.msgCount > 100) return;

    let m;
    try {
      m = JSON.parse(raw.toString());
    } catch (_) {
      return fail(ws, 'BAD_INPUT');
    }
    if (!m || typeof m.t !== 'string') return;
    handle(ws, m);
  });

  ws.on('close', () => {
    const { roomCode, deviceId } = ws.meta;
    if (!roomCode || !deviceId) return;
    const room = rooms.get(roomCode);
    if (!room) return;
    const p = room.players.get(deviceId);
    if (p && p.socket === ws) room.markOffline(deviceId);
  });

  ws.on('error', () => {});
});

function attach(ws, room, player) {
  ws.meta.roomCode = room.code;
  ws.meta.deviceId = player.id;
  player.socket = ws;
  player.online = true;
  room.send(player, room.state());
  if (room.phase === 'drawing' && room.strokes.length) {
    room.send(player, room.snapshot());
  }
}

function handle(ws, m) {
  switch (m.t) {
    case 'ping':
      return send(ws, { t: 'pong', now: Date.now() });

    case 'hello': {
      ws.meta.deviceId = String(m.deviceId || '').slice(0, 40) || null;
      ws.meta.nick = String(m.nick || '玩家').slice(0, 10);
      ws.meta.avatar = Number(m.avatar) || 0;
      if (!ws.meta.deviceId) return fail(ws, 'BAD_INPUT');
      if (m.roomCode) return joinRoom(ws, String(m.roomCode).replace(/\D/g, '').slice(0, 6));
      return send(ws, { t: 'welcome', now: Date.now() });
    }

    case 'create': {
      if (!ws.meta.deviceId) return fail(ws, 'BAD_INPUT');
      if (rooms.size > 800) return fail(ws, 'TOO_MANY_ROOMS');
      const code = genCode();
      if (!code) return fail(ws, 'TOO_MANY_ROOMS');
      const room = new Room(code, m.settings);
      rooms.set(code, room);
      const r = room.addOrReconnect({
        deviceId: ws.meta.deviceId,
        nick: ws.meta.nick,
        avatar: ws.meta.avatar,
        socket: ws,
      });
      if (r.error) {
        rooms.delete(code);
        return fail(ws, r.error);
      }
      attach(ws, room, r.player);
      room.broadcastState();
      return;
    }

    case 'join': {
      if (!ws.meta.deviceId) return fail(ws, 'BAD_INPUT');
      return joinRoom(ws, String(m.roomCode || '').replace(/\D/g, '').slice(0, 6));
    }

    default:
      break;
  }

  // 以下都需要已在房间里
  const room = rooms.get(ws.meta.roomCode);
  const player = room && room.players.get(ws.meta.deviceId);
  if (!room || !player) return fail(ws, 'ROOM_NOT_FOUND');
  if (player.socket !== ws) return; // 已被新连接顶替
  room.touch();

  switch (m.t) {
    case 'ready':
      return room.setReady(player.id, m.ready);
    case 'settings':
      return room.setSettings(player.id, m.settings || {});
    case 'start': {
      const r = room.start(player.id);
      if (r && r.error) fail(ws, r.error);
      return;
    }
    case 'draw':
      return room.handleDraw(player.id, m.ops);
    case 'guess':
      return room.handleGuess(player.id, m.text);
    case 'chat':
      return room.chat(player.id, m.text);
    case 'next': {
      const r = room.next(player.id);
      if (r && r.error) fail(ws, r.error);
      return;
    }
    case 'lobby':
      if (player.id === room.hostId && room.phase === 'over') room.toLobby();
      return;
    case 'bye':
      room.removePlayer(player.id);
      ws.meta.roomCode = null;
      return;
    default:
      break;
  }
}

function joinRoom(ws, code) {
  if (!code || code.length !== 6) return fail(ws, 'ROOM_NOT_FOUND');
  const room = rooms.get(code);
  if (!room) return fail(ws, 'ROOM_NOT_FOUND');
  const r = room.addOrReconnect({
    deviceId: ws.meta.deviceId,
    nick: ws.meta.nick,
    avatar: ws.meta.avatar,
    socket: ws,
  });
  if (r.error) return fail(ws, r.error);
  attach(ws, room, r.player);
  room.broadcast({
    t: 'chat',
    kind: 'system',
    text: r.reconnected ? `${r.player.nick} 回来了` : `${r.player.nick} 加入了房间`,
  });
  room.broadcastState();
  if (room.phase === 'drawing' && room.artistId === r.player.id) {
    send(ws, { t: 'word', word: room.word, endsAt: room.endsAt });
  }
}

// 心跳：30 秒 ping 一次，回收无响应的连接
setInterval(() => {
  wss.clients.forEach((ws) => {
    if (!ws.isAlive) return ws.terminate();
    ws.isAlive = false;
    try {
      ws.ping();
    } catch (_) {}
  });
}, 30000);

// 房间回收：闲置 30 分钟且无人在线
setInterval(() => {
  const now = Date.now();
  for (const [code, room] of rooms) {
    const online = room.onlineArr().length;
    if (online === 0 && now - room.lastActive > 30 * 60 * 1000) {
      room.destroy();
      console.log('[cleanup] room', code);
    }
  }
}, 60000);

server.listen(PORT, () => {
  console.log(`你画我猜服务端已启动: http://0.0.0.0:${PORT}  ws://…/ws  房间数:${rooms.size}`);
});
