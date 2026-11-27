(function () {
  'use strict';

  const $ = (s) => document.querySelector(s);
  const $$ = (s) => Array.prototype.slice.call(document.querySelectorAll(s));
  const esc = (s) =>
    String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  const AVATARS = ['🐱', '🐶', '🐼', '🦊', '🐵', '🐸', '🐧', '🐰', '🐯', '🦄', '🐙', '🐝'];
  const DIFFS = [
    { k: 'easy', n: '简单' },
    { k: 'mid', n: '进阶' },
    { k: 'funny', n: '搞怪' },
    { k: 'custom', n: '自定义' },
  ];
  const TIME_OPTS = [30, 45, 60, 90];

  /* ---------------- 本地存储 ---------------- */
  const store = {
    get(k, d) {
      try {
        const v = localStorage.getItem('dg_' + k);
        return v === null ? d : JSON.parse(v);
      } catch (e) {
        return d;
      }
    },
    set(k, v) {
      try {
        localStorage.setItem('dg_' + k, JSON.stringify(v));
      } catch (e) {}
    },
  };

  let deviceId = store.get('device', null);
  if (!deviceId) {
    deviceId = 'd' + Math.random().toString(36).slice(2, 10);
    store.set('device', deviceId);
  }

  const profile = {
    nick: store.get('nick', ''),
    avatar: store.get('avatar', 3),
  };

  let stats = store.get('stats', { games: 0, wins: 0, bestScore: 0, bestCombo: 0 });
  let lastRoomRanking = store.get('roomRanking', []);

  /* ---------------- 状态 ---------------- */
  const st = {
    screen: 'home',
    room: null,
    phase: 'lobby',
    isArtist: false,
    artistId: null,
    word: '',
    wordLen: 0,
    roundNo: 1,
    endsAt: 0,
    resultDeadline: 0,
    clockOffset: 0,
    maxCombo: 0,
  };

  let ws = null;
  let wantRoom = null;
  let retry = 0;
  let retryTimer = null;
  let pingTimer = null;
  let queue = [];

  /* ---------------- 画板 ---------------- */
  const board = new BoardEngine.Board($('#board'));
  board.onOps = (ops) => send({ t: 'draw', ops });
  board.onEmpty = (empty) => $('#boardEmpty').classList.toggle('hide', !empty || st.phase !== 'drawing');

  /* ---------------- 网络 ---------------- */
  function defaultServer() {
    const cfg = (window.DG_CONFIG || {}).server;
    if (cfg) return cfg;
    if (location.protocol === 'http:' || location.protocol === 'https:') {
      return (location.protocol === 'https:' ? 'wss:' : 'ws:') + '//' + location.host + '/ws';
    }
    return 'ws://localhost:3000/ws';
  }
  function serverUrl() {
    return store.get('server', '') || defaultServer();
  }

  function send(obj) {
    if (ws && ws.readyState === 1) {
      ws.send(JSON.stringify(obj));
    } else {
      queue.push(obj);
    }
  }

  function connect(roomCode) {
    if (roomCode) wantRoom = roomCode;
    clearTimeout(window.__connWarn);
    window.__connWarn = setTimeout(() => {
      if (!ws || ws.readyState !== 1) {
        toast('连不上服务器，点首页「服务器」换个地址');
        setReconnect(false);
      }
    }, 6000);
    if (ws && ws.readyState === 1) {
      handshake();
      flush();
      return;
    }
    if (ws) {
      try {
        ws.onclose = null;
        ws.close();
      } catch (e) {}
    }
    const url = serverUrl();
    ws = new WebSocket(url);
    ws.onopen = () => {
      retry = 0;
      clearTimeout(window.__connWarn);
      setReconnect(false);
      handshake();
      flush();
      clearInterval(pingTimer);
      pingTimer = setInterval(() => send({ t: 'ping' }), 20000);
    };
    ws.onmessage = (ev) => {
      let m;
      try {
        m = JSON.parse(ev.data);
      } catch (e) {
        return;
      }
      handle(m);
    };
    ws.onclose = () => {
      clearInterval(pingTimer);
      if (st.screen === 'home' && !wantRoom) return;
      setReconnect(true);
      retry += 1;
      const delay = Math.min(8000, Math.pow(2, retry - 1) * 1000);
      clearTimeout(retryTimer);
      retryTimer = setTimeout(() => connect(), delay);
    };
    ws.onerror = () => {};
  }

  function handshake() {
    send({
      t: 'hello',
      deviceId: deviceId,
      nick: profile.nick || '玩家',
      avatar: profile.avatar,
      roomCode: wantRoom || undefined,
    });
  }

  function flush() {
    const q = queue;
    queue = [];
    q.forEach((obj) => {
      if (ws && ws.readyState === 1) ws.send(JSON.stringify(obj));
    });
  }

  function setReconnect(on) {
    $('#reconnectBar').classList.toggle('show', !!on);
  }

  /* ---------------- 消息分发 ---------------- */
  function handle(m) {
    switch (m.t) {
      case 'welcome':
        break;
      case 'room_state':
        onRoomState(m);
        break;
      case 'round_start':
        onRoundStart(m);
        break;
      case 'word':
        st.word = m.word || '';
        if (m.endsAt) st.endsAt = m.endsAt - st.clockOffset;
        renderWord();
        break;
      case 'snapshot':
        board.loadSnapshot(m.strokes);
        break;
      case 'draw':
        board.applyOps(m.ops);
        break;
      case 'tick':
        st.endsAt = Date.now() + m.left * 1000;
        break;
      case 'chat':
        addChat(m);
        break;
      case 'guess_bingo':
        onBingo(m);
        break;
      case 'hint':
        toast(m.text);
        break;
      case 'round_end':
        onRoundEnd(m);
        break;
      case 'game_end':
        onGameEnd(m);
        break;
      case 'error':
        onError(m);
        break;
      default:
        break;
    }
  }

  function onError(m) {
    toast(m.msg || '出错了');
    if (m.code === 'ROOM_NOT_FOUND' || m.code === 'ROOM_FULL') {
      wantRoom = null;
      if (st.screen !== 'home') {
        st.room = null;
        show('home');
      }
    }
  }

  /* ---------------- 房间状态 ---------------- */
  function onRoomState(m) {
    const before = st.room;
    st.room = m;
    st.phase = m.phase;
    st.clockOffset = m.now - Date.now();
    st.artistId = m.artistId;
    st.isArtist = m.artistId === deviceId;
    st.wordLen = m.wordLen || st.wordLen;
    if (m.endsAt) st.endsAt = m.endsAt - st.clockOffset;

    if (!before) {
      // 初次进房
      addChat({ kind: 'system', text: `已进入房间 ${m.code}` });
    }

    if (m.phase === 'lobby') {
      hideOverlays();
      if (st.screen !== 'lobby') {
        show('lobby');
        board.loadSnapshot([]);
      }
      renderLobby();
    } else if (m.phase === 'drawing' || m.phase === 'result') {
      if (st.screen !== 'game') {
        show('game');
        setTimeout(() => board.resize(), 30);
      }
      renderGameChrome();
    } else if (m.phase === 'over') {
      renderGameChrome();
    }
  }

  function onRoundStart(m) {
    st.phase = 'drawing';
    st.artistId = m.artistId;
    st.isArtist = m.artistId === deviceId;
    st.word = m.word || '';
    st.wordLen = m.wordLen;
    st.roundNo = m.roundNo;
    st.endsAt = m.endsAt - st.clockOffset;
    hideOverlays();
    if (st.screen !== 'game') {
      show('game');
      setTimeout(() => board.resize(), 30);
    }
    board.loadSnapshot([]);
    board.setCanDraw(st.isArtist);
    renderGameChrome();
    $('#timerFill').style.width = '100%';
  }

  function onBingo(m) {
    if (m.playerId === deviceId) {
      st.maxCombo = Math.max(st.maxCombo, m.combo || 0);
      const fly = $('#bingoFly');
      fly.textContent = `+${m.gain}`;
      fly.classList.remove('play');
      void fly.offsetWidth;
      fly.classList.add('play');
    }
  }

  function onRoundEnd(m) {
    st.phase = 'result';
    board.setCanDraw(false);
    st.resultDeadline = Date.now() + 8000;
    $('#resultOverlay').classList.add('show');
    $('#overOverlay').classList.remove('show');
    $('#resRound').textContent = `第 ${st.roundNo} 回合结束`;
    $('#resWord').textContent = m.word || '';

    const rows = [];
    (m.events || []).forEach((e) => {
      rows.push(
        `<div class="ev"><span class="av2">✅</span><span class="nm">${esc(e.nick)}</span><span class="gd">+${e.gain}</span></div>`
      );
    });
    if (m.artistGain) {
      rows.push(
        `<div class="ev"><span class="av2">✏️</span><span class="nm">${esc(m.artistNick)}（画手）</span><span class="gd">+${m.artistGain}</span></div>`
      );
    }
    if (!rows.length) {
      rows.push('<div class="ev none">这轮没人猜中，画手辛苦啦</div>');
    }
    $('#resEvents').innerHTML = rows.join('');

    const isHost = st.room && st.room.hostId === deviceId;
    $('#btnNextRound').style.display = isHost ? 'flex' : 'none';
    $('#resAuto').textContent = isHost ? '8 秒后自动开始' : '等待房主开始下一回合';
  }

  function onGameEnd(m) {
    st.phase = 'over';
    board.setCanDraw(false);
    $('#resultOverlay').classList.remove('show');
    $('#overOverlay').classList.add('show');

    const rank = m.ranking || [];
    $('#finalRanking').innerHTML = rank
      .map((p, i) => {
        const medal = ['🥇', '🥈', '🥉'][i] || `${i + 1}.`;
        return `<div class="rk ${i === 0 ? 'first' : ''}"><span class="medal">${medal}</span><span class="nm">${esc(p.nick)}${
          p.id === deviceId ? '（我）' : ''
        }</span><span class="sc">${p.score}</span></div>`;
      })
      .join('');

    const my = rank.find((p) => p.id === deviceId);
    stats.games += 1;
    if (my) {
      stats.bestScore = Math.max(stats.bestScore, my.score);
      if (rank[0] && rank[0].id === deviceId) stats.wins += 1;
    }
    stats.bestCombo = Math.max(stats.bestCombo, st.maxCombo);
    store.set('stats', stats);
    lastRoomRanking = rank;
    store.set('roomRanking', rank);

    const isHost = st.room && st.room.hostId === deviceId;
    $('#btnRematch').style.display = isHost ? 'flex' : 'none';
    $('#btnBackLobby').textContent = isHost ? '返回大厅' : '退出房间';
  }

  /* ---------------- 界面：切换 ---------------- */
  function show(name) {
    st.screen = name;
    $$('.screen').forEach((el) => el.classList.toggle('active', el.id === 's-' + name));
    if (name === 'game') setTimeout(() => board.resize(), 20);
  }

    function hideOverlays() {
    $('#resultOverlay').classList.remove('show');
    $('#overOverlay').classList.remove('show');
  }

  /* ---------------- 界面：大厅 ---------------- */
  function renderLobby() {
    const room = st.room;
    if (!room) return;
    $('#roomCodeText').textContent = room.code.slice(0, 3) + ' ' + room.code.slice(3);

    const isHost = room.hostId === deviceId;
    const online = room.players.filter((p) => p.online).length;
    $('#playerCount').textContent = `${room.players.length}/${room.settings.maxPlayers}`;

    const slots = [];
    room.players.forEach((p) => {
      const me = p.id === deviceId;
      const host = p.id === room.hostId;
      slots.push(`<div class="pl ${me ? 'me' : ''}">
        ${host ? '<span class="pbadge">房主</span>' : ''}
        <div class="pav">${AVATARS[p.avatar % 12]}</div>
        <div class="pname">${esc(p.nick)}${me ? '(我)' : ''}</div>
        ${p.ready && room.phase === 'lobby' ? '<div class="pbadge" style="left:auto;right:4px;background:#e9f9ef;color:#12a05c">✓</div>' : ''}
      </div>`);
    });
    for (let i = room.players.length; i < room.settings.maxPlayers; i++) {
      slots.push('<div class="pl empty">等待加入</div>');
    }
    $('#playersGrid').innerHTML = slots.join('');

    const s = room.settings;
    $('#setMaxPlayers').textContent = `${s.maxPlayers} 人`;
    $('#setRounds').textContent = `${s.rounds} 轮`;
    $('#setDrawSec').textContent = `${s.drawSec} 秒`;
    $('#setDifficulty').textContent = (DIFFS.find((d) => d.k === s.difficulty) || DIFFS[1]).n;

    $$('.stepper').forEach((el) => {
      const key = el.dataset.key;
      el.classList.toggle('locked', !isHost);
      el.querySelectorAll('.step-btn').forEach((b) => {
        b.disabled = !isHost || room.phase !== 'lobby';
        b.style.opacity = isHost ? '' : '.35';
      });
    });

    $('#btnStartGame').style.display = isHost ? 'flex' : 'none';
    $('#btnReady').style.display = isHost ? 'none' : 'flex';
    const me = room.players.find((p) => p.id === deviceId);
    $('#btnReady').textContent = me && me.ready ? '取消准备' : '准备';
    $('#btnReady').classList.toggle('primary', !(me && me.ready));
    $('#btnReady').classList.toggle('ghost', !!(me && me.ready));
    $('#btnStartGame').disabled = online < 2;
    $('#lobbyTip').textContent = isHost
      ? online < 2
        ? '再来一个人就能开局啦'
        : '人齐了就点开始'
      : '等待房主开始游戏';
  }

  /* ---------------- 界面：对局 ---------------- */
  function renderGameChrome() {
    const room = st.room;
    if (!room) return;
    renderWord();
    renderScores();
    renderRoleUi();
  }

  function renderWord() {
    if (st.isArtist) {
      $('#wordLabel').textContent = '只有你能看到';
      $('#wordText').textContent = st.word || '—';
    } else {
      $('#wordLabel').textContent = `${st.wordLen || 0} 个字`;
      $('#wordText').textContent = st.wordLen ? '＿ '.repeat(st.wordLen).trim() : '—';
    }
  }

  function renderScores() {
    const room = st.room;
    if (!room) return;
    $('#scoreStrip').innerHTML = room.players
      .map((p) => {
        let cls = 'chip';
        if (p.id === st.artistId) cls += ' artist';
        else if (p.correct) cls += ' correct';
        return `<div class="${cls}"><span class="cav">${AVATARS[p.avatar % 12]}</span>${esc(p.nick)}<b>${p.score}</b></div>`;
      })
      .join('');
  }

  function renderRoleUi() {
    const isArtist = st.isArtist;
    $('#toolbar').classList.toggle('hidden', !isArtist);
    $('#inputRow').style.display = isArtist ? 'none' : 'flex';
    $('#artistHint').style.display = isArtist ? 'flex' : 'none';
    board.setCanDraw(isArtist && st.phase === 'drawing');
    const artist = st.room && st.room.players.find((p) => p.id === st.artistId);
    $('#artistTag').textContent = isArtist ? '✏️ 你在画' : artist ? `${artist.nick} 正在画` : '';
    $('#boardEmpty').classList.toggle('hide', board.strokes.length > 0 || st.phase !== 'drawing');
  }

  function addChat(m) {
    const list = $('#chatList');
    const div = document.createElement('div');
    if (m.kind === 'system') {
      div.className = 'msg system';
      div.textContent = m.text;
    } else if (m.kind === 'correct') {
      div.className = 'msg correct';
      div.textContent = m.text;
    } else {
      div.className = 'msg ' + (m.fromId === deviceId ? 'mine' : '');
      div.innerHTML = `<span class="from">${esc(m.from)}</span>${esc(m.text)}`;
    }
    list.appendChild(div);
    while (list.children.length > 90) list.removeChild(list.firstChild);
    list.scrollTop = list.scrollHeight;
  }

  /* ---------------- 交互绑定 ---------------- */
  function ensureNick() {
    const el = $('#nick');
    const v = (el.value || '').trim();
    if (!v) {
      toast('先起个昵称吧');
      el.focus();
      return false;
    }
    profile.nick = v;
    store.set('nick', v);
    return true;
  }

  function buildAvatars() {
    const row = $('#avatarRow');
    row.innerHTML = '';
    AVATARS.forEach((a, i) => {
      const b = document.createElement('button');
      b.className = 'av' + (i === profile.avatar ? ' on' : '');
      b.textContent = a;
      b.onclick = () => {
        profile.avatar = i;
        store.set('avatar', i);
        $$('#avatarRow .av').forEach((x, j) => x.classList.toggle('on', j === i));
      };
      row.appendChild(b);
    });
  }

  function buildTools() {
    const cr = $('#colorRow');
    cr.innerHTML = '';
    BoardEngine.COLORS.forEach((c, i) => {
      const b = document.createElement('button');
      b.className = 'dot' + (i === board.color ? ' on' : '');
      b.style.background = c;
      b.style.color = c;
      b.onclick = () => {
        board.setTool(i, undefined);
        $$('#colorRow .dot').forEach((x, j) => x.classList.toggle('on', j === i));
      };
      cr.appendChild(b);
    });

    const wr = $('#widthRow');
    wr.innerHTML = '';
    BoardEngine.WIDTHS.forEach((w, i) => {
      const b = document.createElement('button');
      b.className = 'wbtn' + (i === board.width ? ' on' : '');
      b.innerHTML = `<i style="width:${6 + i * 6}px;height:${6 + i * 6}px"></i>`;
      b.onclick = () => {
        board.setTool(undefined, i);
        $$('#widthRow .wbtn').forEach((x, j) => x.classList.toggle('on', j === i));
      };
      wr.appendChild(b);
    });

    $('#btnUndo').onclick = () => board.undo();
    $('#btnClear').onclick = () => {
      if (!board.strokes.length) return;
      if (confirm('确定清空整块画板？')) board.clear();
    };
  }

  function bindHome() {
    $('#nick').value = profile.nick || '';

    $('#btnCreate').onclick = () => {
      if (!ensureNick()) return;
      wantRoom = null;
      queue = [];
      connect();
      send({ t: 'create', settings: {} });
    };

    $('#btnJoinOpen').onclick = () => {
      const row = $('#codeRow');
      row.classList.toggle('open');
      if (row.classList.contains('open')) {
        const cells = $$('.code-cell');
        cells.forEach((c) => (c.value = ''));
        setTimeout(() => cells[0].focus(), 60);
      }
    };

    const cells = $$('.code-cell');
    const collect = () => cells.map((c) => c.value.replace(/\D/g, '')).join('');
    cells.forEach((cell, idx) => {
      cell.addEventListener('input', () => {
        cell.value = cell.value.replace(/\D/g, '').slice(0, 1);
        if (cell.value && idx < cells.length - 1) cells[idx + 1].focus();
        if (collect().length === 6) submitJoin();
      });
      cell.addEventListener('keydown', (e) => {
        if (e.key === 'Backspace' && !cell.value && idx > 0) cells[idx - 1].focus();
      });
      cell.addEventListener('paste', (e) => {
        const txt = (e.clipboardData.getData('text') || '').replace(/\D/g, '').slice(0, 6);
        if (!txt) return;
        e.preventDefault();
        txt.split('').forEach((ch, i) => {
          if (cells[i]) cells[i].value = ch;
        });
        if (txt.length === 6) submitJoin();
      });
    });

    function submitJoin() {
      const code = collect();
      if (code.length !== 6) return;
      if (!ensureNick()) return;
      toast('正在进入房间…');
      wantRoom = code;
      queue = [];
      connect(code);
    }

    $('#btnRank').onclick = () => {
      renderRank('local');
      show('rank');
    };

    $('#btnServer').onclick = () => {
      $('#serverInput').value = store.get('server', '') || '';
      $('#serverOverlay').classList.add('show');
      $('#serverInput').placeholder = defaultServer();
    };

    $('#btnServerDefault').onclick = () => {
      store.set('server', '');
      $('#serverInput').value = '';
      toast('已恢复默认服务器');
    };
    $('#btnServerSave').onclick = () => {
      const v = ($('#serverInput').value || '').trim();
      if (v && !/^wss?:\/\//.test(v)) {
        toast('地址要以 ws:// 或 wss:// 开头');
        return;
      }
      store.set('server', v);
      $('#serverOverlay').classList.remove('show');
      toast('已保存，下次连接生效');
      wantRoom = null;
      queue = [];
      connect();
    };
    $('#serverOverlay').addEventListener('click', (e) => {
      if (e.target.id === 'serverOverlay') $('#serverOverlay').classList.remove('show');
    });
  }

  function bindLobby() {
    $('#btnCopyCode').onclick = async () => {
      const code = st.room ? st.room.code : '';
      if (!code) return;
      try {
        await navigator.clipboard.writeText(code);
        toast('房间号已复制：' + code);
      } catch (e) {
        toast('房间号：' + code);
      }
    };
    $('#btnShareLobby').onclick = async () => {
      const code = st.room ? st.room.code : '';
      const text = `来玩你画我猜，房间号 ${code}`;
      if (navigator.share) {
        try {
          await navigator.share({ text });
          return;
        } catch (e) {}
      }
      try {
        await navigator.clipboard.writeText(text);
        toast('已复制邀请：' + text);
      } catch (e) {
        toast(text);
      }
    };
    $('#btnLeaveLobby').onclick = () => {
      if (!confirm('确定离开房间？')) return;
      send({ t: 'bye' });
      wantRoom = null;
      st.room = null;
      hideOverlays();
      show('home');
    };
    $('#btnStartGame').onclick = () => send({ t: 'start' });
    $('#btnReady').onclick = () => {
      const me = st.room && st.room.players.find((p) => p.id === deviceId);
      send({ t: 'ready', ready: !(me && me.ready) });
    };

    $$('.stepper').forEach((el) => {
      const key = el.dataset.key;
      el.querySelector('.plus').onclick = () => stepSetting(key, 1);
      el.querySelector('.minus').onclick = () => stepSetting(key, -1);
    });
  }

  function stepSetting(key, dir) {
    const room = st.room;
    if (!room || room.hostId !== deviceId) return;
    const s = room.settings;
    const next = {};
    if (key === 'maxPlayers') next.maxPlayers = s.maxPlayers + dir;
    if (key === 'rounds') next.rounds = s.rounds + dir;
    if (key === 'drawSec') {
      const idx = TIME_OPTS.indexOf(s.drawSec);
      const ni = Math.min(TIME_OPTS.length - 1, Math.max(0, (idx < 0 ? 2 : idx) + dir));
      next.drawSec = TIME_OPTS[ni];
    }
    if (key === 'difficulty') {
      const idx = DIFFS.findIndex((d) => d.k === s.difficulty);
      const ni = Math.min(DIFFS.length - 1, Math.max(0, (idx < 0 ? 1 : idx) + dir));
      next.difficulty = DIFFS[ni].k;
    }
    send({ t: 'settings', settings: next });
  }

  function bindGame() {
    $('#btnSend').onclick = submitGuess;
    $('#guessInput').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') submitGuess();
    });

    function submitGuess() {
      const el = $('#guessInput');
      const v = (el.value || '').trim();
      if (!v) return;
      send({ t: 'guess', text: v });
      el.value = '';
    }

    $('#btnNextRound').onclick = () => send({ t: 'next' });
    $('#btnRematch').onclick = () => {
      hideOverlays();
      send({ t: 'start' });
    };
    $('#btnBackLobby').onclick = () => {
      const isHost = st.room && st.room.hostId === deviceId;
      if (isHost) {
        hideOverlays();
        send({ t: 'lobby' });
      } else {
        send({ t: 'bye' });
        wantRoom = null;
        st.room = null;
        hideOverlays();
        show('home');
      }
    };
  }

  function bindRank() {
    $('#btnRankBack').onclick = () => show('home');
    $$('.rank-tab').forEach((t) => {
      t.onclick = () => renderRank(t.dataset.tab);
    });
  }

  function renderRank(tab) {
    $$('.rank-tab').forEach((t) => t.classList.toggle('active', t.dataset.tab === tab));
    const body = $('#rankBody');
    if (tab === 'local') {
      const rate = stats.games ? Math.round((stats.wins / stats.games) * 100) : 0;
      body.innerHTML = `
        <div class="stat-card">
          <div class="stat"><b>${stats.games}</b><span>总场次</span></div>
          <div class="stat"><b>${stats.bestScore}</b><span>最高单局</span></div>
          <div class="stat"><b>${stats.bestCombo}</b><span>最高连对</span></div>
          <div class="stat"><b>${rate}%</b><span>胜率</span></div>
        </div>
        ${
          lastRoomRanking.length
            ? `<div class="card"><div class="settings-title">上一局房间战绩</div>
               ${lastRoomRanking
                 .map(
                   (p, i) =>
                     `<div class="rk ${i === 0 ? 'first' : ''}"><span class="medal">${['🥇', '🥈', '🥉'][i] || i + 1 + '.'}</span><span class="nm">${esc(
                       p.nick
                     )}</span><span class="sc">${p.score}</span></div>`
                 )
                 .join('')}</div>`
            : '<div class="empty-tip">还没有战绩<br>回首页开一局，数据就来了</div>'
        }`;
    } else {
      body.innerHTML = lastRoomRanking.length
        ? `<div class="card">${lastRoomRanking
            .map(
              (p, i) =>
                `<div class="rk ${i === 0 ? 'first' : ''}"><span class="medal">${['🥇', '🥈', '🥉'][i] || i + 1 + '.'}</span><span class="nm">${esc(
                  p.nick
                )}</span><span class="sc">${p.score}</span></div>`
            )
            .join('')}</div>`
        : '<div class="empty-tip">还没有房间战绩<br>玩完一局再来看</div>';
    }
  }

  /* ---------------- toast ---------------- */
  let toastTimer = null;
  function toast(text) {
    const el = $('#toast');
    el.textContent = text;
    el.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove('show'), 2200);
  }

  /* ---------------- 计时循环 ---------------- */
  setInterval(() => {
    if (st.screen !== 'game') return;
    if (st.phase === 'drawing') {
      const total = (st.room && st.room.settings.drawSec) || 60;
      const left = Math.max(0, (st.endsAt - Date.now()) / 1000);
      $('#timerFill').style.width = Math.min(100, (left / total) * 100) + '%';
      $('#timerText').textContent = Math.ceil(left) + '″';
    }
    if ($('#resultOverlay').classList.contains('show')) {
      const left = Math.max(0, Math.ceil((st.resultDeadline - Date.now()) / 1000));
      const isHost = st.room && st.room.hostId === deviceId;
      $('#resAuto').textContent = isHost ? `${left} 秒后自动开始` : '等待房主开始下一回合';
    }
  }, 100);

  /* ---------------- 启动 ---------------- */
  buildAvatars();
  buildTools();
  bindHome();
  bindLobby();
  bindGame();
  bindRank();
  show('home');

  window.addEventListener('beforeunload', () => {
    if (ws && ws.readyState === 1) {
      try {
        ws.send(JSON.stringify({ t: 'bye' }));
      } catch (e) {}
    }
  });
})();
