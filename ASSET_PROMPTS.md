# Custom Art Prompts (for Nano Banana / Gemini image generation)

The game already works with built-in procedural art (SVG portraits + emoji tokens) — you
don't need any of this to play. But if you generate your own images and drop them into the
folders below with the **exact filenames** listed, the game will automatically use your art
instead. No code changes needed — the client tries your image first and only falls back to
the built-in art if the file isn't there.

## Where files go

```
public/assets/portraits/<name>.png   ← player character portraits (used in sidebar + map tokens)
public/assets/monsters/<name>.png    ← monster/NPC/object tokens on the battle map
public/assets/tiles/floor.png        ← optional: seamless dungeon floor texture for map tiles
```

**Recommended size:** 512×512px (square), PNG with a transparent or simple background.
It'll be scaled down automatically for the sidebar (~96px) and map tokens (~32px), so keep
the subject bold and centered — fine detail won't survive the shrink to token size.

## Style guide (use this in every prompt for a consistent look)

Prefix every prompt with something like:

> "Painted fantasy character portrait, rich warm lighting, semi-realistic digital painting
> style like a tabletop RPG character sheet illustration, centered composition, plain dark
> background, no text, no watermark, no border —"

Keep that phrase consistent across all your generations so the whole set feels like one
game rather than a mismatched pile of styles.

## Player character portraits — `public/assets/portraits/`

These map to the "class" the AI assigns each character (matched by keyword, so "Battle
Cleric" and "War Priest" both land on `cleric.png`, etc.).

| Filename | Prompt |
|---|---|
| `warrior.png` | ...a battle-worn human warrior in dented plate armor, longsword and shield, determined expression |
| `barbarian.png` | ...a fierce barbarian with fur pelts and tribal tattoos, wielding a massive double-headed axe |
| `mage.png` | ...a robed sorcerer with a glowing staff, arcane runes floating around their hands, deep purple robes |
| `necro.png` | ...a gaunt necromancer in tattered black robes, sickly green magic swirling from their fingertips |
| `cleric.png` | ...a holy cleric in golden ceremonial armor, radiant light around a raised holy symbol |
| `rogue.png` | ...a hooded rogue in dark leather armor, twin daggers, half their face in shadow |
| `ranger.png` | ...a forest ranger in green-brown leathers with a longbow and a quiver, a hawk on their shoulder |
| `bard.png` | ...a charismatic bard in colorful embroidered clothing, holding an ornate lute, mid-performance |
| `druid.png` | ...a druid wrapped in living vines and leaves, antlers woven into their hair, staff topped with a crystal |
| `monk.png` | ...a disciplined monk in simple robes, fists wrapped in cloth, mid-fighting stance, serene expression |
| `generic.png` | ...a mysterious hooded adventurer of indeterminate class, cloak billowing, silhouette style |

## Monster / NPC / object tokens — `public/assets/monsters/`

These are matched from the one-word `symbolHint` the AI attaches to each map entity (e.g.
"goblin", "skeleton") — same style guide, but since these render very small on the map,
favor a bold silhouette and strong single-color read over fine detail.

| Filename | Prompt |
|---|---|
| `goblin.png` | ...a snarling green goblin with a crude dagger, top-down RPG token style |
| `skeleton.png` | ...an animated skeleton warrior with a rusted sword, glowing eye sockets |
| `zombie.png` | ...a shambling zombie with tattered clothing and reaching arms |
| `spider.png` | ...a giant venomous spider, fangs bared, dungeon-crawler token style |
| `wolf.png` | ...a snarling dire wolf, dark fur, glowing yellow eyes |
| `rat.png` | ...a giant sewer rat with matted fur and sharp teeth |
| `bandit.png` | ...a masked bandit in dark leather with a curved blade |
| `ooze.png` | ...a translucent green acid ooze/slime creature |
| `troll.png` | ...a hulking troll with green warty skin and a crude club |
| `dragon.png` | ...a coiled young dragon with red scales and glowing eyes, top-down token angle |
| `bat.png` | ...a giant cave bat mid-flight, leathery wings spread |
| `ghost.png` | ...a translucent, wispy spectral ghost with a mournful expression |
| `snake.png` | ...a coiled venomous serpent, scales gleaming |
| `chest.png` | ...an ornate wooden treasure chest with iron bindings, slightly ajar, gold glinting inside |
| `generic.png` | ...a shadowy, indistinct monstrous shape, useful as a fallback for any unlisted creature |

## Optional: map floor texture — `public/assets/tiles/`

| Filename | Prompt |
|---|---|
| `floor.png` | Seamless tileable top-down dungeon stone floor texture, worn gray flagstones, subtle cracks and moss, muted lighting, no characters or objects, flat lighting suitable for tiling |

## Tips

- Generate a few variations per prompt and just pick your favorite — you don't need to use
  the first result.
- If a monster type comes up that isn't in this list, it'll automatically fall back to
  `generic.png` (or the emoji icon if you haven't made one) — no crash, no broken image.
- You can update any file later; the game re-fetches it fresh each time it renders that
  token, so there's no cache-clearing step needed beyond a normal browser refresh.
