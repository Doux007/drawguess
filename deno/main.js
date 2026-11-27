// Deno Deploy 入口：复用 server/rooms.js 的房间/对局逻辑，WebSocket 与静态托管用 Deno 原生能力实现
import { createRequire } from "node:module";
import { ASSETS } from "./assets.js";

const require = createRequire(import.meta.url);
const { Room, rooms, genCode } = require("../server/rooms.js");

const PORT = Number(Deno.env.get("PORT") || 3000);
const decoder = new TextDecoder();

const ERROR_TEXT = {
  ROOM_NOT_FOUND: "房间不存在，检查一下房间号",
  ROOM_FULL: "房间人满啦",
  NOT_HOST: "只有房主能操作",
  NEED_TWO: "至少需要 2 个人才能开局",
  BAD_INPUT: "消息格式不对",
  TOO_MANY_ROOMS: "服务器有点忙，稍后再试",
};

function send(ws, obj) {
  if (ws.readyState === 1) {
    try {
      ws.send(JSON.stringify(obj));
    } catch (_) {}
  }
}

function fail(ws, code) {
  send(ws, { t: "error", code, msg: ERROR_TEXT[code] || "出错了" });
}

function attach(ws, room, player) {
  ws.meta.roomCode = room.code;
  ws.meta.deviceId = player.id;
  player.socket = ws;
  player.online = true;
  room.send(player, room.state());
  if (room.phase === "drawing" && room.strokes.length) {
    room.send(player, room.snapshot());
  }
}

function joinRoom(ws, code) {
  if (!code || code.length !== 6) return fail(ws, "ROOM_NOT_FOUND");
  const room = rooms.get(code);
  if (!room) return fail(ws, "ROOM_NOT_FOUND");
  const r = room.addOrReconnect({
    deviceId: ws.meta.deviceId,
    nick: ws.meta.nick,
    avatar: ws.meta.avatar,
    socket: ws,
  });
  if (r.error) return fail(ws, r.error);
  attach(ws, room, r.player);
  room.broadcast({
    t: "chat",
    kind: "system",
    text: r.reconnected ? `${r.player.nick} 回来了` : `${r.player.nick} 加入了房间`,
  });
  room.broadcastState();
  if (room.phase === "drawing" && room.artistId === r.player.id) {
    send(ws, { t: "word", word: room.word, endsAt: room.endsAt });
  }
}

function handle(ws, m) {
  switch (m.t) {
    case "ping":
      return send(ws, { t: "pong", now: Date.now() });

    case "hello": {
      ws.meta.deviceId = String(m.deviceId || "").slice(0, 40) || null;
      ws.meta.nick = String(m.nick || "玩家").slice(0, 10);
      ws.meta.avatar = Number(m.avatar) || 0;
      if (!ws.meta.deviceId) return fail(ws, "BAD_INPUT");
      if (m.roomCode) return joinRoom(ws, String(m.roomCode).replace(/\D/g, "").slice(0, 6));
      return send(ws, { t: "welcome", now: Date.now() });
    }

    case "create": {
      if (!ws.meta.deviceId) return fail(ws, "BAD_INPUT");
      if (rooms.size > 800) return fail(ws, "TOO_MANY_ROOMS");
      const code = genCode();
      if (!code) return fail(ws, "TOO_MANY_ROOMS");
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

    case "join": {
      if (!ws.meta.deviceId) return fail(ws, "BAD_INPUT");
      return joinRoom(ws, String(m.roomCode || "").replace(/\D/g, "").slice(0, 6));
    }

    default:
      break;
  }

  const room = rooms.get(ws.meta.roomCode);
  const player = room && room.players.get(ws.meta.deviceId);
  if (!room || !player) return fail(ws, "ROOM_NOT_FOUND");
  if (player.socket !== ws) return;
  room.touch();

  switch (m.t) {
    case "ready":
      return room.setReady(player.id, m.ready);
    case "settings":
      return room.setSettings(player.id, m.settings || {});
    case "start": {
      const r = room.start(player.id);
      if (r && r.error) fail(ws, r.error);
      return;
    }
    case "draw":
      return room.handleDraw(player.id, m.ops);
    case "guess":
      return room.handleGuess(player.id, m.text);
    case "chat":
      return room.chat(player.id, m.text);
    case "next": {
      const r = room.next(player.id);
      if (r && r.error) fail(ws, r.error);
      return;
    }
    case "lobby":
      if (player.id === room.hostId && room.phase === "over") room.toLobby();
      return;
    case "bye":
      room.removePlayer(player.id);
      ws.meta.roomCode = null;
      return;
    default:
      break;
  }
}

function setupSocket(ws) {
  ws.meta = { roomCode: null, deviceId: null, nick: null, avatar: 0 };
  ws.msgCount = 0;
  ws.bucketStart = Date.now();

  ws.addEventListener("message", (ev) => {
    const now = Date.now();
    if (now - ws.bucketStart > 1000) {
      ws.bucketStart = now;
      ws.msgCount = 0;
    }
    if (++ws.msgCount > 100) return;

    let raw;
    try {
      raw = typeof ev.data === "string" ? ev.data : decoder.decode(ev.data);
    } catch (_) {
      return;
    }
    let m;
    try {
      m = JSON.parse(raw);
    } catch (_) {
      return fail(ws, "BAD_INPUT");
    }
    if (!m || typeof m.t !== "string") return;
    handle(ws, m);
  });

  ws.addEventListener("close", () => {
    const { roomCode, deviceId } = ws.meta;
    if (!roomCode || !deviceId) return;
    const room = rooms.get(roomCode);
    if (!room) return;
    const p = room.players.get(deviceId);
    if (p && p.socket === ws) room.markOffline(deviceId);
  });

  ws.addEventListener("error", () => {});
}

// 房间回收：闲置 30 分钟且无人在线
setInterval(() => {
  const now = Date.now();
  for (const [code, room] of rooms) {
    const online = room.onlineArr().length;
    if (online === 0 && now - room.lastActive > 30 * 60 * 1000) {
      room.destroy();
      console.log("[cleanup] room", code);
    }
  }
}, 60000);

function jsonResponse(obj) {
  return new Response(JSON.stringify(obj), {
    status: 200,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
  });
}

Deno.serve({ port: PORT, hostname: "0.0.0.0" }, (req) => {
  const url = new URL(req.url);

  if (url.pathname === "/ws") {
    if (req.headers.get("upgrade") !== "websocket") {
      return new Response("expected websocket", { status: 400 });
    }
    const { socket, response } = Deno.upgradeWebSocket(req);
    setupSocket(socket);
    return response;
  }

  if (url.pathname === "/health" || url.pathname === "/api/health") {
    return jsonResponse({ ok: true, uptime: Math.round(performance.now() / 1000), rooms: rooms.size, ts: Date.now() });
  }

  if (url.pathname === "/api/rooms") {
    return jsonResponse({ count: rooms.size });
  }

  const key = url.pathname === "/" ? "/index.html" : url.pathname;
  const asset = ASSETS[key] || ASSETS["/index.html"];
  return new Response(asset.body, {
    status: 200,
    headers: { "Content-Type": asset.type, "Cache-Control": "no-cache" },
  });
});

console.log(`你画我猜（Deno 版）已启动: http://0.0.0.0:${PORT}  ws://…/ws  房间数:${rooms.size}`);
