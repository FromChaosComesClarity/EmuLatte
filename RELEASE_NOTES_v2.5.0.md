On top of [2.4.0](https://github.com/FromChaosComesClarity/EmuLatte/releases/tag/v2.4.0).

## Your own notes, on the cover

Every cover in the gallery now has a **notes** button in its top-left corner, and so does the game page. It opens a pop-up built on that game's own artwork, with one plain text box: where you got to, the core that finally ran it properly, the button combo you keep forgetting, what to try next.

It **saves as you type**, so there is no Save button to forget, and a game that has notes keeps its button lit so you can see at a glance which ones you have written on.

**They are searchable.** What you wrote is part of the library search, so a phrase from a note finds the game months later even when its name is gone from memory. When it was the *notes* that matched rather than the title, that cover's button pulses to say so, and opening it jumps to the matching words instead of the top of the page.

Notes are the one thing on a game that no scraper can put back, so nothing else writes or clears them. A rescan, a re-scrape and the duplicate tidy-up all leave them alone, and a game carrying notes is never offered up as a spare duplicate.

## Why N64 was crashing

A long-standing report: RetroArch dies on launching an N64 game on one machine and is perfectly fine on another, same EmuLatte, same ROM.

The answer was in the core's own description of itself. Every libretro core ships a small `.info` file saying which graphics APIs it can use, and Mupen64Plus-Next's says:

```
required_hw_api = "OpenGL Core >= 3.3 | OpenGL ES >= 2.0"
```

No Vulkan. And since 2.0.0 EmuLatte has set `video_driver = "vulkan"` for everything, because it is the fastest thing on most machines by a wide margin. RetroArch cannot hand an OpenGL core a Vulkan context, so the core fails to start, and whether that comes out as a tidy error message or as a hard crash is up to your GPU driver. Hence a game that works on one computer and crashes on the next.

Of the 42 cores on the development machine, nine state a requirement and **four of them do not list Vulkan: Mupen64Plus-Next (the N64 default), DeSmuME (the DS default), melonDS and Kronos.** All four were being launched with a driver that cannot run them.

EmuLatte now reads that declaration and picks the driver per core. It only ever corrects a combination that cannot work, so a driver you chose yourself is left alone, and the 33 software cores are not touched. The same declaration also settles which cores render in hardware, where N64 and DS were missing from a hand-written list and so were getting threaded video, which RetroArch does not support for hardware cores.

**If N64 has been crashing for you, this release is the fix.** The same goes for Nintendo DS.

## Update checks, on launch

EmuLatte now checks whether your RetroArch is behind its latest release and whether any of your cores have a newer build on the libretro buildbot, and tells you in a pop-up. Once a launch, a day apart at most. It is on to begin with, and you can switch it off from the pop-up itself or from **Settings ▸ General ▸ Updates**, which also has a **Check Now** button.

**Cores it can update for you.** It fetches them into a folder you own, so nothing your package manager installed is overwritten.

**RetroArch it will not touch**, only report. On most Linux installs RetroArch comes from your package manager, and an application that quietly replaces a system package is an application that breaks your system.

One related fix: a core EmuLatte downloaded was being found *after* the one your distribution installed, so the older copy kept running and updating a core did nothing at all. The newest build now wins, whichever folder it is in.

## Backing up just the artwork

**Settings ▸ Data ▸ Back Up Artwork** writes one zip holding every piece of scraped work and nothing else: covers, hero art, logos, screenshots, and the descriptions, years, developers and scraper ids that came with them. Separate from **Back Up EmuLatte**, which takes the whole library including settings and save states. **Restore Artwork** puts it back; point it at the folder holding the zip and it takes the newest one, so there is no file dialog in the way.

Two things make it a backup rather than a copy of your library:

- **It does not care where your ROMs are.** Nothing in the archive is a path. Each entry is a system and a bare ROM filename, so you can restore onto a different drive, a renamed folder, or a collection organised another way entirely, and the artwork still lands on the right games.
- **It cannot invent games.** A restore only fills in games you already have. If the archive covers ROMs you no longer own, those entries are skipped rather than added, so a restore never puts something in your gallery that you cannot play.

Both are asserted by 23 automated checks against real databases and a real archive round-trip, with the two libraries deliberately sitting on different drives under different folder layouts.
