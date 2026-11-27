'use strict';
/* 端到端联机自测：建房、进房、作画同步、判词计分、轮换、断线重连、结算 */
const WebSocket = require('ws');
const URL = process.env.DG_URL || 'ws://127.0.0.1:3000/ws';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log(...a);

function client(name) {
  const ws = new WebSocket(URL);
  const inbox = [];
  const waiters = [];
  ws.on('message', (raw) => {
    const m = JSON.parse(raw.toString());
    inbox.push(m);
    log(`  [${name}] ←`, m.t, m.kind || '', m.msg || m.word || m.code || m.text || '');
    const idx = waiters.findIndex((w) => w.pred(m));
    if (idx >= 0) {
      const w = waiters[idx];
      waiters.splice(idx, 1);
      clearTimeout(w.timer);
      w.resolve(m);
    }
  });
  const api = {
    name,
    send: (o) => ws.send(JSON.stringify(o)),
    opened: new Promise((res) => ws.on('open', res)),
    wait(pred, ms = 6000) {
      const hit = inbox.find(pred);
      if (hit) return Promise.resolve(hit);
      return api.next(pred, ms);
    },
    next(pred, ms = 6000) {
      return new Promise((resolve, reject) => {
        const w = { pred, resolve };
        w.timer = setTimeout(() => {
          const i = waiters.indexOf(w);
          if (i >= 0) waiters.splice(i, 1);
          reject(new Error(`${name} 等待超时: ${pred.toString()}`));
        }, ms);
        waiters.push(w);
      });
    },
    close: () => ws.close(),
  };
  return api;
}

(async () => {
  const results = [];
  const check = (name, cond) => {
    results.push({ name, ok: !!cond });
    log(`${cond ? 'PASS' : 'FAIL'} ${name}`);
  };

  const A = client('A');
  await A.opened;
  A.send({ t: 'hello', deviceId: 'dev-a', nick: '小满', avatar: 0 });
  await A.wait((m) => m.t === 'welcome');
  A.send({ t: 'create', settings: {} });
  const state1 = await A.wait((m) => m.t === 'room_state');
  const code = state1.code;
  check('建房成功并拿到 6 位房号', /^\d{6}$/.test(code));
  check('创建者是房主', state1.hostId === 'dev-a');

  const B = client('B');
  await B.opened;
  B.send({ t: 'hello', deviceId: 'dev-b', nick: '阿树', avatar: 1, roomCode: code });
  const bState = await B.wait((m) => m.t === 'room_state');
  check('B 用房间号进入同一房间', bState.code === code);
  check('B 看到 2 名玩家', bState.players.length === 2);
  await A.wait((m) => m.t === 'room_state' && m.players.length === 2);

  A.send({ t: 'settings', settings: { rounds: 1, maxPlayers: 2, drawSec: 30 } });
  const s2 = await A.wait((m) => m.t === 'room_state' && m.settings.rounds === 1 && m.settings.drawSec === 30);
  check('房主改设置生效（1 轮 / 2 人 / 30 秒）', s2.settings.rounds === 1);

  B.send({ t: 'start' });
  const notHost = await B.wait((m) => m.t === 'error', 3000).catch(() => null);
  check('非房主开局被拒绝', notHost && notHost.code === 'NOT_HOST');

  A.send({ t: 'start' });
  const rsA = await A.wait((m) => m.t === 'round_start');
  const rsB = await B.wait((m) => m.t === 'round_start');
  check('画手 A 收到谜底', !!rsA.word);
  check('猜者 B 拿不到谜底', rsB.word === undefined);
  check('谜底字数对 B 可见', rsB.wordLen === [...rsA.word].length);

  A.send({ t: 'draw', ops: [{ k: 's', id: 't1', c: 1, w: 1, x: 100, y: 100 }, { k: 'p', id: 't1', pts: [200, 200, 300, 300] }] });
  const drawAtB = await B.wait((m) => m.t === 'draw');
  check('笔迹实时同步到猜者', drawAtB.ops.length >= 1);
  A.send({ t: 'draw', ops: [{ k: 'u' }] });
  await B.wait((m) => m.t === 'draw' && m.ops[0].k === 'u');
  check('撤销操作同步', true);

  B.send({ t: 'guess', text: '小猫' });
  const wrongChat = await A.wait((m) => m.t === 'chat' && m.kind === 'guess');
  check('猜错内容广播给房间', wrongChat.from === '阿树');
  await sleep(1100);
  B.send({ t: 'guess', text: rsA.word });
  const bingo = await B.wait((m) => m.t === 'guess_bingo');
  check('猜中得分（含速度奖励）> 100', bingo.gain > 100);
  const correctChat = await A.wait((m) => m.t === 'chat' && m.kind === 'correct');
  check('猜中提示全员可见', /猜中/.test(correctChat.text));

  const re = await A.wait((m) => m.t === 'round_end', 6000);
  check('回合结算给出答案', re.word === rsA.word);
  check('画手拿到被猜中的分', re.artistGain >= 30);

  const rs2 = await A.next((m) => m.t === 'round_start', 15000);
  const rs2B = await B.next((m) => m.t === 'round_start' && m.artistId === 'dev-b', 15000);
  check('轮换到 B 当画手', rs2.artistId === 'dev-b');
  check('A 这一轮拿不到谜底', rs2.word === undefined);
  check('画手 B 收到自己的谜底', !!rs2B.word);

  A.close();
  await sleep(400);
  const A2 = client('A2');
  await A2.opened;
  A2.send({ t: 'hello', deviceId: 'dev-a', nick: '小满', avatar: 0, roomCode: code });
  const reState = await A2.wait((m) => m.t === 'room_state');
  const meBack = reState.players.find((p) => p.id === 'dev-a');
  check('断线重连回到原座位', !!meBack);
  check('重连后分数未丢', meBack && meBack.score > 0);

  A2.send({ t: 'guess', text: rs2B.word });
  const re2 = await A2.wait((m) => m.t === 'round_end', 6000);
  check('第二回合同样能判中', re2.word === rs2B.word);

  const ge = await A2.wait((m) => m.t === 'game_end', 15000);
  check('一局结束并给出排名', ge.ranking.length === 2 && ge.ranking[0].score >= ge.ranking[1].score);

  const passed = results.filter((r) => r.ok).length;
  log(`\n结果：${passed}/${results.length} 通过`);
  results.filter((r) => !r.ok).forEach((r) => log('  失败项：' + r.name));
  process.exit(passed === results.length ? 0 : 1);
})().catch((e) => {
  console.error('测试异常:', e.message);
  process.exit(1);
});
