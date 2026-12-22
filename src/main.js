// mttv — local multi-Twitch viewer. Vanilla JS + Twitch Embed SDK.
//
// Layout model: a fixed number of slots (1, 2 or 4) arranged in a grid.
// Each assigned channel keeps one persistent card element, positioned with
// explicit grid-row/grid-column. Swapping slots only changes those styles,
// so iframes are never re-parented and streams never reload on a swap.

const STORAGE_KEY = 'mttv:v2';
const STREAMS_PARAM = 'streams';
const CHANNEL_RE = /^[a-zA-Z0-9_]{3,25}$/;
const QUALITY_RE = /^[a-zA-Z0-9_]{1,20}$/;
const DEFAULT_VOLUME = 0.5;
const PARENT = [location.hostname];
const LAYOUTS = [1, 4];
const DEFAULT_SIDEBAR_WIDTH = 288;
const MIN_SIDEBAR_WIDTH = 200;

const grid = document.getElementById('grid');
const addForm = document.getElementById('add-form');
const channelInput = document.getElementById('channel-input');
const layoutSelect = document.getElementById('layout-select');
const pauseAllBtn = document.getElementById('pause-all');
const muteAllBtn = document.getElementById('mute-all');
const shareBtn = document.getElementById('share');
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
const sidebarToggleBtn = document.getElementById('sidebar-toggle');
const sortStreamsBtn = document.getElementById('sort-streams');
const fullscreenBtn = document.getElementById('fullscreen-toggle');
const helpBtn = document.getElementById('help-toggle');
const helpModal = document.getElementById('help-modal');
const helpCloseBtn = document.getElementById('help-close');

/** @type {{layout: number, channels: {name: string, muted: boolean, volume: number, quality: string}[], slots: (string|null)[], chatChannel: string|null, quadSlots: (string|null)[]|null, sidebarWidth: number, sidebarHidden: boolean}} */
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

/** Parse `?streams=a,b,c` from a share link; null when absent or no valid names. */
function channelsFromUrl() {
  const raw = new URLSearchParams(location.search).get(STREAMS_PARAM);
  if (raw === null) return null;
  const channels = [];
  const seen = new Set();
  for (const part of raw.split(',')) {
    const name = parseChannel(part);
    if (!name || seen.has(name)) continue;
    seen.add(name);
    channels.push({ name, muted: true, volume: DEFAULT_VOLUME, quality: 'auto' });
  }
  return channels.length ? channels : null;
}

function loadState() {
  let raw = null;
  try {
    raw = JSON.parse(localStorage.getItem(STORAGE_KEY)) || JSON.parse(localStorage.getItem('mttv:v1'));
  } catch {
    // corrupted storage — fall through to defaults
  }
  // A share link's stream list replaces the saved channels. Other settings
  // (layout, sidebar width) are kept; slot/chat assignments start fresh so
  // the link's order drives placement.
  const shared = channelsFromUrl();
  if (shared) {
    // Seed slots from the link's order (trimmed to the layout below) so a
    // shared link still shows its streams; reloads keep empty slots empty.
    raw = {
      ...raw,
      channels: shared,
      slots: shared.map((c) => c.name),
      quadSlots: null,
      chatChannel: null,
    };
  }
  const channels = [];
  const seen = new Set();
  if (raw && Array.isArray(raw.channels)) {
    for (const c of raw.channels) {
      if (!c || typeof c.name !== 'string') continue;
      const name = c.name.toLowerCase();
      if (!CHANNEL_RE.test(name) || seen.has(name)) continue;
      seen.add(name);
      const volume = Number(c.volume);
      channels.push({
        name,
        muted: c.muted !== false,
        volume: Number.isFinite(volume) ? clamp(volume, 0, 1) : DEFAULT_VOLUME,
        quality: typeof c.quality === 'string' && QUALITY_RE.test(c.quality) ? c.quality : 'auto',
      });
    }
  }
  // The 2-stream layout was removed; migrate it (and old column counts) to 1 or 4.
  const saved = Number(raw?.layout ?? raw?.cols);
  const layout = saved === 1 ? 1 : 4;
  const slots = Array.isArray(raw?.slots) ? sanitizeSlots(raw.slots, seen) : [];
  const quadSlots = Array.isArray(raw?.quadSlots)
    ? sanitizeSlots(raw.quadSlots, seen).slice(0, 4)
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
  return {
    layout,
    channels,
    slots: normalizeSlots(slots, layout),
    chatChannel,
    quadSlots,
    sidebarWidth,
    sidebarHidden: raw?.sidebarHidden === true,
  };
}

function save() {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
}

function clamp(n, min, max) {
  return Math.min(max, Math.max(min, n));
}

/** Trim/pad slots to the layout size; empty slots stay empty. */
function normalizeSlots(slots, layout) {
  const arr = slots.slice(0, layout);
  while (arr.length < layout) arr.push(null);
  return arr;
}

/** Validate saved slot entries in place: unknown names and duplicates become
    null (first occurrence wins), so empty gaps keep their positions on reload. */
function sanitizeSlots(raw, known) {
  const seen = new Set();
  return raw.map((n) => {
    if (typeof n !== 'string' || !known.has(n) || seen.has(n)) return null;
    seen.add(n);
    return n;
  });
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
    controls: 'false',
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

/** Apply the entry's volume via the SDK player (no-op in fallback iframe mode). */
function applyVolume(card) {
  card.player?.setVolume(card.entry.volume);
}

// ---------- channel info (avatar + live status) ----------

// Twitch's own API needs OAuth; ivr.fi is a public CORS-enabled mirror that
// returns the profile image (`logo`) and live stream info in one request.
const INFO_REFRESH_MS = 60_000;
/** name -> { avatar: string|null, online: boolean, viewers: number|null, startedAt: number|null, at: number } */
const channelInfo = new Map();
/** name -> in-flight fetch promise (dedupes concurrent requests) */
const infoPending = new Map();

function fetchChannelInfo(name) {
  const cached = channelInfo.get(name);
  if (cached && Date.now() - cached.at < INFO_REFRESH_MS) return Promise.resolve(cached);
  if (infoPending.has(name)) return infoPending.get(name);
  const pending = (async () => {
    let info;
    try {
      const res = await fetch(`https://api.ivr.fi/v2/twitch/user?login=${encodeURIComponent(name)}`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const [user] = await res.json();
      const stream = user?.stream;
      const startedAt = stream?.createdAt ? Date.parse(stream.createdAt) : NaN;
      info = {
        avatar: typeof user?.logo === 'string' && user.logo ? user.logo : null,
        online: stream?.type === 'live',
        viewers: Number.isFinite(stream?.viewersCount) ? stream.viewersCount : null,
        startedAt: Number.isFinite(startedAt) ? startedAt : null,
        at: Date.now(),
      };
    } catch {
      // API unavailable — keep whatever we knew before (or nothing).
      info = {
        avatar: cached?.avatar ?? null,
        online: cached?.online ?? false,
        viewers: cached?.viewers ?? null,
        startedAt: cached?.startedAt ?? null,
        at: Date.now(),
      };
    }
    channelInfo.set(name, info);
    infoPending.delete(name);
    return info;
  })();
  infoPending.set(name, pending);
  return pending;
}

/** Apply cached avatar/live state to a sidebar avatar element (letter fallback). */
function paintAvatar(el, name) {
  const info = channelInfo.get(name);
  el.classList.toggle('ring-2', Boolean(info?.online));
  el.title = info?.online ? 'Live now' : '';
  const img = el.querySelector('img');
  if (info?.avatar) {
    if (img) {
      if (img.getAttribute('src') !== info.avatar) img.src = info.avatar;
    } else {
      el.textContent = '';
      const image = document.createElement('img');
      image.src = info.avatar;
      image.alt = '';
      image.draggable = false; // the whole <li> is the drag source
      image.className = 'h-full w-full object-cover';
      image.addEventListener('error', () => {
        image.remove();
        el.textContent = name[0].toUpperCase();
      });
      el.appendChild(image);
    }
  } else if (img) {
    img.remove();
    el.textContent = name[0].toUpperCase();
  }
}

/** Fetch (or reuse cached) info, then update the sidebar row and card stats if they still exist. */
function refreshChannelInfo(name) {
  return fetchChannelInfo(name).then(() => {
    const el = streamList.querySelector(`li[data-channel="${name}"] [data-part="avatar"]`);
    if (el) paintAvatar(el, name);
    const card = cards.get(name);
    if (card) paintCardStats(card);
  });
}

// ---------- card stats (viewers + uptime) ----------

const viewersFmt = new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 });
const viewersFullFmt = new Intl.NumberFormat('en');

/** Hidden span used to measure the inline stats width even while they are collapsed to an icon. */
const statsMeasurer = document.createElement('span');
statsMeasurer.className = 'invisible absolute whitespace-nowrap text-xs';
document.body.appendChild(statsMeasurer);

function formatUptime(ms) {
  const mins = Math.max(0, Math.floor(ms / 60_000));
  const d = Math.floor(mins / 1440);
  const h = Math.floor((mins % 1440) / 60);
  const m = mins % 60;
  if (d) return `${d}d ${h}h`;
  if (h) return `${h}h ${m}m`;
  return `${m}m`;
}

/** Stats pictograms, sized to sit inline with text-xs values. */
const statIcon = (paths) =>
  `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" class="h-3.5 w-3.5 shrink-0">${paths}</svg>`;
const STAT_ICONS = {
  uptime: statIcon('<circle cx="12" cy="12" r="9"/><path stroke-linecap="round" stroke-linejoin="round" d="M12 7v5l3 3"/>'),
};

/** Stats as pictogram + value pairs ('' when offline or nothing is known yet —
    offline streams get no inline stats and no tooltip).
    Compact numbers for the header inline stats, full numbers for the tooltip. */
function statsMarkup(name, compact) {
  const info = channelInfo.get(name);
  if (!info?.online) return '';
  const groups = [];
  if (info.viewers !== null) {
    const fmt = compact ? viewersFmt : viewersFullFmt;
    groups.push(fmt.format(info.viewers));
  }
  if (info.startedAt) {
    groups.push(
      `<span class="flex items-center gap-1">${STAT_ICONS.uptime}${formatUptime(Date.now() - info.startedAt)}</span>`,
    );
  }
  if (!groups.length) return '';
  return `<span class="flex items-center gap-1.5">${groups.join('')}</span>`;
}

/** Shared tooltip for the collapsed stats icon. Fixed-positioned on the body so the
    card's overflow-hidden (and the player iframe below it) can never clip it. */
const statsTip = document.createElement('div');
// No box-shadow: its ink overflow would reach past the header into the player
// iframe, which Twitch's visibility check counts as obscuring the embed (pause).
statsTip.className =
  'pointer-events-none fixed z-50 hidden whitespace-nowrap rounded-md border border-zinc-700 bg-zinc-900 px-2.5 py-1.5 text-xs text-zinc-200';
document.body.appendChild(statsTip);
let statsTipFor = null; // channel whose stats the tooltip currently shows

function showStatsTip(card) {
  // Offline/unknown channels have no stats markup, hence no tooltip.
  const markup = statsMarkup(card.entry.name, false);
  if (!markup) return;
  statsTipFor = card.entry.name;
  statsTip.innerHTML = markup;
  statsTip.classList.remove('hidden');
  positionStatsTip(card);
}

function hideStatsTip() {
  statsTipFor = null;
  statsTip.classList.add('hidden');
}

/** Anchor inside the header band, right-aligned to the status pictogram and clamped
    to the viewport edges. The tooltip must never overlap a player iframe: Twitch
    pauses non-user-started embeds whose video is obscured, even briefly. */
function positionStatsTip(card) {
  const headerRect = card.el.querySelector('[data-part="header"]').getBoundingClientRect();
  const rect = card.el.querySelector('[data-part="status"]').getBoundingClientRect();
  const margin = 8;
  const left = clamp(
    rect.right - statsTip.offsetWidth,
    margin,
    window.innerWidth - statsTip.offsetWidth - margin,
  );
  // Centered on the header (the tooltip is shorter than the header), so it can
  // spill onto neither the player below nor the row above.
  const top = headerRect.top + (headerRect.height - statsTip.offsetHeight) / 2;
  statsTip.style.left = `${left}px`;
  statsTip.style.top = `${top}px`;
}

/** Always-visible online/offline dot beside the stream name: red live, grey offline. */
function paintCardStatus(card) {
  const btn = card.el.querySelector('[data-part="status"]');
  const online = channelInfo.get(card.entry.name)?.online === true;
  btn.innerHTML = ICONS.dot;
  btn.className = `grid shrink-0 place-items-center rounded p-0.5 transition-colors ${
    online ? 'text-red-500 hover:text-red-400' : 'text-zinc-600 hover:text-zinc-400'
  }`;
  btn.setAttribute('aria-label', online ? 'Online' : 'Offline');
}

/** Fill the inline stats (and the open tooltip, if any) from the cached channel info. */
function paintCardStats(card) {
  const name = card.entry.name;
  paintCardStatus(card);
  card.el.querySelector('[data-part="stats-text"]').innerHTML = statsMarkup(name, true);
  if (statsTipFor === name) {
    statsTip.innerHTML = statsMarkup(name, false);
    positionStatsTip(card);
  }
  updateStatsLayout(card);
}

/** Show the stats inline when they fit beside the full name and the status pictogram;
    otherwise only the pictogram remains (it carries the stats tooltip on hover). */
function updateStatsLayout(card) {
  const header = card.el.querySelector('[data-part="header"]');
  const statsEl = card.el.querySelector('[data-part="stats"]');
  const textEl = card.el.querySelector('[data-part="stats-text"]');
  const markup = textEl.innerHTML;
  let inline = false;
  if (markup) {
    const style = getComputedStyle(header);
    const gaps = parseFloat(style.columnGap) * (header.children.length - 1);
    const padding = parseFloat(style.paddingLeft) + parseFloat(style.paddingRight);
    // Mirror the inline markup (pictograms included) to measure its natural width.
    statsMeasurer.innerHTML = markup;
    // Natural widths: scrollWidth reports the full name even while it is truncated.
    // getBoundingClientRect for the grip: SVG elements have no offsetWidth.
    const needed =
      header.firstElementChild.getBoundingClientRect().width + // grip icon
      header.querySelector('a').scrollWidth +
      card.el.querySelector('[data-part="status"]').offsetWidth +
      statsMeasurer.offsetWidth +
      card.el.querySelector('[data-part="controls"]').offsetWidth +
      gaps +
      padding;
    inline = header.clientWidth >= needed;
  }
  statsEl.classList.toggle('hidden', !inline);
  statsEl.classList.toggle('flex', inline);
  textEl.classList.toggle('hidden', !inline);
  if (statsTipFor === card.entry.name) {
    // Went offline (or still unknown) while open — drop the tooltip; otherwise re-anchor.
    if (!markup) hideStatsTip();
    else positionStatsTip(card);
  }
}

// ---------- quality ----------

const QUALITY_LABELS = { auto: 'Auto', chunked: 'Source', audio_only: 'Audio only' };

/** Normalize getQualities() output (objects with a `group`, or plain strings) to {group, name}. */
function availableQualities(card) {
  const raw = card.player?.getQualities?.() ?? [];
  const seen = new Set();
  const out = [];
  for (const q of raw) {
    const group = typeof q === 'string' ? q : q?.group;
    if (typeof group !== 'string' || !group || seen.has(group)) continue;
    seen.add(group);
    out.push({ group, name: typeof q === 'string' ? '' : q.name });
  }
  return out;
}

function qualityLabel(q) {
  return QUALITY_LABELS[q.group] || q.name || q.group;
}

/** Rebuild the quality options from the player and reflect the entry's saved choice. */
function updateQualitySelect(card) {
  const select = card.el.querySelector('[data-action="quality"]');
  const qualities = availableQualities(card);
  const options = qualities.length ? qualities : [{ group: 'auto', name: '' }];
  if (!options.some((q) => q.group === 'auto')) options.unshift({ group: 'auto', name: '' });
  select.innerHTML = '';
  for (const q of options) {
    const opt = document.createElement('option');
    opt.value = q.group;
    opt.textContent = qualityLabel(q);
    select.appendChild(opt);
  }
  const available = options.some((q) => q.group === card.entry.quality);
  select.value = available ? card.entry.quality : 'auto';
  if (qualities.length && !available && card.entry.quality !== 'auto') {
    // Saved quality no longer offered by the stream — fall back to auto.
    // (Only when qualities are known; an empty list just means "not ready yet".)
    card.entry.quality = 'auto';
    save();
  }
  select.disabled = !card.player || !qualities.length;
}

/** Apply the entry's saved quality once the player offers it. */
function applyQuality(card) {
  if (!card.player) return;
  if (!availableQualities(card).some((q) => q.group === card.entry.quality)) return;
  if (card.player.getQuality() !== card.entry.quality) card.player.setQuality(card.entry.quality);
}

// ---------- icons ----------

const svg = (paths) =>
  `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" class="h-4 w-4">${paths}</svg>`;

const ICONS = {
  play: svg(
    '<path stroke-linecap="round" stroke-linejoin="round" d="M5.25 5.653c0-.856.917-1.398 1.667-.986l11.54 6.347a1.125 1.125 0 0 1 0 1.972l-11.54 6.347a1.125 1.125 0 0 1-1.667-.986V5.653Z"/>',
  ),
  pause: svg('<path stroke-linecap="round" d="M15.75 5.25v13.5m-7.5-13.5v13.5"/>'),
  volume: svg(
    '<path stroke-linecap="round" stroke-linejoin="round" d="M11 5 6 9H3v6h3l5 4V5Z"/><path stroke-linecap="round" d="M15.5 8.5a5 5 0 0 1 0 7M18.5 6a9 9 0 0 1 0 12"/>',
  ),
  muted: svg(
    '<path stroke-linecap="round" stroke-linejoin="round" d="M11 5 6 9H3v6h3l5 4V5Z"/><path stroke-linecap="round" d="m16 9 5 6m0-6-5 6"/>',
  ),
  solo: svg(
    '<path stroke-linecap="round" stroke-linejoin="round" d="M3 14h3a2 2 0 0 1 2 2v3a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-7a9 9 0 0 1 18 0v7a2 2 0 0 1-2 2h-1a2 2 0 0 1-2-2v-3a2 2 0 0 1 2-2h3"/>',
  ),
  chat: svg(
    '<path stroke-linecap="round" stroke-linejoin="round" d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5Z"/>',
  ),
  close: svg('<path stroke-linecap="round" d="M6 6l12 12M18 6 6 18"/>'),
  dot: svg('<circle cx="12" cy="12" r="6" fill="currentColor" stroke="none"/>'),
  eject: svg('<path stroke-linecap="round" stroke-linejoin="round" d="M12 4l8 9H4l8-9Z"/><path stroke-linecap="round" d="M5 17h14"/>'),
  focus: svg('<path stroke-linecap="round" stroke-linejoin="round" d="M4 9V4h5M15 4h5v5M20 15v5h-5M9 20H4v-5"/>'),
  unfocus: svg('<path stroke-linecap="round" stroke-linejoin="round" d="M9 4v5H4M20 9h-5V4M15 20v-5h5M4 15h5v5"/>'),
  grip: '<svg viewBox="0 0 24 24" fill="currentColor" class="h-4 w-4 shrink-0 text-zinc-600"><circle cx="9" cy="6" r="1.5"/><circle cx="15" cy="6" r="1.5"/><circle cx="9" cy="12" r="1.5"/><circle cx="15" cy="12" r="1.5"/><circle cx="9" cy="18" r="1.5"/><circle cx="15" cy="18" r="1.5"/></svg>',
  sidebarHide: svg(
    '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M9 4v16"/><path stroke-linecap="round" stroke-linejoin="round" d="m16 15-3-3 3-3"/>',
  ),
  sidebarShow: svg(
    '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M9 4v16"/><path stroke-linecap="round" stroke-linejoin="round" d="m14 9 3 3-3 3"/>',
  ),
  fullscreen: svg(
    '<path stroke-linecap="round" stroke-linejoin="round" d="M3.75 3.75v4.5m0-4.5h4.5m-4.5 0L9 9M3.75 20.25v-4.5m0 4.5h4.5m-4.5 0L9 15M20.25 3.75h-4.5m4.5 0v4.5m0-4.5L15 9m5.25 11.25h-4.5m4.5 0v-4.5m0 4.5L15 15"/>',
  ),
  exitFullscreen: svg(
    '<path stroke-linecap="round" stroke-linejoin="round" d="M9 9V4.5M9 9H4.5M9 9 3.75 3.75M9 15v4.5M9 15H4.5M9 15l-5.25 5.25M15 9h4.5M15 9V4.5M15 9l5.25-5.25M15 15h4.5M15 15v4.5m0-4.5 5.25 5.25"/>',
  ),
};

const BTN = 'rounded-md p-1.5 text-zinc-400 transition-colors hover:bg-zinc-800 hover:text-zinc-100';
const BTN_ACTIVE = 'rounded-md p-1.5 bg-accent-500/15 text-accent-400 transition-colors hover:bg-accent-500/25';

// ---------- slot assignment ----------

/** Streams entering single-stream view start audible; manual muting afterwards is allowed. */
function unmuteForSingle(name) {
  const entry = entryByName(name);
  if (!entry || !entry.muted) return;
  entry.muted = false;
  if (entry.volume === 0) entry.volume = DEFAULT_VOLUME;
  const card = cards.get(name);
  if (card) {
    applyMute(card);
    applyVolume(card);
    updateMuteButton(card);
  }
}

/** An open chat panel follows the stream entering single-stream view; closed chat stays closed. */
function chatForSingle(name) {
  if (state.chatChannel && state.chatChannel !== name) state.chatChannel = name;
}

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
  if (state.layout === 1) {
    unmuteForSingle(name);
    chatForSingle(name);
  }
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
    state.slots = normalizeSlots(state.quadSlots, 4);
    state.quadSlots = null;
  } else {
    state.slots = normalizeSlots(state.slots, n);
  }
  state.layout = n;
  if (n === 1 && state.slots[0]) {
    unmuteForSingle(state.slots[0]);
    chatForSingle(state.slots[0]);
  }
  save();
  renderAll();
}

/** One-click switch between quad view and a single focused stream. */
function toggleFocus(name) {
  if (state.layout === 4) {
    state.quadSlots = [...state.slots];
    state.layout = 1;
    state.slots = [name];
    unmuteForSingle(name);
    chatForSingle(name);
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
  state.channels.push({ name, muted: true, chat: false, volume: DEFAULT_VOLUME, quality: 'auto' });
  const empty = state.slots.indexOf(null);
  if (empty >= 0) state.slots[empty] = name;
  if (state.layout === 1 && state.slots.includes(name)) {
    unmuteForSingle(name);
    chatForSingle(name);
  }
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
  updatePauseAllButton();
  updateMuteAllButton();
  updateShareButton();
}

function renderSlots() {
  // Drop cards for channels that are no longer assigned (stops their playback).
  for (const [name, card] of cards) {
    if (!state.slots.includes(name)) {
      if (statsTipFor === name) hideStatsTip();
      card.ro?.disconnect();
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
      updateMuteButton(card);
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
    li.dataset.channel = entry.name;
    li.className =
      'group flex cursor-grab select-none items-center gap-2 rounded-lg px-2 py-1.5 text-sm hover:bg-zinc-800';
    li.innerHTML = `
      <span data-part="avatar"
        class="grid h-6 w-6 shrink-0 place-items-center overflow-hidden rounded-full bg-zinc-800 text-[10px] font-bold uppercase text-zinc-400 ring-green-500">${entry.name[0].toUpperCase()}</span>
      <span class="truncate">${entry.name}</span>
      <button type="button" data-action="delete" title="Remove stream"
        class="ml-auto shrink-0 rounded p-1 text-zinc-500 opacity-0 transition-opacity hover:bg-red-500/15 hover:text-red-400 group-hover:opacity-100">${ICONS.close}</button>`;
    paintAvatar(li.querySelector('[data-part="avatar"]'), entry.name);
    refreshChannelInfo(entry.name);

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
    btn.className = `grid place-items-center px-2.5 py-1.5 transition-colors ${active ? 'bg-accent-600 text-white' : 'text-zinc-400 hover:bg-zinc-800'
      }`;
    btn.setAttribute('aria-pressed', String(active));
  }
}

/** Like the mute-all button: icon reflects the visible streams' state, title the action. */
function updatePauseAllButton() {
  const playable = [...cards.values()].filter((c) => c.player);
  const anyPlaying = playable.some((c) => !c.paused);
  const label = anyPlaying ? 'Pause all' : 'Play all';
  pauseAllBtn.innerHTML = anyPlaying ? ICONS.pause : ICONS.play;
  pauseAllBtn.title = `${label} (K)`;
  pauseAllBtn.setAttribute('aria-label', label);
  pauseAllBtn.disabled = playable.length === 0;
  pauseAllBtn.classList.toggle('opacity-40', playable.length === 0);
}

/** Like the per-card mute buttons: icon reflects the visible streams' state, title the action. */
function updateMuteAllButton() {
  const anyUnmuted = [...cards.values()].some((c) => !c.entry.muted);
  const label = anyUnmuted ? 'Mute all' : 'Unmute all';
  muteAllBtn.innerHTML = anyUnmuted ? ICONS.volume : ICONS.muted;
  muteAllBtn.title = `${label} (M)`;
  muteAllBtn.setAttribute('aria-label', label);
  muteAllBtn.disabled = cards.size === 0;
  muteAllBtn.classList.toggle('opacity-40', cards.size === 0);
  // Solo state depends on every card's mute flag — refresh all solo buttons here,
  // at the one place that already runs on any global mute/layout change.
  for (const card of cards.values()) updateSoloButton(card);
}

function updateShareButton() {
  shareBtn.disabled = state.channels.length === 0;
  shareBtn.classList.toggle('opacity-40', state.channels.length === 0);
}

function updatePlayButton(card) {
  const btn = card.el.querySelector('[data-action="play"]');
  const paused = card.player ? card.paused : false;
  btn.innerHTML = paused ? ICONS.play : ICONS.pause;
  btn.title = paused ? 'Play' : 'Pause';
  btn.disabled = !card.player;
  updatePauseAllButton();
}

function updateFocusButton(card) {
  const btn = card.el.querySelector('[data-action="focus"]');
  const single = state.layout === 1;
  // Slot number is known once placed (renderSlots); skip the hint before that.
  const slot = Number(card.el.dataset.slot);
  const key = Number.isInteger(slot) ? ` (Ctrl+${slot + 1})` : '';
  btn.innerHTML = single ? ICONS.unfocus : ICONS.focus;
  btn.title = (single ? 'Back to 4 streams' : 'Focus (single stream)') + key;
}

function updateMuteButton(card) {
  const btn = card.el.querySelector('[data-action="mute"]');
  // Slot number is known once placed (renderSlots); skip the hint before that.
  const slot = Number(card.el.dataset.slot);
  const key = Number.isInteger(slot) ? ` (Shift+${slot + 1})` : '';
  btn.innerHTML = card.entry.muted ? ICONS.muted : ICONS.volume;
  btn.title = (card.entry.muted ? 'Unmute' : 'Mute') + key;
  btn.setAttribute('aria-pressed', String(!card.entry.muted));
  updateVolumeSlider(card);
}

/** Solo button: highlighted while this card is the only audible one; quad view only
    (in single view the mute button already covers it, and 1–4 are no-ops there). */
function updateSoloButton(card) {
  const btn = card.el.querySelector('[data-action="solo"]');
  const quad = state.layout === 4;
  const soloed = quad && isSoloed(card);
  // Slot number is known once placed (renderSlots); skip the hint before that.
  const slot = Number(card.el.dataset.slot);
  const key = quad && Number.isInteger(slot) ? ` (${slot + 1})` : '';
  btn.innerHTML = ICONS.solo;
  btn.className = `${soloed ? BTN_ACTIVE : BTN} disabled:cursor-default`;
  btn.title = quad ? (soloed ? 'Unsolo (mute)' : 'Solo audio') + key : 'Solo audio (quad view only)';
  btn.setAttribute('aria-pressed', String(soloed));
  btn.disabled = !quad;
  btn.classList.toggle('opacity-40', !quad);
}

function updateVolumeSlider(card) {
  const slider = card.el.querySelector('[data-action="volume"]');
  slider.value = String(card.entry.volume);
  slider.disabled = !card.player;
  slider.classList.toggle('opacity-40', card.entry.muted);
}

function updateChatButton(card) {
  const btn = card.el.querySelector('[data-action="chat"]');
  const active = state.chatChannel === card.entry.name;
  // Slot number is known once placed (renderSlots); skip the hint before that.
  const slot = Number(card.el.dataset.slot);
  const key = Number.isInteger(slot) ? ` (Alt+${slot + 1})` : '';
  btn.innerHTML = ICONS.chat;
  btn.className = active ? BTN_ACTIVE : BTN;
  btn.title = (active ? 'Close chat' : 'Open chat') + key;
  btn.setAttribute('aria-pressed', String(active));
}

// ---------- shared chat panel ----------

/** Same channel toggles closed; a different channel replaces the open chat. */
function toggleChat(name) {
  state.chatChannel = state.chatChannel === name ? null : name;
  save();
  renderChatPanel();
}

/** Keyboard 'c': close the open chat, or open chat for the first visible stream. */
function toggleChatPanel() {
  if (state.chatChannel) {
    state.chatChannel = null;
    save();
    renderChatPanel();
    return;
  }
  const name = state.slots.find(Boolean);
  if (!name) {
    showHint('No visible stream to chat with — add one first');
    return;
  }
  toggleChat(name);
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

function togglePlay(card) {
  if (!card.player) return;
  // Flip the tracked state up front (like toggleMute) so icons react immediately;
  // PLAY/PAUSE events confirm or correct it.
  card.paused = !card.paused;
  if (card.paused) card.player.pause();
  else card.player.play();
  updatePlayButton(card);
}

function toggleMute(card) {
  card.entry.muted = !card.entry.muted;
  if (!card.entry.muted && card.entry.volume === 0) {
    // Unmuting a zero-volume stream should be audible again.
    card.entry.volume = DEFAULT_VOLUME;
    applyVolume(card);
  }
  applyMute(card);
  updateMuteButton(card);
  updateMuteAllButton();
  save();
}

/** Slider drag: set the volume and treat it as an explicit mute/unmute intent. */
function setVolume(card, value) {
  card.entry.volume = clamp(value, 0, 1);
  const mute = card.entry.volume === 0;
  if (card.entry.muted !== mute) {
    card.entry.muted = mute;
    applyMute(card);
    updateMuteAllButton();
  }
  applyVolume(card);
  updateMuteButton(card);
  save();
}

/** A card is solo'd when it is audible and every other visible card is muted. */
function isSoloed(card) {
  return !card.entry.muted && [...cards.values()].every((c) => c === card || c.entry.muted);
}

/** Solo a card's audio (mute the rest); activating it again while solo'd mutes it too.
    Shared by the per-card solo button and the 1–4 keys. */
function toggleSolo(card) {
  const soloed = isSoloed(card);
  for (const c of cards.values()) {
    const mute = c === card ? soloed : true;
    if (c.entry.muted === mute) continue;
    c.entry.muted = mute;
    if (!mute && c.entry.volume === 0) {
      // Unmuting a zero-volume stream should be audible again (like toggleMute).
      c.entry.volume = DEFAULT_VOLUME;
      applyVolume(c);
    }
    applyMute(c);
    updateMuteButton(c);
  }
  save();
  updateMuteAllButton();
}

/** Keyboard 1–4 in quad view: solo that slot's audio. */
function soloSlot(index) {
  if (state.layout !== 4) return;
  const name = state.slots[index];
  const card = name && cards.get(name);
  if (card) toggleSolo(card);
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
         class="truncate text-sm font-semibold transition-colors hover:text-accent-400">${entry.name}</a>
      <button type="button" data-part="status" aria-label="Offline"
        class="grid shrink-0 place-items-center rounded p-0.5 text-zinc-600 transition-colors hover:text-zinc-400"></button>
      <span data-part="stats" class="hidden shrink-0 items-center">
        <span data-part="stats-text" class="hidden whitespace-nowrap text-xs text-zinc-400"></span>
      </span>
      <div data-part="controls" class="ml-auto flex shrink-0 items-center gap-1">
        <button type="button" data-action="play" disabled
          class="${BTN} disabled:cursor-default disabled:opacity-40"></button>
        <button type="button" data-action="mute" class="${BTN}"></button>
        <input type="range" data-action="volume" min="0" max="1" step="0.05" value="${entry.volume}" disabled
          title="Volume" aria-label="Volume for ${entry.name}"
          class="mx-1.5 w-16 shrink-0 cursor-pointer accent-accent-500 disabled:cursor-default disabled:opacity-40">
        <button type="button" data-action="solo" class="${BTN} disabled:cursor-default"></button>
        <select data-action="quality" disabled title="Quality" aria-label="Quality for ${entry.name}"
          class="mx-1.5 max-w-24 shrink-0 rounded-md border border-zinc-700 bg-zinc-900 py-1 pl-2 pr-6 text-xs text-zinc-300 outline-none focus:border-accent-500 disabled:opacity-40 quality-select">
          <option value="auto">Auto</option>
        </select>
        <span class="mx-1 h-4 w-px shrink-0 bg-zinc-700" aria-hidden="true"></span>
        <button type="button" data-action="focus" class="${BTN}"></button>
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

  const card = { el, entry, embed: null, player: null, iframe: null, paused: false };
  cards.set(entry.name, card);

  el.querySelector('[data-action="play"]').addEventListener('click', () => togglePlay(card));
  el.querySelector('[data-action="focus"]').addEventListener('click', () => toggleFocus(entry.name));
  el.querySelector('[data-action="mute"]').addEventListener('click', () => toggleMute(card));
  el.querySelector('[data-action="solo"]').addEventListener('click', () => toggleSolo(card));
  el.querySelector('[data-action="chat"]').addEventListener('click', () => toggleChat(entry.name));
  el.querySelector('[data-action="eject"]').addEventListener('click', () => unassign(entry.name));
  const volumeSlider = el.querySelector('[data-action="volume"]');
  volumeSlider.addEventListener('input', () => setVolume(card, Number(volumeSlider.value)));
  const qualitySelect = el.querySelector('[data-action="quality"]');
  qualitySelect.addEventListener('change', () => {
    card.entry.quality = qualitySelect.value;
    applyQuality(card);
    save();
  });
  updatePlayButton(card);
  updateFocusButton(card);
  updateMuteButton(card);
  updateSoloButton(card);
  updateChatButton(card);
  updateQualitySelect(card);
  paintCardStats(card);

  const statusBtn = el.querySelector('[data-part="status"]');
  statusBtn.addEventListener('pointerenter', () => showStatsTip(card));
  statusBtn.addEventListener('pointerleave', hideStatsTip);
  statusBtn.addEventListener('focus', () => showStatsTip(card));
  statusBtn.addEventListener('blur', hideStatsTip);

  const header = el.querySelector('[data-part="header"]');
  // Re-check inline stats vs info icon whenever the header or the controls resize
  // (window/sidebar resizes, quality select changing width, …).
  card.ro = new ResizeObserver(() => updateStatsLayout(card));
  card.ro.observe(header);
  card.ro.observe(el.querySelector('[data-part="controls"]'));
  // dragstart targets the header itself, so remember where the pointer went down
  // to keep slider/select interactions from dragging the card.
  let dragFromControl = false;
  header.addEventListener('pointerdown', (e) => {
    dragFromControl = !!e.target.closest('input, select');
  });
  header.addEventListener('dragstart', (e) => {
    if (dragFromControl) {
      e.preventDefault();
      return;
    }
    dragPayload = { name: entry.name };
    e.dataTransfer.setData('text/plain', entry.name);
    e.dataTransfer.effectAllowed = 'move';
    // Dim only the header: fading the whole card would lower the iframe's
    // effective opacity, which Twitch treats as an obscured embed and pauses.
    header.classList.add('opacity-50');
    grid.classList.add('drag-active');
  });
  header.addEventListener('dragend', () => {
    dragPayload = null;
    header.classList.remove('opacity-50');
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
      // controls:false hides Twitch's own control bar and hover overlays (an undocumented
      // but player-native embed option); playback is driven from the card header instead.
      // Always start muted: unmuted autoplay is blocked without a prior gesture, which
      // leaves the player stuck behind Twitch's "click to unmute" overlay where SDK
      // mute/play commands can't revive it. Audible state is restored on PLAYING below.
      const embed = new Twitch.Player(playerEl, {
        channel: entry.name,
        width: '100%',
        height: '100%',
        parent: PARENT,
        autoplay: true,
        muted: true,
        controls: false,
      });
      card.embed = embed;
      embed.addEventListener(Twitch.Player.READY, () => {
        card.player = embed.getPlayer();
        card.paused = card.player.isPaused();
        // No setMuted here: unmuting before playback starts re-triggers the
        // autoplay block. The saved mute state is applied on PLAYING instead.
        applyVolume(card);
        updatePlayButton(card);
        updateMuteButton(card);
        updateQualitySelect(card);
      });
      embed.addEventListener(Twitch.Player.PLAY, () => {
        card.paused = false;
        updatePlayButton(card);
      });
      embed.addEventListener(Twitch.Player.PAUSE, () => {
        card.paused = true;
        updatePlayButton(card);
      });
      // Safety net: if the browser refuses audible playback anyway, fall back to
      // muted so the card controls keep working, and tell the user how to retry.
      embed.addEventListener(Twitch.Player.PLAYBACK_BLOCKED, () => {
        if (!cards.has(entry.name)) return; // unassigned meanwhile
        const wasUnmuted = !card.entry.muted;
        card.entry.muted = true;
        card.paused = true;
        applyMute(card);
        // Retry once as muted; skip when already muted to avoid a block/play loop.
        if (wasUnmuted) card.player?.play();
        updatePlayButton(card);
        updateMuteButton(card);
        updateMuteAllButton();
        save();
        showHint(
          wasUnmuted
            ? `${entry.name}: browser blocked sound — press unmute to retry`
            : `${entry.name}: playback blocked — click the player to start`,
        );
      });
      // Qualities are only known once playback starts; restore the saved choice then.
      embed.addEventListener(Twitch.Player.PLAYING, () => {
        // Playback is running (muted) — unmuting an already-playing video is
        // allowed without a gesture inside the iframe, so restore audio now.
        card.paused = false;
        applyMute(card);
        updatePlayButton(card);
        updateQualitySelect(card);
        applyQuality(card);
        if (!availableQualities(card).length) {
          // They can arrive slightly after the playing event — retry once.
          setTimeout(() => {
            if (!cards.has(entry.name)) return;
            updateQualitySelect(card);
            applyQuality(card);
          }, 1000);
        }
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
      // Volume/quality/playback cannot be controlled without the SDK player.
      el.querySelector('[data-action="play"]').title = 'Playback requires the Twitch player SDK';
      volumeSlider.title = 'Volume requires the Twitch player SDK';
      qualitySelect.title = 'Quality requires the Twitch player SDK';
    }
  })();

  return card;
}

// ---------- sidebar visibility & resizing ----------

/** Show/hide the sidebar (and its resizer) and reflect the state on the toggle button. */
function applySidebarVisibility() {
  sidebar.classList.toggle('hidden', state.sidebarHidden);
  sidebar.classList.toggle('flex', !state.sidebarHidden);
  sidebarResizer.classList.toggle('hidden', state.sidebarHidden);
  const label = state.sidebarHidden ? 'Show sidebar' : 'Hide sidebar';
  sidebarToggleBtn.innerHTML = state.sidebarHidden ? ICONS.sidebarShow : ICONS.sidebarHide;
  sidebarToggleBtn.title = `${label} (S)`;
  sidebarToggleBtn.setAttribute('aria-label', label);
  sidebarToggleBtn.setAttribute('aria-pressed', String(!state.sidebarHidden));
}

function toggleSidebar() {
  state.sidebarHidden = !state.sidebarHidden;
  applySidebarVisibility();
  save();
}

sidebarToggleBtn.addEventListener('click', toggleSidebar);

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
  sidebarResizer.classList.add('bg-accent-500/60');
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
  sidebarResizer.classList.remove('bg-accent-500/60');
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

// ---------- fullscreen ----------

/** Reflect the actual fullscreen state on the button (also covers exiting via Esc). */
function updateFullscreenButton() {
  const active = Boolean(document.fullscreenElement);
  const label = active ? 'Exit fullscreen' : 'Enter fullscreen';
  fullscreenBtn.innerHTML = active ? ICONS.exitFullscreen : ICONS.fullscreen;
  fullscreenBtn.title = `${label} (F)`;
  fullscreenBtn.setAttribute('aria-label', label);
  fullscreenBtn.setAttribute('aria-pressed', String(active));
}

async function toggleFullscreen() {
  try {
    if (document.fullscreenElement) await document.exitFullscreen();
    else await document.documentElement.requestFullscreen();
  } catch {
    showHint('Fullscreen was blocked by the browser');
  }
}

// Hide the toggle where the Fullscreen API is unavailable (e.g. iOS Safari).
if (document.fullscreenEnabled) {
  fullscreenBtn.addEventListener('click', toggleFullscreen);
  document.addEventListener('fullscreenchange', updateFullscreenButton);
  updateFullscreenButton();
} else {
  fullscreenBtn.classList.add('hidden');
}

// ---------- help modal & keyboard shortcuts ----------

function toggleHelp() {
  if (helpModal.open) helpModal.close();
  else helpModal.showModal();
}

helpBtn.addEventListener('click', toggleHelp);
helpCloseBtn.addEventListener('click', () => helpModal.close());
// A click on the backdrop lands on the dialog element itself (content is wrapped
// in an inner div), so treat it as a dismiss. Esc closes natively.
helpModal.addEventListener('click', (e) => {
  if (e.target === helpModal) helpModal.close();
});

const SHORTCUTS = {
  f: () => {
    if (document.fullscreenEnabled) toggleFullscreen();
  },
  m: toggleMuteAll,
  k: togglePauseAll,
  l: () => setLayout(state.layout === 1 ? 4 : 1),
  s: toggleSidebar,
  c: toggleChatPanel,
  '/': () => {
    // The input can't take focus while the sidebar is hidden — reveal it first.
    if (state.sidebarHidden) toggleSidebar();
    channelInput.focus();
  },
  '?': toggleHelp,
};

document.addEventListener('keydown', (e) => {
  // Leave held-key auto-repeat alone.
  if (e.repeat) return;
  // Never hijack typing in the channel input, quality selects, etc.
  const t = e.target;
  if (t.closest?.('input, select, textarea') || t.isContentEditable) return;
  // While help is open only '?' (toggle) and Esc (native dialog close) act.
  if (helpModal.open && e.key !== '?') return;
  // Ctrl+1–4: toggle focus for that slot, like the card's focus button.
  // In single view any of them returns to quad (the one focus button's action).
  // (Interceptable in browsers — unlike Cmd+1–4, which switches tabs on macOS.)
  if (e.ctrlKey && !e.metaKey && !e.altKey && /^[1-4]$/.test(e.key)) {
    const index = state.layout === 1 ? 0 : Number(e.key) - 1;
    const name = state.slots[index];
    if (name) {
      e.preventDefault();
      toggleFocus(name);
    }
    return;
  }
  // Shift+1–4: toggle mute for that slot only. Shift+digit yields punctuation
  // in e.key on most layouts, so match the physical key via e.code. In single
  // view any of them toggles the visible stream (its mute button's action).
  if (e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey && /^Digit[1-4]$/.test(e.code)) {
    const index = state.layout === 1 ? 0 : Number(e.code.slice(-1)) - 1;
    const name = state.slots[index];
    const card = name && cards.get(name);
    if (card) {
      e.preventDefault();
      toggleMute(card);
    }
    return;
  }
  // Alt/Option+1–4: toggle chat for that slot (quad view only). Option+digit
  // yields symbols in e.key on macOS, so match the physical key via e.code.
  if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && /^Digit[1-4]$/.test(e.code)) {
    if (state.layout === 4) {
      const name = state.slots[Number(e.code.slice(-1)) - 1];
      if (name) {
        e.preventDefault();
        toggleChat(name);
      }
    }
    return;
  }
  // Leave other browser combos (Cmd+F, …) alone.
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  const action = SHORTCUTS[e.key.length === 1 ? e.key.toLowerCase() : e.key];
  if (action) {
    e.preventDefault();
    action();
  } else if (/^[1-4]$/.test(e.key)) {
    e.preventDefault();
    soloSlot(Number(e.key) - 1);
  }
});

// ---------- drag & drop ----------

function wireSlotDrop(el) {
  el.addEventListener('dragover', (e) => {
    if (!dragPayload) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    el.classList.add('ring-2', 'ring-accent-500');
  });
  el.addEventListener('dragleave', () => el.classList.remove('ring-2', 'ring-accent-500'));
  el.addEventListener('drop', (e) => {
    e.preventDefault();
    el.classList.remove('ring-2', 'ring-accent-500');
    if (!dragPayload) return;
    assignToSlot(dragPayload.name, Number(el.dataset.slot));
  });
}

function clearDropHighlights() {
  for (const el of grid.children) el.classList.remove('ring-2', 'ring-accent-500');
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

function togglePauseAll() {
  const playable = [...cards.values()].filter((c) => c.player);
  // Any visible stream playing → pause them all; otherwise start them all.
  const pause = playable.some((c) => !c.paused);
  for (const card of playable) {
    card.paused = pause;
    if (pause) card.player.pause();
    else card.player.play();
    updatePlayButton(card);
  }
  updatePauseAllButton();
}

pauseAllBtn.addEventListener('click', togglePauseAll);

function toggleMuteAll() {
  // Decide from the visible streams only — off-screen channels must not flip the action.
  const mute = [...cards.values()].some((c) => !c.entry.muted);
  for (const card of cards.values()) {
    card.entry.muted = mute;
    applyMute(card);
    updateMuteButton(card);
  }
  save();
  updateMuteAllButton();
}

muteAllBtn.addEventListener('click', toggleMuteAll);

chatCloseBtn.addEventListener('click', () => {
  state.chatChannel = null;
  save();
  renderChatPanel();
});

// ---------- sharing ----------

/** Link that restores the current stream list on any mttv instance. */
function shareLink() {
  const url = new URL(location.origin + location.pathname);
  url.searchParams.set(STREAMS_PARAM, state.channels.map((c) => c.name).join(','));
  return url.toString();
}

shareBtn.addEventListener('click', async () => {
  const link = shareLink();
  try {
    await navigator.clipboard.writeText(link);
    showHint('Share link copied to clipboard');
  } catch {
    showHint(`Couldn't copy automatically — link: ${link}`);
  }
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

// Consume a share link once: persist the imported streams, then drop the query
// params so later reloads keep the user's edits instead of re-importing.
if (new URLSearchParams(location.search).has(STREAMS_PARAM)) {
  save();
  const url = new URL(location.href);
  url.searchParams.delete(STREAMS_PARAM);
  history.replaceState(null, '', url);
}

applySidebarWidth();
applySidebarVisibility();
renderAll();

// Keep avatars and live status fresh while the app is open.
setInterval(() => {
  for (const entry of state.channels) refreshChannelInfo(entry.name);
}, INFO_REFRESH_MS);
