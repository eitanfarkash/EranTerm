// Log viewer for a server's Logs panel, built for very large logs (300,000+ lines).
// LogStore keeps the lines in arrays (no DOM element per line) and does the filtering and searching; it has no DOM and is tested.
// LogView draws only the rows that are on screen, so loading, scrolling and searching stay fast whatever the file size.

const _u = typeof module !== 'undefined' ? require('./util') : globalThis; // logLevel / parseLogTime
// ponytail: a scroll box tops out near 33M px (~1.7M rows). Past this many lines the load stops (or the oldest lines drop).
const LOG_MAX_LINES = 1000000;

// term -> matcher (null for an empty term; { error } for a bad regex).
// matcher.ci: test() wants the lower-cased line (a cheap case-insensitive literal search). ranges(s) = [[start, end], …] for highlighting.
function makeMatcher(term, { ignoreCase = true, regex = false } = {}) {
  if (!term) return null;
  if (regex) {
    let re;
    try { re = new RegExp(term, ignoreCase ? 'i' : ''); } catch (e) { return { error: String(e.message).replace(/^Invalid regular expression: /, '') }; }
    const g = new RegExp(re.source, re.flags + 'g');
    return {
      ci: false, test: s => re.test(s),
      ranges(s, max = 200) {
        const out = [];
        g.lastIndex = 0;
        for (let m; out.length < max && (m = g.exec(s));) {
          if (m[0] === '') { g.lastIndex++; continue; } // an empty match would loop forever
          out.push([m.index, m.index + m[0].length]);
        }
        return out;
      },
    };
  }
  const needle = ignoreCase ? term.toLowerCase() : term;
  return {
    ci: ignoreCase, test: s => s.includes(needle),
    ranges(s, max = 200) {
      const hay = ignoreCase ? s.toLowerCase() : s, out = [];
      for (let at = hay.indexOf(needle); at >= 0 && out.length < max; at = hay.indexOf(needle, at + needle.length)) out.push([at, at + needle.length]);
      return out;
    },
  };
}

// Wrapped view: a line's text as shown (cut when huge, tabs as 4 spaces so every character has a known width) and its width in columns.
const shownText = (text, wrap) => {
  const s = text.length > 10000 ? text.slice(0, 10000) + ` … (+${text.length - 10000} characters)` : text;
  return wrap ? s.replace(/\t/g, '    ') : s;
};
const WIDE = /[\u1100-\u115f\u2e80-\uffff]/g; // counted as 2 columns: may leave a blank row after such a line, never cuts text
function lineCols(text) {
  const s = shownText(text, true);
  return s.length + (s.match(WIDE)?.length || 0);
}

class LogStore {
  constructor() { this.gen = 0; this.reset(); }
  reset() {
    this.gen++; // changes whenever the shown lines change other than by adding at the end
    this.text = []; this.lv = []; this.tm = []; this.lower = null; // parallel arrays, one entry per line
    this.partial = ''; this.lastT = null;
    this.base = 1; // number of the first stored line (grows when the oldest lines are dropped or cleared)
    this.full = false; // a load that may not drop lines hit LOG_MAX_LINES
    this.counts = { info: 0, warn: 0, error: 0, debug: 0 };
    this.vis = null; // indices of the lines that pass the filters; null = all of them
    this.filter = { cutoff: 0, levels: new Set(), matcher: null, onlyMatches: false };
    this.max = LOG_MAX_LINES; // keep the last `max` lines (live tail)
  }
  // Screen only: forget the lines but keep numbering, the filters and the partial line.
  clear() { this.gen++; this.base += this.text.length; this.text = []; this.lv = []; this.tm = []; if (this.lower) this.lower = []; this.vis = this.vis && []; this.counts = { info: 0, warn: 0, error: 0, debug: 0 }; }

  // New text as it arrives (a chunk may end mid-line). dropOldest: keep the last `max` lines; else stop at `max` (full = true).
  // Returns { added, dropped } in stored lines.
  push(chunk, dropOldest = true) {
    const parts = (this.partial + chunk.replace(/\r/g, '')).split('\n');
    this.partial = parts.pop();
    return this.add(parts, dropOldest);
  }
  finish() { const r = this.partial ? this.add([this.partial], true) : { added: 0, dropped: 0 }; this.partial = ''; return r; } // the stream ended without a final newline
  add(lines, dropOldest) {
    if (!dropOldest) {
      const room = Math.max(0, LOG_MAX_LINES - this.text.length);
      if (lines.length > room) { lines = lines.slice(0, room); this.full = true; }
    }
    const f = this.filter, filtering = this.vis !== null;
    for (const line of lines) {
      const lv = _u.logLevel(line), t = _u.parseLogTime(line);
      if (t !== null) this.lastT = t; // continuation lines (stack traces) take the time of the line above
      const i = this.text.length;
      this.text.push(line); this.lv.push(lv); this.tm.push(this.lastT);
      if (lv in this.counts) this.counts[lv]++;
      if (this.lower) this.lower.push(line.toLowerCase());
      if (filtering && this.pass(i, f)) this.vis.push(i);
    }
    const drop = dropOldest ? Math.max(0, this.text.length - Math.min(this.max, LOG_MAX_LINES)) : 0;
    if (drop) this.drop(drop);
    return { added: lines.length, dropped: drop };
  }
  drop(k) {
    this.gen++;
    for (let i = 0; i < k; i++) if (this.lv[i] in this.counts) this.counts[this.lv[i]]--;
    this.text.splice(0, k); this.lv.splice(0, k); this.tm.splice(0, k);
    if (this.lower) this.lower.splice(0, k);
    if (this.vis) this.vis = this.vis.filter(i => i >= k).map(i => i - k);
    this.base += k;
  }

  lowerAt(i) { return (this.lower ||= this.text.map(s => s.toLowerCase()))[i]; }
  hit(i, m) { return m.test(m.ci ? this.lowerAt(i) : this.text[i]); }
  pass(i, f = this.filter) {
    if (f.cutoff && this.tm[i] != null && this.tm[i] < f.cutoff) return false;
    if (f.levels.size && !f.levels.has(this.lv[i])) return false;
    return !(f.onlyMatches && f.matcher && !this.hit(i, f.matcher));
  }
  // Time window, level buttons and (in "only matches" mode) the search decide which lines are shown.
  setFilter(f) {
    this.gen++;
    Object.assign(this.filter, f);
    const g = this.filter;
    if (!(g.cutoff || g.levels.size || (g.onlyMatches && g.matcher))) { this.vis = null; return; }
    const v = [];
    for (let i = 0; i < this.text.length; i++) if (this.pass(i, g)) v.push(i);
    this.vis = v;
  }
  get length() { return this.vis ? this.vis.length : this.text.length; }
  idx(k) { return this.vis ? this.vis[k] : k; }
  // Positions (in the shown lines) that match.
  hits(m, from = 0) {
    const out = [];
    for (let k = from, n = this.length; k < n; k++) if (this.hit(this.idx(k), m)) out.push(k);
    return out;
  }
  // The last `max` shown lines as text (Ask AI).
  viewLines(max) {
    const out = [];
    for (let k = Math.max(0, this.length - max); k < this.length; k++) out.push(this.text[this.idx(k)]);
    return out;
  }
}

// First element of the sorted array a that is > x (or -1 when none); last element < x.
function firstAfter(a, x) { let lo = 0, hi = a.length; while (lo < hi) { const mid = (lo + hi) >> 1; if (a[mid] > x) hi = mid; else lo = mid + 1; } return lo < a.length ? a[lo] : -1; }
function lastBefore(a, x) { let lo = 0, hi = a.length; while (lo < hi) { const mid = (lo + hi) >> 1; if (a[mid] < x) lo = mid + 1; else hi = mid; } return lo ? a[lo - 1] : -1; }

// Virtual list: the scroll box gets a spacer as tall as all the shown lines; a pool of rows (the visible ones) sits where they belong.
class LogView {
  constructor(body, store, onPaint) {
    this.body = body; this.store = store; this.onPaint = onPaint;
    this.matcher = null; this.hits = []; this.curPos = -1; this.tok = 0; this.rows = []; this.raf = 0;
    this.wrap = false; this.ys = [0]; this.key = ''; // wrapped: ys[k] = screen rows above shown line k
    this.spacer = document.createElement('div'); this.spacer.className = 'vspacer';
    this.win = document.createElement('div'); this.win.className = 'vwin';
    this.spacer.append(this.win);
    body.replaceChildren(this.spacer);
    body.classList.add('vlog');
    body.addEventListener('scroll', () => this.schedule(), { passive: true });
    this.stuck = true; // at the end as of the last paint
    new ResizeObserver(() => { if (this.stuck) this.body.scrollTop = this.body.scrollHeight; this.schedule(); }).observe(body); // a toolbar that wraps must not stop following
    this.measure();
  }
  measure() {
    this.rh = Math.round((parseFloat(getComputedStyle(this.body).fontSize) || 12) * 1.6); // row height: whole pixels, no drift
    this.body.style.setProperty('--rh', this.rh + 'px');
  }
  // Wrapped lines have different heights. They are computed (monospace: columns / columns per row), never measured, so big logs stay fast.
  // ponytail: a filter, resize or dropped line recomputes every line (~0.1 s per 1M); a height tree if that ever shows.
  layout() {
    if (!this.wrap) return;
    const s = this.store, n = s.length, cs = getComputedStyle(this.body);
    if (this.font !== cs.fontSize + cs.fontFamily) {
      this.font = cs.fontSize + cs.fontFamily;
      const p = document.createElement('span');
      p.style.cssText = 'position:absolute;visibility:hidden;white-space:pre'; p.textContent = '0'.repeat(100);
      this.body.append(p); this.cw = p.getBoundingClientRect().width / 100 || 7; p.remove();
    }
    const lnw = Math.max(52, Math.ceil((String(s.base + s.text.length).length + 1) * this.cw));
    this.body.style.setProperty('--lnw', lnw + 'px');
    const cols = Math.max(10, Math.floor((this.body.clientWidth - 24 - lnw) / this.cw)); // 24: row padding + left border, and a little slack
    const key = `${s.gen}|${cols}`;
    if (key !== this.key) { this.key = key; this.ys = [0]; }
    const ys = this.ys;
    for (let k = ys.length - 1; k < n; k++) ys.push(ys[k] + Math.max(1, Math.ceil(lineCols(s.text[s.idx(k)]) / cols)));
    if (ys[n] * this.rh > 33e6) { this.wrap = false; this.body.classList.remove('wrap'); this.tok++; this.onWrapOff?.(); } // past the tallest box a browser can scroll
  }
  y(k) { return (this.wrap ? this.ys[Math.min(k, this.ys.length - 1)] : k) * this.rh; } // top of shown line k
  at(y) { // shown line at height y
    const r = Math.floor(y / this.rh);
    if (!this.wrap) return r;
    let lo = 0, hi = this.ys.length - 1; // the last line that starts at or above row r
    while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (this.ys[mid] <= r) lo = mid; else hi = mid - 1; }
    return lo;
  }
  setWrap(on) {
    if (on === this.wrap) return;
    const stick = this.atBottom(), k = this.top();
    this.wrap = on; this.tok++;
    this.body.classList.toggle('wrap', on);
    this.spacer.style.minWidth = '';
    this.resize();
    if (on) this.body.scrollLeft = 0;
    this.body.scrollTop = stick ? this.body.scrollHeight : this.y(k);
    this.schedule();
  }
  resize() { this.layout(); this.spacer.style.height = this.y(this.store.length) + 'px'; }
  schedule() { if (!this.raf) this.raf = requestAnimationFrame(() => this.paint()); }
  top() { return this.at(this.body.scrollTop); }
  bottom() { return Math.min(this.store.length - 1, this.at(this.body.scrollTop + this.body.clientHeight - 1)); }
  atBottom() { return this.body.scrollHeight - this.body.scrollTop - this.body.clientHeight < 40; }

  // Run fn (which changes the store), then redraw. follow: stay at the end when already there.
  update(fn, follow = true) {
    const stick = follow && this.atBottom();
    fn();
    this.resize();
    if (stick) this.body.scrollTop = this.body.scrollHeight;
    this.schedule();
  }
  reset() { this.matcher = null; this.hits = []; this.curPos = -1; this.tok++; this.spacer.style.minWidth = ''; this.body.scrollTop = 0; this.update(() => {}, false); }
  // After new lines: extend the hit list (or rebuild it when lines were dropped).
  grew(oldLength, dropped) {
    if (!this.matcher) return;
    if (dropped) { this.hits = this.store.hits(this.matcher); this.curPos = -1; this.tok++; }
    else for (const k of this.store.hits(this.matcher, oldLength)) this.hits.push(k);
  }
  setMatcher(m) {
    this.matcher = m; this.curPos = -1; this.tok++;
    this.hits = m ? this.store.hits(m) : [];
    this.update(() => {}, false);
    return this.hits.length;
  }
  // Next (dir 1) or previous (-1) match, from the current one if it is on screen, else from the top of the screen. Wraps.
  goto(dir) {
    const a = this.hits;
    if (!a.length) return null;
    const t = this.top(), b = this.bottom();
    const ref = this.curPos >= t && this.curPos <= b ? this.curPos : null;
    let pos = dir > 0 ? firstAfter(a, ref ?? t - 1) : lastBefore(a, ref ?? t), wrapped = false;
    if (pos < 0) { pos = dir > 0 ? a[0] : a[a.length - 1]; wrapped = true; }
    this.curPos = pos; this.tok++;
    this.reveal(pos);
    return { n: a.indexOf(pos) + 1, total: a.length, wrapped };
  }
  reveal(pos) { // keep a line on screen; when it is off screen put it about a third of the way down
    const t = this.top(), b = this.bottom();
    if (pos <= t || pos >= b) this.body.scrollTop = Math.max(0, this.y(pos) - Math.floor(this.body.clientHeight / 3 / this.rh) * this.rh);
    this.schedule();
  }
  scrollLines(d) { this.body.scrollTop += d * this.rh; }
  page(dir, half = false) { this.body.scrollTop += dir * Math.max(this.rh, (half ? 0.5 : 1) * this.body.clientHeight - this.rh); }
  toStart() { this.body.scrollTop = 0; }
  toEnd() { this.body.scrollTop = this.body.scrollHeight; }

  paint() {
    this.raf = 0;
    this.measure();
    const n = this.store.length, OVER = 8;
    const k0 = this.wrap ? Math.min(this.top(), n) : 0, was = this.key;
    this.resize();
    if (this.wrap && was !== this.key) this.body.scrollTop = this.stuck ? this.body.scrollHeight : this.y(k0); // the width changed: stay on the same line
    const first = Math.max(0, Math.min(n, this.top()) - OVER);
    const last = Math.min(n, this.at(this.body.scrollTop + this.body.clientHeight) + 1 + OVER);
    this.win.style.transform = `translateY(${this.y(first)}px)`;
    const need = Math.max(0, last - first);
    while (this.rows.length < need) {
      const r = document.createElement('div'), ln = document.createElement('span'), tx = document.createElement('span');
      ln.className = 'ln'; r.append(ln, tx); this.win.append(r); this.rows.push(r);
    }
    while (this.rows.length > need) this.rows.pop().remove();
    for (let j = 0; j < need; j++) {
      this.paintRow(this.rows[j], first + j);
      this.rows[j].style.height = this.wrap ? this.y(first + j + 1) - this.y(first + j) + 'px' : '';
    }
    // Not wrapped: the box is as wide as the widest line seen so far, so the horizontal scrollbar doesn't jump while scrolling down.
    if (!this.wrap && this.win.offsetWidth > this.spacer.offsetWidth) this.spacer.style.minWidth = this.win.offsetWidth + 'px';
    this.stuck = this.atBottom();
    this.onPaint?.();
  }
  paintRow(row, k) {
    const s = this.store, i = s.idx(k), text = s.text[i], ln = s.base + i;
    if (row._t === text && row._ln === ln && row._k === k && row._tok === this.tok) return; // unchanged: keep the DOM (and any text selection)
    row._t = text; row._ln = ln; row._k = k; row._tok = this.tok;
    row.className = `vrow ${s.lv[i]}${k === this.curPos ? ' cur' : ''}`;
    row.firstChild.textContent = ln;
    const tx = row.lastChild, shown = shownText(text, this.wrap);
    const rg = this.matcher && !this.matcher.error ? this.matcher.ranges(shown) : [];
    if (!rg.length) { tx.textContent = shown; return; }
    const parts = [];
    let at = 0;
    for (const [a, b] of rg) {
      if (a > at) parts.push(shown.slice(at, a));
      const m = document.createElement('mark');
      m.textContent = shown.slice(a, b);
      parts.push(m);
      at = b;
    }
    if (at < shown.length) parts.push(shown.slice(at));
    tx.replaceChildren(...parts);
  }
}

if (typeof module !== 'undefined') module.exports = { lineCols, LogStore, LogView, makeMatcher, firstAfter, lastBefore, LOG_MAX_LINES };
