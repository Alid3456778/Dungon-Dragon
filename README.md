# Echoes of the Dice — Multiplayer AI Dungeon Master

A multiplayer party game where an AI (Gemini) acts as Dungeon Master. Players join a room by code,
get AI-generated characters, discuss strategy over live voice chat, and one player at a time submits
the party's next action as text — the AI narrates what happens.

## How it works

1. **Host creates a room** → gets a 5-character room code to share.
2. **Host clicks "Choose Characters"** → the server asks Gemini for a pool of unique character
   options (more options than players, so there's real choice).
3. **Everyone picks a character** from the shared pool — picks update live for the whole room,
   and nobody can pick one someone else already has.
4. **Host clicks "Begin the Adventure"** once everyone's chosen → Gemini generates the opening
   scene and places the party on a battle map.
5. **Players talk it out** using the optional live voice chat (WebRTC, peer-to-peer mesh).
6. **Any player claims the turn**, types what the party does, and submits.
7. The server sends the whole recent story + the action to Gemini, gets a narrated response back
   (structured JSON, so it can't come back malformed) plus an updated battle map, and broadcasts
   both to everyone.
8. Repeat from step 5.

Voice chat is intentionally **decoupled** from the game logic — if a player's mic/network doesn't
cooperate, the game (text log, turns, AI responses) keeps working perfectly fine without it.

## The battle map

A fixed 10×7 top-down grid. Gemini places every party member plus any monsters/NPCs/objects it
introduces, and returns the *complete* current layout after every single action (never a partial
diff) — that way the client never has to guess or merge state, it just redraws what it's told.
Every coordinate is clamped server-side and tile collisions are auto-resolved, so a stray AI
response can never crash or corrupt the map.

- **Zoom**: mouse wheel, or the +/− buttons.
- **Pan**: click-and-drag (once zoomed in), or one-finger drag on touch.
- **Pinch-to-zoom** on touch devices.
- **Double-click** (or the ⤾ button) resets the view.

## Interface layout

The game screen is deliberately map-on-the-left, log-on-the-right: the battle map has its own
column so it doesn't squeeze the story text, and the story log + turn controls get the wider
column since that's what you're reading and typing into most. Your character card and the party
list live in a floating panel (the small avatar button, top-right) instead of a permanent sidebar
— click it to open, click anywhere outside (or press Escape) to close.

## Instructions modal

New players see a "How to Play" popup automatically on their first visit (tracked via
`localStorage`, so it won't nag returning players) — what the game is, the room → characters →
voice → turn loop, a link to the mic test, and a few UI tips. It's also reachable any time via the
❓ button in the bottom-left corner.

## Setting / genre

The host picks a setting before generating characters: **Classic Fantasy** (old-school D&D — knights,
wizards, dungeons), **Modern Noir** (private eyes, hackers, city streets, no magic), or **Surprise
Mix** (the AI blends the two and commits to one consistent take for the whole session). Whichever
is picked carries through all three AI calls — character generation, the opening scene, and every
turn's narration — so the tone doesn't drift mid-session. Character portraits and map token icons
adapt too (fedora/visor-style portraits and modern icons like 🕵️/🤖/🚗 for the noir setting,
alongside the original fantasy set).

## Custom art

By default, characters and monsters render as procedurally-generated portrait cards / emoji —
no setup needed. If you want real painted art instead, see **`ASSET_PROMPTS.md`** for ready-to-use
image-generation prompts and the exact filenames to drop into `public/assets/portraits/` and
`public/assets/monsters/`. The game tries your image first and silently falls back to the built-in
art if a file isn't there yet, so you can add art incrementally without breaking anything.

## Setup

```bash
cd dnd-ai-game
npm install
cp .env.example .env
# edit .env and paste your Gemini API key into GEMINI_API_KEY=
npm start
```

Then open `http://localhost:3000` in a browser tab per player (or share your machine's local network
IP / a tunnel like ngrok so friends on other networks can join).

Requires **Node.js 18+** (for built-in `fetch`).

## Project structure

```
dnd-ai-game/
├── server.js          # Express + Socket.io rooms, PeerJS signaling, Gemini calls
├── package.json
├── .env.example
├── ASSET_PROMPTS.md   # image-generation prompts + filenames for custom art
└── public/
    ├── index.html      # landing / lobby / character-select / game screens
    ├── style.css
    ├── client.js        # room flow, character select, map, turn logic, WebRTC voice mesh
    ├── audio_test.js     # standalone automated mic test
    ├── audio-test.html
    └── assets/
        ├── portraits/   # drop your own character art here (see ASSET_PROMPTS.md)
        ├── monsters/    # drop your own monster/token art here
        └── tiles/       # optional floor texture
```

## Troubleshooting

- **`WebSocket connection failed: Invalid frame header`** — the client now connects via
  long-polling only (`transports: ["polling"]` in `client.js`), which deliberately skips the
  WebSocket upgrade attempt that this error comes from. This is almost always antivirus or a
  proxy/VPN inspecting and mangling local WebSocket traffic. Polling is slightly higher latency
  but far more reliable in those environments. If you'd rather have WebSocket's lower latency and
  your network doesn't have this problem, remove the `transports` option in `client.js` to let
  Socket.io upgrade automatically.
- **A player's turn seems "stuck" (clicking Submit/Give up the turn does nothing)** — this was a
  real bug: turn/host/character-pick ownership used to be tied to the raw `socket.id`, which
  changes on every reconnect (including the WebSocket-upgrade failure above). A dropped connection
  would silently invalidate whatever that player was holding, with no error shown. This is now
  fixed: ownership is tracked by a persistent session id the browser keeps in `localStorage`, so a
  reconnect (even under a brand-new `socket.id`) transparently reclaims the same seat, the same
  claimed turn, and the same host status. Disconnected players get a 30-second grace window before
  they're actually removed from the room.
- **PeerJS `404` on `/peerjs/peerjs/id`** — this was a real double-mounted-path bug in an earlier
  version of `server.js` and is now fixed (the peer server's internal path must be `"/"` since it's
  already mounted at `/peerjs` by Express, and PeerJS's client library itself appends `/peerjs/id`
  by default — the two "peerjs" segments together are the correct, expected URL).

## Known limitations (MVP — good next steps)

- **Room state is in-memory** — restarting the server clears all active rooms (and every saved
  session/room code becomes stale — players trying to rejoin will just be sent back to the landing
  screen). Fine for a small group playing together; for production, move room state to Redis or a DB.
- **Reconnect/rejoin works within a room's lifetime, not across server restarts** — a player who
  refreshes, briefly loses connection, or has a WebSocket hiccup transparently reclaims their seat,
  turn, and character (see Troubleshooting above). What it doesn't cover: rejoining after the
  *server process* restarts (room state is gone), or a session id created on one device being usable
  from another.
- **Voice reconnection isn't automatic** — a player who reconnects keeps their game seat, but their
  WebRTC voice call doesn't automatically re-establish; they'll need to click "Enable Voice Chat"
  again if it drops.
- **Voice uses only public STUN servers** (via PeerJS's default cloud signaling metadata), so most
  home/mobile networks work, but very restrictive corporate/school networks may need a TURN server
  (e.g. a free Twilio/Metered TURN endpoint) added to the `Peer()` config in `client.js` for full
  reliability.
- **No rate limiting** on the Gemini calls — add basic throttling before exposing this publicly,
  since a runaway client could burn through API quota.
- **Single Gemini model call per action** — if you want faster responses, consider streaming the
  narration instead of waiting for the full structured JSON reply.

## Why these choices

- **PeerJS instead of raw WebRTC** — raw WebRTC signaling has a lot of moving parts (ICE
  candidates, offer/answer exchange, connection state edge cases) that are easy to get subtly wrong.
  PeerJS wraps all of that behind a small, well-tested API, which cuts down the failure surface a lot.
- **`responseSchema` on every Gemini call** — instead of asking for free-form text and hoping it's
  parseable, the server tells Gemini exactly what JSON shape to return. This removes the single
  biggest source of runtime crashes in "AI as game logic" projects: malformed/unparseable AI output.
- **Full-state map replace, not deltas** — the AI always returns the complete current entity list,
  never "what changed." Diffing/merging state is a classic source of subtle bugs; full replace means
  the client's map is always exactly what the server most recently said it should be.
- **Image-with-fallback for all custom art** — nothing ever breaks if an asset file is missing;
  it just quietly falls back to the built-in art.
- **Voice fully decoupled from game state** — the game never blocks on voice connecting. Worst case,
  players just type to each other instead of talking.
