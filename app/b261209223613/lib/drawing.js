// Annotation data + rendering. Points are normalised to the picture (0..1) so a
// drawing lands in the same place at any player size.
// drawing = { v:1, s:[ { k:'pen'|'line'|'arrow'|'rect'|'ellipse', c:'#ff3b30', w:0.006, p:[x,y,x,y,...] } ] }

export const COLORS = ['#ff453a', '#ff9f0a', '#ffd60a', '#32d74b', '#0a84ff', '#ffffff'];
export const TOOLS = ['pen', 'arrow', 'line', 'rect', 'ellipse'];

const q = (n) => Math.round(n * 1000) / 1000;

// Ramer-Douglas-Peucker on a flat [x,y,...] list
export function simplify(p, eps = 0.0025) {
  const n = p.length / 2;
  if (n < 3) return p.slice();
  const keep = new Uint8Array(n);
  keep[0] = keep[n - 1] = 1;
  const stack = [[0, n - 1]];
  while (stack.length) {
    const [a, b] = stack.pop();
    const ax = p[a * 2], ay = p[a * 2 + 1], bx = p[b * 2], by = p[b * 2 + 1];
    const dx = bx - ax, dy = by - ay;
    const len = Math.hypot(dx, dy) || 1e-9;
    let maxD = 0, idx = -1;
    for (let i = a + 1; i < b; i++) {
      const d = Math.abs(dy * p[i * 2] - dx * p[i * 2 + 1] + bx * ay - by * ax) / len;
      if (d > maxD) {
        maxD = d;
        idx = i;
      }
    }
    if (maxD > eps && idx > 0) {
      keep[idx] = 1;
      stack.push([a, idx], [idx, b]);
    }
  }
  const out = [];
  for (let i = 0; i < n; i++) if (keep[i]) out.push(q(p[i * 2]), q(p[i * 2 + 1]));
  return out;
}

export function finishStroke(s) {
  const p = s.k === 'pen' ? simplify(s.p) : s.p.map(q);
  return { k: s.k, c: s.c, w: s.w, p };
}

export function isEmpty(d) {
  return !d || !d.s || !d.s.length;
}

// box = where the picture sits on the canvas, in canvas pixels
export function renderDrawing(ctx, drawing, box, { scale = 1 } = {}) {
  if (isEmpty(drawing)) return;
  for (const s of drawing.s) renderStroke(ctx, s, box, scale);
}

export function renderStroke(ctx, s, box, scale = 1) {
  const lw = Math.max(2 * scale, (s.w || 0.006) * box.h);
  const X = (i) => box.x + s.p[i] * box.w;
  const Y = (i) => box.y + s.p[i + 1] * box.h;
  ctx.save();
  ctx.strokeStyle = s.c;
  ctx.fillStyle = s.c;
  ctx.lineWidth = lw;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  // dark edge keeps light colours readable on bright frames
  ctx.shadowColor = 'rgba(0,0,0,0.55)';
  ctx.shadowBlur = 2 * scale;
  ctx.beginPath();
  const n = s.p.length;
  if (s.k === 'pen') {
    ctx.moveTo(X(0), Y(0));
    if (n === 2) ctx.lineTo(X(0) + 0.01, Y(0));
    for (let i = 2; i < n - 2; i += 2) {
      const mx = (X(i) + X(i + 2)) / 2;
      const my = (Y(i) + Y(i + 2)) / 2;
      ctx.quadraticCurveTo(X(i), Y(i), mx, my);
    }
    if (n >= 4) ctx.lineTo(X(n - 2), Y(n - 2));
    ctx.stroke();
  } else if (s.k === 'line' || s.k === 'arrow') {
    const x1 = X(0), y1 = Y(0), x2 = X(2), y2 = Y(2);
    ctx.moveTo(x1, y1);
    ctx.lineTo(x2, y2);
    ctx.stroke();
    if (s.k === 'arrow') {
      const ang = Math.atan2(y2 - y1, x2 - x1);
      const head = Math.max(10 * scale, lw * 3.2);
      ctx.beginPath();
      ctx.moveTo(x2, y2);
      ctx.lineTo(x2 - head * Math.cos(ang - 0.45), y2 - head * Math.sin(ang - 0.45));
      ctx.lineTo(x2 - head * Math.cos(ang + 0.45), y2 - head * Math.sin(ang + 0.45));
      ctx.closePath();
      ctx.fill();
    }
  } else if (s.k === 'rect') {
    const x = Math.min(X(0), X(2)), y = Math.min(Y(0), Y(2));
    ctx.strokeRect(x, y, Math.abs(X(2) - X(0)), Math.abs(Y(2) - Y(0)));
  } else if (s.k === 'ellipse') {
    const cx = (X(0) + X(2)) / 2, cy = (Y(0) + Y(2)) / 2;
    ctx.ellipse(cx, cy, Math.abs(X(2) - X(0)) / 2, Math.abs(Y(2) - Y(0)) / 2, 0, 0, Math.PI * 2);
    ctx.stroke();
  }
  ctx.restore();
}

// Where an object-fit:contain picture sits inside its container.
export function containBox(cw, ch, iw, ih) {
  if (!iw || !ih) return { x: 0, y: 0, w: cw, h: ch };
  const s = Math.min(cw / iw, ch / ih);
  const w = iw * s, h = ih * s;
  return { x: (cw - w) / 2, y: (ch - h) / 2, w, h };
}
