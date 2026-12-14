import { logout, requireAuth } from './auth.js';
import {
  createImage,
  createLine,
  createNote,
  deleteImageFile,
  deleteNote,
  newNoteId,
  subscribeNotes,
  updateNote,
  uploadImageFile,
} from './tavle-db.js';
import { parseMarkup, serializeMarkup } from './lib/tavle-markup.js';

// World coordinates are stored relative to the centre of the board, so the
// board can grow later without moving existing boxes.
const WORLD_SIZE = 8000;
const HALF = WORLD_SIZE / 2;
const SAVE_DELAY_MS = 600;
const PAN_THRESHOLD_PX = 4;
const VIEW_STORAGE_KEY = 'husk-tavle-view';
// 1 = the original size, which is also the closest zoom; zooming out to 1/2
// gives an overview.
const MIN_ZOOM = 0.5;
const MAX_ZOOM = 1;
const ZOOM_STEP = 1.25;

const viewport = document.getElementById('tavle-viewport');
const sizer = document.getElementById('tavle-sizer');
const world = document.getElementById('tavle-world');
const zoomLevelBtn = document.getElementById('zoom-reset');
const statusEl = document.getElementById('tavle-status');
const toolButtons = [...document.querySelectorAll('[data-tool]')];
const userLabel = document.getElementById('user-label');
document.getElementById('logout-btn').addEventListener('click', () => logout());

world.style.width = `${WORLD_SIZE}px`;
world.style.height = `${WORLD_SIZE}px`;

let currentUser = null;
let scale = 1;
const notes = new Map(); // id -> note, line or picture state
let tool = 'text'; // 'hand' | 'text' | 'line'

function setTool(next) {
  tool = next;
  world.classList.toggle('tool-line', tool === 'line');
  world.classList.toggle('tool-hand', tool === 'hand');
  if (tool === 'hand') {
    // Read-only: leave any box being edited (saves it) and drop selection.
    if (document.activeElement?.classList.contains('tavle-note-text')) document.activeElement.blur();
    selectItem(null);
  }
  for (const button of toolButtons) {
    const active = button.dataset.tool === tool;
    button.classList.toggle('is-active', active);
    button.setAttribute('aria-pressed', String(active));
  }
}
toolButtons.forEach((button) => button.addEventListener('click', () => setTool(button.dataset.tool)));

// ── Status ────────────────────────────────────────────────────────────────

let pendingSaves = 0;
let statusTimer = null;

function setStatus(text, { error = false, fade = false } = {}) {
  clearTimeout(statusTimer);
  statusEl.textContent = text;
  statusEl.classList.toggle('is-error', error);
  statusEl.classList.add('is-visible');
  if (fade) statusTimer = setTimeout(() => statusEl.classList.remove('is-visible'), 1500);
}

async function trackSave(operation) {
  pendingSaves += 1;
  setStatus('Lagrer…');
  try {
    await operation();
    pendingSaves -= 1;
    if (pendingSaves === 0) setStatus('Lagret', { fade: true });
  } catch (err) {
    pendingSaves -= 1;
    console.error('Tavle save failed', err);
    setStatus('Kunne ikke lagre', { error: true });
    throw err;
  }
}

// ── Viewport position (per device convenience) ────────────────────────────

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

// ── Zoom ──────────────────────────────────────────────────────────────────
// The world keeps its full size and is CSS-scaled; the sizer around it takes
// the scaled size so native scrolling covers exactly the visible board.

function applyScale(next) {
  scale = clamp(next, MIN_ZOOM, MAX_ZOOM);
  world.style.transform = `scale(${scale})`;
  sizer.style.width = `${WORLD_SIZE * scale}px`;
  sizer.style.height = `${WORLD_SIZE * scale}px`;
  zoomLevelBtn.textContent = `${Math.round(scale * 100)} %`;
}

// Zoom keeping the board point under (clientX, clientY) fixed on screen.
function zoomTo(next, clientX, clientY) {
  const rect = viewport.getBoundingClientRect();
  const px = (clientX ?? rect.left + viewport.clientWidth / 2) - rect.left;
  const py = (clientY ?? rect.top + viewport.clientHeight / 2) - rect.top;
  const boardX = (viewport.scrollLeft + px) / scale;
  const boardY = (viewport.scrollTop + py) / scale;
  applyScale(next);
  viewport.scrollLeft = boardX * scale - px;
  viewport.scrollTop = boardY * scale - py;
  saveView();
}

document.getElementById('zoom-in').addEventListener('click', () => zoomTo(scale * ZOOM_STEP));
document.getElementById('zoom-out').addEventListener('click', () => zoomTo(scale / ZOOM_STEP));
zoomLevelBtn.addEventListener('click', () => zoomTo(1));

// A mouse wheel zooms; two-finger trackpad scrolling still pans. Browsers
// don't say which device sent a wheel event, so use the legacy wheelDeltaY:
// for trackpads it is exactly -3 × deltaY, for wheel notches it is not.
function isMouseWheel(event) {
  if (event.deltaMode !== 0) return true; // line/page units: wheel notches
  if (event.deltaX !== 0) return false;
  if (typeof event.wheelDeltaY === 'number' && event.wheelDeltaY !== 0) {
    return event.wheelDeltaY !== -3 * event.deltaY;
  }
  return false;
}

// Trackpad pinch (Chrome/Firefox/Edge) and ctrl/cmd + wheel arrive as wheel
// events with ctrlKey set. Shift + wheel keeps scrolling sideways.
viewport.addEventListener('wheel', (event) => {
  const pinchOrModifier = event.ctrlKey || event.metaKey;
  if (!pinchOrModifier && (event.shiftKey || !isMouseWheel(event))) return;
  event.preventDefault();
  const delta = event.deltaMode === 1 ? event.deltaY * 16 : event.deltaY;
  // Pinch sends many small deltas; a wheel notch is ~100. Cap each event so
  // one notch is a gentle ~12% step rather than a jump.
  const capped = clamp(delta, -12, 12);
  zoomTo(scale * Math.exp(-capped * 0.01), event.clientX, event.clientY);
}, { passive: false });

// Safari trackpad pinch.
let gestureBase = null;
viewport.addEventListener('gesturestart', (event) => {
  event.preventDefault();
  gestureBase = scale;
});
viewport.addEventListener('gesturechange', (event) => {
  if (gestureBase === null) return;
  event.preventDefault();
  zoomTo(gestureBase * event.scale, event.clientX, event.clientY);
});
viewport.addEventListener('gestureend', () => { gestureBase = null; });

// Two-finger pinch on touch screens.
let pinch = null;
function touchMidDist(touches) {
  const [a, b] = touches;
  return {
    x: (a.clientX + b.clientX) / 2,
    y: (a.clientY + b.clientY) / 2,
    dist: Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY),
  };
}
viewport.addEventListener('touchstart', (event) => {
  if (event.touches.length !== 2) return;
  pinch = { ...touchMidDist(event.touches), base: scale };
}, { passive: true });
viewport.addEventListener('touchmove', (event) => {
  if (!pinch || event.touches.length !== 2) return;
  event.preventDefault();
  const now = touchMidDist(event.touches);
  // Zoom around the pinch centre, and let the centre's movement pan.
  zoomTo(pinch.base * (now.dist / pinch.dist), pinch.x, pinch.y);
  viewport.scrollLeft -= now.x - pinch.x;
  viewport.scrollTop -= now.y - pinch.y;
  pinch.x = now.x;
  pinch.y = now.y;
  pinch.base = scale;
  pinch.dist = now.dist;
}, { passive: false });
viewport.addEventListener('touchend', (event) => {
  if (event.touches.length < 2) pinch = null;
});

document.addEventListener('keydown', (event) => {
  const mod = event.ctrlKey || event.metaKey;
  const editing = document.activeElement?.classList.contains('tavle-note-text');
  if (!mod && editing) return;
  if (!mod && (event.altKey)) return;
  if (event.key === '+' || event.key === '=') {
    event.preventDefault();
    zoomTo(scale * ZOOM_STEP);
  } else if (event.key === '-' || event.key === '_') {
    event.preventDefault();
    zoomTo(scale / ZOOM_STEP);
  } else if (event.key === '0') {
    event.preventDefault();
    zoomTo(1);
  }
});

// ── Viewport position (per device convenience) ────────────────────────────

function restoreView() {
  let saved = null;
  try {
    saved = JSON.parse(localStorage.getItem(VIEW_STORAGE_KEY) || 'null');
  } catch { /* storage unavailable */ }
  applyScale(saved && Number.isFinite(saved.scale) ? saved.scale : 1);
  if (saved && Number.isFinite(saved.left) && Number.isFinite(saved.top)) {
    viewport.scrollLeft = saved.left;
    viewport.scrollTop = saved.top;
  } else {
    // Start with the board's origin near the top-left third of the screen.
    viewport.scrollLeft = HALF * scale - viewport.clientWidth / 3;
    viewport.scrollTop = HALF * scale - viewport.clientHeight / 3;
  }
}

let viewSaveTimer = null;
function saveView() {
  clearTimeout(viewSaveTimer);
  viewSaveTimer = setTimeout(() => {
    try {
      localStorage.setItem(VIEW_STORAGE_KEY, JSON.stringify({
        left: viewport.scrollLeft,
        top: viewport.scrollTop,
        scale,
      }));
    } catch { /* storage unavailable */ }
  }, 250);
}
viewport.addEventListener('scroll', saveView, { passive: true });

// ── Rich text ↔ stored markup ─────────────────────────────────────────────
// Boxes are edited as rich text but stored as plain text with markdown-style
// marks (see lib/tavle-markup.js), so the MCP server still reads plain text.

const BLOCK_TAGS = /^(DIV|P|H[1-6]|LI|UL|OL|BLOCKQUOTE|PRE)$/;
const NOTE_COLORS = ['ink', 'red', 'blue', 'green', 'orange', 'purple'];

function renderMarkup(textEl, text) {
  textEl.replaceChildren(...parseMarkup(text).map((line) => {
    const block = document.createElement(line.heading ? 'h3' : 'div');
    for (const r of line.runs) {
      let node = document.createTextNode(r.text);
      for (const [on, tag] of [[r.strike, 's'], [r.underline, 'u'], [r.bold, 'b']]) {
        if (!on) continue;
        const wrap = document.createElement(tag);
        wrap.append(node);
        node = wrap;
      }
      block.append(node);
    }
    if (!line.runs.length) block.append(document.createElement('br'));
    return block;
  }));
}

function formatsOf(el, inherited) {
  const fmt = { ...inherited };
  const tag = el.tagName;
  if (tag === 'B' || tag === 'STRONG') fmt.bold = true;
  if (tag === 'U' || tag === 'INS') fmt.underline = true;
  if (tag === 'S' || tag === 'STRIKE' || tag === 'DEL') fmt.strike = true;
  // Browsers sometimes format with inline styles instead of tags.
  const weight = el.style?.fontWeight;
  if (weight) fmt.bold = weight === 'bold' || weight === 'bolder' || Number(weight) >= 600;
  const decoration = `${el.style?.textDecoration || ''} ${el.style?.textDecorationLine || ''}`;
  if (decoration.includes('underline')) fmt.underline = true;
  if (decoration.includes('line-through')) fmt.strike = true;
  return fmt;
}

// A <br> at the end of a block is only the browser's placeholder for an
// empty line, not a line break of its own.
function isTrailingBreak(br, root) {
  let node = br;
  while (node !== root) {
    let next = node.nextSibling;
    while (next && next.nodeType === Node.TEXT_NODE && !next.data) next = next.nextSibling;
    if (next) return next.nodeType === Node.ELEMENT_NODE && BLOCK_TAGS.test(next.tagName);
    node = node.parentNode;
    if (node !== root && BLOCK_TAGS.test(node.tagName)) return true;
  }
  return true;
}

function readMarkup(root) {
  const lines = [{ heading: false, runs: [] }];
  const current = () => lines[lines.length - 1];
  const newLine = (heading) => lines.push({ heading, runs: [] });
  let pendingBreak = false;

  const walk = (parent, fmt, heading) => {
    for (const child of parent.childNodes) {
      if (child.nodeType === Node.TEXT_NODE) {
        if (!child.data) continue;
        if (pendingBreak) { newLine(heading); pendingBreak = false; }
        if (heading) current().heading = true;
        current().runs.push({ text: child.data.replace(/ /g, ' '), ...fmt });
        continue;
      }
      if (child.nodeType !== Node.ELEMENT_NODE) continue;
      if (child.tagName === 'BR') {
        if (pendingBreak) { newLine(heading); pendingBreak = false; }
        if (!isTrailingBreak(child, root)) newLine(heading);
        continue;
      }
      const childFmt = formatsOf(child, fmt);
      if (BLOCK_TAGS.test(child.tagName)) {
        const isHeading = heading || /^H[1-6]$/.test(child.tagName);
        if (pendingBreak || current().runs.length) newLine(isHeading);
        pendingBreak = false;
        if (isHeading) current().heading = true;
        walk(child, childFmt, isHeading);
        pendingBreak = true;
      } else {
        walk(child, childFmt, heading);
      }
    }
  };
  walk(root, {}, false);
  return serializeMarkup(lines);
}

// ── Notes ─────────────────────────────────────────────────────────────────

function readText(note) {
  return readMarkup(note.textEl);
}

function positionNote(note) {
  note.el.style.left = `${note.x + HALF}px`;
  note.el.style.top = `${note.y + HALF}px`;
}

function applyColor(note) {
  if (note.color && note.color !== 'ink') note.el.dataset.color = note.color;
  else delete note.el.dataset.color;
}

function isEditing(note) {
  return document.activeElement === note.textEl;
}

function imageFromClipboard(data) {
  for (const item of data?.items || []) {
    if (item.kind === 'file' && item.type.startsWith('image/')) return item.getAsFile();
  }
  return [...(data?.files || [])].find((f) => f.type.startsWith('image/')) || null;
}

function createNoteElement(state) {
  const el = document.createElement('div');
  el.className = 'tavle-note';

  const handle = document.createElement('div');
  handle.className = 'tavle-note-handle';
  handle.title = 'Dra for å flytte';
  handle.setAttribute('aria-hidden', 'true');

  const textEl = document.createElement('div');
  textEl.className = 'tavle-note-text';
  textEl.setAttribute('role', 'textbox');
  textEl.setAttribute('aria-multiline', 'true');
  textEl.spellcheck = false;
  textEl.contentEditable = 'true';
  renderMarkup(textEl, state.text || '');

  el.append(handle, textEl);
  world.append(el);

  const note = {
    ...state,
    el,
    textEl,
    saveTimer: null,
    queue: Promise.resolve(),
    savedText: null,
  };
  // Compare against the text as this page writes it back, so a box that is
  // only opened and closed is never saved.
  if (state.persisted) note.savedText = readText(note);
  notes.set(note.id, note);
  positionNote(note);
  applyColor(note);

  textEl.addEventListener('input', () => scheduleSave(note));
  textEl.addEventListener('focus', () => showFormatBar(note));
  textEl.addEventListener('blur', () => finishEditing(note));
  textEl.addEventListener('keydown', (event) => onNoteKeydown(note, event));
  textEl.addEventListener('paste', (event) => {
    // Pictures bubble up to the board-wide paste handler.
    if (imageFromClipboard(event.clipboardData)) return;
    event.preventDefault();
    const text = event.clipboardData?.getData('text/plain') || '';
    document.execCommand('insertText', false, text);
  });
  textEl.addEventListener('drop', (event) => {
    // Only plain text may be dropped into a box; pictures go on the board.
    if (event.dataTransfer?.types.includes('Files')) return;
    event.preventDefault();
    const text = event.dataTransfer?.getData('text/plain');
    if (!text) return;
    placeCaretAt(event.clientX, event.clientY, textEl);
    document.execCommand('insertText', false, text);
  });

  attachNoteDrag(note, handle);
  return note;
}

function scheduleSave(note) {
  clearTimeout(note.saveTimer);
  note.saveTimer = setTimeout(() => flushNote(note), SAVE_DELAY_MS);
}

// Saves are queued per note so a create always lands before its updates.
function flushNote(note, { allowDelete = false } = {}) {
  clearTimeout(note.saveTimer);
  note.saveTimer = null;
  note.queue = note.queue.then(async () => {
    if (note.removed) return;
    const text = readText(note);

    if (!text.trim()) {
      if (!allowDelete) return;
      removeNoteElement(note);
      if (note.persisted) await trackSave(() => deleteNote(note.id)).catch(() => {});
      return;
    }

    if (text === note.savedText) return;
    if (!note.persisted) {
      await trackSave(() => createNote(note.id, { text, x: note.x, y: note.y, color: note.color }, currentUser));
      note.persisted = true;
    } else {
      await trackSave(() => updateNote(note.id, { text }));
    }
    note.savedText = text;
  }).catch(() => { /* reported via status; next edit retries */ });
  return note.queue;
}

function finishEditing(note) {
  note.el.classList.remove('is-active');
  hideFormatBar(note);
  flushNote(note, { allowDelete: true });
}

function removeNoteElement(note) {
  note.removed = true;
  clearTimeout(note.saveTimer);
  note.el.remove();
  notes.delete(note.id);
}

let lastNoteColor = null;

function addNoteAt(clientX, clientY) {
  const rect = world.getBoundingClientRect();
  const x = clamp((clientX - rect.left) / scale - HALF, -HALF, HALF - 200);
  // Offset so the caret lands on the click rather than below it.
  const y = clamp((clientY - rect.top) / scale - HALF - 12, -HALF, HALF - 40);
  const note = createNoteElement({ id: newNoteId(), text: '', x, y, color: lastNoteColor, persisted: false });
  note.el.classList.add('is-active');
  note.textEl.focus();
}

function placeCaretAt(clientX, clientY, within) {
  let range = document.caretRangeFromPoint?.(clientX, clientY) || null;
  if (!range && document.caretPositionFromPoint) {
    const pos = document.caretPositionFromPoint(clientX, clientY);
    if (pos) {
      range = document.createRange();
      range.setStart(pos.offsetNode, pos.offset);
      range.collapse(true);
    }
  }
  if (!range || !within.contains(range.startContainer)) return;
  const selection = window.getSelection();
  selection.removeAllRanges();
  selection.addRange(range);
}

function editNoteAt(note, clientX, clientY) {
  note.textEl.focus({ preventScroll: true });
  placeCaretAt(clientX, clientY, note.textEl);
}

// ── Dragging ──────────────────────────────────────────────────────────────

// Follows one pointer until it is released. onMove gets the distance moved in
// board units; it only starts once the pointer passes `threshold` screen
// pixels, so a plain click stays a click.
function trackPointer(event, captureEl, { threshold = 0, onMove, onEnd }) {
  captureEl.setPointerCapture(event.pointerId);
  const startX = event.clientX;
  const startY = event.clientY;
  let moved = false;
  const move = (e) => {
    const dx = e.clientX - startX;
    const dy = e.clientY - startY;
    if (!moved && Math.hypot(dx, dy) < threshold) return;
    moved = true;
    onMove(dx / scale, dy / scale, e);
  };
  const end = (e) => {
    captureEl.removeEventListener('pointermove', move);
    captureEl.removeEventListener('pointerup', end);
    captureEl.removeEventListener('pointercancel', end);
    onEnd?.(moved, e);
  };
  captureEl.addEventListener('pointermove', move);
  captureEl.addEventListener('pointerup', end);
  captureEl.addEventListener('pointercancel', end);
}

function dragNote(note, event, captureEl, { threshold = 0, onClick } = {}) {
  const originX = note.x;
  const originY = note.y;
  trackPointer(event, captureEl, {
    threshold,
    onMove: (dx, dy) => {
      if (!note.dragging) {
        note.dragging = true;
        note.el.classList.add('is-dragging');
      }
      note.x = clamp(originX + dx, -HALF, HALF - 200);
      note.y = clamp(originY + dy, -HALF, HALF - 40);
      positionNote(note);
    },
    onEnd: (moved, e) => {
      note.dragging = false;
      note.el.classList.remove('is-dragging');
      if (!moved) {
        onClick?.(e);
        return;
      }
      if (note.persisted && (note.x !== originX || note.y !== originY)) {
        note.queue = note.queue
          .then(() => trackSave(() => updateNote(note.id, { x: note.x, y: note.y })))
          .catch(() => {});
      }
    },
  });
}

// A box moves by dragging it anywhere with the mouse; a click without moving
// opens it for editing with the caret where you clicked. While editing, drag
// selects text, so the handle and the box's edge still move it. On touch the
// handle moves it, since a finger drag on text scrolls the board.
function attachNoteDrag(note, handle) {
  handle.addEventListener('pointerdown', (event) => {
    event.preventDefault();
    event.stopPropagation();
    dragNote(note, event, handle);
  });
  note.el.addEventListener('pointerdown', (event) => {
    if (event.button !== 0 || event.pointerType === 'touch' || tool === 'hand') return;
    if (event.target === handle) return;
    const onEdge = event.target === note.el;
    if (isEditing(note) && !onEdge) return;
    event.preventDefault();
    event.stopPropagation();
    selectItem(null);
    dragNote(note, event, note.el, {
      threshold: PAN_THRESHOLD_PX,
      onClick: (e) => {
        if (!isEditing(note)) editNoteAt(note, e.clientX, e.clientY);
      },
    });
  });
}

// ── Formatting bar ────────────────────────────────────────────────────────

const formatBar = document.getElementById('tavle-format');
const formatButtons = [...formatBar.querySelectorAll('[data-format]')];
const colorButtons = [...formatBar.querySelectorAll('[data-color]')];
let formatNote = null;

document.execCommand('defaultParagraphSeparator', false, 'div');
document.execCommand('styleWithCSS', false, false);

function showFormatBar(note) {
  formatNote = note;
  formatBar.hidden = false;
  updateFormatState();
}

function hideFormatBar(note) {
  if (formatNote !== note) return;
  formatNote = null;
  formatBar.hidden = true;
}

function headingBlock(note) {
  const node = window.getSelection()?.anchorNode;
  const el = node?.nodeType === Node.ELEMENT_NODE ? node : node?.parentElement;
  const heading = el?.closest('h1, h2, h3, h4, h5, h6');
  return heading && note.textEl.contains(heading) ? heading : null;
}

function applyFormat(note, format) {
  if (!isEditing(note)) note.textEl.focus();
  if (format === 'heading') {
    document.execCommand('formatBlock', false, headingBlock(note) ? 'div' : 'h3');
  } else {
    document.execCommand({ bold: 'bold', underline: 'underline', strike: 'strikeThrough' }[format]);
  }
  scheduleSave(note);
  updateFormatState();
}

function setNoteColor(note, color) {
  const value = color === 'ink' ? null : color;
  lastNoteColor = value;
  if ((note.color || null) === value) return;
  note.color = value;
  applyColor(note);
  updateFormatState();
  if (!note.persisted) return; // saved with the text when the box is created
  note.queue = note.queue
    .then(() => trackSave(() => updateNote(note.id, { color: color || 'ink' })))
    .catch(() => {});
}

function updateFormatState() {
  const note = formatNote;
  if (!note) return;
  const state = {
    bold: document.queryCommandState('bold'),
    underline: document.queryCommandState('underline'),
    strike: document.queryCommandState('strikeThrough'),
    heading: !!headingBlock(note),
  };
  for (const button of formatButtons) button.setAttribute('aria-pressed', String(!!state[button.dataset.format]));
  for (const button of colorButtons) {
    button.setAttribute('aria-pressed', String((note.color || 'ink') === button.dataset.color));
  }
}
document.addEventListener('selectionchange', () => {
  if (formatNote) updateFormatState();
});

// Keep focus (and the selection) in the box while using the bar.
formatBar.addEventListener('pointerdown', (event) => event.preventDefault());
formatBar.addEventListener('mousedown', (event) => event.preventDefault());
formatButtons.forEach((button) => button.addEventListener('click', () => {
  if (formatNote) applyFormat(formatNote, button.dataset.format);
}));
colorButtons.forEach((button) => button.addEventListener('click', () => {
  if (formatNote) setNoteColor(formatNote, button.dataset.color);
}));

function onNoteKeydown(note, event) {
  if (event.key === 'Escape') {
    note.textEl.blur();
    return;
  }
  const mod = event.ctrlKey || event.metaKey;
  if (!mod) return;
  const key = event.key.toLowerCase();
  let format = null;
  if (!event.shiftKey && !event.altKey && key === 'b') format = 'bold';
  else if (!event.shiftKey && !event.altKey && key === 'u') format = 'underline';
  else if (event.shiftKey && key === 'x') format = 'strike';
  else if (event.altKey && event.code === 'Digit1') format = 'heading';
  else if (!event.shiftKey && !event.altKey && key === 'i') {
    event.preventDefault(); // italics are not stored, so don't offer them
    return;
  }
  if (!format) return;
  event.preventDefault();
  applyFormat(note, format);
}

// ── Selection (lines and pictures) ────────────────────────────────────────

let selected = null;

function selectItem(item) {
  if (selected && selected !== item) selected.el.classList.remove('is-selected');
  selected = item;
  item?.el.classList.add('is-selected');
}

function removeItem(item) {
  if (item.kind === 'image') removeImage(item);
  else removeLine(item);
}

// ── Lines ─────────────────────────────────────────────────────────────────

const MIN_LINE_LENGTH = 8;

function layoutLine(line) {
  line.el.classList.toggle('is-vertical', line.orientation === 'v');
  line.el.style.left = `${line.x + HALF}px`;
  line.el.style.top = `${line.y + HALF}px`;
  if (line.orientation === 'v') {
    line.el.style.width = '';
    line.el.style.height = `${line.length}px`;
  } else {
    line.el.style.width = `${line.length}px`;
    line.el.style.height = '';
  }
}

function removeLine(line) {
  if (selected === line) selected = null;
  removeNoteElement(line);
  if (line.persisted) trackSave(() => deleteNote(line.id)).catch(() => {});
}

function removeButton(label, onRemove) {
  const remove = document.createElement('button');
  remove.type = 'button';
  remove.className = 'tavle-item-remove';
  remove.setAttribute('aria-label', label);
  remove.textContent = '×';
  remove.addEventListener('pointerdown', (event) => event.stopPropagation());
  remove.addEventListener('click', (event) => {
    event.stopPropagation();
    onRemove();
  });
  return remove;
}

// Select on press, then move with the pointer; saves the position once.
function dragItem(item, event, layout) {
  event.preventDefault();
  event.stopPropagation();
  document.activeElement?.blur?.();
  selectItem(item);
  const originX = item.x;
  const originY = item.y;
  trackPointer(event, item.el, {
    threshold: 2,
    onMove: (dx, dy) => {
      item.dragging = true;
      item.x = clamp(originX + dx, -HALF, HALF - 1);
      item.y = clamp(originY + dy, -HALF, HALF - 1);
      layout(item);
    },
    onEnd: () => {
      item.dragging = false;
      if (item.persisted && (item.x !== originX || item.y !== originY)) {
        item.queue = item.queue
          .then(() => trackSave(() => updateNote(item.id, { x: item.x, y: item.y })))
          .catch(() => {});
      }
    },
  });
}

function createLineElement(state) {
  const el = document.createElement('div');
  el.className = 'tavle-line';
  el.title = 'Dra for å flytte · Delete for å slette';
  world.append(el);

  const line = { kind: 'line', ...state, el, queue: Promise.resolve() };
  el.append(removeButton('Slett linje', () => removeLine(line)));
  notes.set(line.id, line);
  layoutLine(line);

  el.addEventListener('pointerdown', (event) => {
    if (event.button !== 0) return;
    dragItem(line, event, layoutLine);
  });
  return line;
}

// Drawing: drag on empty board; the line snaps to whichever axis dominates.
let drawing = null;

function worldPoint(event) {
  const rect = world.getBoundingClientRect();
  return { x: (event.clientX - rect.left) / scale - HALF, y: (event.clientY - rect.top) / scale - HALF };
}

function lineFromDrag(start, end) {
  const dx = end.x - start.x;
  const dy = end.y - start.y;
  if (Math.abs(dx) >= Math.abs(dy)) {
    return { orientation: 'h', x: Math.min(start.x, end.x), y: start.y, length: Math.abs(dx) };
  }
  return { orientation: 'v', x: start.x, y: Math.min(start.y, end.y), length: Math.abs(dy) };
}

world.addEventListener('pointerdown', (event) => {
  if (tool !== 'line' || event.target !== world || event.button !== 0) return;
  event.preventDefault();
  selectItem(null);
  world.setPointerCapture(event.pointerId);
  const start = worldPoint(event);
  const preview = document.createElement('div');
  preview.className = 'tavle-line is-preview';
  world.append(preview);
  drawing = { id: event.pointerId, start, preview, shape: null };
});

world.addEventListener('pointermove', (event) => {
  if (!drawing || event.pointerId !== drawing.id) return;
  drawing.shape = lineFromDrag(drawing.start, worldPoint(event));
  layoutLine({ el: drawing.preview, ...drawing.shape });
});

function endDrawing(event) {
  if (!drawing || event.pointerId !== drawing.id) return;
  const { preview, shape } = drawing;
  drawing = null;
  preview.remove();
  suppressClick = true;
  if (!shape || shape.length < MIN_LINE_LENGTH) return;
  const line = createLineElement({ id: newNoteId(), ...shape, persisted: false });
  line.queue = line.queue
    .then(() => trackSave(() => createLine(line.id, shape, currentUser)))
    .then(() => { line.persisted = true; })
    .catch(() => {});
}
world.addEventListener('pointerup', endDrawing);
world.addEventListener('pointercancel', endDrawing);

// ── Pictures ──────────────────────────────────────────────────────────────

const MAX_IMAGE_EDGE = 2400; // px stored; larger pictures are scaled down
const KEEP_ORIGINAL_BYTES = 3 * 1024 * 1024;
const MAX_UPLOAD_BYTES = 10 * 1024 * 1024; // matches storage.rules
const MAX_START_WIDTH = 480; // board px a new picture starts at, at most
const MIN_IMAGE_WIDTH = 40;
const MAX_IMAGE_WIDTH = 4000;

function layoutImage(image) {
  image.el.style.left = `${image.x + HALF}px`;
  image.el.style.top = `${image.y + HALF}px`;
  image.el.style.width = `${image.width}px`;
  image.el.style.height = `${image.height}px`;
}

function createImageElement(state) {
  const el = document.createElement('div');
  el.className = 'tavle-image';
  el.title = 'Dra for å flytte · dra hjørnet for å endre størrelse · Delete for å slette';
  const img = document.createElement('img');
  img.alt = '';
  img.draggable = false;
  img.src = state.src;
  const resize = document.createElement('div');
  resize.className = 'tavle-image-resize';
  resize.setAttribute('aria-hidden', 'true');
  world.append(el);

  const image = { kind: 'image', ...state, el, img, queue: Promise.resolve() };
  el.append(img, resize, removeButton('Slett bilde', () => removeImage(image)));
  notes.set(image.id, image);
  layoutImage(image);

  el.addEventListener('pointerdown', (event) => {
    if (event.button !== 0 || event.target === resize) return;
    dragItem(image, event, layoutImage);
  });

  // Resize from the corner, keeping the picture's proportions.
  resize.addEventListener('pointerdown', (event) => {
    if (event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();
    selectItem(image);
    const originW = image.width;
    const originH = image.height;
    const ratio = originH / originW;
    trackPointer(event, resize, {
      onMove: (dx, dy) => {
        image.resizing = true;
        const grow = Math.abs(dx) >= Math.abs(dy / ratio) ? dx : dy / ratio;
        image.width = clamp(originW + grow, MIN_IMAGE_WIDTH, MAX_IMAGE_WIDTH);
        image.height = image.width * ratio;
        layoutImage(image);
      },
      onEnd: (moved) => {
        image.resizing = false;
        if (!moved || !image.persisted) return;
        image.queue = image.queue
          .then(() => trackSave(() => updateNote(image.id, { width: image.width, height: image.height })))
          .catch(() => {});
      },
    });
  });
  return image;
}

function removeImage(image) {
  if (selected === image) selected = null;
  removeNoteElement(image);
  if (!image.persisted) return; // a running upload cleans up after itself
  trackSave(async () => {
    await deleteNote(image.id);
    await deleteImageFile(image.path);
  }).catch(() => {});
}

function loadImage(src) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('Kunne ikke lese bildet'));
    img.src = src;
  });
}

// Large pictures are scaled down and re-encoded before upload; small ones
// (and GIFs, which may be animated) go up as they are.
async function prepareImage(file) {
  const localUrl = URL.createObjectURL(file);
  try {
    const img = await loadImage(localUrl);
    const width = img.naturalWidth;
    const height = img.naturalHeight;
    const longest = Math.max(width, height);
    if (file.type === 'image/gif' || (file.size <= KEEP_ORIGINAL_BYTES && longest <= MAX_IMAGE_EDGE)) {
      return { blob: file, width, height };
    }
    const factor = Math.min(1, MAX_IMAGE_EDGE / longest);
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(width * factor);
    canvas.height = Math.round(height * factor);
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#fff'; // JPEG has no transparency
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.86));
    if (!blob) throw new Error('Kunne ikke komprimere bildet');
    return { blob, width, height };
  } finally {
    URL.revokeObjectURL(localUrl);
  }
}

// Where a pasted picture lands: under the mouse if it is over the board,
// otherwise in the middle of the screen.
let lastPointer = null;
viewport.addEventListener('pointermove', (event) => {
  lastPointer = { x: event.clientX, y: event.clientY };
});
viewport.addEventListener('pointerleave', () => { lastPointer = null; });

function dropPoint() {
  if (lastPointer) return lastPointer;
  const rect = viewport.getBoundingClientRect();
  return { x: rect.left + viewport.clientWidth / 2, y: rect.top + viewport.clientHeight / 2 };
}

async function addImageFromFile(file, clientX, clientY) {
  let prepared;
  try {
    prepared = await prepareImage(file);
  } catch (err) {
    console.error('Tavle image read failed', err);
    setStatus('Kunne ikke lese bildet', { error: true });
    return;
  }
  const { blob } = prepared;
  if (blob.size >= MAX_UPLOAD_BYTES) {
    setStatus('Bildet er for stort (maks 10 MB)', { error: true });
    return;
  }

  // Screenshots are taken at device resolution; show them at screen size.
  const dpr = window.devicePixelRatio || 1;
  const width = Math.max(MIN_IMAGE_WIDTH, Math.min(MAX_START_WIDTH, prepared.width / dpr));
  const height = width * (prepared.height / prepared.width);
  const rect = world.getBoundingClientRect();
  const cx = (clientX - rect.left) / scale - HALF;
  const cy = (clientY - rect.top) / scale - HALF;
  const localUrl = URL.createObjectURL(blob);
  const image = createImageElement({
    id: newNoteId(),
    x: clamp(cx - width / 2, -HALF, HALF - width),
    y: clamp(cy - height / 2, -HALF, HALF - height),
    width,
    height,
    src: localUrl,
    path: '',
    persisted: false,
  });
  image.el.classList.add('is-uploading');
  document.activeElement?.blur?.();
  selectItem(image);

  try {
    await trackSave(async () => {
      const { path, src } = await uploadImageFile(image.id, blob, currentUser);
      if (image.removed) {
        await deleteImageFile(path);
        return;
      }
      image.path = path;
      image.src = src;
      const sent = { x: image.x, y: image.y, width: image.width, height: image.height };
      await createImage(image.id, { ...sent, src, path }, currentUser);
      image.persisted = true;
      // Moved or resized while the create was in flight: save that too.
      const now = { x: image.x, y: image.y, width: image.width, height: image.height };
      if (Object.keys(sent).some((k) => sent[k] !== now[k])) await updateNote(image.id, now);
    });
  } catch {
    if (!image.removed) removeNoteElement(image);
    if (selected === image) selected = null;
    URL.revokeObjectURL(localUrl);
    return;
  }
  image.el.classList.remove('is-uploading');
  // Swap to the stored copy once it has loaded, then free the local one.
  loadImage(image.src)
    .then(() => { image.img.src = image.src; })
    .catch(() => {})
    .finally(() => setTimeout(() => URL.revokeObjectURL(localUrl), 1000));
}

document.addEventListener('paste', (event) => {
  if (tool === 'hand' || !currentUser) return;
  const file = imageFromClipboard(event.clipboardData);
  if (!file) return;
  event.preventDefault();
  const at = dropPoint();
  addImageFromFile(file, at.x, at.y);
});

viewport.addEventListener('dragover', (event) => {
  if (!event.dataTransfer?.types.includes('Files')) return;
  event.preventDefault();
  event.dataTransfer.dropEffect = 'copy';
});
viewport.addEventListener('drop', (event) => {
  const files = [...(event.dataTransfer?.files || [])].filter((f) => f.type.startsWith('image/'));
  if (!files.length) return;
  event.preventDefault();
  if (!currentUser) return;
  files.forEach((file, i) => addImageFromFile(file, event.clientX + i * 24, event.clientY + i * 24));
});

document.addEventListener('keydown', (event) => {
  if (document.activeElement?.classList.contains('tavle-note-text')) return;
  if (selected && (event.key === 'Delete' || event.key === 'Backspace')) {
    event.preventDefault();
    removeItem(selected);
  } else if (event.key === 'Escape') {
    selectItem(null);
    setTool('text');
  } else if (event.ctrlKey || event.metaKey || event.altKey) {
    // leave shortcuts such as cmd+V alone
  } else if (event.key === 'l' || event.key === 'L') {
    setTool(tool === 'line' ? 'text' : 'line');
  } else if (event.key === 'h' || event.key === 'H') {
    setTool('hand');
  } else if (event.key === 't' || event.key === 'T') {
    setTool('text');
  }
});

// ── Panning with the mouse, clicking to add ──────────────────────────────
// Touch and trackpads scroll natively; a mouse drag on empty space pans.

let pan = null;
let suppressClick = false;

world.addEventListener('pointerdown', (event) => {
  suppressClick = false;
  // Mouse drag on empty space pans in text mode; in hand mode notes and lines
  // ignore the pointer, so a drag anywhere pans.
  if (tool === 'line' || event.target !== world || event.pointerType !== 'mouse' || event.button !== 0) return;
  pan = {
    id: event.pointerId,
    startX: event.clientX,
    startY: event.clientY,
    left: viewport.scrollLeft,
    top: viewport.scrollTop,
    moved: false,
  };
});

window.addEventListener('pointermove', (event) => {
  if (!pan || event.pointerId !== pan.id) return;
  const dx = event.clientX - pan.startX;
  const dy = event.clientY - pan.startY;
  if (!pan.moved && Math.hypot(dx, dy) < PAN_THRESHOLD_PX) return;
  if (!pan.moved) {
    pan.moved = true;
    world.classList.add('is-panning');
  }
  viewport.scrollLeft = pan.left - dx;
  viewport.scrollTop = pan.top - dy;
});

function endPan() {
  if (!pan) return;
  suppressClick = pan.moved;
  pan = null;
  world.classList.remove('is-panning');
}
window.addEventListener('pointerup', endPan);
window.addEventListener('pointercancel', endPan);

world.addEventListener('click', (event) => {
  if (event.target !== world) return;
  if (suppressClick) {
    suppressClick = false;
    return;
  }
  if (selected) {
    selectItem(null);
    return;
  }
  if (tool !== 'text') return;
  addNoteAt(event.clientX, event.clientY);
});

// Keep focus on the board when clicking empty space (avoids a stray caret).
world.addEventListener('mousedown', (event) => {
  if (event.target === world) event.preventDefault();
  if (document.activeElement?.classList.contains('tavle-note-text') && event.target === world) {
    document.activeElement.blur();
  }
});

world.addEventListener('focusin', (event) => {
  event.target.closest('.tavle-note')?.classList.add('is-active');
});

// ── Remote changes ────────────────────────────────────────────────────────

function applyRemoteChanges(changes) {
  for (const change of changes) {
    const existing = notes.get(change.id);

    if (change.type === 'removed') {
      if (existing && !(existing.textEl && isEditing(existing))) {
        if (selected === existing) selected = null;
        removeNoteElement(existing);
      }
      continue;
    }

    if (change.kind === 'line') {
      const shape = {
        orientation: change.orientation === 'v' ? 'v' : 'h',
        x: Number(change.x) || 0,
        y: Number(change.y) || 0,
        length: Number(change.length) || 0,
      };
      if (!existing) {
        createLineElement({ id: change.id, ...shape, persisted: true });
      } else if (!change.hasPendingWrites && !existing.dragging) {
        Object.assign(existing, shape, { persisted: true });
        layoutLine(existing);
      }
      continue;
    }

    if (change.kind === 'image') {
      const box = {
        x: Number(change.x) || 0,
        y: Number(change.y) || 0,
        width: Number(change.width) || 200,
        height: Number(change.height) || 150,
      };
      if (!existing) {
        if (typeof change.src !== 'string' || !change.src.startsWith('https://')) continue;
        createImageElement({ id: change.id, ...box, src: change.src, path: change.path || '', persisted: true });
      } else if (!change.hasPendingWrites && !existing.dragging && !existing.resizing) {
        Object.assign(existing, box, { persisted: true });
        layoutImage(existing);
      }
      continue;
    }

    const color = NOTE_COLORS.includes(change.color) && change.color !== 'ink' ? change.color : null;
    if (!existing) {
      createNoteElement({
        id: change.id,
        text: change.text || '',
        x: Number(change.x) || 0,
        y: Number(change.y) || 0,
        color,
        persisted: true,
      });
      continue;
    }

    // Our own writes echo back; never clobber a box that is being edited,
    // dragged, or has unsaved keystrokes.
    if (change.hasPendingWrites || isEditing(existing) || existing.saveTimer || existing.dragging) continue;
    existing.persisted = true;
    if (typeof change.text === 'string' && change.text !== readText(existing)) {
      renderMarkup(existing.textEl, change.text);
      existing.savedText = readText(existing);
    }
    if (color !== (existing.color || null)) {
      existing.color = color;
      applyColor(existing);
    }
    const x = Number(change.x) || 0;
    const y = Number(change.y) || 0;
    if (x !== existing.x || y !== existing.y) {
      existing.x = x;
      existing.y = y;
      positionNote(existing);
    }
  }
}

// ── Flush before leaving ─────────────────────────────────────────────────

function flushAll() {
  for (const note of notes.values()) {
    if (note.kind !== 'line' && note.saveTimer) flushNote(note);
  }
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') flushAll();
});
window.addEventListener('pagehide', flushAll);
window.addEventListener('beforeunload', (event) => {
  flushAll();
  if (pendingSaves > 0) event.preventDefault();
});

// ── Init ──────────────────────────────────────────────────────────────────

requireAuth((user) => {
  document.body.classList.remove('app-auth-pending');
  document.body.classList.add('app-auth-ready');
  currentUser = user;
  userLabel.textContent = user.email || '';
  restoreView();
  subscribeNotes(applyRemoteChanges, (err) => {
    console.error('Tavle subscription failed', err);
    setStatus('Kunne ikke laste tavlen', { error: true });
  });
});
