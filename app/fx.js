// Interaction layer for the glass design system (shared by every app).
//   import { initFx, capsule, countUp, spring, initSegmented, haptic, viewTransition } from './fx.js';
//   initFx();
// Everything here is progressive: without it the pages still work, just without motion.

export const reducedMotion = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
const finePointer = () => matchMedia('(hover: hover) and (pointer: fine)').matches;

/** Sets up pointer light, aurora parallax, tilt, scroll reveal, navbar and segmented controls. */
export function initFx({ aurora = true } = {}) {
  document.documentElement.classList.remove('no-js');
  if (aurora) ensureAurora();
  pointerLight();
  parallax();
  tilt();
  reveal();
  navbar();
  document.querySelectorAll('.segmented').forEach((el) => initSegmented(el));
  pressHaptics();
  initLiquid();
}

/* ------------------------------------------------------------------ liquid glass lens */

// Real refraction for .liquid surfaces: an SVG displacement map bends the backdrop near the
// curved edges (like looking through a thick glass lens), with a slight colour split.
// Only browsers that accept SVG filters in backdrop-filter (Chromium, Electron) get it.
const SVG_NS = 'http://www.w3.org/2000/svg';
let lensDefs = null;
let lensId = 0;
const lensCache = new Map();

export function supportsLens() {
  try {
    // Chromium engines only (Chrome, Edge, Opera, Brave, Electron). Safari and Firefox parse the
    // syntax but don't render SVG filters on the backdrop, so they keep the clear blurred glass.
    return /Chrome\/\d+/.test(navigator.userAgent) && CSS.supports('backdrop-filter', 'url(#x) blur(1px)');
  } catch {
    return false;
  }
}

export function initLiquid(root = document) {
  if (!supportsLens() || reducedMotion()) return;
  const ro = new ResizeObserver((entries) => {
    for (const e of entries) scheduleLens(e.target);
  });
  const watch = (el) => {
    if (el._lensWatched) return;
    el._lensWatched = true;
    ro.observe(el);
  };
  root.querySelectorAll('.liquid').forEach(watch);
  new MutationObserver((muts) => {
    for (const m of muts) {
      for (const n of m.addedNodes) {
        if (!(n instanceof Element)) continue;
        if (n.matches('.liquid')) watch(n);
        n.querySelectorAll?.('.liquid').forEach(watch);
      }
    }
  }).observe(document.body, { childList: true, subtree: true });
}

function scheduleLens(el) {
  clearTimeout(el._lensTimer);
  el._lensTimer = setTimeout(() => applyLens(el), 60);
}

function applyLens(el) {
  const w = Math.round(el.offsetWidth);
  const h = Math.round(el.offsetHeight);
  if (w < 8 || h < 8 || w * h > 1_400_000) return;
  const cs = getComputedStyle(el);
  const radius = Math.min(parseFloat(cs.borderTopLeftRadius) || 0, h / 2, w / 2);
  const bezel = Math.max(6, Math.min(Number(el.dataset.bezel) || Math.min(h, w) * 0.32, 40));
  const strength = Number(el.dataset.refraction) || Math.min(26, bezel * 0.9);
  const key = `${w}x${h}r${radius.toFixed(1)}b${bezel.toFixed(1)}s${strength}`;
  let id = lensCache.get(key);
  if (!id) {
    id = `lg-${++lensId}`;
    lensCache.set(key, id);
    buildLensFilter(id, w, h, radius, bezel, strength);
  }
  el.style.setProperty('--lens', `url(#${id})`);
  el.classList.add('lensing');
}

function buildLensFilter(id, w, h, radius, bezel, strength) {
  if (!lensDefs) {
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('width', '0');
    svg.setAttribute('height', '0');
    svg.style.position = 'absolute';
    lensDefs = document.createElementNS(SVG_NS, 'defs');
    svg.append(lensDefs);
    document.body.append(svg);
  }
  const map = lensMap(w, h, radius, bezel);
  const f = document.createElementNS(SVG_NS, 'filter');
  f.id = id;
  for (const [k, v] of Object.entries({ x: 0, y: 0, width: w, height: h, filterUnits: 'userSpaceOnUse', 'color-interpolation-filters': 'sRGB' })) f.setAttribute(k, String(v));
  const img = document.createElementNS(SVG_NS, 'feImage');
  for (const [k, v] of Object.entries({ href: map, x: 0, y: 0, width: w, height: h, result: 'map', preserveAspectRatio: 'none' })) img.setAttribute(k, String(v));
  f.append(img);
  // Displace each colour channel by a slightly different amount: a subtle prism fringe at the rim.
  const channels = [
    ['R', strength, '1 0 0 0 0  0 0 0 0 0  0 0 0 0 0  0 0 0 1 0'],
    ['G', strength * 0.93, '0 0 0 0 0  0 1 0 0 0  0 0 0 0 0  0 0 0 1 0'],
    ['B', strength * 0.86, '0 0 0 0 0  0 0 0 0 0  0 0 1 0 0  0 0 0 1 0'],
  ];
  for (const [c, scale, matrix] of channels) {
    const d = document.createElementNS(SVG_NS, 'feDisplacementMap');
    for (const [k, v] of Object.entries({ in: 'SourceGraphic', in2: 'map', scale: (scale * 2).toFixed(1), xChannelSelector: 'R', yChannelSelector: 'G', result: `d${c}` })) d.setAttribute(k, v);
    const m = document.createElementNS(SVG_NS, 'feColorMatrix');
    for (const [k, v] of Object.entries({ in: `d${c}`, type: 'matrix', values: matrix, result: `c${c}` })) m.setAttribute(k, v);
    f.append(d, m);
  }
  const b1 = document.createElementNS(SVG_NS, 'feBlend');
  for (const [k, v] of Object.entries({ in: 'cR', in2: 'cG', mode: 'screen', result: 'rg' })) b1.setAttribute(k, v);
  const b2 = document.createElementNS(SVG_NS, 'feBlend');
  for (const [k, v] of Object.entries({ in: 'rg', in2: 'cB', mode: 'screen' })) b2.setAttribute(k, v);
  f.append(b1, b2);
  lensDefs.append(f);
}

/** Displacement map for a rounded rectangle: pixels near the rim sample from further inside. */
export function lensMap(w, h, radius, bezel) {
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  const img = ctx.createImageData(w, h);
  const data = img.data;
  const hw = w / 2;
  const hh = h / 2;
  const r = Math.max(0, radius);
  for (let y = 0; y < h; y++) {
    const py = y + 0.5 - hh;
    const qy = Math.abs(py) - (hh - r);
    for (let x = 0; x < w; x++) {
      const px = x + 0.5 - hw;
      const qx = Math.abs(px) - (hw - r);
      const ox = Math.max(qx, 0);
      const oy = Math.max(qy, 0);
      const sd = Math.hypot(ox, oy) + Math.min(Math.max(qx, qy), 0) - r; // signed distance, < 0 inside
      const dist = -sd;
      let dx = 0;
      let dy = 0;
      if (dist >= 0 && dist < bezel) {
        let nx;
        let ny;
        if (ox > 0 || oy > 0) {
          nx = ox * Math.sign(px);
          ny = oy * Math.sign(py);
        } else if (qx > qy) {
          nx = Math.sign(px);
          ny = 0;
        } else {
          nx = 0;
          ny = Math.sign(py);
        }
        const len = Math.hypot(nx, ny) || 1;
        // Smooth circular bezel profile: strongest right at the rim, zero where the flat top begins.
        const t = 1 - dist / bezel;
        const k = 1 - Math.sqrt(1 - t * t);
        dx = (-nx / len) * k;
        dy = (-ny / len) * k;
      }
      const i = (y * w + x) * 4;
      data[i] = 128 + dx * 127;
      data[i + 1] = 128 + dy * 127;
      data[i + 2] = 128;
      data[i + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);
  return canvas.toDataURL('image/png');
}

function ensureAurora() {
  if (document.querySelector('.aurora')) return;
  const a = document.createElement('div');
  a.className = 'aurora';
  a.setAttribute('aria-hidden', 'true');
  a.innerHTML = '<div class="aurora-layer"><i></i><i></i><i></i></div>';
  document.body.prepend(a);
}

/* Light that follows the pointer on every .glass surface. */
function pointerLight() {
  let last = null;
  document.addEventListener(
    'pointermove',
    (e) => {
      const el = e.target instanceof Element ? e.target.closest('.glass') : null;
      if (!el) return;
      const r = el.getBoundingClientRect();
      el.style.setProperty('--mx', `${e.clientX - r.left}px`);
      el.style.setProperty('--my', `${e.clientY - r.top}px`);
      last = el;
    },
    { passive: true },
  );
  document.addEventListener('pointerleave', () => last?.style.removeProperty('--mx'));
}

/* The aurora drifts slightly against the pointer, which gives the page depth. */
function parallax() {
  if (reducedMotion() || !finePointer()) return;
  const root = document.documentElement;
  let raf = 0;
  let x = 0;
  let y = 0;
  addEventListener(
    'pointermove',
    (e) => {
      x = (e.clientX / innerWidth) * 2 - 1;
      y = (e.clientY / innerHeight) * 2 - 1;
      if (!raf) {
        raf = requestAnimationFrame(() => {
          raf = 0;
          root.style.setProperty('--px', x.toFixed(3));
          root.style.setProperty('--py', y.toFixed(3));
        });
      }
    },
    { passive: true },
  );
}

/* Cards marked data-tilt lean toward the pointer. data-tilt="4" sets the max angle in degrees. */
function tilt() {
  if (reducedMotion() || !finePointer()) return;
  document.addEventListener(
    'pointermove',
    (e) => {
      const el = e.target instanceof Element ? e.target.closest('[data-tilt]') : null;
      if (!el) return;
      const max = Number(el.dataset.tilt) || 5;
      const r = el.getBoundingClientRect();
      const dx = (e.clientX - r.left) / r.width - 0.5;
      const dy = (e.clientY - r.top) / r.height - 0.5;
      el.classList.add('tilting');
      el.style.setProperty('--ry', `${(dx * max * 2).toFixed(2)}deg`);
      el.style.setProperty('--rx', `${(-dy * max * 2).toFixed(2)}deg`);
    },
    { passive: true },
  );
  document.addEventListener(
    'pointerout',
    (e) => {
      const el = e.target instanceof Element ? e.target.closest('[data-tilt]') : null;
      if (!el || (e.relatedTarget instanceof Node && el.contains(e.relatedTarget))) return;
      el.classList.remove('tilting');
      el.style.setProperty('--rx', '0deg');
      el.style.setProperty('--ry', '0deg');
    },
    { passive: true },
  );
}

/* Elements marked data-reveal fade and rise into view once. */
export function reveal(root = document) {
  const els = root.querySelectorAll('[data-reveal]:not(.in)');
  if (!('IntersectionObserver' in window) || reducedMotion()) {
    els.forEach((el) => el.classList.add('in'));
    return;
  }
  const io = new IntersectionObserver(
    (entries) => {
      for (const en of entries) {
        if (en.isIntersecting) {
          en.target.classList.add('in');
          io.unobserve(en.target);
        }
      }
    },
    { rootMargin: '0px 0px -8% 0px', threshold: 0.08 },
  );
  els.forEach((el, i) => {
    if (!el.style.getPropertyValue('--reveal-delay') && el.dataset.reveal) el.style.setProperty('--reveal-delay', `${Number(el.dataset.reveal) * 70}ms`);
    io.observe(el);
  });
}

/* The navbar turns into glass once the page scrolls. */
function navbar() {
  const nav = document.querySelector('.navbar');
  if (!nav) return;
  const update = () => nav.classList.toggle('scrolled', scrollY > 8);
  update();
  addEventListener('scroll', update, { passive: true });
}

/* Light haptic tick on supporting phones for primary actions. */
export function haptic(ms = 8) {
  try {
    navigator.vibrate?.(ms);
  } catch {
    /* not supported */
  }
}

function pressHaptics() {
  document.addEventListener(
    'pointerdown',
    (e) => {
      if (e.pointerType === 'touch' && e.target instanceof Element && e.target.closest('.btn.primary, .segmented > button, .switch')) haptic(6);
    },
    { passive: true },
  );
}

/* ------------------------------------------------------------------ segmented control */

/**
 * Turns .segmented into a working control with a sliding thumb.
 * onChange(value, button) is called with the button's data-value (or text).
 */
export function initSegmented(root, onChange) {
  if (root._seg) {
    if (onChange) root._seg.listeners.push(onChange);
    return root._seg;
  }
  const thumb = document.createElement('span');
  thumb.className = 'segmented-thumb';
  thumb.setAttribute('aria-hidden', 'true');
  root.prepend(thumb);
  const buttons = () => [...root.querySelectorAll(':scope > button')];
  const listeners = onChange ? [onChange] : [];

  const place = (animate = true) => {
    const sel = buttons().find((b) => b.getAttribute('aria-selected') === 'true') || buttons()[0];
    if (!sel) return;
    if (!animate) thumb.style.transition = 'none';
    thumb.style.width = `${sel.offsetWidth}px`;
    thumb.style.transform = `translateX(${sel.offsetLeft}px)`;
    if (!animate) requestAnimationFrame(() => thumb.style.removeProperty('transition'));
  };

  const select = (btn, fire = true) => {
    for (const b of buttons()) {
      const on = b === btn;
      b.setAttribute('aria-selected', String(on));
      if (b.getAttribute('role') === 'radio') b.setAttribute('aria-checked', String(on)); // radios announce aria-checked
      b.tabIndex = on ? 0 : -1;
    }
    place();
    if (fire) for (const fn of listeners) fn(btn.dataset.value ?? btn.textContent.trim(), btn);
  };

  root.addEventListener('click', (e) => {
    const b = e.target instanceof Element ? e.target.closest('button') : null;
    if (b && root.contains(b)) select(b);
  });
  const STEP = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 };
  root.addEventListener('keydown', (e) => {
    const list = buttons();
    const i = list.findIndex((b) => b.getAttribute('aria-selected') === 'true');
    let next;
    if (e.key in STEP) next = list[(i + STEP[e.key] + list.length) % list.length];
    else if (e.key === 'Home') next = list[0];
    else if (e.key === 'End') next = list[list.length - 1];
    else return;
    next.focus();
    select(next);
    e.preventDefault();
  });
  new ResizeObserver(() => place(false)).observe(root);
  for (const b of buttons()) {
    const on = b.getAttribute('aria-selected') === 'true';
    b.tabIndex = on ? 0 : -1;
    if (b.getAttribute('role') === 'radio') b.setAttribute('aria-checked', String(on));
  }
  requestAnimationFrame(() => place(false));
  root._seg = { select: (value) => select(buttons().find((b) => (b.dataset.value ?? b.textContent.trim()) === value) || buttons()[0], false), listeners, place };
  return root._seg;
}

/* ------------------------------------------------------------------ status capsule */

const ICONS = {
  ok: '<svg viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>',
  warn: '<svg viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="3" stroke-linecap="round"><path d="M12 7v6M12 17h.01"/></svg>',
  danger: '<svg viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="3" stroke-linecap="round"><path d="M7 7l10 10M17 7L7 17"/></svg>',
  info: '<svg viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="3" stroke-linecap="round"><path d="M12 11v6M12 7h.01"/></svg>',
};

let capsuleEl = null;
let capsuleTimer = 0;
let capsuleDelay = 0; // ms until the current message hides itself; 0 = stays until replaced
let capsuleAction = null; // onClick of the current message's Undo-style button, while it is shown
let capsuleReturnFocus = null; // where keyboard focus was before it moved into the capsule
let capsuleExpire = null; // the shown action's onExpire: runs once if the message goes away unused

function settleCapsule() {
  const expire = capsuleExpire;
  capsuleExpire = null;
  expire?.();
}

function armCapsuleTimer() {
  clearTimeout(capsuleTimer);
  if (capsuleDelay) capsuleTimer = setTimeout(() => capsule.hide(), capsuleDelay);
}

// Ctrl+Z keeps its own meaning while typing; checkboxes, radios and buttons are not typing.
const NOT_TYPING = new Set(['checkbox', 'radio', 'button', 'submit', 'reset', 'range', 'color', 'file']);
const isTyping = (el) =>
  !!el?.closest?.('textarea, select, [contenteditable]:not([contenteditable="false"])') || (el?.tagName === 'INPUT' && !NOT_TYPING.has(el.type));

function capsuleNode() {
  if (capsuleEl) return capsuleEl;
  capsuleEl = document.createElement('div');
  capsuleEl.className = 'capsule';
  capsuleEl.setAttribute('role', 'status');
  capsuleEl.setAttribute('aria-live', 'polite');
  capsuleEl.innerHTML =
    '<span class="capsule-lead"></span><span class="capsule-text"></span><span class="capsule-action" inert></span>';
  // A message with a button stays while the pointer or keyboard focus is on it, so it can't vanish mid-reach.
  const hold = () => clearTimeout(capsuleTimer);
  const release = () => {
    if (capsuleEl.classList.contains('show') && !capsuleEl.matches(':hover') && !capsuleEl.contains(document.activeElement)) armCapsuleTimer();
  };
  capsuleEl.addEventListener('pointerenter', hold);
  capsuleEl.addEventListener('focusin', (e) => {
    hold();
    if (e.relatedTarget && !capsuleEl.contains(e.relatedTarget)) capsuleReturnFocus = e.relatedTarget;
  });
  capsuleEl.addEventListener('pointerleave', release);
  capsuleEl.addEventListener('focusout', () => setTimeout(release));
  // Ctrl+Z (Cmd+Z on Mac) runs a shown "Undo", unless the user is typing, where it keeps its usual meaning.
  document.addEventListener('keydown', (e) => {
    if (!capsuleAction || e.key.toLowerCase() !== 'z' || !(e.ctrlKey || e.metaKey) || e.shiftKey || e.altKey) return;
    // Not while typing, and not under an open dialog, where the undo would change things out of sight.
    if (isTyping(e.target) || document.querySelector('dialog[open]')) return;
    e.preventDefault();
    capsuleAction();
  });
  document.body.append(capsuleEl);
  return capsuleEl;
}

/**
 * Floating status capsule at the top of the screen.
 *   capsule.show('Saved', { tone: 'ok' })                       // auto-hides
 *   capsule.show('Cleaning 3 photos', { progress: 0.4, sticky: true })
 *   capsule.show('Item deleted', { action: { label: 'Undo', onClick, onExpire } })
 *   capsule.hide()
 * An "Undo" action also runs on Ctrl+Z / Cmd+Z. onExpire (optional) runs once if the message hides or is
 * replaced without the action being used: the place to let go of what the undo would have restored.
 */
export const capsule = {
  show(text, { tone = 'info', progress = null, sticky = false, duration = 2600, action = null } = {}) {
    const el = capsuleNode();
    clearTimeout(capsuleTimer);
    settleCapsule(); // a replaced message's action can no longer be used
    el.className = `capsule ${tone}`;
    const lead = el.querySelector('.capsule-lead');
    if (progress !== null) {
      const c = 2 * Math.PI * 8;
      const p = Math.max(0, Math.min(1, progress));
      lead.innerHTML = `<svg class="capsule-progress" viewBox="0 0 22 22"><circle class="track" cx="11" cy="11" r="8"/><circle class="bar" cx="11" cy="11" r="8" stroke-dasharray="${c}" stroke-dashoffset="${c * (1 - p)}"/></svg>`;
    } else {
      lead.innerHTML = `<span class="capsule-icon">${ICONS[tone] || ICONS.info}</span>`;
    }
    el.querySelector('.capsule-text').textContent = text;
    const act = el.querySelector('.capsule-action');
    act.replaceChildren();
    act.inert = !action;
    capsuleAction = null;
    if (action) {
      const run = () => {
        capsuleExpire = null; // used, so it doesn't expire
        capsule.hide();
        action.onClick();
      };
      capsuleExpire = action.onExpire || null;
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = action.label;
      if (/^undo$/i.test(action.label)) {
        capsuleAction = run;
        b.setAttribute('aria-keyshortcuts', 'Control+Z Meta+Z');
        b.title = `${action.label} (${/Mac|iPhone|iPad/.test(navigator.platform) ? '⌘Z' : 'Ctrl+Z'})`;
      }
      b.addEventListener('click', run);
      act.append(b);
    }
    requestAnimationFrame(() => el.classList.add('show'));
    capsuleDelay = sticky ? 0 : action ? Math.max(duration, 7000) : duration;
    if (!el.matches(':hover') && !el.contains(document.activeElement)) armCapsuleTimer();
  },
  hide() {
    clearTimeout(capsuleTimer);
    capsuleAction = null;
    if (!capsuleEl) return;
    const act = capsuleEl.querySelector('.capsule-action');
    // A hidden button must not stay reachable with Tab, or run an undo that has expired.
    if (act.contains(document.activeElement)) {
      // Give focus back to where it came from rather than dropping it on the page.
      if (capsuleReturnFocus?.isConnected) capsuleReturnFocus.focus({ preventScroll: true });
      else document.activeElement.blur();
    }
    capsuleReturnFocus = null;
    act.inert = true;
    capsuleEl.classList.remove('show');
    settleCapsule();
  },
};

/* ------------------------------------------------------------------ animation helpers */

/**
 * Spring animation from `from` to `to`. Calls onUpdate(value) every frame.
 * Returns a cancel function.
 */
export function spring(from, to, onUpdate, { stiffness = 170, damping = 22, mass = 1, onDone } = {}) {
  if (reducedMotion()) {
    onUpdate(to);
    onDone?.();
    return () => {};
  }
  let x = from;
  let v = 0;
  let last = performance.now();
  let raf = 0;
  const step = (now) => {
    const dt = Math.min(0.064, (now - last) / 1000);
    last = now;
    const f = -stiffness * (x - to) - damping * v;
    v += (f / mass) * dt;
    x += v * dt;
    if (Math.abs(v) < 0.001 && Math.abs(x - to) < 0.001) {
      onUpdate(to);
      onDone?.();
      return;
    }
    onUpdate(x);
    raf = requestAnimationFrame(step);
  };
  raf = requestAnimationFrame(step);
  return () => cancelAnimationFrame(raf);
}

/** Counts a number up (or down) smoothly inside el. format(n) returns the text. */
export function countUp(el, to, { from, duration = 900, format = (n) => Math.round(n).toLocaleString() } = {}) {
  const start = from ?? (Number(el.dataset.value) || 0);
  el.dataset.value = String(to);
  if (reducedMotion() || start === to) {
    el.textContent = format(to);
    return;
  }
  const t0 = performance.now();
  const ease = (t) => 1 - Math.pow(1 - t, 4);
  const tick = (now) => {
    const t = Math.min(1, (now - t0) / duration);
    el.textContent = format(start + (to - start) * ease(t));
    if (t < 1) requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}

/** Runs a DOM update inside a View Transition when the browser supports it. */
export function viewTransition(update) {
  if (document.startViewTransition && !reducedMotion()) {
    const t = document.startViewTransition(update);
    t.ready.catch(() => {}); // a transition skipped by a newer one rejects `ready`; that's expected, not an error
    return t;
  }
  update();
  return null;
}
