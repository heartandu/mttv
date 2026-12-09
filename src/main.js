// mttv — local multi-Twitch viewer. Vanilla JS + Twitch Embed SDK.
//
// Layout model: a fixed number of slots (1, 2 or 4) arranged in a grid.
// Each assigned channel keeps one persistent card element, positioned with
// explicit grid-row/grid-column. Swapping slots only changes those styles,
// so iframes are never re-parented and streams never reload on a swap.

const STORAGE_KEY = 'mttv:v2';
const CHANNEL_RE = /^[a-zA-Z0-9_]{3,25}$/;
const PARENT = [location.hostname];
const LAYOUTS = [1, 4];
const DEFAULT_SIDEBAR_WIDTH = 288;
const MIN_SIDEBAR_WIDTH = 200;

const grid = document.getElementById('grid');
const addForm = document.getElementById('add-form');
const channelInput = document.getElementById('channel-input');
const layoutSelect = document.getElementById('layout-select');
const muteAllBtn = document.getElementById('mute-all');
const hintEl = document.getElementById('hint');
const streamList = document.getElementById('stream-list');
const sidebar = document.getElementById('sidebar');
const sidebarEmpty = document.getElementById('sidebar-empty');
const streamCount = document.getElementById('stream-count');
const chatPanel = document.getElementById('chat-panel');
const chatFrame = document.getElementById('chat-frame');
const chatChannelLink = document.getElementById('chat-channel');
const chatCloseBtn = document.getElementById('chat-close');
const sidebarResizer = document.getElementById('sidebar-resizer');
const sortStreamsBtn = document.getElementById('sort-streams');

/** @type {{layout: number, channels: {name: string, muted: boolean}[], slots: (string|null)[], chatChannel: string|null, quadSlots: (string|null)[]|null, sidebarWidth: number}} */
let state = loadState();
/** assigned channel name -> card record ({el, entry, embed, player, iframe}) */
const cards = new Map();
let placeholders = [];
let sdkPromise = null;
let hintTimer = null;
let dragPayload = null; // { name } while a drag is in progress
let chatLoadedFor = null; // channel currently loaded in the chat iframe
let sortAscending = true; // direction of the next sort-button click

// ---------- persistence ----------

function loadState() {
  let raw = null;
  try {
    raw = JSON.parse(localStorage.getItem(STORAGE_KEY)) || JSON.parse(localStorage.getItem('mttv:v1'));
  } catch {
    // corrupted storage — fall through to defaults
  }
  const channels = [];
  const seen = new Set();
  if (raw && Array.isArray(raw.channels)) {
    for (const c of raw.channels) {
      if (!c || typeof c.name !== 'string') continue;
      const name = c.name.toLowerCase();
      if (!CHANNEL_RE.test(name) || seen.has(name)) continue;
      seen.add(name);
      channels.push({ name, muted: c.muted !== false });
    }
  }
  // The 2-stream layout was removed; migrate it (and old column counts) to 1 or 4.
  const saved = Number(raw?.layout ?? raw?.cols);
  const layout = saved === 1 ? 1 : 4;
  const slots = Array.isArray(raw?.slots)
    ? [...new Set(raw.slots.filter((n) => typeof n === 'string' && seen.has(n)))]
    : [];
  const quadSlots = Array.isArray(raw?.quadSlots)
    ? [...new Set(raw.quadSlots.filter((n) => typeof n === 'string' && seen.has(n)))].slice(0, 4)
    : null;
  const sidebarWidth = clamp(
    Number(raw?.sidebarWidth) || DEFAULT_SIDEBAR_WIDTH,
    MIN_SIDEBAR_WIDTH,
    maxSidebarWidth(),
  );
  // Migrate older per-card chat flags to the single shared chat panel.
  let chatChannel =
    typeof raw?.chatChannel === 'string' && seen.has(raw.chatChannel) ? raw.chatChannel : null;
  if (!chatChannel && Array.isArray(raw?.channels)) {
    const legacy = raw.channels.find(
      (c) => c && c.chat && typeof c.name === 'string' && seen.has(c.name.toLowerCase()),
    );
    if (legacy) chatChannel = legacy.name.toLowerCase();
  }
  return { layout, channels, slots: autoFill(slots, channels, layout), chatChannel, quadSlots, sidebarWidth };
}

function save() {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
}

function clamp(n, min, max) {
  return Math.min(max, Math.max(min, n));
}

/** Trim/pad slots to the layout size, filling empty slots with unassigned channels in list order. */
function autoFill(slots, channels, layout) {
  const arr = slots.slice(0, layout);
  while (arr.length < layout) arr.push(null);
  for (const c of channels) {
    const empty = arr.indexOf(null);
    if (empty === -1) break;
    if (!arr.includes(c.name)) arr[empty] = c.name;
  }
  return arr;
}

function entryByName(name) {
  return state.channels.find((c) => c.name === name);
}

// ---------- helpers ----------

function showHint(message) {
  hintEl.textContent = message;
  hintEl.classList.remove('hidden');
  clearTimeout(hintTimer);
  hintTimer = setTimeout(() => hintEl.classList.add('hidden'), 3000);
}

/** Accept a channel name or a twitch.tv URL; return a normalized name or null. */
function parseChannel(raw) {
  let value = raw.trim();
  if (!value) return null;
  if (/twitch\.tv/i.test(value)) {
    try {
      const url = new URL(value.includes('://') ? value : `https://${value}`);
      if (!/(^|\.)twitch\.tv$/i.test(url.hostname)) return null;
      value = url.pathname.split('/').filter(Boolean)[0] || '';
    } catch {
      return null;
    }
  }
  value = value.replace(/^@/, '');
  return CHANNEL_RE.test(value) ? value.toLowerCase() : null;
}

/** Load the Twitch Embed SDK once, on demand. */
function loadSdk() {
  if (window.Twitch?.Player) return Promise.resolve();
  if (!sdkPromise) {
    sdkPromise = new Promise((resolve, reject) => {
      const script = document.createElement('script');
      // Note: embed.twitch.tv/embed/v1/js no longer serves the SDK (returns HTML).
      script.src = 'https://player.twitch.tv/js/embed/v1.js';
      script.onload = () => {
        if (window.Twitch?.Player) resolve();
        else {
          sdkPromise = null;
          reject(new Error('Twitch embed SDK did not initialize'));
        }
      };
      script.onerror = () => {
        sdkPromise = null;
        reject(new Error('Failed to load the Twitch embed SDK'));
      };
      document.head.appendChild(script);
    });
  }
  return sdkPromise;
}

/** Non-interactive player iframe URL (fallback when the SDK is unavailable). */
function playerSrc(entry) {
  const params = new URLSearchParams({
    channel: entry.name,
    parent: PARENT[0],
    autoplay: 'true',
    muted: String(entry.muted),
  });
  return `https://player.twitch.tv/?${params}`;
}

/** Apply the entry's mute state via the SDK player, or by reloading the fallback iframe. */
function applyMute(card) {
  if (card.player) {
    card.player.setMuted(card.entry.muted);
  } else if (card.iframe) {
    card.iframe.src = playerSrc(card.entry);
  }
}

// ---------- icons ----------

const svg = (paths) =>
  `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" class="h-4 w-4">${paths}</svg>`;

const ICONS = {
  volume: svg(
    '<path stroke-linecap="round" stroke-linejoin="round" d="M11 5 6 9H3v6h3l5 4V5Z"/><path stroke-linecap="round" d="M15.5 8.5a5 5 0 0 1 0 7M18.5 6a9 9 0 0 1 0 12"/>',
  ),
  muted: svg(
    '<path stroke-linecap="round" stroke-linejoin="round" d="M11 5 6 9H3v6h3l5 4V5Z"/><path stroke-linecap="round" d="m16 9 5 6m0-6-5 6"/>',
  ),
  chat: svg(
    '<path stroke-linecap="round" stroke-linejoin="round" d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5Z"/>',
  ),
  close: svg('<path stroke-linecap="round" d="M6 6l12 12M18 6 6 18"/>'),
  eject: svg('<path stroke-linecap="round" stroke-linejoin="round" d="M12 4l8 9H4l8-9Z"/><path stroke-linecap="round" d="M5 17h14"/>'),
  focus: svg('<path stroke-linecap="round" stroke-linejoin="round" d="M4 9V4h5M15 4h5v5M20 15v5h-5M9 20H4v-5"/>'),
  unfocus: svg('<path stroke-linecap="round" stroke-linejoin="round" d="M9 4v5H4M20 9h-5V4M15 20v-5h5M4 15h5v5"/>'),
  grip: '<svg viewBox="0 0 24 24" fill="currentColor" class="h-4 w-4 shrink-0 text-zinc-600"><circle cx="9" cy="6" r="1.5"/><circle cx="15" cy="6" r="1.5"/><circle cx="9" cy="12" r="1.5"/><circle cx="15" cy="12" r="1.5"/><circle cx="9" cy="18" r="1.5"/><circle cx="15" cy="18" r="1.5"/></svg>',
};

const BTN = 'rounded-md p-1.5 text-zinc-400 transition-colors hover:bg-zinc-800 hover:text-zinc-100';
const BTN_ACTIVE = 'rounded-md p-1.5 bg-purple-500/15 text-purple-400 transition-colors hover:bg-purple-500/25';

// ---------- slot assignment ----------

function assignToSlot(name, target) {
  if (!Number.isInteger(target) || target < 0 || target >= state.layout) return;
  const source = state.slots.indexOf(name);
  if (source === target) return;
  if (source >= 0) {
    // Channel is already on screen: swap the two slots.
    state.slots[source] = state.slots[target];
  }
  // Otherwise the displaced channel (if any) simply becomes unassigned.
  state.slots[target] = name;
  save();
  renderAll();
}

function unassign(name) {
  const idx = state.slots.indexOf(name);
  if (idx === -1) return;
  state.slots[idx] = null;
  save();
  renderAll();
}

/** Click behavior: layout 1 replaces the visible stream; other layouts fill the first empty slot. */
function activateChannel(name) {
  if (state.layout === 1) {
    assignToSlot(name, 0);
    return;
  }
  if (state.slots.includes(name)) return; // already visible
  const empty = state.slots.indexOf(null);
  if (empty >= 0) assignToSlot(name, empty);
  else showHint('All slots full — drag onto a slot to swap');
}

function setLayout(n) {
  if (!LAYOUTS.includes(n) || state.layout === n) return;
  // Remember the quad arrangement so it can be restored when switching back.
  if (state.layout === 4 && n === 1) state.quadSlots = [...state.slots];
  if (n === 4 && state.quadSlots) {
    state.slots = autoFill(state.quadSlots, state.channels, 4);
    state.quadSlots = null;
  } else {
    state.slots = autoFill(state.slots, state.channels, n);
  }
  state.layout = n;
  save();
  renderAll();
}

/** One-click switch between quad view and a single focused stream. */
function toggleFocus(name) {
  if (state.layout === 4) {
    state.quadSlots = [...state.slots];
    state.layout = 1;
    state.slots = [name];
    save();
    renderAll();
  } else {
    setLayout(4);
    if (!state.slots.includes(name)) {
      // Keep the focused stream visible when returning to quad.
      const empty = state.slots.indexOf(null);
      state.slots[empty >= 0 ? empty : 0] = name;
      save();
      renderAll();
    }
  }
}

// ---------- channel management ----------

function addChannel(raw) {
  const name = parseChannel(raw);
  if (!name) {
    showHint('Enter a valid channel name or twitch.tv link');
    return;
  }
  if (entryByName(name)) {
    showHint(`${name} is already added`);
    return;
  }
  state.channels.push({ name, muted: true, chat: false });
  const empty = state.slots.indexOf(null);
  if (empty >= 0) state.slots[empty] = name;
  save();
  channelInput.value = '';
  renderAll();
}

function removeChannel(name) {
  state.channels = state.channels.filter((c) => c.name !== name);
  state.slots = state.slots.map((n) => (n === name ? null : n));
  if (state.chatChannel === name) state.chatChannel = null;
  save();
  renderAll();
}

/** Move a channel to a new position in the sidebar list; slot assignments are untouched. */
function reorderChannel(name, toIndex) {
  const from = state.channels.findIndex((c) => c.name === name);
  if (from === -1) return;
  const [entry] = state.channels.splice(from, 1);
  const idx = clamp(from < toIndex ? toIndex - 1 : toIndex, 0, state.channels.length);
  state.channels.splice(idx, 0, entry);
  // Manual ordering supersedes the sort toggle: next click sorts A→Z again.
  sortAscending = true;
  sortStreamsBtn.title = 'Sort alphabetically (A→Z)';
  save();
  renderSidebar();
}

// ---------- rendering ----------

function effectiveCols() {
  if (window.innerWidth < 900) return 1;
  return state.layout === 1 ? 1 : 2;
}

function renderAll() {
  const cols = effectiveCols();
  const rows = state.layout / cols;
  grid.style.gridTemplateColumns = `repeat(${cols}, minmax(0, 1fr))`;
  grid.style.gridTemplateRows = `repeat(${rows}, minmax(0, 1fr))`;
  renderSlots();
  renderSidebar();
  renderChatPanel();
  updateLayoutButtons();
  updateMuteAllButton();
}

function renderSlots() {
  // Drop cards for channels that are no longer assigned (stops their playback).
  for (const [name, card] of cards) {
    if (!state.slots.includes(name)) {
      card.el.remove();
      cards.delete(name);
    }
  }
  for (const ph of placeholders) ph.remove();
  placeholders = [];

  const cols = effectiveCols();
  state.slots.forEach((name, i) => {
    const row = Math.floor(i / cols) + 1;
    const col = (i % cols) + 1;
    if (name) {
      const card = cards.get(name) || createCard(entryByName(name));
      // Only reposition — never re-parent, so the iframe keeps playing.
      card.el.style.gridRow = String(row);
      card.el.style.gridColumn = String(col);
      card.el.dataset.slot = String(i);
      updateFocusButton(card);
    } else {
      const ph = document.createElement('div');
      ph.className =
        'grid h-full min-h-0 place-items-center rounded-xl border-2 border-dashed border-zinc-800 text-sm text-zinc-600';
      ph.style.gridRow = String(row);
      ph.style.gridColumn = String(col);
      ph.dataset.slot = String(i);
      ph.textContent = 'Drag a stream here';
      wireSlotDrop(ph);
      grid.appendChild(ph);
      placeholders.push(ph);
    }
  });
}

function renderSidebar() {
  streamList.innerHTML = '';
  for (const entry of state.channels) {
    const li = document.createElement('li');
    li.draggable = true;
    li.className =
      'group flex cursor-grab select-none items-center gap-2 rounded-lg px-2 py-1.5 text-sm hover:bg-zinc-800';
    li.innerHTML = `
      ${ICONS.grip}
      <span class="truncate">${entry.name}</span>
      <button type="button" data-action="delete" title="Remove stream"
        class="ml-auto shrink-0 rounded p-1 text-zinc-500 opacity-0 transition-opacity hover:bg-red-500/15 hover:text-red-400 group-hover:opacity-100">${ICONS.close}</button>`;

    li.addEventListener('dragstart', (e) => {
      dragPayload = { name: entry.name };
      e.dataTransfer.setData('text/plain', entry.name);
      e.dataTransfer.effectAllowed = 'move';
      li.classList.add('opacity-50');
      grid.classList.add('drag-active');
    });
    li.addEventListener('dragend', () => {
      dragPayload = null;
      li.classList.remove('opacity-50');
      clearDropHighlights();
    });
    li.addEventListener('click', (e) => {
      if (e.target.closest('[data-action="delete"]')) return;
      activateChannel(entry.name);
    });
    li.querySelector('[data-action="delete"]').addEventListener('click', () => removeChannel(entry.name));
    streamList.appendChild(li);
  }
  sidebarEmpty.classList.toggle('hidden', state.channels.length > 0);
  streamCount.textContent = state.channels.length ? `(${state.channels.length})` : '';
}

function updateLayoutButtons() {
  for (const btn of layoutSelect.querySelectorAll('button')) {
    const active = Number(btn.dataset.layout) === state.layout;
    btn.className = `grid place-items-center px-2.5 py-1.5 transition-colors ${
      active ? 'bg-purple-600 text-white' : 'text-zinc-400 hover:bg-zinc-800'
    }`;
    btn.setAttribute('aria-pressed', String(active));
  }
}

function updateMuteAllButton() {
  const anyUnmuted = state.channels.some((c) => !c.muted);
  muteAllBtn.textContent = anyUnmuted ? 'Mute all' : 'Unmute all';
  muteAllBtn.disabled = state.channels.length === 0;
  muteAllBtn.classList.toggle('opacity-40', state.channels.length === 0);
}

function updateFocusButton(card) {
  const btn = card.el.querySelector('[data-action="focus"]');
  const single = state.layout === 1;
  btn.innerHTML = single ? ICONS.unfocus : ICONS.focus;
  btn.title = single ? 'Back to 4 streams' : 'Focus (single stream)';
}

function updateMuteButton(card) {
  const btn = card.el.querySelector('[data-action="mute"]');
  btn.innerHTML = card.entry.muted ? ICONS.muted : ICONS.volume;
  btn.title = card.entry.muted ? 'Unmute' : 'Mute';
  btn.setAttribute('aria-pressed', String(!card.entry.muted));
}

function updateChatButton(card) {
  const btn = card.el.querySelector('[data-action="chat"]');
  const active = state.chatChannel === card.entry.name;
  btn.innerHTML = ICONS.chat;
  btn.className = active ? BTN_ACTIVE : BTN;
  btn.title = active ? 'Close chat' : 'Open chat';
  btn.setAttribute('aria-pressed', String(active));
}

// ---------- shared chat panel ----------

/** Same channel toggles closed; a different channel replaces the open chat. */
function toggleChat(name) {
  state.chatChannel = state.chatChannel === name ? null : name;
  save();
  renderChatPanel();
}

function renderChatPanel() {
  const name = state.chatChannel;
  chatPanel.classList.toggle('hidden', !name);
  chatPanel.classList.toggle('flex', !!name);
  if (name) {
    chatChannelLink.textContent = name;
    chatChannelLink.href = `https://www.twitch.tv/${name}`;
    // Only (re)load the iframe when the channel actually changes.
    if (chatLoadedFor !== name) {
      chatFrame.src = `https://www.twitch.tv/embed/${name}/chat?parent=${encodeURIComponent(PARENT[0])}&darkpopout`;
      chatLoadedFor = name;
    }
  } else if (chatLoadedFor) {
    chatFrame.src = 'about:blank';
    chatLoadedFor = null;
  }
  for (const card of cards.values()) updateChatButton(card);
}

function toggleMute(card) {
  card.entry.muted = !card.entry.muted;
  applyMute(card);
  updateMuteButton(card);
  updateMuteAllButton();
  save();
}

function createCard(entry) {
  const el = document.createElement('article');
  el.className = 'flex h-full min-h-0 flex-col overflow-hidden rounded-xl border border-zinc-800 bg-zinc-900';
  el.innerHTML = `
    <div data-part="header" draggable="true" title="Drag to move to another slot"
      class="flex shrink-0 cursor-grab select-none items-center gap-2 border-b border-zinc-800 px-3 py-2">
      ${ICONS.grip}
      <a href="https://www.twitch.tv/${entry.name}" target="_blank" rel="noopener"
         title="Open ${entry.name} on Twitch"
         class="truncate text-sm font-semibold transition-colors hover:text-purple-400">${entry.name}</a>
      <div class="ml-auto flex shrink-0 items-center gap-1">
        <button type="button" data-action="focus" class="${BTN}"></button>
        <button type="button" data-action="mute" class="${BTN}"></button>
        <button type="button" data-action="chat" class="${BTN}"></button>
        <button type="button" data-action="eject" class="${BTN}" title="Clear slot">${ICONS.eject}</button>
      </div>
    </div>
    <div class="flex min-h-0 flex-1 items-stretch">
      <div data-part="player" class="player relative min-h-0 min-w-0 flex-1 bg-black">
        <div class="grid h-full place-items-center text-xs text-zinc-600">Loading player…</div>
      </div>
    </div>`;
  grid.appendChild(el);

  const card = { el, entry, embed: null, player: null, iframe: null };
  cards.set(entry.name, card);

  el.querySelector('[data-action="focus"]').addEventListener('click', () => toggleFocus(entry.name));
  el.querySelector('[data-action="mute"]').addEventListener('click', () => toggleMute(card));
  el.querySelector('[data-action="chat"]').addEventListener('click', () => toggleChat(entry.name));
  el.querySelector('[data-action="eject"]').addEventListener('click', () => unassign(entry.name));
  updateFocusButton(card);
  updateMuteButton(card);
  updateChatButton(card);

  const header = el.querySelector('[data-part="header"]');
  header.addEventListener('dragstart', (e) => {
    dragPayload = { name: entry.name };
    e.dataTransfer.setData('text/plain', entry.name);
    e.dataTransfer.effectAllowed = 'move';
    el.classList.add('opacity-50');
    grid.classList.add('drag-active');
  });
  header.addEventListener('dragend', () => {
    dragPayload = null;
    el.classList.remove('opacity-50');
    clearDropHighlights();
  });
  wireSlotDrop(el);

  const playerEl = el.querySelector('[data-part="player"]');
  (async () => {
    try {
      await loadSdk();
      if (!cards.has(entry.name)) return; // unassigned while the SDK was loading
      playerEl.innerHTML = '';
      // Twitch.Player renders a video-only iframe on player.twitch.tv.
      // (Twitch.Embed points at embed.twitch.tv, which now serves the full page with chat.)
      const embed = new Twitch.Player(playerEl, {
        channel: entry.name,
        width: '100%',
        height: '100%',
        parent: PARENT,
        autoplay: true,
        muted: entry.muted,
      });
      card.embed = embed;
      embed.addEventListener(Twitch.Player.READY, () => {
        card.player = embed.getPlayer();
        card.player?.setMuted(card.entry.muted);
        updateMuteButton(card);
      });
    } catch {
      // SDK unavailable — fall back to a plain player iframe so the stream still plays.
      if (!cards.has(entry.name)) return;
      playerEl.innerHTML = '';
      const iframe = document.createElement('iframe');
      iframe.src = playerSrc(entry);
      iframe.title = `${entry.name} stream`;
      iframe.allow = 'autoplay; encrypted-media; fullscreen';
      iframe.allowFullscreen = true;
      playerEl.appendChild(iframe);
      card.iframe = iframe;
    }
  })();

  return card;
}

// ---------- sidebar resizing ----------

function maxSidebarWidth() {
  return Math.max(MIN_SIDEBAR_WIDTH, Math.min(520, Math.floor(window.innerWidth * 0.5)));
}

function applySidebarWidth() {
  sidebar.style.width = `${state.sidebarWidth}px`;
}

let resizing = false;
sidebarResizer.addEventListener('pointerdown', (e) => {
  resizing = true;
  sidebarResizer.setPointerCapture(e.pointerId);
  sidebarResizer.classList.add('bg-purple-500/60');
  document.body.classList.add('select-none', 'cursor-col-resize');
  e.preventDefault();
});
sidebarResizer.addEventListener('pointermove', (e) => {
  if (!resizing) return;
  state.sidebarWidth = clamp(Math.round(e.clientX), MIN_SIDEBAR_WIDTH, maxSidebarWidth());
  applySidebarWidth();
});
function endResize(e) {
  if (!resizing) return;
  resizing = false;
  if (sidebarResizer.hasPointerCapture(e.pointerId)) sidebarResizer.releasePointerCapture(e.pointerId);
  sidebarResizer.classList.remove('bg-purple-500/60');
  document.body.classList.remove('select-none', 'cursor-col-resize');
  save();
}
sidebarResizer.addEventListener('pointerup', endResize);
sidebarResizer.addEventListener('pointercancel', endResize);
sidebarResizer.addEventListener('dblclick', () => {
  state.sidebarWidth = DEFAULT_SIDEBAR_WIDTH;
  applySidebarWidth();
  save();
});

// ---------- drag & drop ----------

function wireSlotDrop(el) {
  el.addEventListener('dragover', (e) => {
    if (!dragPayload) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    el.classList.add('ring-2', 'ring-purple-500');
  });
  el.addEventListener('dragleave', () => el.classList.remove('ring-2', 'ring-purple-500'));
  el.addEventListener('drop', (e) => {
    e.preventDefault();
    el.classList.remove('ring-2', 'ring-purple-500');
    if (!dragPayload) return;
    assignToSlot(dragPayload.name, Number(el.dataset.slot));
  });
}

function clearDropHighlights() {
  for (const el of grid.children) el.classList.remove('ring-2', 'ring-purple-500');
  grid.classList.remove('drag-active');
  clearReorderIndicators();
}

// ---------- sidebar reorder ----------

/** Insertion position for the current pointer: before the item whose top half is hovered, else after the last. */
function reorderTargetFromEvent(e) {
  const items = [...streamList.children];
  for (let i = 0; i < items.length; i++) {
    const rect = items[i].getBoundingClientRect();
    if (e.clientY < rect.top + rect.height / 2) return { index: i, el: items[i], before: true };
  }
  return { index: items.length, el: items[items.length - 1] ?? null, before: false };
}

function clearReorderIndicators() {
  for (const li of streamList.children) li.classList.remove('drop-before', 'drop-after');
}

streamList.addEventListener('dragover', (e) => {
  if (!dragPayload) return;
  e.preventDefault();
  e.dataTransfer.dropEffect = 'move';
  clearReorderIndicators();
  const { el, before } = reorderTargetFromEvent(e);
  if (el) el.classList.add(before ? 'drop-before' : 'drop-after');
});
streamList.addEventListener('dragleave', (e) => {
  if (!streamList.contains(e.relatedTarget)) clearReorderIndicators();
});
streamList.addEventListener('drop', (e) => {
  e.preventDefault();
  clearReorderIndicators();
  if (!dragPayload) return;
  reorderChannel(dragPayload.name, reorderTargetFromEvent(e).index);
});

// ---------- global events ----------

addForm.addEventListener('submit', (e) => {
  e.preventDefault();
  addChannel(channelInput.value);
});

for (const btn of layoutSelect.querySelectorAll('button')) {
  btn.addEventListener('click', () => setLayout(Number(btn.dataset.layout)));
}

muteAllBtn.addEventListener('click', () => {
  const mute = state.channels.some((c) => !c.muted);
  for (const card of cards.values()) {
    card.entry.muted = mute;
    applyMute(card);
    updateMuteButton(card);
  }
  save();
  updateMuteAllButton();
});

chatCloseBtn.addEventListener('click', () => {
  state.chatChannel = null;
  save();
  renderChatPanel();
});

sortStreamsBtn.addEventListener('click', () => {
  state.channels.sort((a, b) =>
    sortAscending ? a.name.localeCompare(b.name) : b.name.localeCompare(a.name),
  );
  sortAscending = !sortAscending;
  sortStreamsBtn.title = sortAscending
    ? 'Sort alphabetically (A→Z)'
    : 'Sort reverse alphabetically (Z→A)';
  save();
  renderSidebar();
});

let lastCols = effectiveCols();
window.addEventListener('resize', () => {
  const cols = effectiveCols();
  if (cols !== lastCols) {
    lastCols = cols;
    renderAll();
  }
  const max = maxSidebarWidth();
  if (state.sidebarWidth > max) {
    state.sidebarWidth = max;
    applySidebarWidth();
  }
});

// ---------- init ----------

applySidebarWidth();
renderAll();