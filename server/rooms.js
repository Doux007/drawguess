'use strict';

const { check } = require('./judge');
const WORDS = require('./words.json');

const DEFAULT_SETTINGS = { maxPlayers: 8, rounds: 3, drawSec: 60, difficulty: 'mid', customSettings: [] };
const SCORE = { base: 100, speed: 60, perGuesser: 30, allBonus: 50, rankBonus: [20, 10, 5] };
const MAX_POINTS = 120000;

/** 房间表：code -> Room */
const rooms = new Map();

function genCode() {
  for (let i = 0; i < 80; i++) {
    const c = String(Math.floor(100000 + Math.random() * 900000));
    if (!/[0０]/.test(c) && !/^(.)\1{5}$/.test(c) && !rooms.has(c)) return c;
  }
  return null;
}

function clampInt(v, min, max, fallback) {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

function sanitizeSettings(input, prev) {
  const base = { ...DEFAULT_SETTINGS, ...(prev || {}) };
  const s = { ...base };
  if (input && typeof input === 'object') {
    if (input.maxPlayers !== undefined) s.maxPlayers = clampInt(input.maxPlayers, 2, 8, base.maxPlayers);
    if (input.rounds !== undefined) s.rounds = clampInt(input.rounds, 1, 5, base.rounds);
    if (input.drawSec !== undefined) {
      const v = clampInt(input.drawSec, 20, 120, base.drawSec);
      s.drawSec = [30, 45, 60, 90].includes(v) ? v : clampInt(v, 30, 90, 60);
    }
    if (input.difficulty !== undefined && ['easy', 'mid', 'funny', 'custom'].includes(input.difficulty)) {
      s.difficulty = input.difficulty;
    }
    if (Array.isArray(input.customWords)) {
      s.customWords = input.customWords
        .map((w) => String(w).trim())
        .filter((w) => w.length >= 1 && w.length <= 12)
        .slice(0, 200);
    }
  }
  return s;
}

function makePlayer(id, nick, avatar, socket) {
  return {
    id,
    nick: String(nick || '玩家').slice(0, 10),
    avatar: clampInt(avatar, 0, 11, 0),
    score: 0,
    combo: 0,
    ready: false,
    online: true,
    socket,
    joinedAt: Date.now(),
    correctThisTurn: false,
    wrongCount: 0,
    lastWrongAt: 0,
    lastGuessAt: 0,
    joinLate: false,
  };
}

class Room {
  constructor(code, settings) {
    this.code = code;
    this.settings = sanitizeSettings(settings, null);
    this.players = new Map();
    this.hostId = null;
    this.phase = 'lobby'; // lobby | drawing | result | over
    this.timers = [];
    this.turnIndex = 0;
    this.totalTurns = 0;
    this.turnOrder = [];
    this.artistId = null;
    this.word = '';
    this.wordAliases = [];
    this.strokes = [];
    this.strokeMap = new Map();
    this.guessed = new Set();
    this.guessOrder = [];
    this.usedWords = new Set();
    this.endsAt = 0;
    this.phaseEndsAt = 0;
    this.lastActive = Date.now();
    this.lastRanking = null;
    this.strokeSeq = 0;
  }

  /* ---------------- 基础工具 ---------------- */

  touch() {
    this.lastActive = Date.now();
  }

  playersArr() {
    return [...this.players.values()].sort((a, b) => a.joinedAt - b.joinedAt);
  }

  onlineArr() {
    return this.playersArr().filter((p) => p.online);
  }

  send(player, obj) {
    const sock = player && player.socket;
    if (sock && sock.readyState === 1) {
      try {
        sock.send(JSON.stringify(obj));
      } catch (_) {}
    }
  }

  broadcast(obj, exceptId) {
    const data = JSON.stringify(obj);
    for (const p of this.players.values()) {
      if (exceptId && p.id === exceptId) continue;
      if (p.socket && p.socket.readyState === 1) {
        try {
          p.socket.send(data);
        } catch (_) {}
      }
    }
  }

  clearTimers() {
    this.timers.forEach((t) => {
      clearTimeout(t);
      clearInterval(t);
    });
    this.timers = [];
  }

  after(ms, fn) {
    const t = setTimeout(() => {
      this.timers = this.timers.filter((x) => x !== t);
      try {
        fn();
      } catch (e) {
        console.error('[timer]', e);
      }
    }, ms);
    this.timers.push(t);
    return t;
  }

  every(ms, fn) {
    const t = setInterval(fn, ms);
    this.timers.push(t);
    return t;
  }

  /* ---------------- 成员管理 ---------------- */

  addOrReconnect({ deviceId, nick, avatar, socket }) {
    const existing = this.players.get(deviceId);
    if (existing) {
      // 重连：踢掉旧连接，恢复座位
      if (existing.socket && existing.socket !== socket && existing.socket.readyState === 1) {
        try {
          existing.socket.close(4001, 'replaced');
        } catch (_) {}
      }
      existing.socket = socket;
      existing.online = true;
      if (nick) existing.nick = String(nick).slice(0, 10);
      if (avatar !== undefined) existing.avatar = clampInt(avatar, 0, 11, existing.avatar);
      this.touch();
      return { player: existing, reconnected: true };
    }

    const onlineCount = this.onlineArr().length;
    if (this.players.size >= this.settings.maxPlayers || onlineCount >= this.settings.maxPlayers) {
      return { error: 'ROOM_FULL' };
    }

    const p = makePlayer(deviceId, nick, avatar, socket);
    p.joinLate = this.phase !== 'lobby' && this.phase !== 'over';
    this.players.set(deviceId, p);
    if (!this.hostId) this.hostId = deviceId;
    this.touch();
    return { player: p, reconnected: false };
  }

  markOffline(deviceId) {
    const p = this.players.get(deviceId);
    if (!p) return;
    p.online = false;
    p.socket = null;
    this.touch();
    // 60 秒内没回来就从房间移除
    this.after(60000, () => {
      const q = this.players.get(deviceId);
      if (q && !q.online) this.removePlayer(deviceId);
    });
  }

  removePlayer(deviceId) {
    const p = this.players.get(deviceId);
    if (!p) return;
    this.players.delete(deviceId);
    if (this.hostId === deviceId) {
      const next = this.onlineArr()[0] || this.playersArr()[0];
      this.hostId = next ? next.id : null;
    }
    if (this.phase === 'drawing' && this.artistId === deviceId) {
      this.endTurn('artist_left');
      return;
    }
    if (this.players.size === 0) {
      this.destroy();
      return;
    }
    this.broadcast({ t: 'chat', kind: 'system', text: `${p.nick} 离开了房间` });
    this.broadcastState();
  }

  destroy() {
    this.clearTimers();
    rooms.delete(this.code);
  }

  /* ---------------- 广播状态 ---------------- */

  state() {
    return {
      t: 'room_state',
      code: this.code,
      hostId: this.hostId,
      phase: this.phase,
      settings: this.settings,
      players: this.playersArr().map((p) => ({
        id: p.id,
        nick: p.nick,
        avatar: p.avatar,
        score: p.score,
        ready: p.ready,
        online: p.online,
        correct: p.correctThisTurn,
      })),
      turnIndex: this.turnIndex,
      totalTurns: this.totalTurns,
      artistId: this.artistId,
      wordLen: [...this.word].length,
      endsAt: this.endsAt,
      phaseEndsAt: this.phaseEndsAt,
      now: Date.now(),
    };
  }

  broadcastState() {
    this.broadcast(this.state());
  }

  /* ---------------- 大厅操作 ---------------- */

  setSettings(byId, patch) {
    if (byId !== this.hostId || this.phase !== 'lobby') return;
    if (patch && patch.customWords && !Array.isArray(patch.customWords)) patch.customWords = null;
    this.settings = sanitizeSettings(patch, this.settings);
    this.broadcastState();
  }

  setReady(byId, ready) {
    const p = this.players.get(byId);
    if (!p || this.phase !== 'lobby') return;
    p.ready = !!ready;
    this.broadcastState();
  }

  start(byId) {
    if (byId !== this.hostId) return { error: 'NOT_HOST' };
    if (this.phase !== 'lobby' && this.phase !== 'over') return;
    const list = this.onlineArr();
    if (list.length < 2) return { error: 'NEED_TWO' };

    this.clearTimers();
    this.strokes = [];
    this.strokeMap.clear();
    this.usedWords.clear();
    this.lastRanking = null;
    this.players.forEach((p) => {
      p.score = 0;
      p.combo = 0;
      p.ready = false;
      p.correctThisTurn = false;
      p.joinLate = false;
    });
    this.turnOrder = list.map((p) => p.id);
    this.totalTurns = this.settings.rounds * this.turnOrder.length;
    this.turnIndex = 0;
    this.turnNo = 0;
    this.broadcast({ t: 'chat', kind: 'system', text: '游戏开始，第 1 回合！' });
    this.beginTurn();
    return { ok: true };
  }

  /* ---------------- 回合流程 ---------------- */

  pickWord() {
    const s = this.settings;
    let pool;
    if (s.difficulty === 'custom' && Array.isArray(s.customWords) && s.customWords.length) {
      pool = s.customWords;
    } else {
      const key = s.difficulty === 'funny' ? 'funny' : s.difficulty === 'easy' ? 'easy' : 'mid';
      pool = WORDS[key] || WORDS.mid;
    }
    let candidates = pool.filter((w) => !this.usedWords.has(w));
    if (!candidates.length) {
      this.usedWords.clear();
      candidates = pool.slice();
    }
    const word = candidates[Math.floor(Math.random() * candidates.length)];
    this.usedWords.add(word);
    return { word, aliases: (WORDS.aliases && WORDS.aliases[word]) || [] };
  }

  beginTurn() {
    if (this.turnIndex >= this.totalTurns) return this.endGame();

    // 跳过离线的画者
    let guard = 0;
    let artistId = this.turnOrder[this.turnIndex % this.turnOrder.length];
    while (guard++ < this.turnOrder.length * 2) {
      const a = this.players.get(artistId);
      if (a && a.online) break;
      this.turnIndex++;
      if (this.turnIndex >= this.totalTurns) return this.endGame();
      artistId = this.turnOrder[this.turnIndex % this.turnOrder.length];
    }
    const artist = this.players.get(artistId);
    if (!artist) return this.endGame();

    this.clearTimers();
    this.artistId = artistId;
    this.turnNo = (this.turnNo || 0) + 1;
    this.strokes = [];
    this.strokeMap.clear();
    this.guessed = new Set();
    this.guessOrder = [];
    this.players.forEach((p) => {
      p.correctThisTurn = false;
      p.wrongCount = 0;
      p.lastWrongAt = 0;
      p.gainThisTurn = 0;
    });

    const picked = this.pickWord();
    this.word = picked.word;
    this.wordAliases = picked.aliases;
    this.phase = 'drawing';
    this.endsAt = Date.now() + this.settings.drawSec * 1000;
    this.phaseEndsAt = this.endsAt;

    const n = this.turnOrder.length;
    const base = {
      t: 'round_start',
      turnIndex: this.turnIndex,
      turnNo: this.turnNo,
      roundNo: Math.floor(this.turnIndex / n) + 1,
      totalRounds: this.settings.rounds,
      totalTurns: this.totalTurns,
      artistId,
      artistNick: artist.nick,
      wordLen: [...this.word].length,
      drawSec: this.settings.drawSec,
      endsAt: this.endsAt,
    };
    for (const p of this.players.values()) {
      this.send(p, p.id === artistId ? { ...base, word: this.word } : base);
    }
    this.broadcast({
      t: 'chat',
      kind: 'system',
      text: `轮到 ${artist.nick} 画啦，${[...this.word].length} 个字`,
    });

    this.timerTick = this.every(1000, () => {
      if (this.phase !== 'drawing') return;
      const left = Math.max(0, Math.ceil((this.endsAt - Date.now()) / 1000));
      this.broadcast({ t: 'tick', left });
      if (left <= 0) this.endTurn('timeout');
    });
    this.broadcastState();
  }

  endTurn(reason) {
    if (this.phase !== 'drawing') return;
    this.clearTimers();
    const artist = this.players.get(this.artistId);
    const guessers = this.onlineArr().filter((p) => p.id !== this.artistId);
    const correctCount = guessers.filter((p) => p.correctThisTurn).length;
    const allCorrect = guessers.length > 0 && correctCount === guessers.length;

    let artistGain = 0;
    if (artist) {
      artistGain = correctCount * SCORE.perGuesser + (allCorrect ? SCORE.allBonus : 0);
      artist.score += artistGain;
      artist.combo = 0;
    }

    this.phase = 'result';
    this.phaseEndsAt = Date.now() + 8000;
    this.broadcast({
      t: 'round_end',
      word: this.word,
      artistId: this.artistId,
      artistNick: artist ? artist.nick : '',
      artistGain,
      reason,
      events: this.guessOrder.map((g) => ({ ...g })),
      players: this.playersArr().map((p) => ({ id: p.id, nick: p.nick, score: p.score, gain: p.gainThisTurn || 0 })),
      nextAt: this.phaseEndsAt,
    });
    this.turnIndex++;
    this.broadcastState();
    this.after(8000, () => this.beginTurn());
  }

  next(byId) {
    if (byId !== this.hostId) return { error: 'NOT_HOST' };
    if (this.phase !== 'result' && this.phase !== 'over') return;
    this.clearTimers();
    if (this.phase === 'over') return this.toLobby();
    this.beginTurn();
    return { ok: true };
  }

  endGame() {
    this.clearTimers();
    this.phase = 'over';
    this.phaseEndsAt = Date.now() + 15000;
    const ranking = this.playersArr()
      .slice()
      .sort((a, b) => b.score - a.score)
      .map((p) => ({ id: p.id, nick: p.nick, avatar: p.avatar, score: p.score }));
    this.lastRanking = ranking;
    this.broadcast({ t: 'game_end', ranking, hostId: this.hostId });
    this.broadcastState();
  }

  toLobby() {
    this.clearTimers();
    this.phase = 'lobby';
    this.turnIndex = 0;
    this.totalTurns = 0;
    this.turnOrder = [];
    this.artistId = null;
    this.word = '';
    this.wordAliases = [];
    this.strokes = [];
    this.strokeMap.clear();
    this.guessed.clear();
    this.guessOrder = [];
    this.endsAt = 0;
    this.phaseEndsAt = 0;
    this.players.forEach((p) => {
      p.score = 0;
      p.combo = 0;
      p.ready = false;
      p.correctThisTurn = false;
      p.gainThisTurn = 0;
    });
    this.broadcastState();
  }

  /* ---------------- 画板 ---------------- */

  applyOps(ops) {
    if (!Array.isArray(ops)) return [];
    const out = [];
    for (const op of ops.slice(0, 40)) {
      if (!op || typeof op !== 'object') continue;
      const k = op.k;
      if (k === 's') {
        const id = String(op.id || '').slice(0, 24) || 's' + ++this.strokeSeq;
        if (this.strokeMap.has(id)) continue;
        const color = clampInt(op.c, 0, 5, 0);
        const width = clampInt(op.w, 0, 2, 1);
        const pts = [
          clampInt(op.x, 0, 1000, 0),
          clampInt(op.y, 0, 1250, 0),
        ];
        if (this.strokes.length > 6000) continue;
        const stroke = { id, c: color, w: width, pts };
        this.strokes.push(stroke);
        this.strokeMap.set(id, stroke);
        out.push({ k: 's', id, c: color, w: width, pts });
      } else if (k === 'p') {
        const st = this.strokeMap.get(op.id);
        if (!st || !Array.isArray(op.pts) || op.pts.length < 2) continue;
        const pts = [];
        for (let i = 0; i + 1 < op.pts.length && pts.length < 40; i += 2) {
          pts.push(clampInt(op.pts[i], 0, 1000, 0), clampInt(op.pts[i + 1], 0, 1250, 0));
        }
        if (!pts.length) continue;
        st.pts.push(...pts);
        out.push({ k: 'p', id: st.id, pts });
      } else if (k === 'u') {
        const last = this.strokes.pop();
        if (!last) continue;
        this.strokeMap.delete(last.id);
        out.push({ k: 'u' });
      } else if (k === 'c') {
        if (!this.strokes.length) continue;
        this.strokes = [];
        this.strokeMap.clear();
        out.push({ k: 'c' });
      }
    }
    return out;
  }

  snapshot() {
    return {
      t: 'snapshot',
      strokes: this.strokes.map((s) => ({ id: s.id, c: s.c, w: s.w, pts: s.pts })),
    };
  }

  handleDraw(byId, ops) {
    if (this.phase !== 'drawing' || byId !== this.artistId) return;
    const applied = this.applyOps(ops);
    if (applied.length) this.broadcast({ t: 'draw', ops: applied }, byId);
  }

  /* ---------------- 猜词与聊天 ---------------- */

  chat(byId, text, kind) {
    const p = this.players.get(byId);
    if (!p) return;
    const body = String(text || '').slice(0, 60).trim();
    if (!body) return;
    const now = Date.now();
    if (now - (p.lastChatAt || 0) < 500) return; // 防刷屏
    p.lastChatAt = now;
    this.broadcast({ t: 'chat', kind: kind || 'text', fromId: byId, from: p.nick, text: body });
  }

  handleGuess(byId, text) {
    const p = this.players.get(byId);
    if (!p) return;
    const body = String(text || '').slice(0, 20).trim();
    if (!body) return;

    if (this.phase !== 'drawing') return this.chat(byId, body);
    if (byId === this.artistId) return this.chat(byId, body);
    if (p.correctThisTurn) return this.chat(byId, body);

    const now = Date.now();
    if (now - p.lastWrongAt < 900) return;

    const res = check(body, this.word, this.wordAliases);
    if (res.ok) {
      const leftSec = Math.max(0, (this.endsAt - now) / 1000);
      const speedBonus = Math.round(SCORE.speed * (leftSec / this.settings.drawSec));
      p.combo = Math.min(p.combo + 1, 12);
      const comboFactor = Math.min(1.5, Math.pow(1.1, p.combo - 1));
      const rankBonus = SCORE.rankBonus[this.guessOrder.length] || 0;
      const gain = Math.round((SCORE.base + speedBonus) * comboFactor) + rankBonus;
      p.correctThisTurn = true;
      p.score += gain;
      p.gainThisTurn = gain;
      this.guessed.add(byId);
      const elapsed = Math.round(this.settings.drawSec - leftSec);
      this.guessOrder.push({ id: byId, nick: p.nick, gain, ms: elapsed, combo: p.combo });

      this.broadcast({
        t: 'chat',
        kind: 'correct',
        fromId: byId,
        from: p.nick,
        text: `${p.nick} 猜中了！ +${gain}`,
        score: gain,
      });
      this.broadcast({
        t: 'guess_bingo',
        playerId: byId,
        nick: p.nick,
        gain,
        rank: this.guessOrder.length,
      });
      this.broadcastState();

      const guessers = this.onlineArr().filter((q) => q.id !== this.artistId);
      if (guessers.length && guessers.every((q) => q.correctThisTurn)) {
        this.after(1500, () => this.endTurn('all_correct'));
      }
      return;
    }

    p.wrongCount++;
    p.lastWrongAt = now;
    // 连续猜错静默
    if (p.wrongCount >= 5) {
      this.send(p, { t: 'hint', text: '猜错太多次啦，休息 5 秒再试～', silent: true });
      this.after(5000, () => {
        p.wrongCount = 0;
      });
    }
    this.broadcast({ t: 'chat', kind: 'guess', fromId: byId, from: p.nick, text: body });
    if (res.near) {
      this.send(p, { t: 'hint', text: '很接近了，再想想！', near: true });
    }
  }

  /* ---------------- 统计 ---------------- */

  info() {
    return {
      code: this.code,
      players: this.players.size,
      online: this.onlineArr().length,
      phase: this.phase,
    };
  }
}

module.exports = { Room, rooms, genCode, sanitizeSettings, DEFAULT_SETTINGS, SCORE };
