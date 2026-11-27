'use strict';

/**
 * 判词引擎：归一化 + 完全匹配 + 近似提示
 * 只依赖规则，不依赖分词，方便后续补词表而非改代码。
 */

const PUNCT = /[\s\u3000、。，,．.!！?？:：;；'"“”‘’（）()\[\]【】\-—_~～…·]/g;
const TAIL = /[的了啊呀哦嘛吧呢哈]/g;

function normalize(input) {
  if (typeof input !== 'string') return '';
  let s = input.trim().toLowerCase();
  // 全角转半角
  s = s.replace(/[\uFF01-\uFF5E]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0));
  s = s.replace(PUNCT, '');
  s = s.replace(TAIL, '');
  return s;
}

/** Levenshtein 距离，长度差超过 2 直接返回 99 */
function distance(a, b) {
  if (Math.abs(a.length - b.length) > 2) return 99;
  const m = a.length;
  const n = b.length;
  if (!m) return n;
  if (!n) return m;
  let prev = new Array(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;
  for (let i = 1; i <= m; i++) {
    const cur = [i];
    for (let j = 1; j <= n; j++) {
      cur[j] = Math.min(
        prev[j] + 1,
        cur[j - 1] + 1,
        prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)
      );
    }
    prev = cur;
  }
  return prev[n];
}

/**
 * @returns {{ok:boolean, near:boolean, reason:string}}
 */
function check(guess, word, aliases) {
  const g = normalize(guess);
  const w = normalize(word);
  if (!g) return { ok: false, near: false, reason: 'empty' };
  if (g === w) return { ok: true, near: false, reason: 'exact' };

  for (const a of aliases || []) {
    if (normalize(a) === g) return { ok: true, near: false, reason: 'alias' };
  }
  // 长度相同且只差一个字：给出「很接近」的私人提示
  if (g.length === w.length && g.length <= 6 && distance(g, w) === 1) {
    return { ok: false, near: true, reason: 'close' };
  }
  if (w.length > g.length && g.length >= 2 && w.includes(g)) {
    return { ok: false, near: true, reason: 'partial' };
  }
  if (g.length > w.length && w.length >= 2 && g.includes(w)) {
    return { ok: false, near: true, reason: 'partial' };
  }
  return { ok: false, near: false, reason: 'wrong' };
}

module.exports = { normalize, distance, check };
