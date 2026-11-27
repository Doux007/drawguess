/* 画板引擎：逻辑坐标固定 1000 x 1250，与设备分辨率解耦 */
(function (global) {
  const LW = 1000;
  const LH = 1250;
  const COLORS = ['#2B2118', '#F04438', '#2F80ED', '#12A05C', '#F5B301', '#8B5CF6'];
  const WIDTHS = [4, 8, 16];

  function clamp(v, a, b) {
    return Math.min(b, Math.max(a, Math.round(v)));
  }

  class Board {
    constructor(canvas) {
      this.canvas = canvas;
      this.ctx = canvas.getContext('2d');
      this.strokes = [];
      this.canDraw = false;
      this.onOps = null;
      this.color = 0;
      this.width = 1;
      this.pending = [];
      this.seq = 0;
      this.dragging = null;
      this.dpr = 1;

      this._bind();
      this.resize();
      this._flushTimer = setInterval(() => this.flush(), 50);
      window.addEventListener('resize', () => this.resize());
    }

    /* ---------- 尺寸 ---------- */
    resize() {
      const rect = this.canvas.getBoundingClientRect();
      if (!rect.width) return;
      this.dpr = Math.min(window.devicePixelRatio || 1, 2);
      this.canvas.width = Math.round(rect.width * this.dpr);
      this.canvas.height = Math.round(rect.height * this.dpr);
      this.ctx.setTransform(this.canvas.width / LW, 0, 0, this.canvas.height / LH, 0, 0);
      this.drawAll();
    }

    setCanDraw(v) {
      this.canDraw = !!v;
      this.canvas.style.touchAction = 'none';
      this.canvas.classList.toggle('writable', !!v);
    }

    setTool(colorIdx, widthIdx) {
      if (colorIdx !== undefined) this.color = clamp(colorIdx, 0, COLORS.length - 1);
      if (widthIdx !== undefined) this.width = clamp(widthIdx, 0, WIDTHS.length - 1);
    }

    /* ---------- 事件 ---------- */
    _bind() {
      const toLocal = (e) => {
        const r = this.canvas.getBoundingClientRect();
        const x = ((e.clientX - r.left) / r.width) * LW;
        const y = ((e.clientY - r.top) / r.height) * LH;
        return [clamp(x, 0, LW), clamp(y, 0, LH)];
      };

      this.canvas.addEventListener('pointerdown', (e) => {
        if (!this.canDraw) return;
        e.preventDefault();
        this.canvas.setPointerCapture(e.pointerId);
        const [x, y] = toLocal(e);
        const id = 'k' + ++this.seq + Math.random().toString(36).slice(2, 6);
        const s = { id, c: this.color, w: this.width, pts: [x, y], _n: 2 };
        this.strokes.push(s);
        this.dragging = s;
        this._dot(x, y, this.color, this.width);
        this.emit([{ k: 's', id, c: s.c, w: s.w, x, y }]);
        if (this.onEmpty) this.onEmpty(false);
      });

      this.canvas.addEventListener('pointermove', (e) => {
        if (!this.dragging) return;
        e.preventDefault();
        let evs = e.getCoalescedEvents ? e.getCoalescedEvents() : null;
        if (!evs || !evs.length) evs = [e];
        const pts = [];
        for (const ev of evs) {
          const [x, y] = toLocal(ev);
          const s = this.dragging;
          const lastX = s.pts[s.pts.length - 2];
          const lastY = s.pts[s.pts.length - 1];
          if (Math.abs(x - lastX) + Math.abs(y - lastY) < 3) continue;
          s.pts.push(x, y);
          pts.push(x, y);
        }
        if (!pts.length) return;
        this._segment(this.dragging);
        this.emit([{ k: 'p', id: this.dragging.id, pts }]);
      });

      const up = () => {
        if (this.dragging) {
          this.flush();
          this.dragging = null;
        }
      };
      this.canvas.addEventListener('pointerup', up);
      this.canvas.addEventListener('pointercancel', up);
      this.canvas.addEventListener('pointerleave', up);
    }

    emit(ops) {
      this.pending.push(...ops);
      if (this.pending.length > 30) this.flush();
    }

    flush() {
      if (!this.pending.length) return;
      const ops = this.pending;
      this.pending = [];
      if (this.onOps) this.onOps(ops);
    }

    /* ---------- 绘制 ---------- */
    _style(c, w) {
      const ctx = this.ctx;
      ctx.lineWidth = WIDTHS[clamp(w, 0, 2)];
      ctx.strokeStyle = COLORS[clamp(c, 0, 5)];
      ctx.fillStyle = COLORS[clamp(c, 0, 5)];
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
    }

    _dot(x, y, c, w) {
      this._style(c, w);
      const ctx = this.ctx;
      const r = WIDTHS[clamp(w, 0, 2)] / 2;
      ctx.beginPath();
      ctx.arc(x, y, r, 0, Math.PI * 2);
      ctx.fill();
    }

    _segment(s) {
      if (!s || s.pts.length < 4) return;
      this._style(s.c, s.w);
      const ctx = this.ctx;
      const from = Math.max(2, s._n || 2);
      ctx.beginPath();
      ctx.moveTo(s.pts[from - 2], s.pts[from - 1]);
      for (let i = from; i < s.pts.length; i += 2) {
        ctx.lineTo(s.pts[i], s.pts[i + 1]);
      }
      ctx.stroke();
      s._n = s.pts.length;
    }

    drawAll() {
      const ctx = this.ctx;
      ctx.save();
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, LW, LH);
      ctx.restore();
      for (const s of this.strokes) {
        s._n = 2;
        if (s.pts.length === 2) this._dot(s.pts[0], s.pts[1], s.c, s.w);
        else this._segment(s);
      }
      this.onEmpty && this.onEmpty(this.strokes.length === 0);
    }

    /* ---------- 远端同步 ---------- */
    applyOps(ops) {
      if (!Array.isArray(ops)) return;
      for (const op of ops) {
        if (!op) continue;
        if (op.k === 's') {
          const s = { id: op.id, c: op.c, w: op.w, pts: [op.pts[0], op.pts[1]], _n: 2 };
          this.strokes.push(s);
          this._dot(op.pts[0], op.pts[1], op.c, op.w);
        } else if (op.k === 'p') {
          const s = this.strokes.find((x) => x.id === op.id);
          if (!s) continue;
          s.pts.push(...op.pts);
          this._segment(s);
        } else if (op.k === 'u') {
          this.strokes.pop();
          this.drawAll();
        } else if (op.k === 'c') {
          this.strokes = [];
          this.drawAll();
        }
      }
      if (this.onEmpty) this.onEmpty(this.strokes.length === 0);
    }

    loadSnapshot(strokes) {
      this.strokes = (strokes || []).map((s) => ({
        id: s.id,
        c: s.c,
        w: s.w,
        pts: s.pts.slice(),
        _n: 2,
      }));
      this.drawAll();
      if (this.onEmpty) this.onEmpty(this.strokes.length === 0);
    }

    /* ---------- 工具操作 ---------- */
    undo() {
      if (!this.canDraw || !this.strokes.length) return;
      this.strokes.pop();
      this.drawAll();
      this.emit([{ k: 'u' }]);
    }

    clear() {
      if (!this.canDraw) return;
      this.strokes = [];
      this.drawAll();
      this.emit([{ k: 'c' }]);
    }
  }

  global.BoardEngine = { Board, COLORS, WIDTHS, LW, LH };
})(window);
