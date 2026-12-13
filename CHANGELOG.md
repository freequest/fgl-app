# ForeverGearLab Companion changelog

Newest first. Each entry is shown once in the app, the first time it starts after the update
(src/core/changelog.js): a heading with the date, then what changed.

## 2026-12-13

- **Compare your own boss fights with the simulator.** With gear sync and combat log sharing enabled, the app now pairs your equipment, stats, talents and buffs at the pull with your results. Look under My matched boss fights in the optimizer. Your matches are private. Group measurements help tune the simulator. Untick **Match my boss fights to my gear** under What the app shares to stop and discard queued matches.

## 2026-12-10

- **GearExport never stops collecting.** Once your world data is on forevergearlab.com, the app tells GearExport so in the game. When its collection is nearly full, GearExport then starts a fresh one, instead of quietly noting nothing new.

## 2026-12-09

- **Help make Pathfinder's guides better.** The app now shares how you play quests with Pathfinder: where quests are taken, done and handed in, whether that was indoors, and the way you walk, with no character names. The site only uses what many players did together, to put guide steps in the right places and add tips. It is on from the start; untick "Share how I play quests" under Sharing to stop, and Pathfinder then stops noting it and clears what it kept.

## 2026-12-08

- **Updated for the raid releases.** This version is ready for WoW Forever's first raids. The raid reports the app sends now carry what the new raid analyzer on forevergearlab.com shows: the raid's buffs and the debuffs on the boss, every cast, interrupt and dispel, the debuffs players carried, mana, rage and energy gained, cooldowns and consumables, and who was brought back. Update before your first raid night so your reports have all of it.
- **Levels read right.** WoW Forever's combat logs show a player's item level where the app took their level from. The app no longer mistakes one for the other.

## 2026-12-07

- **Pathfinder knows the app is there.** The app now tells Pathfinder its version too, like GearExport, so both addons can say in the game when the app needs an update.
- **GearExport's dungeon mode stays up to date.** The app now keeps the list of what each dungeon and raid boss drops in GearExport fresh, from what players share with ForeverGearLab, without waiting for a new version of the addon. It is done with "Update the addons automatically"; type /reload in game to use a new list.

## 2026-12-06

- **Fewer "fetch failed" messages.** When the app cannot reach forevergearlab.com (no internet yet after the computer wakes or the app restarts), it tries again before it says so, and then says it plainly.
- **Your older combat logs help too.** The logs already in your game's Logs folder are now shared as well, a piece at a time while the game is closed. Untick "Share my combat logs with ForeverGearLab" to stop it.
- **The app updates itself.** A newer version now installs on its own while the game is closed, and the app opens again by itself. Untick "Update the app automatically" under Updates to do it yourself instead. The GearExport addon also tells you in chat when the app is out of date.
- **Your combat logs help the site.** The app now also shares the combat log itself with ForeverGearLab, so the site's spells, damage and NPC abilities match WoW Forever. The site takes game facts from it, never shows it on the site or to other players, and deletes it once read. Untick "Share my combat logs with ForeverGearLab" under What the app shares to stop it. Analyses and raid reports work as before.

## 2026-12-04

- **A new look, like the website's.** The app is drawn like a sheet of the site: the tabs sit in a console at the bottom with the ForeverGearLab emblem, and Home opens with what the app is doing right now, the latest thing it did and the last six hours of activity as a trace.
- **Updates as a revision.** A new version shows the emblem with a ring that turns while it downloads.

## 2026-12-01

- **What's new, right here.** After an update the app shows what changed before you go on.
- **Updates come first.** When a new version of the app is out, it says so over the whole window: press Update now and it installs and opens again.
- **Characters through Battle.net.** Sign in with Battle.net on forevergearlab.com to save your characters; they keep themselves up to date from the game after you log out.
- **World data from Pathfinder too.** Without GearExport, the Pathfinder addon records the same world data, and the app shares it the same way.
- **Auction house prices from Blizzard.** The site reads every auction house each hour by itself, so the app no longer sends TradeSkillMaster's prices.
