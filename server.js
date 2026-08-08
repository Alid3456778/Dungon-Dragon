require("dotenv").config();
const express = require("express");
const http = require("http");
const path = require("path");
const { Server } = require("socket.io");
const { ExpressPeerServer } = require("peer");

const PORT = process.env.PORT || 3000;
const GEMINI_API_KEY = process.env.GEMINI_API_KEY;
const GEMINI_URL =
  "https://generativelanguage.googleapis.com/v1beta/models/gemini-flash-latest:generateContent";

if (!GEMINI_API_KEY) {
  console.warn(
    "\n⚠️  WARNING: GEMINI_API_KEY is not set. Copy .env.example to .env and add your key.\n"
  );
}

const app = express();
const server = http.createServer(app);
// perMessageDeflate disabled: WebSocket compression is a common cause of
// "Invalid frame header" errors when antivirus/proxy software inspects
// local traffic and mishandles compressed frames.
const io = new Server(server, { perMessageDeflate: false });

app.use(express.static(path.join(__dirname, "public")));

// --- WebRTC signaling server (for voice chat mesh) ---
// IMPORTANT: path here must be "/" because we already mount the whole
// server under "/peerjs" below. Setting path to "/peerjs" AGAIN here
// double-nests it to "/peerjs/peerjs/..." which 404s against the client
// (which correctly requests "/peerjs/...").
const peerServer = ExpressPeerServer(server, { path: "/" });
app.use("/peerjs", peerServer);

// =====================================================
// In-memory room store
//
// Ownership of things a player can hold (turn, character pick, host status)
// is tracked by a stable, client-generated SESSION ID rather than the raw
// socket.id. socket.id changes every time a socket reconnects (which can
// happen from an ordinary network blip or a WebSocket upgrade hiccup) — if
// ownership were tied to socket.id, a reconnect would silently invalidate a
// player's claimed turn/host status/character pick with no error shown,
// which is exactly the "stuck, nothing happens when I click" failure mode.
//
// rooms: Map<roomCode, Room>
// Room = {
//   code, hostId (current live socket id), hostSessionId,
//   phase: "lobby" | "selecting" | "playing", started,
//   players: Map<socketId, { id, sessionId, name, peerId, character, connected }>,
//   log: [{ speakerName, text }],
//   turnClaimedBySession: sessionId | null,
//   characterPool: [{ name, charClass, backstory, abilities, takenBySession }],
//   mapEntities: [...],
// }
// =====================================================
const rooms = new Map();
const DISCONNECT_GRACE_MS = 30000;

function makeRoomCode() {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // no ambiguous chars
  let code;
  do {
    code = Array.from({ length: 5 }, () => chars[Math.floor(Math.random() * chars.length)]).join("");
  } while (rooms.has(code));
  return code;
}

function findPlayerBySession(room, sessionId) {
  for (const [socketId, player] of room.players.entries()) {
    if (player.sessionId === sessionId) return { socketId, player };
  }
  return null;
}

// Turns internal sessionId-based ownership into the current live socket id,
// which is what the client actually compares against (myId). This means the
// client never needs to know sessionIds exist at all.
function currentTurnClaimedBy(room) {
  if (!room.turnClaimedBySession) return null;
  const found = findPlayerBySession(room, room.turnClaimedBySession);
  return found ? found.socketId : null;
}

function publicCharacterPool(room) {
  return room.characterPool.map((c) => {
    const found = c.takenBySession ? findPlayerBySession(room, c.takenBySession) : null;
    return { ...c, takenBy: found ? found.socketId : null };
  });
}

function roomPublicState(room) {
  return {
    roomCode: room.code,
    hostId: room.hostId,
    started: room.started,
    turnClaimedBy: currentTurnClaimedBy(room),
    players: Array.from(room.players.values())
      .filter((p) => p.connected)
      .map((p) => ({
        id: p.id,
        name: p.name,
        hasPeer: !!p.peerId,
        character: p.character ? { name: p.character.name, charClass: p.character.charClass } : null,
      })),
  };
}

function broadcastRoom(room) {
  io.to(room.code).emit("room-update", roomPublicState(room));
}

// =====================================================
// Gemini helper — uses responseSchema so we always get
// back valid, predictable JSON instead of free-form text
// that could fail to parse.
// =====================================================
async function callGemini({ systemInstruction, userText, schema }) {
  const body = {
    system_instruction: { parts: [{ text: systemInstruction }] },
    contents: [{ role: "user", parts: [{ text: userText }] }],
    generationConfig: {
      responseMimeType: "application/json",
      responseSchema: schema,
      temperature: 0.9,
    },
  };

  const res = await fetch(GEMINI_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-goog-api-key": GEMINI_API_KEY,
    },
    body: JSON.stringify(body),
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw new Error(`Gemini API error ${res.status}: ${errText.slice(0, 300)}`);
  }

  const data = await res.json();
  const text = data?.candidates?.[0]?.content?.parts?.[0]?.text;
  if (!text) throw new Error("Gemini returned no content.");

  try {
    return JSON.parse(text);
  } catch (e) {
    throw new Error("Gemini returned malformed JSON: " + text.slice(0, 200));
  }
}

const MAP_ENTITY_SCHEMA = {
  type: "OBJECT",
  properties: {
    id: { type: "STRING" },
    name: { type: "STRING" },
    type: { type: "STRING" }, // "player" | "monster" | "npc" | "object"
    x: { type: "INTEGER" },
    y: { type: "INTEGER" },
    symbolHint: { type: "STRING" },
  },
  required: ["id", "name", "type", "x", "y"],
};
const MAP_SCHEMA = {
  type: "OBJECT",
  properties: { entities: { type: "ARRAY", items: MAP_ENTITY_SCHEMA } },
  required: ["entities"],
};
const CHARACTER_ITEM_SCHEMA = {
  type: "OBJECT",
  properties: {
    name: { type: "STRING" },
    charClass: { type: "STRING" },
    backstory: { type: "STRING" },
    abilities: { type: "ARRAY", items: { type: "STRING" } },
  },
  required: ["name", "charClass", "backstory", "abilities"],
};

// Phase 1: generate a pool of character options for players to pick from.
const CHARACTER_POOL_SCHEMA = {
  type: "OBJECT",
  properties: { characters: { type: "ARRAY", items: CHARACTER_ITEM_SCHEMA } },
  required: ["characters"],
};

// Phase 2: once everyone has picked, generate the opening scene + initial map.
const SCENE_SCHEMA = {
  type: "OBJECT",
  properties: { sceneIntro: { type: "STRING" }, map: MAP_SCHEMA },
  required: ["sceneIntro", "map"],
};

const NARRATION_SCHEMA = {
  type: "OBJECT",
  properties: {
    narration: { type: "STRING" },
    gameOver: { type: "BOOLEAN" },
    map: MAP_SCHEMA,
  },
  required: ["narration", "map"],
};

const MAP_COLS = 10;
const MAP_ROWS = 7;

function clampInt(v, min, max) {
  const n = Math.round(Number(v));
  if (Number.isNaN(n)) return min;
  return Math.max(min, Math.min(max, n));
}

// De-duplicates by tile so two entities never render on top of each other,
// and clamps every coordinate into the fixed grid regardless of what the
// AI returned — the map should never crash the client no matter what.
function sanitizeMapEntities(rawEntities) {
  const seenTiles = new Set();
  const out = [];
  for (const e of rawEntities || []) {
    if (!e || !e.id) continue;
    let x = clampInt(e.x, 0, MAP_COLS - 1);
    let y = clampInt(e.y, 0, MAP_ROWS - 1);
    let key = `${x},${y}`;
    let attempts = 0;
    while (seenTiles.has(key) && attempts < MAP_COLS * MAP_ROWS) {
      x = (x + 1) % MAP_COLS;
      if (x === 0) y = (y + 1) % MAP_ROWS;
      key = `${x},${y}`;
      attempts++;
    }
    seenTiles.add(key);
    out.push({
      id: String(e.id).slice(0, 40),
      name: String(e.name || e.id).slice(0, 40),
      type: ["player", "monster", "npc", "object"].includes(e.type) ? e.type : "npc",
      x,
      y,
      symbolHint: String(e.symbolHint || "").slice(0, 30),
    });
  }
  return out;
}

function partyInfoText(room) {
  return Array.from(room.players.values())
    .filter((p) => p.character)
    .map((p) => `${p.name} plays ${p.character.name} (${p.character.charClass})`)
    .join("; ");
}

function partyForClient(room) {
  return Array.from(room.players.values())
    .filter((p) => p.connected)
    .map((p) => ({ id: p.id, name: p.name, charName: p.character?.name, charClass: p.character?.charClass }));
}

const VALID_GENRES = new Set(["fantasy", "modern", "mixed"]);
function genreFlavorText(genre) {
  switch (genre) {
    case "modern":
      return "Setting: a modern-day noir crime/detective thriller — rain-slicked city streets, private investigators, corrupt cops, hackers, mercenaries, shadowy conspiracies. No swords-and-sorcery fantasy elements; keep it grounded in a modern urban world.";
    case "mixed":
      return "Setting: invent your own genre blend that mixes classic swords-and-sorcery fantasy with sleek modern/noir detective elements (e.g. a wizard who also works as a private eye, magic in a neon-lit city, an ancient relic smuggled through a modern crime syndicate). Pick one consistent take on this blend and stick with it for the whole session.";
    case "fantasy":
    default:
      return "Setting: classic sword-and-sorcery high fantasy — knights, wizards, dungeons, and monsters, in the style of old-school tabletop D&D.";
  }
}

// =====================================================
// Socket.io — game logic
// =====================================================
io.on("connection", (socket) => {
  socket.on("create-room", ({ name, sessionId }, ack) => {
    try {
      if (!sessionId) return ack?.({ ok: false, error: "Missing session id." });
      const code = makeRoomCode();
      const room = {
        code,
        hostId: socket.id,
        hostSessionId: sessionId,
        phase: "lobby", // "lobby" | "selecting" | "playing"
        started: false,
        genre: "fantasy",
        players: new Map(),
        log: [],
        turnClaimedBySession: null,
        mapEntities: [],
        characterPool: [], // [{ name, charClass, backstory, abilities, takenBySession }]
      };
      room.players.set(socket.id, {
        id: socket.id,
        sessionId,
        name: name?.trim() || "Player",
        peerId: null,
        character: null,
        connected: true,
      });
      rooms.set(code, room);
      socket.join(code);
      socket.data.roomCode = code;
      socket.data.sessionId = sessionId;
      ack?.({ ok: true, roomCode: code, playerId: socket.id });
      broadcastRoom(room);
    } catch (e) {
      ack?.({ ok: false, error: "Could not create room." });
    }
  });

  socket.on("join-room", ({ name, roomCode, sessionId }, ack) => {
    if (!sessionId) return ack?.({ ok: false, error: "Missing session id." });
    const code = (roomCode || "").trim().toUpperCase();
    const room = rooms.get(code);
    if (!room) return ack?.({ ok: false, error: "Room not found." });
    if (room.started) return ack?.({ ok: false, error: "Game already started." });

    room.players.set(socket.id, {
      id: socket.id,
      sessionId,
      name: name?.trim() || "Player",
      peerId: null,
      character: null,
      connected: true,
    });
    socket.join(code);
    socket.data.roomCode = code;
    socket.data.sessionId = sessionId;
    ack?.({ ok: true, roomCode: code, playerId: socket.id });
    broadcastRoom(room);
    if (room.phase === "selecting") {
      socket.emit("character-select-started", { characters: publicCharacterPool(room) });
    }
  });

  // Reclaims an existing player slot after a reconnect, using the sessionId
  // the client has kept since it first joined. This is what actually fixes
  // "my turn got stuck" after any connection hiccup — same session, new
  // socket.id, ownership of the turn/pick/host status carries over cleanly.
  socket.on("rejoin-room", ({ roomCode, sessionId }, ack) => {
    if (!sessionId) return ack?.({ ok: false, error: "Missing session id." });
    const code = (roomCode || "").trim().toUpperCase();
    const room = rooms.get(code);
    if (!room) return ack?.({ ok: false, error: "That room no longer exists." });

    const found = findPlayerBySession(room, sessionId);
    if (!found) return ack?.({ ok: false, error: "Could not find your seat in that room." });

    const { socketId: oldSocketId, player } = found;
    if (oldSocketId !== socket.id) {
      room.players.delete(oldSocketId);
      player.id = socket.id;
      room.players.set(socket.id, player);
    }
    player.connected = true;
    if (room.hostSessionId === sessionId) room.hostId = socket.id;

    socket.join(code);
    socket.data.roomCode = code;
    socket.data.sessionId = sessionId;

    const response = { ok: true, playerId: socket.id, phase: room.phase };
    if (room.phase === "selecting") {
      response.characters = publicCharacterPool(room);
    } else if (room.phase === "playing") {
      response.yourCharacter = player.character;
      response.party = partyForClient(room);
      response.map = room.mapEntities;
      response.log = room.log;
      response.turnClaimedBy = currentTurnClaimedBy(room);
    }
    ack?.(response);
    broadcastRoom(room);
  });

  socket.on("peer-ready", ({ peerId }) => {
    const room = rooms.get(socket.data.roomCode);
    if (!room) return;
    const player = room.players.get(socket.id);
    if (!player) return;
    player.peerId = peerId;
    broadcastRoom(room);
    // Tell existing players (with a peer id already) to call this newcomer
    socket.to(room.code).emit("peer-joined", { peerId, socketId: socket.id, name: player.name });
  });

  // ---------- Phase 1: generate a pool of characters to choose from ----------
  socket.on("start-character-select", async ({ genre } = {}, ack) => {
    const room = rooms.get(socket.data.roomCode);
    if (!room) return ack?.({ ok: false, error: "Room not found." });
    if (socket.data.sessionId !== room.hostSessionId) return ack?.({ ok: false, error: "Only the host can start character selection." });
    if (room.players.size < 1) return ack?.({ ok: false, error: "Need at least 1 player." });
    if (!GEMINI_API_KEY) return ack?.({ ok: false, error: "Server is missing GEMINI_API_KEY." });

    room.genre = VALID_GENRES.has(genre) ? genre : "fantasy";

    try {
      const poolSize = Math.min(10, room.players.size + 3);
      const result = await callGemini({
        systemInstruction:
          `${genreFlavorText(room.genre)} ` +
          `Invent ${poolSize} original, varied adventurer/protagonist characters for this setting, for players to choose from. ` +
          "Cover a good spread of roles (front-line/combat types, specialists, sneaky types, support types, etc., reinterpreted to fit the setting above) so there's a real choice. Keep backstory to 2-3 sentences each.",
        userText: `Generate exactly ${poolSize} distinct characters, fitting the setting described above.`,
        schema: CHARACTER_POOL_SCHEMA,
      });

      room.characterPool = result.characters.map((c) => ({ ...c, takenBySession: null }));
      room.phase = "selecting";
      // clear any previous picks (e.g. host restarting selection)
      room.players.forEach((p) => (p.character = null));

      io.to(room.code).emit("character-select-started", { characters: publicCharacterPool(room) });
      ack?.({ ok: true });
    } catch (e) {
      console.error("start-character-select failed:", e.message);
      ack?.({ ok: false, error: "The AI failed to generate characters. Try again." });
    }
  });

  socket.on("pick-character", ({ index }, ack) => {
    const room = rooms.get(socket.data.roomCode);
    if (!room) return ack?.({ ok: false, error: "Room not found." });
    if (room.phase !== "selecting") return ack?.({ ok: false, error: "Character selection isn't active." });
    const pool = room.characterPool;
    const sessionId = socket.data.sessionId;
    if (typeof index !== "number" || !pool[index]) return ack?.({ ok: false, error: "Invalid character." });
    if (pool[index].takenBySession && pool[index].takenBySession !== sessionId) {
      return ack?.({ ok: false, error: "Someone already picked that character." });
    }

    // free this player's previous pick, if any
    pool.forEach((c) => {
      if (c.takenBySession === sessionId) c.takenBySession = null;
    });
    pool[index].takenBySession = sessionId;

    const player = room.players.get(socket.id);
    if (player) {
      const { takenBySession, ...charData } = pool[index];
      player.character = charData;
    }

    io.to(room.code).emit("character-pool-update", { characters: publicCharacterPool(room) });
    ack?.({ ok: true });
  });

  // ---------- Phase 2: everyone picked -> generate scene + begin ----------
  socket.on("confirm-start", async (_, ack) => {
    const room = rooms.get(socket.data.roomCode);
    if (!room) return ack?.({ ok: false, error: "Room not found." });
    if (socket.data.sessionId !== room.hostSessionId) return ack?.({ ok: false, error: "Only the host can begin the adventure." });
    if (room.phase !== "selecting") return ack?.({ ok: false, error: "Not in character selection." });
    const players = Array.from(room.players.values()).filter((p) => p.connected);
    if (players.some((p) => !p.character)) {
      return ack?.({ ok: false, error: "Everyone needs to pick a character first." });
    }
    if (!GEMINI_API_KEY) return ack?.({ ok: false, error: "Server is missing GEMINI_API_KEY." });

    try {
      const partyInfo = players.map((p) => `${p.name} plays ${p.character.name} (${p.character.charClass})`).join("; ");
      const result = await callGemini({
        systemInstruction:
          `${genreFlavorText(room.genre)} ` +
          "You are the Dungeon Master/game master for this adventure. The party's characters are already chosen. Invent an original, evocative opening scene that gives every character a natural reason to be together. Keep it to one vivid paragraph. " +
          `Also place the party on a fixed top-down map grid, ${MAP_COLS} tiles wide (x: 0-${MAP_COLS - 1}) and ${MAP_ROWS} tiles tall (y: 0-${MAP_ROWS - 1}) — representing whatever location fits the opening scene (a dungeon room, a rain-soaked alley, an office, etc., per the setting). ` +
          "Include exactly one map entity per party member with type \"player\" and id set EXACTLY to that character's name. Optionally add a few monster/npc/object entities (type \"monster\", \"npc\", or \"object\") to make the opening scene visually interesting, each with a short one-word symbolHint fitting the setting (e.g. \"goblin\"/\"chest\" for fantasy, or \"thug\"/\"car\"/\"informant\" for modern). Never place two entities on the same tile.",
        userText: `Party: ${partyInfo}`,
        schema: SCENE_SCHEMA,
      });

      room.started = true;
      room.phase = "playing";
      room.log.push({ speakerName: "DM", text: result.sceneIntro });
      room.mapEntities = sanitizeMapEntities(result.map?.entities);

      const party = partyForClient(room);
      players.forEach((p) => {
        io.to(p.id).emit("game-started", {
          sceneIntro: result.sceneIntro,
          yourCharacter: p.character,
          party,
          map: room.mapEntities,
        });
      });
      ack?.({ ok: true });
      broadcastRoom(room);
    } catch (e) {
      console.error("confirm-start failed:", e.message);
      ack?.({ ok: false, error: "The AI DM failed to start the game. Try again." });
    }
  });

  socket.on("claim-turn", (_, ack) => {
    const room = rooms.get(socket.data.roomCode);
    if (!room) return ack?.({ ok: false, error: "Room not found." });
    if (room.turnClaimedBySession) return ack?.({ ok: false, error: "Someone already has the turn." });
    room.turnClaimedBySession = socket.data.sessionId;
    const player = room.players.get(socket.id);
    io.to(room.code).emit("turn-claimed", { playerId: socket.id, name: player?.name });
    ack?.({ ok: true });
  });

  socket.on("release-turn", (_, ack) => {
    const room = rooms.get(socket.data.roomCode);
    if (!room) return ack?.({ ok: false, error: "Room not found." });
    if (room.turnClaimedBySession !== socket.data.sessionId) {
      return ack?.({ ok: false, error: "It isn't your turn to give up." });
    }
    room.turnClaimedBySession = null;
    io.to(room.code).emit("turn-released");
    ack?.({ ok: true });
  });

  socket.on("submit-action", async ({ text }, ack) => {
    const room = rooms.get(socket.data.roomCode);
    if (!room) return ack?.({ ok: false, error: "Room not found." });
    if (room.turnClaimedBySession !== socket.data.sessionId) return ack?.({ ok: false, error: "It's not your turn." });
    if (!text || !text.trim()) return ack?.({ ok: false, error: "Action text is empty." });
    if (!GEMINI_API_KEY) return ack?.({ ok: false, error: "Server is missing GEMINI_API_KEY." });

    const player = room.players.get(socket.id);
    const actionText = text.trim().slice(0, 500);

    try {
      const recentLog = room.log
        .slice(-12)
        .map((l) => `${l.speakerName}: ${l.text}`)
        .join("\n");

      const result = await callGemini({
        systemInstruction:
          `${genreFlavorText(room.genre)} ` +
          "You are the game master for this ongoing adventure. Continue the story based on the player's action. Be vivid but concise (1-2 short paragraphs). Introduce consequences, danger, or discoveries as fits good storytelling. Never break character. If the party's quest concludes, set gameOver true. " +
          `You must also return the COMPLETE, updated list of every entity currently on the fixed ${MAP_COLS}x${MAP_ROWS} top-down map grid (x: 0-${MAP_COLS - 1}, y: 0-${MAP_ROWS - 1}) — always the full current set, not just what changed. ` +
          "Keep using the exact same id for any entity that persists between turns so it doesn't appear to duplicate. Player entity ids must stay exactly the character names given below. Remove an entity from the list entirely if it died, fled, or left the scene. Never place two entities on the same tile.",
        userText: `Party: ${partyInfoText(room)}\n\nStory so far:\n${recentLog}\n\nCurrent map state (JSON): ${JSON.stringify(room.mapEntities)}\n\n${player.name} (playing ${player.character?.name}) does: "${actionText}"\n\nWhat happens next?`,
        schema: NARRATION_SCHEMA,
      });

      room.log.push({ speakerName: player.name, text: actionText });
      room.log.push({ speakerName: "DM", text: result.narration });
      room.turnClaimedBySession = null;
      room.mapEntities = sanitizeMapEntities(result.map?.entities);

      io.to(room.code).emit("dm-response", {
        actingPlayerName: player.name,
        actionText,
        narration: result.narration,
        gameOver: !!result.gameOver,
        map: room.mapEntities,
      });
      ack?.({ ok: true });
    } catch (e) {
      console.error("submit-action failed:", e.message);
      room.turnClaimedBySession = null;
      io.to(room.code).emit("turn-released");
      ack?.({ ok: false, error: "The AI DM failed to respond. Please try again." });
    }
  });

  socket.on("disconnect", () => {
    const code = socket.data.roomCode;
    const room = rooms.get(code);
    if (!room) return;
    const player = room.players.get(socket.id);
    if (!player) return;

    // Don't immediately tear down their turn/pick/host status — a dropped
    // WebSocket often reconnects within a second or two. Just mark them
    // disconnected and give them a grace window to rejoin via "rejoin-room"
    // before actually freeing anything up.
    player.connected = false;
    socket.to(code).emit("peer-left", { socketId: socket.id });
    broadcastRoom(room);

    setTimeout(() => {
      const stillRoom = rooms.get(code);
      if (!stillRoom) return;
      const stillPlayer = stillRoom.players.get(socket.id);
      // If they rejoined, this exact entry (same socket.id key) will either
      // be gone (moved to a new socket.id) or back to connected=true.
      if (!stillPlayer || stillPlayer.connected) return;

      stillRoom.players.delete(socket.id);

      if (stillRoom.turnClaimedBySession === stillPlayer.sessionId) {
        stillRoom.turnClaimedBySession = null;
        io.to(code).emit("turn-released");
      }

      if (stillRoom.phase === "selecting") {
        let freed = false;
        stillRoom.characterPool.forEach((c) => {
          if (c.takenBySession === stillPlayer.sessionId) {
            c.takenBySession = null;
            freed = true;
          }
        });
        if (freed) io.to(code).emit("character-pool-update", { characters: publicCharacterPool(stillRoom) });
      }

      if (stillRoom.players.size === 0) {
        rooms.delete(code);
        return;
      }
      if (stillRoom.hostSessionId === stillPlayer.sessionId) {
        const next = Array.from(stillRoom.players.values())[0];
        stillRoom.hostSessionId = next.sessionId;
        stillRoom.hostId = next.id;
      }
      broadcastRoom(stillRoom);
    }, DISCONNECT_GRACE_MS);
  });
});

server.listen(PORT, () => {
  console.log(`AI Dungeon game server running at http://localhost:${PORT}`);
});
