# The library is the ROMS folder

EmuLatte used to be a database you fed by hand: add a system, point it at a folder, scan.
It is now a folder you fill, read on every launch: the model ES-DE, Batocera and RetroBat use.

## Where everything lives

`Emulatte_Stuff/`, beside the binary. Not inside the sibling app's `GameManagerConfig/` any
more; the two apps share a parent folder and nothing else.

```
Emulatte_Stuff/
├── ROMS/                 one folder per system, 56 of them
│   ├── megadrive/        also read: genesis/, md/, segagenesis/, …
│   ├── psx/
│   └── …                 each with a systeminfo.txt
├── BIOS/                 EmuLatte's RetroArch system_directory
├── emulatte.db
├── images/ videos/ manuals/ playlists/ retroarch/ retroarch_overrides/
```

`roms_root` and `bios_root` in settings override the two folders, so a collection that already
lives on an external drive is pointed at rather than moved (Settings ▸ Library).

## Folder names

`assets/systems.json` carries `folder` (ES-DE's name) and `folder_aliases` (the names Batocera,
RetroBat and RetroPie use) for all 56 systems. **Only the primary name is created**; an alias is
read when it happens to exist. No name is claimed by two systems, and `scripts/test-rom-library.js`
asserts that, and `systems.folder` is editable per system.

## Seeding

Every preset exists as a system from the first launch. `seedSystems()` runs on every launch and
inserts what is missing, matching on `short_name`, and never overwrites a row the user has
edited. A deleted system is recorded in the `systems_dismissed` setting so seeding does not drag
it back; **Restore Default Systems** clears that list.

Browsing by system lists only systems with games in them, so 56 systems is not 56 empty shelves.
The full set is in Settings ▸ Library and in the Systems manager.

## The scan

`library.scan()` runs on every launch (just after `createWindow`, so a big collection never
holds the window back) and on demand from **Rescan Library**, in the desktop rail, Settings ▸
Library, or the Couch Mode menu under LIBRARY.

Two passes:

1. **The ROMS root.** Each system's folder plus any alias folder that exists, scanned with that
   system's extensions. New files become games; a game whose file has gone is dropped.
2. **Outside the root.** The folders existing games already sit in, for a collection kept
   elsewhere. New siblings are picked up. **Nothing here is ever removed.**

### Why removal is safe

Pruning is confined to folders the scan actually read. An unmounted drive reads as an absent
folder, and an absent folder is skipped, never treated as empty. A game whose `rom_path` is an
EmuLatte-generated `.m3u` goes only when none of its discs are left.

### The same game in a new place

Path-equality dedupe cannot see that `/mnt/roms/nes/castlevania (usa).nes` and
`ROMS/nes/castlevania (usa).nes` are one game, so copying a collection into the ROMS folder
would double the library. A found file is therefore also matched on **its own system plus its
filename**, and a row that already exists is **re-pointed** rather than a bare second row being
inserted. The art, description, achievements and play history stay with it.

Which row gets adopted: the one whose own file has gone first, because re-pointing that one is
what brings a game back to life, then whichever holds more metadata. A row already inside the
ROMS folder is left where it is, and a second copy found outside the root is skipped.

`merged` cleans up duplicates an earlier scan already created: same system, same filename, one
row carrying art and history and one bare. The richer row survives and takes over the file that
actually exists; the bare one goes. **Two rows that both hold something are never touched** (a
playlist link counts as holding something), because that judgement is the user's.

### Disc handling, and the `.bin` trap

`.sub` and `.ecm` are never games. `.bin`, `.img` and `.raw` are decided **per file**: a track
named by a `.cue`/`.gdi`/`.ccd`/`.mds` next to it is suppressed, anything else is a game. The
index file is looked for on disk as well as in the scan set, because a system's extension list
need not include it.

⚠️ This replaced a flat sidecar rule that dropped every `.bin`. Mega Drive's extension list is
`md, bin, smd, gen, 32x, zip`, so a Mega Drive library stored as `.bin` files produced **nothing**
from a folder scan. Covered by a test.

## BIOS

`BIOS/` is EmuLatte's RetroArch `system_directory`, pinned into the owned config on every launch
and excluded from `reimportRaPaths`. It is not a staging area that copies elsewhere. What is dropped
in is what the cores read.

The launch scan files loose drops under the exact name a core expects, matched by **MD5** first
and filename second, so a correct file with a wrong name still lands right. A folder BIOS files
used to be read from is imported once; if it is on a drive that is not plugged in, the path is
kept in `bios_import_from` and retried on later launches, but only when a human had configured
it, never for RetroArch's own default folder.

## Moving home, once

`migrateHomeOnDisk()` runs before the database is opened and renames the **`EmuLatte`
sub-folder** out of `GameManagerConfig/` to `Emulatte_Stuff`, beside the binary.

⚠️ **`GameManagerConfig/` itself is never touched**: not renamed, not moved, not deleted. It is
the sibling app's folder and its library lives in it. The only path this code mutates is
`<baseDir>/GameManagerConfig/EmuLatte`; the cross-filesystem fallback copies that sub-folder and
renames *it* to `EmuLatte.moved-to-Emulatte_Stuff`, still inside the parent. There is no
`rmSync`, `rmdirSync` or `unlinkSync` anywhere near either folder. Verified against a sandbox
mirroring a real `GameManagerConfig`: after the move, all 41 tree entries were still present,
all 30 files byte-for-byte identical, and `games.db` still opened with its 883 games.
`migrateHomeInDb()` then re-points the paths that pointed inside the old home: generated `.m3u`
`rom_path`s and path keys in the owned RetroArch config. It matches on the
`GameManagerConfig/EmuLatte` **segment** rather than one absolute prefix, so a folder that moved
more than once is caught too. Artwork needs nothing: `rehomeArtPaths()` already re-points
`images/<kind>/<file>` at the current folder on every start.

Verified against a copy of a real 3,612-game library: 3,612 games and 56 systems after the move,
672 covers re-homed and all resolving, 2 stale `.m3u` paths fixed, nothing pruned.

## Backups

**Back Up EmuLatte** zips `Emulatte_Stuff` under that prefix, **minus `ROMS/` and `BIOS/`**: a
backup of a library is its metadata, not the ROMs you already have, and the folder layout is
what makes them replaceable. **Back Up Clarity Suite** adds the sibling app's folder.

⚠️ `adm-zip`'s `addLocalFolder` filter is handed the path *inside* the zip, prefix included. The
first version of the exclusion tested the first segment of that and so matched `Emulatte_Stuff`
instead of `ROMS`, silently zipping the whole collection. Verified with a ROM and a BIOS file
sitting in those folders: 0 entries from either.

Restore accepts `Emulatte_Stuff/`, the pre-move `GameManagerConfig/EmuLatte/` (re-homed into the
new folder, so an old backup restores into a current install), and the sibling app's
`GameManagerConfig/`.

## Tests

`npm test` → `scripts/test-rom-library.js`: 66 checks over seeding, folder creation, the scanner
(standalone `.bin`, suppressed tracks, multi-disc grouping, alias folders, sub-folders,
idempotence), pruning and its safety rules, dismissal, BIOS filing and status, the folder report,
and both halves of the move.

better-sqlite3 is built against Electron's ABI, so the runner is Electron with
`ELECTRON_RUN_AS_NODE=1`; plain `node` cannot load it.

## Ready to play, without being asked

Three things decide whether pressing Play works, and all three are settled at startup.

**Where the cores are.** Not one folder: `libretro_directory` from the configs, the per-user
folder, the Flatpak sandbox, and the system-wide folders a package manager uses.

⚠️ That last group is the one that matters on Arch and Omarchy. `pacman -S libretro-nestopia`
puts cores in `/usr/lib/libretro`, which looking in `~/.config/retroarch/cores` will never find.
Searching only the per-user folder meant a machine with **42 working cores installed reported
zero and could not launch a single game**. Dirs are deduped by *real* path, because `/usr/lib64`
is a symlink to `/usr/lib` here and the naive version found every core twice.

**The owned config, repaired on every start.** It used to be written once and never revisited,
so whatever the host config said at that moment was what EmuLatte was stuck with forever. If
RetroArch had not been run yet, the owned config got no `libretro_directory` at all and
`retroarch -L nestopia_libretro.so` could not resolve a thing: every game failed to launch,
silently, for the life of the install. `repairOwnedRaCfg()` now checks the essentials each time
and fills in what is missing from the host config, or from the machine itself.

⚠️ "Exists" is not "useful". RetroArch writes its own default `~/.config/retroarch/cores`
back into the config on exit (`config_save_on_exit`), and on a packaged install that folder
exists and is empty. A folder with no cores in it counts as stale, or the repair cheerfully
leaves a useless path in place.

**Absolute core paths.** `{core}` resolves to the core's full path instead of being passed
through as the bare filename it is stored as. A bare `-L` leaves RetroArch to find the core
under its own `libretro_directory`, so one wrong line in a config file means nothing launches.
The bare name stays as the fallback.

**When a core really is missing**, `playGame` returns `needCore` rather than spawning a window
that flashes and vanishes, and the desktop face offers to download it and start the game.
Settings ▸ Library leads with a readiness card: which systems hold games, which cannot play,
and one button to fetch the lot. The first-run screen shows the same card when there is
something to fix. Downloaded cores go somewhere writable, never `/usr/lib/libretro`, which is
root-owned and would fail with EACCES.

## Video: the defaults EmuLatte picks for itself

EmuLatte runs RetroArch on its own config and never touches the host's. That means RetroArch's
compiled-in defaults apply unless EmuLatte says otherwise, and on a modern desktop the default
`gl` driver is not a neutral choice, it is a slow one.

Measured on an RTX 4060 Ti, NES (nestopia), fullscreen at 3440x1440 with `crt-aperture`:

| driver | achieved | vs correct speed |
|---|---|---|
| `gl` | 29.1 fps | **207%** (half speed) |
| `vulkan` | 54.6 fps | 110% |
| `vulkan` + `video_threaded` | 58.6 fps | 103% |

The core runs at 800+ fps unthrottled, so none of that is emulation cost. Windowed, the same
comparison is 50.6 fps against 58.0.

⚠️ `gl` also cannot load **slang** shaders, which is the only kind libretro ships any more.
The log line is `[GLSL] Stock GLSL shaders will be used`. So a user picking a CRT shader got
nothing on screen *and* half the speed, with nothing said either way.

So `videoDefaults()` seeds `video_driver` (vulkan when a loader and an ICD are both present,
else `glcore`, which is the older driver that can still load slang), `video_threaded`,
`video_vsync`, `video_smooth = false` and fullscreen. They are seeded on creation and filled in
on an older install **only when absent**, so a driver somebody chose on purpose stands.

⚠️ Threaded video is a known problem for cores that render in hardware, so
`launchConfigFile` switches it back off for the systems in `HW_RENDERED_SYSTEMS` (GameCube,
Wii, PS2/PS3, PSP, Vita, Dreamcast, 3DS, Switch, Saturn). Global win, per-system exception.

### Shaders are EmuLatte's too

`video_shader_dir` is pinned to `Emulatte_Stuff/shaders` and excluded from the host import, for
the same reason the BIOS folder is: `/usr/share/libretro/shaders` is root-owned, so nothing can
be downloaded into it, and it belongs to the host. The Ready to play card offers to fetch
libretro's slang pack into EmuLatte's own folder when it is empty.

## Where the picture lands

RetroArch's native Wayland path puts the viewport in the wrong place when the output uses a
**fractional** scale. Measured with `grim` and a pixel count on a 3440x1440 monitor at scale
1.25, Master System content:

| | picture | padding L/R |
|---|---|---|
| native Wayland | 2661x1440 | 779 / **0** (runs off the right edge) |
| XWayland | 2194x1440 | 623 / 623 (centred) |

The compositor places the window correctly either way (2752x1152 logical, the full monitor), so
this is inside RetroArch, and no combination of fullscreen mode, aspect index or hand-computed
custom viewport changes it. So the emulator is launched through XWayland, but **only when a
fractional scale is actually in use** and only when there is an X display to use. An
integer-scaled session renders correctly on Wayland natively, which is the better path. It
costs nothing measurable: 57.6 fps against 57.9.

⚠️ Switching toolkit backends means switching **all** of them. Omarchy exports
`GDK_BACKEND=wayland` for the whole session, so dropping `WAYLAND_DISPLAY` on its own leaves
GTK pointed at a Wayland display that no longer has a name: `cannot open display: :0`, and the
emulator exits before drawing a frame. `emulatorEnv()` sets `GDK_BACKEND`, `QT_QPA_PLATFORM`,
`SDL_VIDEODRIVER`, `CLUTTER_BACKEND` and `XDG_SESSION_TYPE` together, and bails out entirely if
`DISPLAY` is unset.

⚠️ This is the **emulator child process** only. Relaunching EmuLatte itself under XWayland was
tried and abandoned as fragile with the AppImage runtime (see `docs/omarchy-plan.md`). One
spawned process with a coherent environment is a different proposition.

`aspect_ratio_index = 22` ("core provided") is seeded too: left unset, RetroArch stretched a
Master System across the whole ultrawide. 22 means the core says what shape it is and RetroArch
fits the largest copy of that shape on the screen, centred, with `video_scale_integer = false`
so it fills rather than leaving bars for an integer multiple.

### Measuring this honestly

Two different quick scripts gave two different answers here, and both were wrong once: a
centre-row scan is fooled by a dark title screen, and a whole-image bounding box is fooled by a
single on-screen notification in a corner. What settled it was printing a **column occupancy
profile** of the screenshot and reading it. Any future claim about where the picture sits
should be made the same way, not from a glance at a screenshot.

## Obeying its own shader settings

Two separate reasons a shader chosen in Express did nothing.

**The preset was inert.** EmuLatte's curated presets are one line each:

    #reference "shaders_slang/crt/newpixie-crt.slangp"

They are pointers into libretro's slang pack, so installing them without the pack installs a
menu of shaders where every entry fails. RetroArch says so only in its log, `Could not read
root preset` then `Failed to create preset`, and then draws the game with no shader, which from
the outside looks like the setting being ignored. `install-bundled-presets` now fetches the
pack first, `shaderResolves()` follows the `#reference` chain to see whether a preset can
actually load, and the Ready to play card names the shader and says why it cannot.

**RetroArch was choosing its own.** `auto_shaders_enable` defaults to ON, which loads a preset
per core or per game from the config folder. That is why one system showed a shader nobody
picked while another showed none. It is seeded OFF: EmuLatte applies what its own pages say and
nothing else. The Express toggle still turns it back on for anyone who wants it.

## The Settings landing page

Settings opens on a `home` pane rather than dropping straight into General: wordmark, version
chip, a Check for Updates button that opens the releases page (there is no in-app updater, same
as the sibling app), and "Pick a section on the left." Cleanup is pinned to the foot of the
rail and jumps to the card that does the work rather than being a second implementation of it.

## The scraper credentials

Every scrape failed with "0 scraped, 48 failed" and no reason. The bundled developer
credentials were the obvious suspect and were **fine**: `assets/ss_dev.dat` is packaged,
decodes with the key in `ss-dev.js`, and fetches live data from `ssinfraInfos.php` on its own.
The user account was the empty half, and three things conspired to hide that.

**Test Credentials validated but never saved.** It called the API, said "Connected as ...", and
stopped there. Only the Save button persisted anything, so someone who tested successfully and
closed the window had an account that looked configured and was not. Test now writes `ss_user`
and `ss_pass` on success, because credentials that have just proved they work are exactly the
ones the user believes are stored.

⚠️ **Save wrote every credential field unconditionally, including blank ones.** Settings can be
reopened by routes that do not populate the form (coming back from the theme picker, and from
the RetroArch settings modal), so Themes → back → Save silently erased every API key in the
app. Saving is now gated on `_settingsPopulated`, every route that reopens Settings goes
through `loadSettingsCredentials()`, and the field list lives in one place so loading and
saving cannot drift apart.

**A failed scrape never said why.** 48 identical failures are one problem, not 48, and the
summary now names the first real error and calls out a rejected login specifically.
`ssApiCall` marks `authFailed` on 401/403 or an "Erreur de login" body, which is a different
thing from a game that simply is not in the database.

## Coming back from a game

**Couch Mode returned tiled.** Hyprland takes fullscreen away from the window underneath when
the game fullscreens, and does not give it back when the game exits. Measured: Couch Mode goes
from 2752x1152 fullscreen to a tiled 688x563 the moment the emulator appears, and stays tiled
afterwards. Electron's own `isFullScreen()` follows the compositor down to false, so
re-requesting is a real request rather than a no-op, but only once the game's window has
actually gone, which is why `restoreCouchFullscreen()` retries instead of firing once and
hoping. It is gated on `couchMode`, because a game taking the screen is indistinguishable,
from the compositor's side, from the user leaving.

**The scrape offer came back.** `lastScan` lives for the whole session and every face that
loads reads it, so leaving Couch Mode reloaded the desktop face, which read the launch scan
again and offered to scrape games that had been scraped half an hour earlier. The ids are now
consumed on delivery: `takeScanOffer()` hands them over once and blanks them, while the counts
stay, because those describe what happened rather than name a job to do.

⚠️ Delivery is one-shot **and** must not be lost. The `library-scanned` event is useless before
a face is listening, and since delivery consumes the offer, sending it early would take the ids
down with it. So the event goes out only once a renderer has announced itself, and otherwise
the face claims the offer through `get-last-scan` as it initialises. Exactly one of the two
paths runs. A second guard in the renderer drops any id that already has art or a scrape id,
because whatever the plumbing does, a scraped game is not a pending job.

## Resume or start fresh

A game with a save behind it asks before it starts, on both faces: Start Fresh, or one card per
save with the screenshot RetroArch wrote beside it, its label and when it was made. Couch Mode
already had this; the desktop face now has the same thing, and `savestate_thumbnail_enable` is
seeded so the screenshots exist to show.

Both choices have to override the config rather than hope it agrees: Start Fresh forces
`savestate_auto_load = false`, and picking the auto save forces it **true**, or the choice just
made is silently ignored in one direction or the other.

`launchPreflight()` is shared by `playGame` and `launch-game-ex`, so resuming a save cannot
skip the missing-ROM and missing-core checks that starting fresh performs.

## Only Emulatte_Stuff

⚠️ There is deliberately **no** migration from the sibling app's `GameManagerConfig` folder any
more. EmuLatte used to adopt a `GameManagerConfig/EmuLatte` folder it found beside itself,
which was right once and wrong ever after: dropping the AppImage next to an existing Clarity
install on a second machine silently pulled that machine's library and artwork in, and the only
way to start clean was to move the binary somewhere else. `Emulatte_Stuff` is the one place
EmuLatte reads and writes.

What remains is explicit and user-pressed, never automatic: exporting a game to Clarity,
importing Clarity's API keys, and the Suite backup. Restoring a backup zip still understands
the old `GameManagerConfig/EmuLatte/` prefix, which is now the only way to carry an old library
forward, and it is an act somebody chooses.

## Saying what the scan is doing

A rescan on a large collection is several seconds of nothing, and nothing looks like a hang.
`scan()` takes an `onProgress` callback and reports each phase as it happens: the BIOS folder,
then each system's folder as it is read, then importing, folding in duplicates, and checking
for files that have gone. `runLibraryScan` forwards those to the renderer.

The scan is synchronous, which does not matter here: the renderer is a separate process and
paints each message as it arrives while the main process is still working.

⚠️ Two backdrop-filter overlays must not stack, so a rescan started from inside Settings
reports on the card that started it rather than opening a window over the top. Same progress,
different destination, picked by whether the Settings modal is open.

Orphaned artwork was already handled: **Settings ▸ Data ▸ Clean Unused Images & Videos**, also
reachable from Cleanup at the foot of the Settings rail. It compares every file in
`images/`, `videos/` and `manuals/` against what the database references, reports the count and
the megabytes, and deletes only after a confirmation.

## Keeping the library on a drive

The database, the scraped artwork, the trailers and the manuals can live on an external drive,
and another machine can use the same library by pointing at the same folder rather than
scraping it all over again. **Settings ▸ Library ▸ Where the library is kept**: move it to a
drive, use a library already on one, or bring it back.

⚠️ The location cannot be a setting, because settings live **in** the database. Something
outside it has to say where it is, so a one-line `data-location.txt` sits in the
`Emulatte_Stuff` folder beside the binary. Each machine has its own, which is exactly what
lets two machines share one drive.

⚠️ A pointer at a drive that is not plugged in must never quietly become a different library.
It falls back to the local folder and says so in red, and the local copies are **renamed**
during a move rather than left in place, so the fallback is visibly empty instead of looking
like a real but mysteriously stale library.

⚠️ `roms_root` and `bios_root` default to "inside the library folder", so a move would have
silently dragged them to the drive: the next scan would read an empty ROMS folder there while
the real collection sat untouched on the machine. Both are pinned to their current locations
before the move. The request was to move the artwork and the metadata, not the ROMs.

A library adopted on a second machine carries the first machine's `roms_root`, which will not
exist there. The scan skips a folder that is not there rather than emptying anything, and the
Library pane shows the path in red until it is pointed somewhere real.

Nothing is deleted anywhere: a move renames the originals aside, and coming home leaves the
drive's copy exactly as it was.

### Verified end to end

Machine A starts locally, moves its library to a drive (5 parts copied, 5 set aside,
ROMS/BIOS/shaders untouched), restarts onto the drive; a fresh machine B adopts the same
folder and sees the games; the drive is unplugged and A falls back with the warning rather
than starting something new; A comes home and the drive's copy is untouched.

## Quitting, and taking the emulator with it

**Ctrl+Q** quits EmuLatte and closes any emulator it started, bound per window through
`before-input-event` rather than as a global accelerator, which would take Ctrl+Q away from
every other app on the desktop. The same action is in Settings ▸ General and in Couch Mode's
menu, where there is usually no keyboard.

It asks first whenever work would be lost. `busyJobs` is a register of things in flight fed
from both processes: downloads wrap themselves in `whileBusy`, and the scrape queue, which
lives in the renderer where main cannot see it, reports itself through `set-busy`. The prompt
names what is running, defaults to **Cancel**, and cancelling changes nothing.

⚠️ The cleanup lives in `will-quit`, not in a signal handler. Chromium takes SIGTERM and turns
it into an ordinary quit: measured, a terminated EmuLatte fires `before-quit`, `will-quit` and
`quit` while `process.on('SIGTERM')` never runs at all, which is why terminating it used to
leave the emulator orphaned on the desktop.

⚠️ `quitMode` defaults to **hard**, and only closing the window softens it. The other way
round looked right and was wrong, for the same reason: a signal would have read as a soft quit
and orphaned the game. A window close is the one path that deliberately leaves a game running,
because spawning detached is what lets somebody shut the library and keep playing.

⚠️ The tracked PID is `bash -c`, not the emulator. The spawn is detached, so bash leads its own
process group and `kill(-pid)` reaches both; signalling the pid alone would kill the wrapper
and leave RetroArch running with nothing watching it.

Verified: Ctrl+Q fires while plain `q` and Ctrl+W do not; SIGTERM closes the emulator and logs
it; a window close leaves the game playing; and the prompt names a scrape, a download, or a
game and a scrape together, with Cancel leaving everything alive.

## The app-menu icon

⚠️ Packaged assets are read through `__dirname`, **not** `process.resourcesPath`. In an
AppImage the assets live inside `app.asar`, which `__dirname` resolves into;
`resourcesPath/assets` holds only the `extraResources` (the `bin` folder). The menu installer
looked there, found nothing, skipped the copy, and wrote a desktop entry with **no `Icon=`
line at all**, so the launcher showed a generic one. `assets/systems.json` and
`assets/bios_db.json` were already read the right way; this was the odd one out.

The icon installs into the hicolor theme as
`~/.local/share/icons/hicolor/scalable/apps/emulatte.svg` and the entry says `Icon=emulatte`,
a themed name rather than an absolute path: that is what launchers resolve, and it keeps
working when the AppImage moves. An absolute-path copy beside the binary remains the fallback
where no theme folder can be written.

`healMenuEntries()` repairs entries written before this worked. It only touches the two files
EmuLatte created, only when they exist, and only when they have no `Icon=` line, so a machine
that never added EmuLatte to its menu gets nothing written and a hand-edited icon is left
alone.

Verified against the real AppImage: it logged `gave the app-menu entries their icon back`,
both entries gained `Icon=emulatte`, and a GTK icon lookup for `emulatte` resolves to the
installed SVG.

## Why moving the library kept failing

Two faults, both certain, found by evidence rather than by reading.

⚠️ **`app.relaunch()` is wrong for an AppImage.** `process.execPath` points inside the
ephemeral FUSE mount, `/tmp/.mount_XXXXXX/emulatte_electron_build`, which is torn down the
moment the process exits. A plain `app.relaunch()` therefore asks the system to run a file
that no longer exists: EmuLatte closes and never comes back, which from outside is
indistinguishable from a crash, and it is deterministic rather than environmental, which is
why it happened on two machines. `relaunchApp()` relaunches by `$APPIMAGE`, the real file on
disk. Restore from Backup had the same latent fault and is fixed with it.

⚠️ **The desktop's folder chooser is another process.** On Wayland it is an xdg-desktop-portal
call served by GTK, and on this machine Nautilus dumped core minutes before EmuLatte did. A
feature whose job is to be careful with somebody's library should not inherit a dependency it
cannot see fail, so `list-dirs` plus an in-app browser replaced it for the library, ROMS and
BIOS pickers.

### What the evidence actually said

Worth recording, because the obvious suspect was wrong. The move was reproduced twice against
the real 32,829-game database, once by calling the IPC and once by driving the whole UI, and
it **succeeded both times**. What pointed elsewhere was the database: `roms_root` was still
unset on the failed machine, and that is written before a single byte is copied, so the
failure was upstream of the copy. The core dumps were no help, Electron ships stripped.

### Copying without freezing

`fs.cpSync` blocks the main process from the first byte to the last, so nothing could be
drawn and any sizeable library looked like a hang. `copyTreeWithProgress` awaits each file,
handing the loop back between them, and reports `preparing` / `copying` / `checking` to a
progress window. The safety is unchanged: the copy is verified before the originals are
renamed aside, and the ROMS and BIOS roots are still pinned before the move.

## Carrying artwork between machines

The same collection scraped on two computers is the same work done twice, so a library can
hand its scraped half to another one. `export-metadata-to` writes an `EmuLatte_Artwork`
folder: `metadata.json` plus the cover, hero, logo and screenshot files belonging to the games
listed in it.

### Only the scraped games

`isScraped(g)` is true when any of `SCRAPED_FIELDS` holds a non-empty value or any of the four
art fields is set. A thirty-thousand game library where a few hundred have been scraped
produces a bundle of a few megabytes, which is the difference between something you can carry
on a stick and something you cannot. The result reports `scanned` alongside `games` so the
count is visible.

### No path survives the trip

This is the whole design. An entry names a system and a bare filename:

```json
{ "system": "nes", "file": "1942.zip", "year": "1986", "cover": "g2_cover.jpg" }
```

The key is `${system_short_name}::${basename(rom_path).toLowerCase()}`, which is the same key
`scan()` already uses to adopt a ROM that has moved between folders. `rom_path` is never
exported and never written on import, so the receiving library keeps pointing at its own
files no matter how differently they are arranged. Art filenames in the bundle are rewritten
to the destination's own naming as they are copied; nothing references the sender's layout.

Verified against a 32,829-game library duplicated with entirely different ROM paths
(`/mnt/otherpc/roms/...` on the sender): 500 scraped games exported, all 500 matched on the
receiver, 1,000 art files copied, 0 rom_paths altered, and 0 absolute paths anywhere in the
bundle.

### Fill, do not clobber

Import defaults to writing only into fields that are empty, so a library that has scraped some
of its own games keeps that work. `opts.overwrite` replaces instead. `import-metadata-from`
also accepts a whole `Emulatte_Stuff` folder rather than a bundle, reading the scraped rows
straight out of the other library's database; it opens that database read-only.

## What the folder model made redundant

Four pieces of UI predate the folder model and contradicted it, so they are gone rather than
left to rot:

- **Add ROM** (left rail and the system hero) added a single file by path. Dropping the file in
  the system's folder does the same thing and leaves the library and the disk agreeing.
- **Scan ROM Folder** (left rail and the system hero) imported an arbitrary folder into a
  chosen system. That is what `scan()` now does for every system at once, with the extensions,
  disc grouping and adoption rules applied, instead of whatever the user typed in an
  extensions box. Its `confirmBulkImport` guard went with it: the guard existed only to warn
  that importing a moved collection produced metadata-less duplicates, which adoption
  prevents outright.
- **ROM Locations / Re-point ROM Folder** rewrote a path prefix across the library when a drive
  changed mount point. Adoption already does this, better: a row whose file has gone is
  re-pointed the moment a file with the same system and filename turns up, keeping its art,
  favourites and play history, with no prefix for the user to get right. The card also told
  users not to rescan because it "re-imports the same ROMs as blank duplicates", which stopped
  being true the day adoption landed.
- **`select-directory`** was the xdg-desktop-portal folder chooser. Every caller now uses the
  in-app browser (`list-dirs`), which is what works when the portal does not.

The IPC surface left with them: `add-game`, `scan-rom-folder`, `create-m3u`, `select-directory`,
`rom-locations`, `rom-relocate-preview`, `rom-relocate-apply`. `insertGame` and
`library.createM3u` stay, because the scanner calls both.

## Overlays stack by what is open, not by document order

Every `.modal-overlay` shared `z-index: 100`, so when two were open the winner was whichever sat
later in `index.html`. The folder picker, the scan progress and the move progress all sit
*before* the Settings window they are opened from, so they rendered underneath it. Pressing
"Export My Artwork" appeared to do nothing at all, and the only readout was a line of text
inside the Settings pane that was no longer on screen once you closed Settings to find the
picker.

`raiseModal()` settles it at open time. It is stateless on purpose: it reads the overlays that
are *actually* open, takes the highest layer among them and goes one step above, so there is no
stack to leak and nothing to keep in sync with the markup. It only ever raises, so an overlay
with a deliberately high layer of its own keeps it, and the alert dialog is raised into a band
above everything so a confirm can never hide behind the thing that asked.

Eleven overlays used to carry their layer in a `style` attribute. Those moved into the
stylesheet, because `raiseModal()` clears the inline value to measure the authored one; an
inline layer would have been destroyed on first open. Anything added later must do the same.

Two consequences worth knowing: the rescan modal no longer suppresses itself when Settings is
open (that was a workaround for this bug), and artwork export/import has its own progress window
rather than a status line, so the outcome is readable wherever you are.

## Why the import was slow

The matching loop ran one `UPDATE` per game with no transaction around it, which is one commit
and one fsync per row. On a 32,829-game library that is most of the wait. The updates are now
collected and applied in a single `db.transaction`.

## The library is rendered a screenful at a time

`renderGallery` built the whole grid as one string and assigned it to `innerHTML`. For 32,829
games that is roughly 40 MB of HTML and about half a million DOM nodes, and Chromium parses and
builds all of it before the window is allowed to appear. `content-visibility` was already in the
stylesheet, but it only skips *layout* of off-screen cards; the parse and the node creation
happen regardless, so it did nothing for the wait on startup.

`startFeed()` renders the first 120 and appends in batches of 240 as the bottom is scrolled
towards. The list view goes through the same path. Clicks and cover-load events were already
delegated to the container, so a card appended later needs no wiring.

`IntersectionObserver` only fires when intersection *changes*, so a sentinel still on screen
after a batch would never fire again and the feed would stall. `pumpFeed()` keeps topping up
until the sentinel is clear of the stock line, which also covers a first batch too short to fill
a tall window. It refuses to act on a sentinel whose rect is all zeroes, which is what
`getBoundingClientRect` returns while the container is `display:none` during a view switch; the
whole library would otherwise be pulled in at once.

## The splash

The main window is hidden until the renderer announces itself, with a timed fallback, so a slow
start used to mean an empty screen and then a window. `splash.html` goes up immediately and
reports the phases from both processes: the main process says when it is opening the library and
reading the ROM folders, and the renderer reports its own half through `splash-phase`, which is
the half that actually takes time. It carries no preload and no IPC surface; the main process
drives it with `executeJavaScript`, and it takes its palette from the same `el_theme_cache` that
`index.html` boots from, so it is never unstyled and never the wrong theme.

## Releases are not duplicates

See `rom-variant.js`. Scraping replaces a ROM's filename with the canonical game name, which is
right until a system holds three of the same game: a Master System library has
`Action Fighter.zip`, `Action Fighter (USA, Europe) (v1.2).zip` and
`Action Fighter (Japan, Europe) (Rev 1) [T-BR] [T-Patryck] [V-1.0 A-2016].zip`, and after a
scrape all three read "Action Fighter" with the same cover. Everything that told them apart is
still in the filename.

Tags are *classified*, not printed. Across this library there are 1,339 distinct tags and most
are noise: dump years, shop names, the handle of whoever made a translation patch. Classifying
yields 225 labels covering 51.6% of the library, in 40 ms for all 32,829 filenames, and
`[T-Patryck]` and `[V-1.0 A-2016]` never reach the interface. A label is shown only when
something else on the same system has the same title, so the library stays quiet and gets
specific exactly where it was ambiguous. Where a colliding game has no tags at all, the
containing folder is used, which is what separates two untagged copies in a collection-organised
library.

`variantKey()` is the same classification reduced to an identity, and it is what makes the
duplicate finder safe. It used to group by title and pre-tick everything but the most complete
copy: on this library that selected **5,515** entries for deletion, of which only 1,278 were
genuinely another copy of a release already present. The other 4,237 were distinct regions,
revisions, prototypes and translations, one click from gone. Groups are now split by release
first, only repeats of the same release are pre-ticked, and a group of genuinely different
releases pre-selects nothing and says so.

## The N64 crash: a core's graphics API is not ours to choose

RetroArch died on launching an N64 game on one machine and was fine on another, with the same
EmuLatte and the same ROM. The cause is in the core's own description of itself. Every libretro
core ships an `.info` file beside it, and Mupen64Plus-Next's says:

    required_hw_api = "OpenGL Core >= 3.3 | OpenGL ES >= 2.0"

No Vulkan. And `videoDefaults()` writes `video_driver = "vulkan"` for everything, because it is
the fastest thing available on most machines (measured: 29.1 fps on `gl` against 58.6 on
vulkan + threaded at 3440x1440 with a CRT shader). RetroArch cannot hand an OpenGL core a Vulkan
context, so the core fails to start, and whether that surfaces as a tidy error or as a hard
crash is up to the GPU driver. Hence "works on my desktop, crashes on the laptop".

Of the 42 cores installed on the development machine, nine declare a `required_hw_api` and four
of those do not list Vulkan: **mupen64plus_next (the N64 default), desmume (the DS default),
melonds and kronos**. Those four were being launched with a driver that cannot run them.

`coreHwApi()` reads the declaration and `applyCoreVideoNeeds()` acts on it per launch. It only
ever corrects a combination that cannot work: vulkan to glcore when the core offers no Vulkan,
and the legacy `gl` driver to `glcore` when the core asks for a Core profile. A driver the user
picked themselves is otherwise left alone, because obeying EmuLatte's own RetroArch pages
matters more than a preference of ours, and the 33 software cores are not touched at all.

The same declaration answers a question `HW_RENDERED_SYSTEMS` was guessing at by system name.
A core that declares any hardware API renders in hardware, so threaded video goes off for it;
n64 and nds were missing from that hand-written list, which is the second half of the same bug.
The list stays as the fallback for a standalone emulator or a core with no `.info`.

### An updated core has to be the one that runs

`resolveCoreFile()` returned the first hit across `coreSearchDirs()`, and that list starts with
`libretro_directory`. On a packaged install that is `/usr/lib/libretro`, root-owned, so a core
EmuLatte downloads goes to the user's own folder instead and was found second: the distro's
older copy kept running and "update your cores" did nothing whatsoever. It now takes the newest
build of a core by mtime, whichever folder holds it.

## Update checks

Two questions with different answers. RetroArch is compared against its latest tagged release
and **reported only**: on this machine it comes from pacman, and a program that silently
replaces a distro package is a program that breaks the system it runs on. Cores are compared
against the libretro buildbot, whose `.index-extended` carries a date per nightly, against the
mtime of the file on disk; whole days are compared, because a nightly has a date and a file has
a clock time and pretending the difference is meaningful would mark everything out of date.
Those EmuLatte can fetch itself, since its downloads land in a folder the user owns.

The check runs once a launch and at most once a day, six seconds after the window is up, and
only while `update_check` is on, which it is unless the user turns it off. It is off-by-absence
nowhere: a missing row reads as on.

## Personal notes

A notes button on each gallery cover and on the game page opens one pop-up, built on the game's
own art, that saves as you type. Ported from Clarity, where the same feature lives on the same
button in the same corner.

Two columns on `games`: `notes` and `notes_updated`, the timestamp going back to 0 when the text
is emptied so "has notes" and "was edited" can never disagree. Writes are chained rather than
fired in parallel, so two keystrokes a few milliseconds apart cannot land out of order and leave
the older text in the database. Nothing is trimmed: a trailing newline mid-sentence is someone
still typing.

Notes join the library search, and when it was the notes that matched rather than the title the
cover's button pulses and opening the pop-up selects the match and scrolls to it, a third of the
way down rather than hard against the bottom edge.

**They are also the one thing on a game that no scrape can put back**, which is why `notes` is in
`RICH_COLS` and scores 5 in `richness()`: a row carrying notes is never bare, so the scanner's
merge will not fold it away. There is a test for exactly that.

## Artwork backup

The same bundle the machine-to-machine transfer builds, packed into one zip, because a backup you
keep wants to be a single thing you can copy and forget. `exportArtworkTo()` and
`importArtworkFrom()` are now functions rather than handler bodies, and the backup, the restore,
the export and the import are four doors into the same two. A restore accepts the archive, a
bundle folder, another machine's whole `Emulatte_Stuff`, or the folder that merely *holds* the
archive, in which case it takes the newest one; that last one is what lets Restore work through
the in-app folder browser with no file dialog and no desktop portal involved.

Two properties make it a backup rather than a copy of the library, and both are the transfer's
doing:

- **Nothing in it is a path.** An entry is a system plus a bare ROM filename, so a restore does
  not care where the ROMS folder is, how it is organised, or that it is a different drive than
  when the backup was made.
- **A restore only ever UPDATEs games that are already there.** There is no INSERT in that code
  path at all, so a backup covering ROMs that are no longer owned cannot put a game in the
  gallery that cannot be played.

`scripts/test-artwork-backup.js` asserts both against real databases and a real zip round-trip,
with the two libraries deliberately on different drives under different folder layouts.

## Traps

- `rom-library.js` is on `package.json` `build.files`. A root module that is not listed is simply
  absent from the AppImage and the app dies with `Cannot find module`.
- `ensureOwnedRaCfg()` pins `system_directory` at creation, so the BIOS folder a launch reads
  must be captured *before* `pinBiosDir()` runs. The startup block does this deliberately.
- `retroarch_variant` must be written to settings **first**, before anything resolves a
  RetroArch path. Every lookup goes through `getRetroArchCfgDir()`, which reads that setting; on
  a fresh database it is absent, the host config is looked for in the wrong place, and the owned
  config gets seeded with nothing in it.
