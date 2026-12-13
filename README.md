# ForeverGearLab Companion

A free desktop app for macOS and Windows that runs next to World of Warcraft (WoW Forever)
and sends what the game and the GearExport addon write to
[ForeverGearLab](https://forevergearlab.com/companion.html), so nobody has to copy and paste.

This is the app's complete source. Read it to see exactly what the app does on your
computer; build it yourself if you prefer.

## What it reads and sends

Only files in the World of Warcraft folder, and only after you sign in with a code on the site:

| Read                                                   | Sent                                                                                            | When                             |
| ------------------------------------------------------ | ----------------------------------------------------------------------------------------------- | -------------------------------- |
| `Logs/WoWCombatLog*.txt`                               | A private analysis. Raw log sharing is a separate setting, enabled by default                        | After each boss fight            |
| `WTF/.../SavedVariables/GearExport.lua` (the addon)    | Your characters' gear exports (gear sync); world data the addon saw: NPCs, vendors, loot, nodes | When the game writes it (logout) |
| `WTF/.../SavedVariables/ForeverGearLabPathfinder.lua`  | World data the Pathfinder addon saw, when GearExport is not installed                           | When the game writes it (logout) |
| `Cache/WDB/<locale>/*.wdb` (the game's cache)          | Quest and NPC texts the server sent the game, to fill in the community database                 | With "Share world data" on       |
| `Cache/ADB/enUS/DBCache.bin` (the game's hotfix cache) | Items and spells Blizzard changed after the build                                               | Only if you turn it on (off)     |

**Match my boss fights to my gear** is on by default. It requires gear sync, log sharing,
and both app permissions. GearExport records your character at the start of a boss fight.
The app matches it to your own actions locally after logout or /reload. The upload includes
your level, equipment, talents, stats, buffs and combat totals. The site keeps up to 100 matches
on your account for 30 days. Only group estimates feed the shared simulator. Untick this
option under What the app shares to stop and discard queued matches. Use My matched boss
fights in the optimizer to compare or delete existing matches.

Raid and dungeon reports are published only after you confirm it in the app. World data
sharing can be turned off in the window. The app writes its settings to Companion.lua and your optimizer plans to Plans.lua. The addon reads both at login. With
addon updates on (the default), it also keeps GearExport and, if you installed it, ForeverGearLab
Pathfinder up to date, and puts the site's newest profession guide routes into Pathfinder's
`ForeverGearLabPathfinder_Guides/Professions_*.lua` files (only files that are already there,
each checked against the checksum the site gives; the game reads them after a `/reload`).

The app's key (from the sign-in) can only upload: it cannot sign in as you, change your
account or read your saved analyses, and removing it on the site stops it at once.

## Build

Node.js 20 or newer:

```
npm ci
npm test        # the core, with temporary folders and a fake site
npm start       # run it
npm run dist    # installers in dist/ (.dmg on macOS, .exe on Windows)
```

| Path         | What                                                                  |
| ------------ | --------------------------------------------------------------------- |
| `src/core/`  | The work without a window: settings, watching files, the upload queue |
| `src/app/`   | Electron: tray icon, window, the bridge to the sandboxed window       |
| `combatlog/` | The combat log reader, the same code the site's log analyzer runs     |
| `test/`      | Tests (`npm test`)                                                    |

## License

GNU General Public License v3.0 or later, see [LICENSE](LICENSE): you may use, change and
share it, and what you share built from it stays under the same license. This repository is a copy of the app's folder in the site's
own (private) repository, updated whenever the app changes.

## Code signing policy

Free code signing provided by [SignPath.io](https://signpath.io), certificate by
[SignPath Foundation](https://signpath.org).

- Only the installer built from this repository by its own GitHub Actions build
  (`.github/workflows/build.yml`) is signed; nothing built elsewhere is.
- Committers and reviewers: [the repository's members](https://github.com/freequest/fgl-app/graphs/contributors)
- Approvers: [freequest](https://github.com/freequest), who approves each signing.
- Privacy: this program does not send information to other networked systems unless the user asks
  it to. It sends to forevergearlab.com only after the user signs in, and only what the user leaves
  turned on in the app (see the table above and
  [forevergearlab.com/privacy.html](https://forevergearlab.com/privacy.html)).
