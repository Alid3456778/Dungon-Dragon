// transports:['polling'] deliberately skips the WebSocket upgrade attempt
// entirely. On some networks (antivirus/proxy software that inspects and
// mangles local traffic), that upgrade fails with "Invalid frame header",
// which can destabilize the connection mid-game. Long-polling is slightly
// higher latency but far more reliable in those environments.
const socket = io({ transports: ["polling"] });

let myId = null;
let roomCode = null;
let isHost = false;
let peer = null;
let localStream = null;
const calls = new Map(); // socketId -> MediaConnection
const peerIdToSocketId = new Map();

// A stable identity that survives a socket reconnect (new socket.id), so a
// dropped/re-established connection doesn't strand a claimed turn, a
// character pick, or host status. Persisted so it also survives a refresh.
const SESSION_ID = (() => {
  try {
    let id = localStorage.getItem("dnd_session_id");
    if (!id) {
      id = (crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2)}`);
      localStorage.setItem("dnd_session_id", id);
    }
    return id;
  } catch (e) {
    // localStorage unavailable (privacy mode etc.) — fall back to per-tab only
    return crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  }
})();

function saveRoomCode(code) {
  roomCode = code;
  try { localStorage.setItem("dnd_room_code", code || ""); } catch (e) {}
}
function clearSavedRoom() {
  roomCode = null;
  try { localStorage.removeItem("dnd_room_code"); } catch (e) {}
}
// Restore a room code left over from before a page refresh, so the very
// first "connect" below can attempt to rejoin it too — not just later
// reconnects within the same page load.
try {
  const savedCode = localStorage.getItem("dnd_room_code");
  if (savedCode) roomCode = savedCode;
} catch (e) {}

socket.on("connect", () => {
  if (roomCode) {
    // Either a reconnect mid-session, or a fresh page load that remembers
    // a room from before a refresh — either way, reclaim our seat instead
    // of leaving the UI stuck or dropping back to the landing screen.
    socket.emit("rejoin-room", { roomCode, sessionId: SESSION_ID }, (res) => {
      if (!res || !res.ok) {
        clearSavedRoom();
        showScreen("#screen-landing");
        return;
      }
      myId = res.playerId;
      if (res.phase === "lobby") {
        showScreen("#screen-lobby");
      } else if (res.phase === "selecting") {
        latestPool = res.characters;
        showScreen("#screen-character-select");
        renderCharacterPool(res.characters);
      } else if (res.phase === "playing") {
        showScreen("#screen-game");
        currentParty = res.party || [];
        renderCharacterCard(res.yourCharacter);
        updatePartySidebar(res.party);
        renderMap(res.map);
        $("#story-log").innerHTML = "";
        (res.log || []).forEach((entry) => addLogEntry(entry.speakerName, entry.text, entry.speakerName === "DM"));
        if (res.turnClaimedBy === myId) {
          turnIdle().classList.add("hidden");
          turnActive().classList.remove("hidden");
        } else {
          turnIdle().classList.remove("hidden");
          turnActive().classList.add("hidden");
          $("#btn-claim-turn").disabled = !!res.turnClaimedBy;
        }
      }
      toast("Reconnected.");
    });
  }
});

// ---------- small helpers ----------
function $(sel) { return document.querySelector(sel); }
function showScreen(id) {
  document.querySelectorAll(".screen").forEach((s) => s.classList.remove("active"));
  $(id).classList.add("active");
}
function toast(msg) {
  const el = $("#toast");
  el.textContent = msg;
  el.classList.remove("hidden");
  clearTimeout(toast._t);
  toast._t = setTimeout(() => el.classList.add("hidden"), 4000);
}

// ---------- generic modal system (instructions + rule book) ----------
function openModal(name) {
  $(`#${name}-modal`).classList.add("open");
  $(`#${name}-backdrop`).classList.add("open");
}
function closeModal(name) {
  $(`#${name}-modal`).classList.remove("open");
  $(`#${name}-backdrop`).classList.remove("open");
  if (name === "instructions") {
    try { localStorage.setItem("dnd_seen_instructions", "1"); } catch (e) {}
  }
}
document.querySelectorAll(".js-close-modal").forEach((btn) => {
  btn.addEventListener("click", () => closeModal(btn.dataset.modal));
});
$("#instructions-backdrop").addEventListener("click", () => closeModal("instructions"));
$("#rulebook-backdrop").addEventListener("click", () => closeModal("rulebook"));
$("#btn-help").addEventListener("click", () => openModal("instructions"));
$("#btn-rulebook-fab").addEventListener("click", () => openModal("rulebook"));
const openRulebookLink = $("#btn-open-rulebook");
if (openRulebookLink) openRulebookLink.addEventListener("click", () => openModal("rulebook"));
document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape") return;
  closeModal("instructions");
  closeModal("rulebook");
});
try {
  if (!localStorage.getItem("dnd_seen_instructions")) openModal("instructions");
} catch (e) {
  openModal("instructions");
}

// ---------- landing screen ----------
$("#btn-create").addEventListener("click", () => {
  const name = $("#input-name").value.trim();
  if (!name) return toast("Enter your name first.");
  socket.emit("create-room", { name, sessionId: SESSION_ID }, (res) => {
    if (!res.ok) return toast(res.error || "Could not create room.");
    myId = res.playerId;
    saveRoomCode(res.roomCode);
    isHost = true;
    $("#lobby-room-code").textContent = roomCode;
    $("#btn-start-game").classList.remove("hidden");
    $("#lobby-wait-msg").classList.add("hidden");
    showScreen("#screen-lobby");
  });
});

$("#btn-join").addEventListener("click", () => {
  const name = $("#input-name").value.trim();
  const code = $("#input-code").value.trim().toUpperCase();
  if (!name) return toast("Enter your name first.");
  if (!code) return toast("Enter a room code.");
  socket.emit("join-room", { name, roomCode: code, sessionId: SESSION_ID }, (res) => {
    if (!res.ok) return toast(res.error || "Could not join room.");
    myId = res.playerId;
    saveRoomCode(res.roomCode);
    isHost = false;
    $("#lobby-room-code").textContent = roomCode;
    showScreen("#screen-lobby");
  });
});

// ---------- lobby / room updates ----------
socket.on("room-update", (state) => {
  isHost = state.hostId === myId;
  $("#btn-start-game").classList.toggle("hidden", !isHost || state.started);
  $("#genre-select").classList.toggle("hidden", !isHost || state.started);
  $("#lobby-wait-msg").classList.toggle("hidden", isHost);

  const list = $("#lobby-players");
  list.innerHTML = "";
  state.players.forEach((p) => {
    const li = document.createElement("li");
    li.innerHTML = `<span>${escapeHtml(p.name)}</span>` + (p.id === state.hostId ? `<span class="tag">HOST</span>` : "");
    list.appendChild(li);
  });

  const partyList = $("#party-list");
  if (partyList) {
    partyList.innerHTML = "";
    state.players.forEach((p) => {
      const li = document.createElement("li");
      const icon = p.character ? getClassIcon(p.character.charClass) : "";
      const charLabel = p.character ? `${escapeHtml(p.character.name)} · ${escapeHtml(p.character.charClass)}` : "—";
      li.innerHTML = `<span>${icon} ${escapeHtml(p.name)}</span><span class="tag">${charLabel}</span>`;
      partyList.appendChild(li);
    });
  }
});

// ---------- genre selector (host only) ----------
let selectedGenre = "fantasy";
document.querySelectorAll(".genre-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    document.querySelectorAll(".genre-btn").forEach((b) => b.classList.remove("active"));
    btn.classList.add("active");
    selectedGenre = btn.dataset.genre;
  });
});

$("#btn-start-game").addEventListener("click", () => {
  $("#btn-start-game").disabled = true;
  $("#btn-start-game").textContent = "Summoning characters…";
  socket.emit("start-character-select", { genre: selectedGenre }, (res) => {
    $("#btn-start-game").disabled = false;
    $("#btn-start-game").textContent = "Choose Characters";
    if (!res.ok) toast(res.error || "Failed to generate characters.");
  });
});

// ---------- character selection screen ----------
let latestPool = [];
socket.on("character-select-started", ({ characters }) => {
  latestPool = characters;
  showScreen("#screen-character-select");
  renderCharacterPool(characters);
});
socket.on("character-pool-update", ({ characters }) => {
  latestPool = characters;
  renderCharacterPool(characters);
});

function renderCharacterPool(characters) {
  const grid = $("#character-grid");
  grid.innerHTML = "";
  let myPickIndex = -1;
  let allTaken = true;

  characters.forEach((c, i) => {
    if (c.takenBy === myId) myPickIndex = i;
    if (!c.takenBy) allTaken = false;

    const card = document.createElement("div");
    card.className = "character-option";
    if (c.takenBy === myId) card.classList.add("taken-by-me");
    else if (c.takenBy) card.classList.add("taken-by-other");

    const avatarBox = document.createElement("div");
    avatarBox.className = "avatar-box";
    card.innerHTML = `
      <div class="avatar-box"></div>
      <div class="opt-name">${escapeHtml(c.name)}</div>
      <div class="opt-class">${escapeHtml(c.charClass)}</div>
      <div class="opt-backstory">${escapeHtml(c.backstory)}</div>
    `;
    renderPortraitInto(card.querySelector(".avatar-box"), c.charClass, 90);

    const btn = document.createElement("button");
    btn.className = "btn " + (c.takenBy === myId ? "btn-primary" : "btn-secondary");
    if (c.takenBy === myId) btn.textContent = "Your Pick ✓";
    else if (c.takenBy) btn.textContent = "Taken";
    else btn.textContent = "Choose";
    btn.disabled = !!(c.takenBy && c.takenBy !== myId);
    btn.addEventListener("click", () => {
      socket.emit("pick-character", { index: i }, (res) => {
        if (!res.ok) toast(res.error || "Could not pick that character.");
      });
    });
    card.appendChild(btn);
    grid.appendChild(card);
  });

  $("#btn-confirm-start").classList.toggle("hidden", !isHost);
  $("#select-wait-msg").classList.toggle("hidden", isHost);
  $("#select-status").textContent =
    myPickIndex >= 0 ? "You're set. Waiting on the rest of the party…" : "Pick a character to join the adventure.";
}

$("#btn-confirm-start").addEventListener("click", () => {
  $("#btn-confirm-start").disabled = true;
  $("#btn-confirm-start").textContent = "Summoning the story…";
  socket.emit("confirm-start", {}, (res) => {
    $("#btn-confirm-start").disabled = false;
    $("#btn-confirm-start").textContent = "Begin the Adventure";
    if (!res.ok) toast(res.error || "Not everyone has picked a character yet.");
  });
});

socket.on("game-started", ({ sceneIntro, yourCharacter, party, map }) => {
  showScreen("#screen-game");
  currentParty = party || [];
  renderCharacterCard(yourCharacter);
  addLogEntry("DM", sceneIntro, true);
  updatePartySidebar(party);
  renderMap(map);
});

function updatePartySidebar(party) {
  const partyList = $("#party-list");
  partyList.innerHTML = "";
  party.forEach((p) => {
    const li = document.createElement("li");
    const icon = getClassIcon(p.charClass);
    li.innerHTML = `<span>${icon} ${escapeHtml(p.name)}</span><span class="tag">${escapeHtml(p.charName || "")}</span>`;
    partyList.appendChild(li);
  });
}

function renderCharacterCard(character) {
  if (!character) return;
  const card = $("#my-character-card");
  card.innerHTML = `
    <div class="char-avatar"></div>
    <div class="char-name">${escapeHtml(character.name)}</div>
    <div class="char-class">${escapeHtml(character.charClass)}</div>
    <div class="char-backstory">${escapeHtml(character.backstory)}</div>
    <div class="char-abilities">${(character.abilities || []).map((a) => `<span>${escapeHtml(a)}</span>`).join("")}</div>
  `;
  renderPortraitInto(card.querySelector(".char-avatar"), character.charClass, 96);

  const toggleAvatar = $("#sidebar-toggle-avatar");
  if (toggleAvatar) renderPortraitInto(toggleAvatar, character.charClass, 52);
}

// ---------- floating sidebar (character + party) ----------
function setSidebarOpen(open) {
  $("#sidebar-panel").classList.toggle("open", open);
  $("#sidebar-backdrop").classList.toggle("open", open);
}
$("#btn-sidebar-toggle").addEventListener("click", () => {
  setSidebarOpen(!$("#sidebar-panel").classList.contains("open"));
});
$("#sidebar-backdrop").addEventListener("click", () => setSidebarOpen(false));
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") setSidebarOpen(false);
});

// ---------- story log ----------
function addLogEntry(speaker, text, isDm) {
  const log = $("#story-log");
  const div = document.createElement("div");
  div.className = "log-entry " + (isDm ? "dm" : "player");
  div.innerHTML = `<span class="speaker">${escapeHtml(speaker)}${isDm ? "" : " does:"}</span><span class="text">${escapeHtml(text)}</span>`;
  log.appendChild(div);
  log.scrollTop = log.scrollHeight;
}

// ---------- character "figurine" icons ----------
// Simple, reliable, zero-network-dependency stand-ins for a class portrait.
// Matched by keyword against whatever class name the AI invents.
const CLASS_ICONS = [
  { keywords: ["warrior", "fighter", "knight", "soldier"], icon: "⚔️" },
  { keywords: ["barbarian", "berserker"], icon: "🪓" },
  { keywords: ["mage", "wizard", "sorcer", "arcane"], icon: "🔮" },
  { keywords: ["necro", "warlock", "death"], icon: "💀" },
  { keywords: ["cleric", "priest", "healer", "paladin", "holy"], icon: "✨" },
  { keywords: ["rogue", "thief", "assassin", "shadow"], icon: "🗡️" },
  { keywords: ["ranger", "hunter", "archer"], icon: "🏹" },
  { keywords: ["bard", "singer", "minstrel"], icon: "🎵" },
  { keywords: ["druid", "shapeshift", "nature"], icon: "🍃" },
  { keywords: ["monk", "martial"], icon: "👊" },
  { keywords: ["dragon"], icon: "🐉" },
];
function getClassIcon(charClass) {
  const c = (charClass || "").toLowerCase();
  const match = CLASS_ICONS.find((entry) => entry.keywords.some((k) => c.includes(k)));
  return match ? match.icon : "🧙";
}

// ---------- painted-portrait "figurine" cards (procedural SVG, fixed style library) ----------
const PORTRAIT_STYLES = [
  { keywords: ["warrior", "fighter", "knight", "soldier"], key: "warrior", bg: ["#5a4326", "#241a10"], accent: "#c9a227", silhouette: "#171310", headwear: "helm" },
  { keywords: ["barbarian", "berserker"], key: "barbarian", bg: ["#6b2a20", "#26100b"], accent: "#e0763a", silhouette: "#171310", headwear: "fur" },
  { keywords: ["mage", "wizard", "sorcer", "arcane"], key: "mage", bg: ["#332259", "#150f26"], accent: "#9b82e6", silhouette: "#141019", headwear: "hood-point" },
  { keywords: ["necro", "warlock", "death"], key: "necro", bg: ["#20241f", "#0a0c0a"], accent: "#7fdc7f", silhouette: "#0e100e", headwear: "hood-point" },
  { keywords: ["cleric", "priest", "healer", "paladin", "holy"], key: "cleric", bg: ["#5a4a17", "#26200a"], accent: "#f0d878", silhouette: "#1c1710", headwear: "halo" },
  { keywords: ["rogue", "thief", "assassin", "shadow"], key: "rogue", bg: ["#242430", "#0c0c12"], accent: "#9797bd", silhouette: "#101014", headwear: "hood-round" },
  { keywords: ["ranger", "hunter", "archer"], key: "ranger", bg: ["#264a26", "#0f1f0f"], accent: "#8fce6a", silhouette: "#12190f", headwear: "hood-round" },
  { keywords: ["bard", "singer", "minstrel"], key: "bard", bg: ["#4a2650", "#1f0f24"], accent: "#e08fe0", silhouette: "#17101a", headwear: "feather-cap" },
  { keywords: ["druid", "shapeshift", "nature"], key: "druid", bg: ["#2a4a2a", "#0f1f0f"], accent: "#a0d060", silhouette: "#121a10", headwear: "leaf-circlet" },
  { keywords: ["monk", "martial"], key: "monk", bg: ["#4a3f2a", "#1f1a10"], accent: "#e0c080", silhouette: "#191510", headwear: "none" },
  // --- modern / noir setting ---
  { keywords: ["detective", "investigator", "sleuth", "inspector", "private eye"], key: "detective", bg: ["#3a3f47", "#151a1f"], accent: "#d9c48a", silhouette: "#12151a", headwear: "fedora" },
  { keywords: ["hacker", "coder", "technomancer"], key: "hacker", bg: ["#0f2d2b", "#050f0e"], accent: "#5be8c9", silhouette: "#0a1413", headwear: "visor" },
  { keywords: ["agent", "spy", "operative"], key: "agent", bg: ["#2a2d33", "#0f1114"], accent: "#c7cbd1", silhouette: "#101114", headwear: "none" },
  { keywords: ["medic", "paramedic", "doctor", "nurse"], key: "medic", bg: ["#4a1f1f", "#1f0d0d"], accent: "#e8e8e8", silhouette: "#171010", headwear: "none" },
  { keywords: ["mercenary", "merc", "gunman", "soldier of fortune"], key: "mercenary", bg: ["#3a3c26", "#17180f"], accent: "#c98f3a", silhouette: "#141409", headwear: "helm" },
  { keywords: ["journalist", "reporter"], key: "journalist", bg: ["#4a3c1f", "#1f180d"], accent: "#e0d0a0", silhouette: "#171207", headwear: "cap" },
];
const GENERIC_PORTRAIT_STYLE = { key: "generic", bg: ["#3d3325", "#181410"], accent: "#c9a227", silhouette: "#131009", headwear: "none" };

function getPortraitStyle(charClass) {
  const c = (charClass || "").toLowerCase();
  return PORTRAIT_STYLES.find((s) => s.keywords.some((k) => c.includes(k))) || GENERIC_PORTRAIT_STYLE;
}

function buildPortraitSVG(charClass, size = 120) {
  const style = getPortraitStyle(charClass);
  const emblem = getClassIcon(charClass);
  let headwear = "";
  switch (style.headwear) {
    case "helm":
      headwear = `<path d="M -22,-40 Q 0,-62 22,-40 L 18,-30 Q 0,-46 -18,-30 Z" fill="${style.accent}" opacity="0.9"/><polygon points="0,-62 -4,-78 4,-78" fill="${style.accent}"/>`;
      break;
    case "fur":
      headwear = `<path d="M -30,-16 L -20,-38 L -10,-16 Z" fill="${style.accent}" opacity="0.9"/><path d="M 30,-16 L 20,-38 L 10,-16 Z" fill="${style.accent}" opacity="0.9"/>`;
      break;
    case "hood-point":
      headwear = `<path d="M -26,-28 Q 0,-80 26,-28 Q 0,-40 -26,-28 Z" fill="${style.silhouette}"/>`;
      break;
    case "hood-round":
      headwear = `<path d="M -26,-26 Q 0,-62 26,-26 Q 0,-36 -26,-26 Z" fill="${style.silhouette}"/>`;
      break;
    case "halo":
      headwear = `<ellipse cx="0" cy="-58" rx="18" ry="6" fill="none" stroke="${style.accent}" stroke-width="3" opacity="0.9"/>`;
      break;
    case "feather-cap":
      headwear = `<path d="M -14,-32 Q 0,-50 14,-32 Z" fill="${style.silhouette}"/><path d="M 10,-44 Q 28,-56 22,-28" stroke="${style.accent}" stroke-width="3" fill="none"/>`;
      break;
    case "leaf-circlet":
      headwear = `<circle cx="-14" cy="-36" r="4" fill="${style.accent}"/><circle cx="0" cy="-42" r="4" fill="${style.accent}"/><circle cx="14" cy="-36" r="4" fill="${style.accent}"/>`;
      break;
    case "fedora":
      headwear = `<path d="M -28,-30 Q 0,-24 28,-30 L 24,-24 Q 0,-30 -24,-24 Z" fill="${style.silhouette}"/><ellipse cx="0" cy="-32" rx="16" ry="10" fill="${style.silhouette}"/><rect x="-16" y="-34" width="32" height="4" fill="${style.accent}" opacity="0.8"/>`;
      break;
    case "visor":
      headwear = `<rect x="-20" y="-24" width="40" height="8" rx="3" fill="${style.accent}" opacity="0.85"/>`;
      break;
    case "cap":
      headwear = `<path d="M -20,-24 Q 0,-40 20,-24 Q 0,-32 -20,-24 Z" fill="${style.silhouette}"/><ellipse cx="14" cy="-22" rx="10" ry="3" fill="${style.silhouette}"/>`;
      break;
    default:
      headwear = "";
  }

  return `<svg viewBox="0 0 140 160" width="${size}" height="${Math.round((size * 160) / 140)}" xmlns="http://www.w3.org/2000/svg">
    <defs>
      <radialGradient id="pg-${style.key}" cx="50%" cy="32%" r="75%">
        <stop offset="0%" stop-color="${style.bg[0]}"/>
        <stop offset="100%" stop-color="${style.bg[1]}"/>
      </radialGradient>
    </defs>
    <rect x="2" y="2" width="136" height="156" rx="10" fill="url(#pg-${style.key})" stroke="${style.accent}" stroke-width="3"/>
    <rect x="7" y="7" width="126" height="146" rx="7" fill="none" stroke="${style.accent}" stroke-width="1" opacity="0.5"/>
    <g transform="translate(70,110)">
      <path d="M -40,50 Q -40,8 0,2 Q 40,8 40,50 Z" fill="${style.silhouette}"/>
      <circle cx="0" cy="-20" r="24" fill="${style.silhouette}"/>
      ${headwear}
    </g>
    <circle cx="116" cy="140" r="15" fill="${style.bg[1]}" stroke="${style.accent}" stroke-width="2"/>
    <text x="116" y="146" font-size="15" text-anchor="middle">${emblem}</text>
  </svg>`;
}

// ---------- battle map ----------
const MAP_COLS = 10;
const MAP_ROWS = 7;
const MONSTER_ICONS = [
  { keywords: ["goblin"], key: "goblin", icon: "👺" },
  { keywords: ["skeleton", "bone"], key: "skeleton", icon: "💀" },
  { keywords: ["zombie", "undead"], key: "zombie", icon: "🧟" },
  { keywords: ["spider"], key: "spider", icon: "🕷️" },
  { keywords: ["wolf"], key: "wolf", icon: "🐺" },
  { keywords: ["rat"], key: "rat", icon: "🐀" },
  { keywords: ["bandit", "thief", "enemy"], key: "bandit", icon: "🗡️" },
  { keywords: ["ooze", "slime"], key: "ooze", icon: "🟢" },
  { keywords: ["troll", "ogre", "giant"], key: "troll", icon: "👹" },
  { keywords: ["dragon"], key: "dragon", icon: "🐉" },
  { keywords: ["bat"], key: "bat", icon: "🦇" },
  { keywords: ["ghost", "spirit", "wraith"], key: "ghost", icon: "👻" },
  { keywords: ["snake", "serpent"], key: "snake", icon: "🐍" },
  { keywords: ["chest", "trap", "object", "door"], key: "chest", icon: "📦" },
  // --- modern / noir setting ---
  { keywords: ["gangster", "thug", "mobster", "goon"], key: "gangster", icon: "🕴️" },
  { keywords: ["cop", "police", "officer"], key: "cop", icon: "👮" },
  { keywords: ["hacker", "drone", "robot", "android"], key: "drone", icon: "🤖" },
  { keywords: ["car", "vehicle", "van"], key: "car", icon: "🚗" },
  { keywords: ["cultist", "cult"], key: "cultist", icon: "🕯️" },
  { keywords: ["informant", "witness", "civilian"], key: "informant", icon: "🧍" },
  { keywords: ["gun", "weapon", "pistol"], key: "gun", icon: "🔫" },
];
function getMonsterEntry(hint) {
  const c = (hint || "").toLowerCase();
  return MONSTER_ICONS.find((e) => e.keywords.some((k) => c.includes(k))) || { key: "generic", icon: "👹" };
}
function getMonsterIcon(hint) {
  return getMonsterEntry(hint).icon;
}

// ---------- custom-art-with-fallback ----------
// Tries a real image at /assets/portraits/<class-key>.png (or
// /assets/monsters/<monster-key>.png) first; if it's not there (404, e.g.
// nobody's added custom art yet), falls back to the procedural SVG /
// emoji so the game always renders something either way.
function renderPortraitInto(container, charClass, size) {
  if (!container) return;
  const style = getPortraitStyle(charClass);
  const img = new Image();
  img.alt = charClass || "character portrait";
  img.onload = () => {
    container.innerHTML = "";
    container.appendChild(img);
  };
  img.onerror = () => {
    container.innerHTML = buildPortraitSVG(charClass, size);
  };
  img.src = `/assets/portraits/${style.key}.png`;
}

function renderMonsterTokenInto(container, hint) {
  if (!container) return;
  const entry = getMonsterEntry(hint);
  const img = new Image();
  img.alt = hint || "monster";
  img.onload = () => {
    container.innerHTML = "";
    container.appendChild(img);
  };
  img.onerror = () => {
    container.textContent = entry.icon;
  };
  img.src = `/assets/monsters/${entry.key}.png`;
}

let currentParty = [];
function findPartyCharClass(id) {
  const match = currentParty.find((p) => p.charName === id || p.name === id);
  return match ? match.charClass : null;
}

function clamp(v, min, max) {
  return Math.max(min, Math.min(max, v));
}

function renderMap(entities) {
  const mapEl = $("#battle-map");
  if (!mapEl) return;
  mapEl.innerHTML = "";
  const cells = [];
  for (let y = 0; y < MAP_ROWS; y++) {
    for (let x = 0; x < MAP_COLS; x++) {
      const cell = document.createElement("div");
      cell.className = "map-cell";
      mapEl.appendChild(cell);
      cells.push(cell);
    }
  }
  (entities || []).forEach((e) => {
    const x = clamp(Math.round(e.x) || 0, 0, MAP_COLS - 1);
    const y = clamp(Math.round(e.y) || 0, 0, MAP_ROWS - 1);
    const cell = cells[y * MAP_COLS + x];
    if (!cell) return;
    const token = document.createElement("div");
    token.title = e.name || e.id;
    if (e.type === "player") {
      token.className = "token token-player";
      renderPortraitInto(token, findPartyCharClass(e.id) || e.symbolHint, 32);
    } else {
      token.className = "token token-monster";
      renderMonsterTokenInto(token, e.symbolHint || e.name);
    }
    cell.appendChild(token);
  });
}

function escapeHtml(str) {
  const d = document.createElement("div");
  d.textContent = str ?? "";
  return d.innerHTML;
}

// ---------- turn-taking ----------
const turnIdle = () => $("#turn-idle");
const turnActive = () => $("#turn-active");

$("#btn-claim-turn").addEventListener("click", () => {
  socket.emit("claim-turn", {}, (res) => {
    if (!res.ok) toast(res.error || "Could not claim the turn.");
  });
});

$("#btn-release-turn").addEventListener("click", () => {
  socket.emit("release-turn", {}, (res) => {
    if (!res || !res.ok) toast((res && res.error) || "Could not give up the turn — try again.");
  });
});

$("#btn-submit-action").addEventListener("click", () => {
  const text = $("#action-input").value.trim();
  if (!text) return toast("Write what your character does first.");
  $("#btn-submit-action").disabled = true;
  socket.emit("submit-action", { text }, (res) => {
    $("#btn-submit-action").disabled = false;
    if (!res.ok) toast(res.error || "The DM failed to respond.");
    else $("#action-input").value = "";
  });
});

socket.on("turn-claimed", ({ playerId, name }) => {
  turnIdle().classList.toggle("hidden", playerId === myId);
  turnActive().classList.toggle("hidden", playerId !== myId);
  $("#btn-claim-turn").disabled = true;
  $("#turn-status").textContent = playerId === myId ? "It's your move." : `${name} is deciding the party's next move…`;
});

socket.on("turn-released", () => {
  turnIdle().classList.remove("hidden");
  turnActive().classList.add("hidden");
  $("#btn-claim-turn").disabled = false;
  $("#turn-status").textContent = "";
});

socket.on("dm-response", ({ actingPlayerName, actionText, narration, gameOver, map }) => {
  addLogEntry(actingPlayerName, actionText, false);
  addLogEntry("DM", narration, true);
  renderMap(map);
  if (gameOver) {
    toast("The adventure has concluded!");
    $("#btn-claim-turn").disabled = true;
  }
});

// =====================================================
// Voice chat (WebRTC mesh via PeerJS)
// Kept fully decoupled from game logic: if voice fails,
// the game still works via text actions.
// =====================================================
async function enableVoice() {
  try {
    localStream = await navigator.mediaDevices.getUserMedia({ audio: true });
  } catch (e) {
    toast("Microphone permission denied or unavailable. You can still play using text.");
    return;
  }

  peer = new Peer(undefined, {
    host: window.location.hostname,
    port: window.location.port || (window.location.protocol === "https:" ? 443 : 80),
    path: "/peerjs",
    secure: window.location.protocol === "https:",
  });

  peer.on("open", (peerId) => {
    socket.emit("peer-ready", { peerId });
  });

  peer.on("call", (call) => {
    call.answer(localStream);
    call.on("stream", (remoteStream) => attachAudio(call.peer, remoteStream));
    calls.set(call.peer, call);
  });

  peer.on("error", (err) => {
    console.error("Peer error:", err);
  });

  document.querySelectorAll("#btn-enable-voice, #btn-mute, #btn-mute-game").forEach((b) => b && b.classList.remove("hidden"));
  $("#btn-enable-voice").textContent = "🎙 Voice Chat Enabled";
  $("#btn-enable-voice").disabled = true;
}

$("#btn-enable-voice").addEventListener("click", enableVoice);

function toggleMute() {
  if (!localStream) return;
  const track = localStream.getAudioTracks()[0];
  if (!track) return;
  track.enabled = !track.enabled;
  const label = track.enabled ? "Mute" : "Unmute";
  $("#btn-mute").textContent = label;
  $("#btn-mute-game").textContent = label;
}
$("#btn-mute").addEventListener("click", toggleMute);
$("#btn-mute-game").addEventListener("click", toggleMute);

socket.on("peer-joined", ({ peerId, socketId }) => {
  peerIdToSocketId.set(peerId, socketId);
  if (!peer || !localStream) return; // we haven't enabled voice ourselves yet
  const call = peer.call(peerId, localStream);
  if (!call) return;
  call.on("stream", (remoteStream) => attachAudio(peerId, remoteStream));
  calls.set(peerId, call);
});

socket.on("peer-left", ({ socketId }) => {
  for (const [peerId, sId] of peerIdToSocketId.entries()) {
    if (sId === socketId) {
      const call = calls.get(peerId);
      if (call) call.close();
      calls.delete(peerId);
      removeAudio(peerId);
    }
  }
});

function attachAudio(peerId, stream) {
  removeAudio(peerId);
  const audio = document.createElement("audio");
  audio.id = "audio-" + peerId;
  audio.autoplay = true;
  audio.srcObject = stream;
  $("#audio-container").appendChild(audio);
}
function removeAudio(peerId) {
  const el = document.getElementById("audio-" + peerId);
  if (el) el.remove();
}

// =====================================================
// Battle map zoom / pan (mouse wheel, drag, touch pinch)
// =====================================================
const MAP_MIN_SCALE = 1;
const MAP_MAX_SCALE = 3;
let mapScale = 1;
let mapPanX = 0;
let mapPanY = 0;

function applyMapTransform() {
  const el = $("#battle-map");
  if (!el) return;
  el.style.transform = `translate(${mapPanX}px, ${mapPanY}px) scale(${mapScale})`;
}

function setMapScale(newScale) {
  mapScale = clamp(newScale, MAP_MIN_SCALE, MAP_MAX_SCALE);
  if (mapScale === MAP_MIN_SCALE) {
    mapPanX = 0;
    mapPanY = 0;
  }
  applyMapTransform();
}

function resetMapView() {
  mapScale = 1;
  mapPanX = 0;
  mapPanY = 0;
  applyMapTransform();
}

function getTouchDist(touches) {
  const dx = touches[0].clientX - touches[1].clientX;
  const dy = touches[0].clientY - touches[1].clientY;
  return Math.sqrt(dx * dx + dy * dy);
}

function setupMapZoomPan() {
  const frame = $(".battle-map-frame");
  if (!frame) return;

  frame.addEventListener(
    "wheel",
    (e) => {
      e.preventDefault();
      setMapScale(mapScale - e.deltaY * 0.0015);
    },
    { passive: false }
  );

  // mouse drag pan (only meaningful once zoomed in)
  let dragging = false;
  let lastX = 0;
  let lastY = 0;
  frame.addEventListener("mousedown", (e) => {
    if (mapScale <= MAP_MIN_SCALE) return;
    dragging = true;
    lastX = e.clientX;
    lastY = e.clientY;
  });
  window.addEventListener("mousemove", (e) => {
    if (!dragging) return;
    mapPanX += e.clientX - lastX;
    mapPanY += e.clientY - lastY;
    lastX = e.clientX;
    lastY = e.clientY;
    applyMapTransform();
  });
  window.addEventListener("mouseup", () => {
    dragging = false;
  });

  // touch pinch-to-zoom + single-finger pan
  let touchStartDist = null;
  let touchStartScale = 1;
  let singleTouchPan = false;
  let lastTouchX = 0;
  let lastTouchY = 0;

  frame.addEventListener(
    "touchstart",
    (e) => {
      if (e.touches.length === 2) {
        touchStartDist = getTouchDist(e.touches);
        touchStartScale = mapScale;
        singleTouchPan = false;
      } else if (e.touches.length === 1 && mapScale > MAP_MIN_SCALE) {
        singleTouchPan = true;
        lastTouchX = e.touches[0].clientX;
        lastTouchY = e.touches[0].clientY;
      }
    },
    { passive: true }
  );

  frame.addEventListener(
    "touchmove",
    (e) => {
      if (e.touches.length === 2 && touchStartDist) {
        e.preventDefault();
        const dist = getTouchDist(e.touches);
        setMapScale(touchStartScale * (dist / touchStartDist));
      } else if (singleTouchPan && e.touches.length === 1) {
        e.preventDefault();
        const dx = e.touches[0].clientX - lastTouchX;
        const dy = e.touches[0].clientY - lastTouchY;
        mapPanX += dx;
        mapPanY += dy;
        lastTouchX = e.touches[0].clientX;
        lastTouchY = e.touches[0].clientY;
        applyMapTransform();
      }
    },
    { passive: false }
  );

  frame.addEventListener("touchend", () => {
    touchStartDist = null;
    singleTouchPan = false;
  });

  frame.addEventListener("dblclick", resetMapView);

  $("#btn-map-zoom-in").addEventListener("click", () => setMapScale(mapScale + 0.4));
  $("#btn-map-zoom-out").addEventListener("click", () => setMapScale(mapScale - 0.4));
  $("#btn-map-zoom-reset").addEventListener("click", resetMapView);
}
setupMapZoomPan();
