const { app, BrowserWindow, ipcMain, dialog, shell, protocol, powerSaveBlocker } = require('electron');
app.setName('emulatte');

// ssimg:// proxies ScreenScraper thumbnails through the main process so the user's ssid/sspassword
// never reach the renderer/DOM (only a credential-free base URL is passed). Must be registered
// before app 'ready'. The handler that adds credentials and fetches is installed in whenReady().
protocol.registerSchemesAsPrivileged([
    { scheme: 'ssimg', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } },
]);
const path = require('path');
const fs = require('fs');
const fsp = require('fs').promises;
const os = require('os');
const https = require('https');
const zlib = require('zlib');
const Database = require('better-sqlite3');
const { spawn, spawnSync, execFile } = require('child_process');
const crypto = require('crypto');
const AdmZip = require('adm-zip');

// Desktop-level integration. All three import node builtins only and nothing from this app,
// and the first two are the same files the sibling app carries: one module in two repos, so a
// fix to either belongs in both. Everything they do gates itself off on other desktops.
const omarchy = require('./omarchy');
const omarchyTheme = require('./omarchy-theme');
const desktopDescriptor = require('./desktop-descriptor');
// The library layer: folder names, the disc-aware scanner, seeding, BIOS. See rom-library.js.
const romLib = require('./rom-library');
const { extOf, stripExt, discReferencedFiles } = romLib;

let baseDir;
if (process.env.APPIMAGE) {
    baseDir = path.dirname(process.env.APPIMAGE);
} else if (app.isPackaged) {
    baseDir = path.dirname(process.execPath);
} else {
    baseDir = __dirname;
}

// EmuLatte's own folder, beside its own binary. Clarity's GameManagerConfig is no part of
// this any more: the two apps share a parent folder and nothing else. ROMS and BIOS live in
// here too, so the whole install is one folder you can copy to another machine.
const localHome = path.join(baseDir, 'Emulatte_Stuff');

/*
 * Where the library actually lives, which need not be beside the binary.
 *
 * A library can be put on an external drive and the same drive used from another machine, so
 * the artwork and the database are carried rather than re-scraped. That location cannot be a
 * setting, because settings live IN the database: something outside it has to say where it
 * is. So a one-line pointer file sits in the folder beside the binary, and each machine has
 * its own, which is what lets two machines share one drive.
 *
 * ⚠️ A pointer at a drive that is not plugged in must never quietly become a different
 * library. It falls back to the local folder and says so, loudly, rather than looking like
 * the library has emptied itself.
 */
const LOCATION_FILE = 'data-location.txt';
function resolveDataDir() {
    const pointer = path.join(localHome, LOCATION_FILE);
    let wanted = '';
    try { wanted = fs.readFileSync(pointer, 'utf8').trim(); } catch {}
    if (!wanted) return { dir: localHome, external: false, pointer, wanted: '' };
    let ok = false;
    try { ok = fs.statSync(wanted).isDirectory(); } catch {}
    return ok
        ? { dir: wanted, external: true, pointer, wanted }
        : { dir: localHome, external: false, pointer, wanted, unreachable: true };
}
const dataHome = resolveDataDir();
if (dataHome.external) console.log('[library] using the library on', dataHome.dir);
if (dataHome.unreachable) console.log('[library] ⚠ the library at', dataHome.wanted, 'is not reachable; falling back to', localHome);

const configDir    = dataHome.dir;
const imagesDir    = path.join(configDir, 'images');
const trailersDir  = path.join(configDir, 'videos');
const manualsDir   = path.join(configDir, 'manuals');
const dbPath       = path.join(configDir, 'emulatte.db');

const baseAssetPath  = app.isPackaged ? process.resourcesPath : __dirname;
const binDir         = path.join(baseAssetPath, 'assets', 'bin', 'linux');
const ytDlpPath      = path.join(binDir, 'yt-dlp');
const ffmpegPath     = path.join(binDir, 'ffmpeg');
const ytDlpConfigPath = path.join(binDir, 'yt-dlp.conf');

let db;
let library = null;      // the ROMS/BIOS folder layer, built once the database is open
let lastScan = null;     // the most recent library scan, for a renderer that loads after it
let rendererReady = false;   // whether a face is up and listening, which decides how a scan reaches it
let mainWin = null;   // the library/couch window; not the user manual or any other child window

function getSavedBounds() {
    try {
        const raw = db.prepare("SELECT value FROM settings WHERE key='window_bounds'").get()?.value;
        if (raw) return JSON.parse(raw);
    } catch(e) {}
    return null;
}

// ── SPLASH ────────────────────────────────────────────────────────────────────
// The main window is deliberately hidden until the renderer says it is ready, so on a large
// library there used to be nothing on screen at all for several seconds, then a window. This
// puts something up straight away and says what is happening, and it is also where the startup
// phases are reported from both processes.
let splashWin = null;
let splashDone = false;

function openSplash() {
    if (splashWin || splashDone) return;
    splashWin = new BrowserWindow({
        width: 460, height: 300, show: false,
        frame: false, transparent: true, resizable: false, movable: true,
        skipTaskbar: true, alwaysOnTop: true, center: true,
        // Matches the float rule in omarchy.js. Keep the two in step.
        title: 'EmuLatte Starting',
        // No preload on purpose: the page takes its updates through executeJavaScript, so it
        // needs no IPC surface and no node integration.
        webPreferences: { contextIsolation: true, nodeIntegration: false },
    });
    splashWin.setMenu?.(null);
    splashWin.loadFile('splash.html');
    splashWin.once('ready-to-show', () => {
        if (!splashWin || splashWin.isDestroyed() || splashDone) return;
        splashWin.show();
        try { splashWin.setAlwaysOnTop(true, 'screen-saver'); } catch {}
        splashSay({ version: app.getVersion?.() || '' });
        splashSay(lastSplash);
    });
    splashWin.on('closed', () => { splashWin = null; });
}

let lastSplash = { phase: 'Starting up' };
function splashSay(info) {
    if (!info) return;
    lastSplash = { ...lastSplash, ...info };
    if (!splashWin || splashWin.isDestroyed()) return;
    // Queued until the page exists; `ready-to-show` replays the latest state.
    splashWin.webContents.executeJavaScript(
        `window.setSplash && window.setSplash(${JSON.stringify(info)})`
    ).catch(() => {});
}

function closeSplash() {
    splashDone = true;
    if (splashWin && !splashWin.isDestroyed()) { try { splashWin.close(); } catch {} }
    splashWin = null;
}

// The renderer reports its own half of the startup, which is the half that actually takes time.
ipcMain.on('splash-phase', (_, info) => splashSay(info));

function createWindow() {
    const saved = getSavedBounds();
    const win = new BrowserWindow({
        width:  saved?.width  || 1400,
        height: saved?.height || 950,
        x: saved?.x,
        y: saved?.y,
        frame: false,
        show: false,
        backgroundColor: '#2C1E16',
        webPreferences: {
            preload: path.join(__dirname, 'preload.js'),
            contextIsolation: true,
            nodeIntegration: false,
            webSecurity: false
        }
    });
    win.setMenu(null);
    bindQuitShortcut(win);
    mainWin = win;
    win.on('closed', () => { if (mainWin === win) mainWin = null; });
    if (shouldStartCouch()) enterCouch(win); else { couchMode = false; win.loadFile('index.html'); }

    win.on('close', () => {
        if (!win.isMaximized() && !win.isMinimized() && !win.isFullScreen()) {   // don't persist couch-mode fullscreen bounds
            const b = win.getBounds();
            db.prepare("INSERT OR REPLACE INTO settings (key,value) VALUES ('window_bounds',?)").run(JSON.stringify(b));
        }
    });

    const showWin = () => { closeSplash(); if (!win.isVisible()) win.show(); };
    ipcMain.once('renderer-ready', showWin);
    ipcMain.on('renderer-ready', () => { rendererReady = true; });
    // Safety net: if the renderer never announces itself, show the window anyway rather than
    // leaving the splash up forever.
    win.once('ready-to-show', () => setTimeout(showWin, 8000));
    win.on('closed', () => closeSplash());
}

// --game=<id> opens straight to that game's page. Companion apps (the Clock) use it to
// link a piece of art back here. Read from argv on first launch, and from the *second*
// instance's argv when we are already running — otherwise the request would be dropped
// on the floor and the user would just see the library.
const idFromArgv = (argv, flag) => {
    const hit = (argv || []).find(a => a.startsWith(flag));
    if (!hit) return null;
    const id = hit.slice(flag.length).trim();
    return /^\d+$/.test(id) ? id : null;
};
const gameIdFromArgv = (argv) => idFromArgv(argv, '--game=');
// `--play=<id>` starts the game itself, where `--game=<id>` opens its page. The desktop
// launcher uses both: Enter plays, Shift+Enter opens the page.
const playIdFromArgv = (argv) => idFromArgv(argv, '--play=');
let pendingGameId = gameIdFromArgv(process.argv);
let pendingPlayId = playIdFromArgv(process.argv);

// Always the library/couch window: the user manual opens its own frameless window with no preload,
// so getAllWindows()[0] is not safe to assume here.
const libraryWindow = () => (mainWin && !mainWin.isDestroyed()) ? mainWin : null;

function openGameInWindow(id) {
    if (!id) return;
    const w = libraryWindow();
    if (!w) return;
    if (w.isMinimized()) w.restore();
    w.focus();
    w.webContents.send('open-game', id);
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
    app.quit();
} else {
    app.on('second-instance', (_e, argv) => {
        // ⚠️ --play does NOT raise the window. The point of playing from the bar is to get a
        // game up without the library appearing over it; focusing here would put the manager
        // in front of the emulator that is about to open.
        const play = playIdFromArgv(argv);
        if (play) { playGame(play); return; }
        const w = libraryWindow();
        if (w) { if (w.isMinimized()) w.restore(); w.focus(); }
        openGameInWindow(gameIdFromArgv(argv));
    });
}

// The renderer tells us when it can accept it; before that the game list isn't loaded.
ipcMain.on('renderer-ready', () => {
    if (!pendingGameId) return;
    const id = pendingGameId;
    pendingGameId = null;
    setTimeout(() => openGameInWindow(id), 400);
});

app.whenReady().then(() => {
    // Serve ScreenScraper thumbnails: the renderer passes only the credential-free base URL as
    // ?u=<encoded>; we add the user's credentials here (where they already live) and stream the
    // image back, so the password never appears in the DOM, a GET query string, or the HTTP cache.
    protocol.handle('ssimg', async (request) => {
        try {
            const base = new URL(request.url).searchParams.get('u');
            if (!base) return new Response('bad request', { status: 400 });
            const ssUser = db?.prepare('SELECT value FROM settings WHERE key=?').get('ss_user')?.value;
            const ssPass = db?.prepare('SELECT value FROM settings WHERE key=?').get('ss_pass')?.value;
            if (!ssUser || !ssPass) return new Response('no credentials', { status: 401 });
            const res = await fetch(ssMediaUrl(base, ssUser, ssPass));
            if (!res.ok) return new Response('upstream error', { status: res.status });
            const buf = Buffer.from(await res.arrayBuffer());
            return new Response(buf, { status: 200, headers: { 'content-type': res.headers.get('content-type') || 'image/jpeg' } });
        } catch {
            return new Response('error', { status: 500 });
        }
    });

    if (!fs.existsSync(configDir)) fs.mkdirSync(configDir, { recursive: true });
    ['covers', 'heroes', 'logos', 'screenshots'].forEach(d =>
        fs.mkdirSync(path.join(imagesDir, d), { recursive: true })
    );
    fs.mkdirSync(trailersDir, { recursive: true });
    fs.mkdirSync(manualsDir, { recursive: true });

    try {
        db = new Database(dbPath);
        db.pragma('journal_mode = WAL');

        // Here rather than at the very top of whenReady: the splash wants a float rule applied
        // before its window exists, and whether to touch the compositor at all is the user's
        // setting, which cannot be read until the database is open. Opening it is a few
        // milliseconds; everything genuinely slow happens after this point.
        try { if (settingFlag('omarchy_window_rules', true)) omarchy.applyStaticRules(); } catch {}
        openSplash();
        splashSay({ phase: 'Opening the library' });

        db.prepare(`CREATE TABLE IF NOT EXISTS systems (
            id                INTEGER PRIMARY KEY AUTOINCREMENT,
            name              TEXT NOT NULL,
            short_name        TEXT,
            extensions        TEXT,
            default_core      TEXT,
            default_emulator  TEXT,
            launch_template   TEXT,
            screenscraper_id  INTEGER
        )`).run();

        db.prepare(`CREATE TABLE IF NOT EXISTS games (
            id               INTEGER PRIMARY KEY AUTOINCREMENT,
            system_id        INTEGER,
            title            TEXT NOT NULL,
            rom_path         TEXT,
            description      TEXT,
            year             TEXT,
            developer        TEXT,
            publisher        TEXT,
            genre            TEXT,
            players          TEXT,
            rating           TEXT,
            screenscraper_id INTEGER,
            cover            TEXT,
            hero             TEXT,
            logo             TEXT,
            screenshot       TEXT,
            last_played      INTEGER DEFAULT 0,
            fav              INTEGER DEFAULT 0,
            want             INTEGER DEFAULT 0,
            launch_override  TEXT,
            FOREIGN KEY (system_id) REFERENCES systems(id)
        )`).run();

        db.prepare(`CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT)`).run();

        db.prepare(`CREATE TABLE IF NOT EXISTS cores (
            id           INTEGER PRIMARY KEY AUTOINCREMENT,
            path         TEXT NOT NULL UNIQUE,
            name         TEXT,
            system_names TEXT
        )`).run();

        // EmuLatte's own RetroArch launch overrides, layered global → system → game via --appendconfig.
        db.prepare(`CREATE TABLE IF NOT EXISTS ra_overrides (
            scope  TEXT NOT NULL,        -- 'global' | 'system' | 'game'
            ref_id INTEGER NOT NULL,     -- 0 for global, else system_id / game_id
            data   TEXT,                 -- JSON of the chosen settings
            PRIMARY KEY (scope, ref_id)
        )`).run();

        // User labels for save-state slots (RetroArch doesn't name slots).
        db.prepare(`CREATE TABLE IF NOT EXISTS save_labels (
            game_id INTEGER NOT NULL,
            slot    TEXT NOT NULL,
            label   TEXT,
            PRIMARY KEY (game_id, slot)
        )`).run();

        db.prepare(`CREATE TABLE IF NOT EXISTS playlists (
            id   INTEGER PRIMARY KEY AUTOINCREMENT,
            name TEXT NOT NULL
        )`).run();

        db.prepare(`CREATE TABLE IF NOT EXISTS playlist_games (
            playlist_id INTEGER NOT NULL,
            game_id     INTEGER NOT NULL,
            sort_order  INTEGER DEFAULT 0,
            PRIMARY KEY (playlist_id, game_id),
            FOREIGN KEY (playlist_id) REFERENCES playlists(id) ON DELETE CASCADE,
            FOREIGN KEY (game_id)     REFERENCES games(id)     ON DELETE CASCADE
        )`).run();

        try { db.prepare(`ALTER TABLE systems ADD COLUMN folder TEXT`).run(); } catch {}
        try { db.prepare(`ALTER TABLE games ADD COLUMN core_override TEXT`).run(); } catch {}
        try { db.prepare(`ALTER TABLE games ADD COLUMN ra_game_id INTEGER`).run(); } catch {}
        try { db.prepare(`ALTER TABLE games ADD COLUMN igdb_trailer TEXT`).run(); } catch {}
        // The player's own notes on a game, and when they last changed. Nothing else writes
        // these: a scrape cannot produce them and a rescan must not lose them.
        try { db.prepare(`ALTER TABLE games ADD COLUMN notes TEXT DEFAULT ''`).run(); } catch {}
        try { db.prepare(`ALTER TABLE games ADD COLUMN notes_updated INTEGER DEFAULT 0`).run(); } catch {}
        // Richer core metadata parsed from RetroArch .info files (for compatibility + descriptions).
        for (const col of ['display_name', 'supported_extensions', 'db_names', 'description'])
            try { db.prepare(`ALTER TABLE cores ADD COLUMN ${col} TEXT`).run(); } catch {}
        // Fix a wrong ScreenScraper system id shipped in an old preset (Wii was 117 → 404; correct is 16).
        try { db.prepare(`UPDATE systems SET screenscraper_id=16 WHERE short_name='wii' AND screenscraper_id=117`).run(); } catch {}
        // One-time: retire the legacy "global" RA override (from an old version that had a global-override
        // editor). It was layered on top of the owned config at launch and thus silently shadowed the
        // Screen/Fullscreen/Aspect/Shader the user sets in Express / RA-Settings / couch RSS. Fold any
        // enabled one into the owned config (so current behaviour is preserved + now editable), then drop it.
        try {
            const grow = db.prepare("SELECT data FROM ra_overrides WHERE scope='global' AND ref_id=0").get();
            if (grow) {
                let gd = {}; try { gd = JSON.parse(grow.data || '{}'); } catch {}
                if (gd && gd.enabled) {
                    const up = {};
                    const mon = gd.monitor, specificMon = mon != null && mon !== '' && mon !== '0';
                    if (mon != null && mon !== '') up.video_monitor_index = String(mon);
                    if (specificMon) { up.video_fullscreen = 'true'; up.video_windowed_fullscreen = 'false'; }
                    else if (gd.fullscreen != null && gd.fullscreen !== '') up.video_fullscreen = String(gd.fullscreen);
                    if (gd.aspect != null && gd.aspect !== '') { up.aspect_ratio_index = String(gd.aspect); up.video_aspect_ratio_auto = 'false'; }
                    if (gd.shaderEnable != null && gd.shaderEnable !== '') up.video_shader_enable = String(gd.shaderEnable);
                    if (gd.shaderEnable === 'true' && gd.shader) up.video_shader = gd.shader;
                    if (gd.custom && gd.custom.trim()) for (const line of gd.custom.trim().split('\n')) { const m = line.match(/^\s*([A-Za-z0-9_]+)\s*=\s*"?(.*?)"?\s*$/); if (m) up[m[1]] = m[2]; }
                    if (Object.keys(up).length) writeRaCfgKeys(ensureOwnedRaCfg(), up);
                }
                db.prepare("DELETE FROM ra_overrides WHERE scope='global' AND ref_id=0").run();
                try { fs.unlinkSync(raOverridePath('global', 0)); } catch {}
            }
        } catch {}
        db.prepare(`CREATE TABLE IF NOT EXISTS ra_achievements (
            ra_game_id  INTEGER NOT NULL,
            ach_id      TEXT    NOT NULL,
            title       TEXT,
            description TEXT,
            points      INTEGER DEFAULT 0,
            badge_name  TEXT,
            date_earned TEXT,
            PRIMARY KEY (ra_game_id, ach_id)
        )`).run();

        rehomeArtPaths();

        // ── THE LIBRARY IS THE ROMS FOLDER ───────────────────────────────────
        // Every system exists from the first launch with a folder of its own, and the folder is
        // what the library is read from. See rom-library.js for the scanner and the folder names.
        // ⚠️ FIRST. Every path lookup below resolves through getRetroArchCfgDir(), which reads
        // this setting; on a fresh database it is absent and the host config is looked for in
        // the wrong place, so the owned config is seeded with nothing in it.
        db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run('retroarch_variant', detectRetroArch());

        const raCfgIO = { ensure: ensureOwnedRaCfg, parse: parseRaCfg, writeKeys: writeRaCfgKeys };
        // Where BIOS files were read from until now, captured before anything repoints it, so
        // a working setup can be brought across rather than quietly lost. A folder somebody
        // configured is worth waiting for; RetroArch's own default, on a machine that may never
        // have had one, is not.
        const cfgSysDir  = readRaCfgKey('system_directory');
        const prevSysDir = cfgSysDir || getRetroArchSystemDir();
        library = romLib.createLibrary({
            getDb: () => db, configDir, presets: systemPresets(), biosDb,
            insertGame, deleteGame: deleteGameById, raCfg: raCfgIO,
            log: m => console.log('[library]', m),
        });
        library.seedSystems();
        library.ensureFolders();
        // The BIOS folder becomes EmuLatte's RetroArch system directory, so what the user drops
        // in is what the cores read.
        library.pinBiosDir();
        if (!library.setting('bios_home_set')) {
            library.importOldBios(prevSysDir, { retry: !!cfgSysDir });
            library.putSetting('bios_home_set', '1');
        } else if (library.setting('bios_import_from')) {
            library.importOldBios(library.setting('bios_import_from'), { retry: true });   // the drive was away last time
        }

        healMenuEntries();   // entries written before the icon could be found

        // Ready to play without being asked: find the cores this machine has, and make sure the
        // config EmuLatte hands RetroArch can actually see them.
        repairOwnedRaCfg();
        try { scanCoresNow(); } catch (e) { console.error('core scan failed:', e.message); }
    } catch (err) {
        console.error('DB error:', err);
    }

    splashSay({ phase: 'Starting the interface' });
    createWindow();
    omarchyStartup();
    startupLibraryScan();
    startupUpdateCheck();
    // A cold `--play=<id>`: the database is open by now and playGame needs nothing else, so
    // the game starts without waiting for the renderer it does not use.
    if (pendingPlayId) { const id = pendingPlayId; pendingPlayId = null; playGame(id); }
});

app.on('window-all-closed', () => {
    // Closing the window is not "stop everything": a game started from here goes on playing.
    if (!shuttingDown) quitMode = 'soft';
    if (process.platform !== 'darwin') app.quit();
});

// ── WINDOW CONTROLS ──────────────────────────────────────────────────────────
ipcMain.on('window-minimize', e => BrowserWindow.fromWebContents(e.sender)?.minimize());
ipcMain.on('window-maximize', e => {
    const w = BrowserWindow.fromWebContents(e.sender);
    w?.isMaximized() ? w.unmaximize() : w?.maximize();
});
ipcMain.on('window-close', e => BrowserWindow.fromWebContents(e.sender)?.close());

// ── COUCH MODE (fullscreen play-only face) ───────────────────────────────────
// Fullscreens on the chosen display. A specific Target Screen is honoured on Windows / macOS / X11.
// On Wayland the compositor controls window placement (an app can't move itself to another output),
// so "Current screen" is the reliable path — optionally drag EmuLatte onto the target TV/CRT first,
// then Go Fullscreen (Wayland DOES fullscreen on the window's current output). We deliberately do
// NOT auto-relaunch under XWayland — that proved fragile with the AppImage runtime. See the plan §3.
const couchSetting = (k, d) => db?.prepare('SELECT value FROM settings WHERE key=?').get(k)?.value ?? d;
function couchDisplayIndex() {
    const arg = process.argv.find(a => a.startsWith('--couch-display='));
    if (arg) return Number(arg.split('=')[1]) || 0;
    return Number(couchSetting('couch_display', '0')) || 0;   // 0 = current/primary
}
function couchDisplay(idx) { if (!idx) return null; try { return require('electron').screen.getAllDisplays()[idx - 1] || null; } catch { return null; } }
// Whether the library window is wearing the Couch face. Needed because a game taking the
// screen is indistinguishable, from the compositor's side, from the user leaving.
let couchMode = false;

function enterCouch(win) {
    if (!win) return;
    couchMode = true;
    const target = couchDisplay(couchDisplayIndex());
    if (target) { win.setFullScreen(false); win.setBounds(target.bounds); }   // move first (honoured on X11/Win/macOS)
    win.setFullScreen(true);
    win.loadFile('couch.html');
    closeSplash();
    win.show();   // show immediately (esp. start-in-couch) rather than waiting on couch.js's own 'renderer-ready'
}
function exitCouch(win) { couchMode = false; if (win) { win.setFullScreen(false); win.loadFile('index.html'); } }

/*
 * Put Couch Mode back on the whole screen after a game closes.
 *
 * ⚠️ Hyprland takes fullscreen away from the window underneath when the game fullscreens,
 * and does not give it back when the game exits. Measured: Couch Mode goes from 2752x1152
 * fullscreen to a tiled 688x563 the moment the emulator appears, and stays tiled afterwards.
 * Electron's own isFullScreen() follows the compositor down to false, so re-requesting is a
 * real request rather than a no-op, but only once the game's window has actually gone, which
 * is why this retries rather than firing once and hoping.
 */
function restoreCouchFullscreen() {
    if (!couchMode) return;
    const again = (tries) => {
        const w = libraryWindow();
        if (!couchMode || !w || w.isDestroyed()) return;
        if (!w.isFullScreen()) { w.setFullScreen(true); w.focus(); }
        if (tries > 0) setTimeout(() => again(tries - 1), 400);
    };
    setTimeout(() => again(5), 250);
}
const shouldStartCouch = () => process.argv.includes('--couch') || couchSetting('couch_start_on_launch', '') === '1';
// Shipped version, straight from package.json, so the About dialog can never drift from the build.
ipcMain.handle('get-app-version', () => { try { return app.getVersion(); } catch { return ''; } });

// The EmuLatte user manual, in its own frameless window. Not to be confused with manual.html,
// which is the viewer for scanned per-game manual PDFs from ScreenScraper.
let userManualWin = null;
ipcMain.handle('open-user-manual', event => {
    if (userManualWin && !userManualWin.isDestroyed()) { userManualWin.focus(); return { ok: true }; }
    const parent = BrowserWindow.fromWebContents(event.sender);
    const pb = parent ? parent.getBounds() : { x: 80, y: 60, width: 1200, height: 900 };
    userManualWin = new BrowserWindow({
        width: 980, height: 900,
        x: (pb.x || 0) + 50, y: Math.max(0, (pb.y || 0) + 30),
        frame: false,
        backgroundColor: '#2C1E16',
        title: 'EmuLatte User Manual',
        // No preload: the manual is a static local page that uses no IPC. It only needs
        // localStorage (to read el_theme_cache) and window.close(), both of which work without one.
        webPreferences: { contextIsolation: true, nodeIntegration: false },
    });
    userManualWin.setMenu(null);
    bindQuitShortcut(userManualWin);
    userManualWin.loadFile('usermanual.html');
    userManualWin.on('closed', () => { userManualWin = null; });
    return { ok: true };
});

ipcMain.handle('enter-couch-mode', e => { enterCouch(BrowserWindow.fromWebContents(e.sender)); return { ok: true }; });
ipcMain.handle('exit-couch-mode', e => { exitCouch(BrowserWindow.fromWebContents(e.sender)); return { ok: true }; });
// Pull Couch Mode back to the foreground after a launched game exits / the return combo fires.
ipcMain.on('force-focus', e => {
    const win = BrowserWindow.fromWebContents(e.sender) || BrowserWindow.getAllWindows()[0];
    if (!win) return;
    if (win.isMinimized()) win.restore();
    win.show(); win.focus();
    try { app.focus({ steal: true }); } catch {}
    win.setAlwaysOnTop(true, 'screen-saver');
    setTimeout(() => { try { win.setAlwaysOnTop(false); } catch {} }, 2000);
    if (process.platform === 'linux') {   // X11: ask the WM to activate us (no-op on Wayland)
        try {
            const hexId = '0x' + win.getNativeWindowHandle().readUInt32LE(0).toString(16);
            execFile('wmctrl', ['-i', '-a', hexId], () => {});
        } catch {}
    }
});

// ── SYSTEMS ──────────────────────────────────────────────────────────────────
ipcMain.handle('get-systems', () => {
    if (!db) return [];
    return db.prepare('SELECT * FROM systems ORDER BY name ASC').all();
});

// Systems seed themselves on every launch (see rom-library.js), so this is for one the user
// invents. It gets a ROMS folder like any other, named after it unless they say otherwise.
ipcMain.handle('add-system', (_, data) => {
    if (!db) return null;
    const folder = romLib.slugFolder(data.folder || data.short_name || data.name);
    const r = db.prepare(`INSERT INTO systems
        (name, short_name, folder, extensions, default_core, default_emulator, launch_template, screenscraper_id)
        VALUES (@name, @short_name, @folder, @extensions, @default_core, @default_emulator, @launch_template, @screenscraper_id)`)
      .run({
          name: data.name || '',
          short_name: data.short_name || '',
          folder,
          extensions: data.extensions || '',
          default_core: data.default_core || '',
          default_emulator: data.default_emulator || '',
          launch_template: data.launch_template || '',
          screenscraper_id: data.screenscraper_id || null
      });
    library?.ensureFolders();
    return r.lastInsertRowid;
});

ipcMain.handle('update-system', (_, id, data) => {
    if (!db) return false;
    const cur = db.prepare('SELECT folder, short_name FROM systems WHERE id=?').get(id) || {};
    const folder = romLib.slugFolder(data.folder || cur.folder || data.short_name || cur.short_name);
    db.prepare(`UPDATE systems SET
        name=@name, short_name=@short_name, folder=@folder, extensions=@extensions,
        default_core=@default_core, default_emulator=@default_emulator,
        launch_template=@launch_template, screenscraper_id=@screenscraper_id
        WHERE id=${id}`)
      .run({
          name: data.name || '',
          short_name: data.short_name || '',
          folder,
          extensions: data.extensions || '',
          default_core: data.default_core || '',
          default_emulator: data.default_emulator || '',
          launch_template: data.launch_template || '',
          screenscraper_id: data.screenscraper_id || null
      });
    library?.ensureFolders();
    return true;
});

// Deleting a system that EmuLatte ships has to stick, or seeding would hand it straight back
// on the next launch. The short name is remembered; Settings > Library takes them all back.
ipcMain.handle('delete-system', (_, id) => {
    if (!db) return false;
    const row = db.prepare('SELECT short_name FROM systems WHERE id=?').get(id);
    db.prepare('DELETE FROM games WHERE system_id=?').run(id);
    db.prepare('DELETE FROM systems WHERE id=?').run(id);
    if (row?.short_name) library?.dismiss(row.short_name);
    return true;
});

// ── GAMES ─────────────────────────────────────────────────────────────────────
ipcMain.handle('get-games', () => {
    if (!db) return [];
    return db.prepare(`
        SELECT g.*, s.name AS system_name, s.short_name AS system_short,
               s.launch_template, s.default_core, s.default_emulator
        FROM games g
        LEFT JOIN systems s ON g.system_id = s.id
        ORDER BY g.title ASC
    `).all();
});

function insertGame(data) {
    if (!db) return null;
    const r = db.prepare(`INSERT INTO games
        (system_id, title, rom_path, description, year, developer, publisher,
         genre, players, rating, launch_override)
        VALUES (@system_id, @title, @rom_path, @description, @year, @developer, @publisher,
                @genre, @players, @rating, @launch_override)`)
      .run({
          system_id:       data.system_id       || null,
          title:           data.title           || '',
          rom_path:        data.rom_path        || '',
          description:     data.description     || '',
          year:            data.year            || '',
          developer:       data.developer       || '',
          publisher:       data.publisher       || '',
          genre:           data.genre           || '',
          players:         data.players         || '',
          rating:          data.rating          || '',
          launch_override: data.launch_override || ''
      });
    ensureScummvmTarget(data.rom_path);   // make ScummVM games launchable automatically (fill empty .scummvm)
    return r.lastInsertRowid;
}

ipcMain.handle('update-game', (_, id, data) => {
    if (!db) return false;
    const allowed = ['system_id','title','rom_path','description','year','developer','publisher',
                     'genre','players','rating','cover','hero','logo','screenshot',
                     'fav','want','launch_override','core_override','screenscraper_id','ra_game_id'];
    const keys = Object.keys(data).filter(k => allowed.includes(k));
    if (!keys.length) return false;
    const fields = keys.map(k => `${k}=@${k}`).join(', ');
    db.prepare(`UPDATE games SET ${fields} WHERE id=${id}`).run(data);
    return true;
});

function deleteGameById(id) {
    if (!db) return false;
    // Clean up the art we manage (never the ROM, never user-picked LOCAL files outside imagesDir)
    // and the playlist links, since foreign_keys/cascade isn't enabled on this connection.
    const g = db.prepare('SELECT cover, hero, logo, screenshot FROM games WHERE id=?').get(id);
    if (g) {
        [g.cover, g.hero, g.logo, ...(g.screenshot ? g.screenshot.split('|') : [])]
            .filter(Boolean)
            .forEach(p => { try { if (p.startsWith(imagesDir)) fs.unlinkSync(p); } catch {} });
    }
    try { const mp = path.join(manualsDir, `${id}_manual.pdf`); if (fs.existsSync(mp)) fs.unlinkSync(mp); } catch {}
    db.prepare('DELETE FROM playlist_games WHERE game_id=?').run(id);
    db.prepare('DELETE FROM games WHERE id=?').run(id);
    return true;
}
ipcMain.handle('delete-game', (_, id) => deleteGameById(id));

// ── PERSONAL NOTES ────────────────────────────────────────────────────────────
// Plain text, the player's own. Saved as they type, so this is called often and does nothing
// but write: no trimming, because a trailing newline mid-sentence is someone still typing
// rather than whitespace to tidy. The timestamp goes back to 0 when the text is emptied, so
// "has notes" and "was edited" never disagree.
const NOTES_MAX = 200000;   // a cap on a runaway paste, not on anyone's notes

ipcMain.handle('set-game-notes', (_, id, text) => {
    if (!db || id == null) return { ok: false };
    const notes = String(text ?? '').slice(0, NOTES_MAX);
    const ts = notes.trim() ? Date.now() : 0;
    try {
        const r = db.prepare('UPDATE games SET notes=?, notes_updated=? WHERE id=?').run(notes, ts, id);
        return { ok: r.changes === 1, updated: ts };
    } catch (e) { return { ok: false, error: e.message }; }
});

ipcMain.handle('set-game-flag', (_, id, field, value) => {
    if (!db || !['fav', 'want'].includes(field)) return false;
    db.prepare(`UPDATE games SET ${field}=? WHERE id=?`).run(value ? 1 : 0, id);
    return true;
});

ipcMain.handle('update-last-played', (_, id) => {
    if (!db) return;
    db.prepare('UPDATE games SET last_played=? WHERE id=?').run(Date.now(), id);
});

// ── SETTINGS ─────────────────────────────────────────────────────────────────
ipcMain.handle('get-setting', (_, key) => {
    if (!db) return null;
    const row = db.prepare('SELECT value FROM settings WHERE key=?').get(key);
    return row ? row.value : null;
});

// ── LIBRARY REPORT ────────────────────────────────────────────────────────────
// Settings, Library Report: a picked set of stats saved as a web page, a PDF or images.
require('./report-main.js').registerReportIpc({
    ipcMain, getDb: () => db, baseDir, BrowserWindow, dialog, nativeImage: require('electron').nativeImage,
});

ipcMain.handle('set-setting', (_, key, value) => {
    if (!db) return;
    db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run(key, String(value ?? ''));
});

// ── OMARCHY ──────────────────────────────────────────────────────────────────
// Everything in this section is desktop-level integration that switches itself on when
// Omarchy (or, for the window-management half, any Hyprland session) is detected, and is
// invisible everywhere else. There is no separate build and no separate platform: this is the
// same Linux app, aware of the desktop it happens to be sitting on.
//
// See docs/omarchy-plan.md for what carries over from the sibling app and what does not.

const settingGet = (key, fallback = null) => {
    try { return db?.prepare('SELECT value FROM settings WHERE key=?').get(key)?.value ?? fallback; }
    catch { return fallback; }
};
const settingSet = (key, value) => {
    try { db?.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run(key, String(value ?? '')); }
    catch {}
};
// Settings that decide how windows behave default to ON, and are stored as '1'/'0' so an
// absent row means "never chosen" and takes the default rather than reading as false.
const settingFlag = (key, dflt) => { const v = settingGet(key); return v === null || v === '' ? dflt : v === '1'; };

const gameWindowMode = () => settingGet('omarchy_game_window_mode', omarchy.GAME_WINDOW_MODE_DEFAULT);

/*
 * Emulator window classes learned in previous sessions.
 *
 * ⚠️ This is persisted rather than re-derived because learning costs a launch: the class is
 * read back off the window the emulator actually opened, so the very first launch of a new
 * emulator cannot be fullscreened, only every one after it. Throwing the list away between
 * sessions would spend that first launch again every time the app restarted.
 */
function knownGameClasses() {
    try {
        const list = JSON.parse(settingGet('omarchy_game_classes', '[]'));
        return Array.isArray(list) ? list.filter(c => typeof c === 'string' && c) : [];
    } catch { return []; }
}

function rememberGameClass(cls) {
    if (!cls) return false;
    const known = knownGameClasses();
    if (known.includes(cls)) return false;
    known.push(cls);
    settingSet('omarchy_game_classes', JSON.stringify(known));
    return true;
}

// ── A game session ───────────────────────────────────────────────────────────
// Counted, not boolean. Two emulators can be open at once, and the inhibitor has to survive
// the first one closing.
//
// ⚠️ An idle INHIBITOR rather than flipping the desktop's idle setting: an inhibitor dies with
// the process holding it, whereas a toggle left flipped by a crash would leave someone's lock
// screen disabled indefinitely. Persistent state that outlives a crash is exactly what a game
// launcher should not leave behind on a desktop.
//
// This matters more here than it does for a mouse-and-keyboard library: a pad-only Couch
// session generates no input the desktop can see at all, so its idea of idle and the player's
// have nothing in common.
let _liveSessions = 0;

function beginGameSession() {
    if (++_liveSessions !== 1) return;
    if (settingFlag('omarchy_hold_idle', true))  omarchy.inhibitIdle(true, powerSaveBlocker);
    if (settingFlag('omarchy_power_profile', true)) omarchy.setGamingPower(true);
}

function endGameSession() {
    if (_liveSessions === 0 || --_liveSessions !== 0) return;
    omarchy.inhibitIdle(false, powerSaveBlocker);
    omarchy.setGamingPower(false);
    restoreCouchFullscreen();
}

/*
 * The one place an emulator is started. Every launch route goes through here so the session
 * hooks cannot be forgotten by the next one that is added.
 *
 * ⚠️ `detached` + `unref` is what stops a game dying when EmuLatte is closed mid-play, and it
 * does NOT stop us hearing about its exit: unref only releases the event loop's reference, the
 * handle still emits, and the closure below keeps it alive. The 'error' listener is not
 * optional either, spawn reports a failure asynchronously, so a try/catch alone would let an
 * unhandled 'error' event take the whole app down.
 */
// ── WHY A GAME MAY HAVE TO GO THROUGH XWAYLAND ───────────────────────────────
// RetroArch's native Wayland path gets the viewport wrong when the output it lands on uses a
// FRACTIONAL scale. Measured on a 3440x1440 monitor at scale 1.25, with grim and a pixel
// count rather than an opinion:
//
//     native Wayland   padding left 779, right 0   -> shoved right, cut off at the edge
//     XWayland         padding left 623, right 623 -> centred, full height
//
// The compositor places the window correctly in both cases (2752x1152 logical at the right
// spot), so this is inside RetroArch, and no combination of fullscreen mode, aspect index or
// hand-computed custom viewport fixes it. Costs nothing measurable: 57.6 fps against 57.9.
//
// Only when a fractional scale is actually in play. An integer-scaled session renders
// correctly on Wayland natively, which is the better path, and keeps its own vsync.
//
// ⚠️ This is the EMULATOR child process only. Relaunching EmuLatte itself under XWayland was
// tried and abandoned as fragile with the AppImage runtime (see docs/omarchy-plan.md); this is
// one spawned process with one environment variable, which is a different proposition.
function fractionalScaleInUse() {
    try {
        if (!omarchy.isHyprland()) return false;
        return omarchy.monitors().some(m => {
            const s = Number(m.scale);
            return Number.isFinite(s) && Math.abs(s - Math.round(s)) > 0.001;
        });
    } catch { return false; }
}
function emulatorEnv() {
    const env = { ...process.env };
    if (!settingFlag('xwayland_on_fractional', true) || !fractionalScaleInUse()) return env;
    // ⚠️ No X server, no X11 path. Without this the switch below would hand the emulator a
    // session it cannot connect to at all, which is worse than an off-centre picture.
    if (!env.DISPLAY) return env;
    // ⚠️ Every one of these, not just WAYLAND_DISPLAY. Omarchy exports GDK_BACKEND=wayland
    // for the whole session, so dropping WAYLAND_DISPLAY on its own leaves GTK pointed at a
    // Wayland display that is no longer named: "cannot open display: :0", and the emulator
    // exits before it draws a frame. Switching toolkits means switching all of them together.
    delete env.WAYLAND_DISPLAY;
    delete env.MOZ_ENABLE_WAYLAND;
    env.GDK_BACKEND      = 'x11';
    env.QT_QPA_PLATFORM  = 'xcb';
    env.SDL_VIDEODRIVER  = 'x11';
    env.CLUTTER_BACKEND  = 'x11';
    env.XDG_SESSION_TYPE = 'x11';
    return env;
}

/*
 * Every emulator this session started, so a deliberate quit can take them with it.
 *
 * ⚠️ The PID here is `bash -c`, not the emulator: the real process is its child. Because the
 * spawn is `detached`, bash leads its own process GROUP, so signalling -pid reaches the whole
 * group, bash and emulator together. Signalling the pid alone would kill the wrapper and
 * leave RetroArch running with nothing watching it.
 */
const liveEmulators = new Set();
const anyGameRunning = () => liveEmulators.size > 0;

/*
 * Work that would be thrown away by quitting: downloads here in main, and the scrape queue,
 * which lives in the renderer and says so through set-busy. Quitting is allowed to end any of
 * it, but never without being asked first.
 */
const busyJobs = new Map();
let busySeq = 0;
function markBusy(label) { const k = ++busySeq; busyJobs.set(k, label); return k; }
function clearBusy(k) { busyJobs.delete(k); }
async function whileBusy(label, fn) { const k = markBusy(label); try { return await fn(); } finally { clearBusy(k); } }
ipcMain.handle('set-busy', (_, key, label) => {
    // The renderer owns one slot per key, so a queue that ends without saying so cannot wedge
    // the register: starting it again just replaces the entry.
    const id = `r:${key}`;
    if (label) busyJobs.set(id, label); else busyJobs.delete(id);
    return { ok: true };
});
const busyList = () => [...busyJobs.values()];

function launchEmulator(cmd) {
    const child = spawn('bash', ['-c', cmd], { detached: true, stdio: 'ignore', env: emulatorEnv() });
    child.on('error', () => {});
    child.unref();
    if (child.pid) liveEmulators.add(child.pid);
    beginGameSession();
    let ended = false;
    const done = () => {
        if (ended) return;
        ended = true;
        if (child.pid) liveEmulators.delete(child.pid);
        endGameSession();
    };
    child.on('exit', done);
    child.on('close', done);
    learnAndRuleFor(child.pid);
    return child;
}

// Signal a detached child's whole process group, politely first.
function signalGroup(pid, sig) {
    try { process.kill(-pid, sig); return true; }
    catch { try { process.kill(pid, sig); return true; } catch { return false; } }
}

/*
 * Quit EmuLatte and everything it started.
 *
 * Closing the window deliberately leaves a running game alone: that is the point of spawning
 * detached, so the library can be shut while something is being played. This is the other
 * intention, said out loud: stop the lot. SIGTERM so an emulator can flush its saves, then
 * SIGKILL for anything still standing, then quit.
 */
let shuttingDown = false;
/*
 * ⚠️ 'hard' is the DEFAULT, and only closing the window softens it.
 *
 * The other way round looked right and was wrong: Chromium eats SIGTERM and turns it into an
 * ordinary quit without any signal handler running, so a terminated EmuLatte would have read
 * as a soft quit and left the emulator orphaned. Anything that is not a window close, a
 * signal, a logout, a relaunch, is a real shutdown.
 */
let quitMode = 'hard';

// Kill every emulator this session started. Synchronous, because will-quit does not wait.
function killEmulators() {
    const running = [...liveEmulators];
    for (const pid of running) signalGroup(pid, 'SIGTERM');
    if (!running.length) return 0;
    // A short spin rather than a timer: will-quit gives us no asynchronous time at all.
    const until = Date.now() + 900;
    while (Date.now() < until) {
        let alive = false;
        for (const pid of running) { try { process.kill(pid, 0); alive = true; } catch {} }
        if (!alive) break;
    }
    for (const pid of running) { try { process.kill(pid, 0); signalGroup(pid, 'SIGKILL'); } catch {} }
    return running.length;
}

async function shutdownEverything({ ask = false, from = 'request' } = {}) {
    if (shuttingDown) return;
    const games = liveEmulators.size;
    const jobs = busyList();

    if (ask && (games || jobs.length)) {
        const lines = [];
        if (games) lines.push(games === 1 ? 'A game is running.' : `${games} games are running.`);
        for (const j of jobs) lines.push(j);
        const { response } = await dialog.showMessageBox({
            type: 'question',
            buttons: ['Quit anyway', 'Cancel'],
            defaultId: 1,          // the safe one, because this ends work in progress
            cancelId: 1,
            title: 'Quit EmuLatte',
            message: 'Something is still going.',
            detail: `${lines.join('\n')}\n\nQuitting now ends it. A game is closed and anything it has not saved is lost; a scrape or download stops where it is.`,
        });
        if (response !== 0) return;
    }

    shuttingDown = true;
    quitMode = 'hard';
    console.log(`[quit] shutting down (${from}); games: ${games}, jobs: ${jobs.length}`);
    app.quit();
    setTimeout(() => app.exit(0), 2500);   // nothing may hold the quit open
}

/*
 * ⚠️ The cleanup lives HERE, not in a signal handler.
 *
 * Electron does not let `process.on('SIGTERM')` run: Chromium takes the signal and turns it
 * into an ordinary quit. Measured, a SIGTERM fires before-quit, will-quit and quit, and the
 * signal handler never runs at all, which is why a terminated EmuLatte used to leave the
 * emulator orphaned on the desktop.
 *
 * Closing the window is left alone deliberately: spawning detached is what lets somebody shut
 * the library and keep playing, so that path marks itself soft and the game lives.
 */
app.on('will-quit', () => {
    if (quitMode !== 'hard') return;
    const n = killEmulators();
    if (n) console.log(`[quit] closed ${n} emulator${n !== 1 ? 's' : ''}`);
    try { omarchy.inhibitIdle(false, powerSaveBlocker); } catch {}
    try { omarchy.setGamingPower(false); } catch {}
    try { db?.pragma('wal_checkpoint(TRUNCATE)'); } catch {}
});

// Ctrl+Q on any of EmuLatte's windows. Bound per window rather than as a global accelerator:
// a global one would take Ctrl+Q away from every other app on the desktop.
function bindQuitShortcut(win) {
    if (!win || win.isDestroyed()) return;
    win.webContents.on('before-input-event', (event, input) => {
        if (input.type !== 'keyDown') return;
        const q = String(input.key || '').toLowerCase() === 'q';
        if (q && input.control && !input.alt && !input.meta) {
            event.preventDefault();
            shutdownEverything({ ask: true, from: 'Ctrl+Q' });
        }
    });
}

ipcMain.handle('quit-everything', () => { shutdownEverything({ ask: true, from: 'menu' }); return { ok: true }; });

/*
 * Find out what window class this emulator opens under, and rule it from now on.
 *
 * Nothing is awaited by the caller and nothing is reported: a class that never turns up is the
 * normal outcome for a game that failed to start or was closed at once, and a window rule is
 * never worth interrupting play over.
 */
function learnAndRuleFor(pid) {
    if (!omarchy.isHyprland() || !settingFlag('omarchy_window_rules', true)) return;
    omarchy.learnGameClass(pid).then(cls => {
        if (!cls) return;
        if (rememberGameClass(cls)) omarchy.applyGameWindowRule(cls, gameWindowMode());
    }).catch(() => {});
}

// ── Wearing the desktop's palette ────────────────────────────────────────────
// The renderer owns the theme table, so main.js only reports what Omarchy currently declares
// and says when it changes. `omarchy theme set` rewrites the state directory, and the watcher
// debounces the two or three events one switch produces.
let _stopThemeWatch = null;

function startThemeWatch() {
    if (_stopThemeWatch || !omarchyTheme.isSupported()) return;
    _stopThemeWatch = omarchyTheme.watch(desc => {
        for (const w of BrowserWindow.getAllWindows()) {
            if (!w.isDestroyed()) w.webContents.send('omarchy-theme-changed', desc);
        }
    });
}

app.on('will-quit', () => {
    try { _stopThemeWatch && _stopThemeWatch(); } catch {}
    // ⚠️ Put the power profile back even on an abrupt quit with a game still running. The
    // inhibitor takes care of itself (it dies with this process); the profile does not.
    if (_liveSessions > 0) { _liveSessions = 1; endGameSession(); }
});

/*
 * Once per start: the window rules for this session, the theme watch, and telling the desktop
 * where this installation is.
 */
function omarchyStartup() {
    if (omarchy.isHyprland() && settingFlag('omarchy_window_rules', true)) {
        omarchy.applyWindowRules({ gameWindowMode: gameWindowMode(), gameClasses: knownGameClasses() });
    }
    startThemeWatch();
    try {
        desktopDescriptor.publish({
            version: app.getVersion(),
            baseDir,
            configDir,
            libraryDb: dbPath,
            imagesDir,
            romsDir: library?.romsRoot() || null,
            biosDir: library?.biosRoot() || null,
            selfExecutable: process.execPath,
            // ⚠️ The authoritative answer when we are an AppImage: the exact file we were
            // launched from, rather than whichever one a directory scan happens to see first.
            appImagePath: process.env.APPIMAGE || null,
            // ⚠️ Published rather than duplicated. A desktop widget asking "is a game running"
            // has to know what an emulator's window looks like, and that list is learned here
            // at runtime. A copy in the plugin would be right the day it was written and wrong
            // the first time someone added an emulator.
            gameClasses: [...new Set([...omarchy.SEED_GAME_CLASSES, ...knownGameClasses()])],
        });
    } catch {}
}

// ── IPC ──────────────────────────────────────────────────────────────────────
// One call answers the whole Omarchy pane. Every probe in it is a filesystem read or a short
// spawn, so it is cheap enough to re-run whenever the pane is opened, and re-running it is how
// the pane reflects an install the user just did in a terminal.
ipcMain.handle('omarchy-status', () => ({
    ...omarchy.describe(),
    theme: omarchyTheme.describe(),
    geometry: omarchy.hyprGeometry(),
    tools: omarchy.toolStatus(),
    // Standalone emulators are carried separately from tools and never folded into `gap`:
    // three of the shipped presets have no core and genuinely need one, the rest are a
    // matter of taste, and neither belongs in a count of what this host is missing.
    emulators: omarchy.emulatorStatus(),
    gap: omarchy.gapSummary(),
    // The app reports only what it is responsible for: emulation, never the PC-gaming half.
    installers: omarchy.installerStatus().filter(i => !i.pcGaming),
    tuning: omarchy.systemTuning(),
    tuningCommand: omarchy.tuningCommand(),
    settings: {
        windowRules:  settingFlag('omarchy_window_rules', true),
        holdIdle:     settingFlag('omarchy_hold_idle', true),
        powerProfile: settingFlag('omarchy_power_profile', true),
        matchGeometry: settingFlag('omarchy_match_geometry', true),
        // On by default wherever Hyprland is running: the title bar is dead weight under any
        // tiling compositor, not only under Omarchy.
        compactChrome: settingFlag('omarchy_compact_chrome', true),
        gameWindowMode: gameWindowMode(),
        knownGameClasses: knownGameClasses(),
    },
}));

ipcMain.handle('omarchy-theme', () => omarchyTheme.describe());

ipcMain.handle('omarchy-install-tools',  (_, keys) => omarchy.openInstallTerminal(Array.isArray(keys) ? keys : []));
ipcMain.handle('omarchy-run-installer',  (_, key)  => omarchy.runInstaller(key));
ipcMain.handle('omarchy-run-tuning',     ()        => {
    const cmd = omarchy.tuningCommand();
    return cmd ? omarchy.openTerminalWith(cmd) : { ok: false, error: 'Nothing to change, every setting is already where it should be.' };
});

ipcMain.handle('omarchy-set-flag', (_, key, on) => {
    const allowed = ['omarchy_window_rules', 'omarchy_hold_idle', 'omarchy_power_profile',
                     'omarchy_match_geometry', 'omarchy_compact_chrome'];
    if (!allowed.includes(key)) return { ok: false, error: `Unknown setting: ${key}` };
    settingSet(key, on ? '1' : '0');
    if (key === 'omarchy_window_rules' && on) {
        omarchy.applyWindowRules({ gameWindowMode: gameWindowMode(), gameClasses: knownGameClasses() });
    }
    return { ok: true };
});

ipcMain.handle('omarchy-set-game-window-mode', (_, mode) => {
    if (!Object.prototype.hasOwnProperty.call(omarchy.GAME_WINDOW_MODES, mode)) {
        return { ok: false, error: `Unknown window mode: ${mode}` };
    }
    settingSet('omarchy_game_window_mode', mode);
    // ⚠️ A Hyprland rule cannot be withdrawn once set, so the new mode cannot simply replace
    // the old one: the compositor has to be made to forget every runtime rule first, which is
    // what reload does. Nothing here calls that on its own, the user asked for the change.
    return { ok: true, applied: false, needsReload: true };
});

// Make the change take effect now rather than next start.
//
// ⚠️ Not free, and the button that calls this says so: `hyprctl reload` drops every window
// rule added at runtime this session, including ones other tools set, and only ours are put
// back. It does not touch the user's own config, which is what it re-reads.
ipcMain.handle('omarchy-reload-rules', () => {
    const r = omarchy.reloadConfig();
    if (!r.ok) return { ok: false, error: 'Hyprland did not accept the reload.' };
    return { ok: true, ...omarchy.applyWindowRules({ gameWindowMode: gameWindowMode(), gameClasses: knownGameClasses() }) };
});

// ── LAUNCH ────────────────────────────────────────────────────────────────────
// Build the shell launch command for a game row (joined with its system fields).
// Shared by launch-game and add-to-clarity so EmuLatte and Clarity run it identically.
// ── RETROARCH LAUNCH OVERRIDES ────────────────────────────────────────────────
// EmuLatte writes its OWN .cfg files and layers them onto a launch with --appendconfig, so the
// user's host retroarch.cfg is never modified. Scopes stack global → system → game (game wins).
const raOverrideDir  = () => { const d = path.join(configDir, 'retroarch_overrides'); fs.mkdirSync(d, { recursive: true }); return d; };
const raOverridePath = (scope, refId) => path.join(raOverrideDir(), `${scope}_${refId || 0}.cfg`);

function getRetroArchCfgDir() {
    const variant = db?.prepare('SELECT value FROM settings WHERE key=?').get('retroarch_variant')?.value || detectRetroArch();
    return variant === 'flatpak'
        ? path.join(os.homedir(), '.var', 'app', 'org.libretro.RetroArch', 'config', 'retroarch')
        : path.join(os.homedir(), '.config', 'retroarch');
}
const hostRaCfgPath = () => path.join(getRetroArchCfgDir(), 'retroarch.cfg');

// ── EMULATTE-OWNED RETROARCH CONFIG ───────────────────────────────────────────
// RetroArch runs as an engine on EmuLatte's OWN config (launched with --config), never the
// host's. The base is seeded clean: only directory/path keys are imported from the host so
// cores/BIOS/saves resolve; everything else stays at RetroArch defaults. EmuLatte owns it.
const RA_PATH_KEYS = [
    'system_directory', 'libretro_directory', 'libretro_info_path', 'core_assets_directory',
    'savefile_directory', 'savestate_directory', 'video_shader_dir', 'assets_directory',
    'joypad_autoconfig_dir', 'overlay_directory', 'osk_overlay_directory', 'input_remapping_directory',
    'playlist_directory', 'thumbnails_directory', 'cheat_database_path', 'cursor_directory',
    'video_filter_dir', 'audio_filter_dir', 'rgui_browser_directory', 'rgui_config_directory',
    'recording_config_directory', 'recording_output_directory', 'video_layout_directory',
    'cache_directory', 'content_database_path', 'log_dir',
];
function ownedRaCfgPath() {
    const custom = db?.prepare('SELECT value FROM settings WHERE key=?').get('ra_config_path')?.value;
    return custom || path.join(configDir, 'retroarch', 'emulatte-retroarch.cfg');
}
function parseRaCfg(file) {
    const map = {};
    try {
        for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
            if (line.trim().startsWith('#')) continue;
            const m = line.match(/^\s*([A-Za-z0-9_]+)\s*=\s*"?(.*?)"?\s*$/);
            if (m) map[m[1]] = m[2];
        }
    } catch {}
    return map;
}
function readHostPathKeys() {
    const out = {};
    let txt = ''; try { txt = fs.readFileSync(hostRaCfgPath(), 'utf8'); } catch {}
    for (const k of RA_PATH_KEYS) {
        const m = txt.match(new RegExp(`^\\s*${k}\\s*=\\s*"([^"]*)"`, 'm'));
        if (m) out[k] = m[1];
    }
    return out;
}
// Merge keys into a .cfg, updating existing lines in place and appending new ones.
function writeRaCfgKeys(file, updates) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    let lines = []; try { lines = fs.readFileSync(file, 'utf8').split('\n'); } catch {}
    const seen = new Set();
    lines = lines.map(line => {
        const m = line.match(/^\s*([A-Za-z0-9_]+)\s*=/);
        if (m && Object.prototype.hasOwnProperty.call(updates, m[1])) { seen.add(m[1]); return `${m[1]} = "${updates[m[1]]}"`; }
        return line;
    });
    for (const [k, v] of Object.entries(updates)) if (!seen.has(k)) lines.push(`${k} = "${v}"`);
    fs.writeFileSync(file, lines.join('\n').replace(/\n*$/, '\n'), 'utf8');
}
// Create the owned config if missing (or re-seed when force=true): clean + imported paths.
function ensureOwnedRaCfg(force = false) {
    const file = ownedRaCfgPath();
    if (!force && fs.existsSync(file)) return file;
    const biosPin = library ? { system_directory: library.biosRoot() } : {};
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const lines = [
        '# EmuLatte-owned RetroArch configuration.',
        '# Seeded clean — only directory paths were imported from your host config; everything else is RetroArch defaults.',
        '# Tailor this from EmuLatte (Settings -> RetroArch). RetroArch is the engine; this is the config.',
        'config_save_on_exit = "true"',
        ...Object.entries({ ...inputDefaults(), ...videoDefaults(), ...savestateDefaults() }).map(([k, v]) => `${k} = "${v}"`),
        ...Object.entries({ ...readHostPathKeys(), ...biosPin }).map(([k, v]) => `${k} = "${v}"`),
    ];
    fs.writeFileSync(file, lines.join('\n') + '\n', 'utf8');
    return file;
}
// ── THE VIDEO DEFAULTS EMULATTE PICKS FOR ITSELF ─────────────────────────────
// RetroArch's own compiled-in default is the legacy `gl` driver, and on a modern desktop that
// is not a neutral choice, it is a slow one. Measured on an RTX 4060 Ti, NES, fullscreen at
// 3440x1440 with a CRT shader:
//
//     gl                 29.1 fps   207% of the time a frame should take (half speed)
//     vulkan             54.6 fps   110%
//     vulkan + threaded  58.6 fps   103%
//
// The core itself runs at 800+ fps unthrottled, so none of that is emulation cost: it is the
// driver. `gl` also cannot load slang shaders at all, which is the only kind libretro ships
// any more, so the shader a user picks silently does nothing on top of running at half speed.
function detectVideoDriver() {
    // Vulkan needs both a loader and at least one installed ICD; either missing and RetroArch
    // falls back on its own, badly. glcore is the fallback rather than gl because it is the
    // older of the two that can still load slang shaders.
    const loader = ['/usr/lib/libvulkan.so.1', '/usr/lib64/libvulkan.so.1', '/usr/lib/x86_64-linux-gnu/libvulkan.so.1']
        .some(f => { try { return fs.existsSync(f); } catch { return false; } });
    const icd = ['/usr/share/vulkan/icd.d', '/usr/local/share/vulkan/icd.d', path.join(os.homedir(), '.local/share/vulkan/icd.d')]
        .some(d => { try { return fs.readdirSync(d).some(f => f.endsWith('.json')); } catch { return false; } });
    return (loader && icd) ? 'vulkan' : 'glcore';
}
// Threaded video buys the last 7% but is a known problem for cores that render in hardware, so
// it is a global default that gets switched back off for those systems at launch. See
// launchConfigFile.
const HW_RENDERED_SYSTEMS = new Set(['gc', 'wii', 'ps2', 'ps3', 'psp', 'vita', 'dc', '3ds', 'switch', 'saturn']);

// ── WHAT GRAPHICS API A CORE ACTUALLY NEEDS ───────────────────────────────────
// Every libretro core states this itself, in the .info file that sits beside it:
//
//     required_hw_api = "OpenGL Core >= 3.3 | OpenGL ES >= 2.0"
//
// That line is Mupen64Plus-Next's, the N64 default, and it says nothing about Vulkan.
// videoDefaults() writes video_driver = "vulkan" for everything, because it is the fastest
// thing available on most machines, and RetroArch cannot hand an OpenGL core a Vulkan
// context. The core then fails to start, and whether that surfaces as a tidy error or as a
// hard crash is up to the GPU driver, which is exactly why N64 can be fine on one machine
// and die on another with the same EmuLatte and the same ROM.
//
// So the driver is decided per core, from what the core asks for, instead of once for
// everything. Of the cores installed on this machine it moves n64 (mupen64plus-next),
// nds (desmume), melonds and kronos onto glcore, and leaves dolphin, flycast, ppsspp and
// parallel_n64 on vulkan, because those four do list Vulkan among the APIs they accept.
//
// Reading the declaration also tells us the core renders in hardware at all, which is what
// HW_RENDERED_SYSTEMS was guessing at by name. The list stays as the fallback for a
// standalone emulator, or a core whose .info is missing.
function coreHwApi(coreName) {
    const base = String(coreName || '').split('/').pop().replace(/\.so$/, '');
    if (!base) return '';
    for (const d of coreInfoSearchDirs()) {
        try {
            const txt = fs.readFileSync(path.join(d, base + '.info'), 'utf8');
            const m = txt.match(/^\s*required_hw_api\s*=\s*"([^"]*)"/m);
            if (m) return m[1].trim();
            return '';            // the .info is there and says nothing: a software core
        } catch {}
    }
    return '';
}

// Only ever corrects a combination that cannot work. A driver the user picked themselves is
// left alone unless the core flatly cannot run on it, because obeying EmuLatte's own
// RetroArch pages matters more than a preference of ours.
function applyCoreVideoNeeds(cfg, coreName) {
    const api = coreHwApi(coreName);
    if (!api) return '';
    const before = String(cfg.video_driver || '').toLowerCase();
    const wantsCore = /opengl\s+core/i.test(api);
    const offersVulkan = /vulkan/i.test(api);
    const offersGl = /opengl/i.test(api);
    if (before === 'vulkan' && !offersVulkan && offersGl) cfg.video_driver = wantsCore ? 'glcore' : 'gl';
    // The legacy `gl` driver does not serve an OpenGL Core profile request.
    else if (before === 'gl' && wantsCore) cfg.video_driver = 'glcore';
    cfg.video_threaded = 'false';          // it renders in hardware, so threading is out
    return cfg.video_driver === before ? '' : `${before || '(unset)'} -> ${cfg.video_driver}`;
}
// The pad-native way into RetroArch's own menu mid-game, and back out of the game entirely.
// Same enum for both: 0 none, 1 Down+Y+L+R, 2 L3+R3, 3 L1+R1+Start+Select, 4 Start+Select.
// A save state is only worth offering if you can tell which one it is, so RetroArch is asked
// to write its screenshot beside every one.
function savestateDefaults() {
    return { savestate_thumbnail_enable: 'true' };
}
function inputDefaults() {
    return {
        input_menu_toggle_gamepad_combo: '2',   // L3 + R3 opens the RetroArch menu
        input_quit_gamepad_combo: '4',          // Select + Start leaves the game
    };
}
function videoDefaults() {
    return {
        video_driver: detectVideoDriver(),
        video_threaded: 'true',
        video_vsync: 'true',
        video_smooth: 'false',          // sharp pixels; bilinear blur is not what retro wants
        video_fullscreen: 'true',       // a game started from a library belongs on the whole screen
        video_windowed_fullscreen: 'true',
        // Keep the system's own shape and letterbox around it, rather than stretching a 4:3
        // console across an ultrawide. Left unset, RetroArch filled the whole 3440x1440 and
        // Alex Kidd came out a third too wide. 22 is "core provided": the core says what shape
        // it is and RetroArch fits the largest copy of that shape on the screen, centred.
        aspect_ratio_index: '22',
        video_aspect_ratio_auto: 'false',
        video_scale_integer: 'false',   // fill the screen; integer scaling would leave bars
        // ⚠️ RetroArch's own default is ON, and it quietly loads a preset of its own choosing
        // per core or per game from the config folder. The user then sees a shader on one
        // system and not another, having picked neither. EmuLatte applies what its Express and
        // RetroArch pages say and nothing else; the Express toggle can turn this back on.
        auto_shaders_enable: 'false',
    };
}

// ⚠️ The owned config is written ONCE and then never revisited, so whatever the host config
// happened to say at that moment is what EmuLatte is stuck with. If RetroArch had not been run
// yet, or wrote its config a minute later, the owned config ends up with no libretro_directory
// at all, `retroarch -L nestopia_libretro.so` cannot resolve a thing, and every game fails to
// launch, silently, for the life of the install.
//
// So the essentials are checked on every start and repaired in place: the folders cores and
// core info really live in, taken from the host config when it has them and from the machine
// itself when it does not.
function repairOwnedRaCfg() {
    const file = ensureOwnedRaCfg();
    const cur = parseRaCfg(file);
    const host = readHostPathKeys();
    const updates = {};
    const abs = v => String(v || '').replace(/^~(?=[/\\])/, os.homedir());
    const stale = (k) => {
        const v = cur[k];
        if (!v || v === 'default') return true;
        const p = abs(v);
        try { if (!fs.existsSync(p)) return true; } catch { return true; }
        // ⚠️ Existing is not the same as useful. RetroArch writes its own default
        // ~/.config/retroarch/cores back into the config on exit, and that folder exists and is
        // empty on a machine whose cores came from a package manager. Pointing at it is exactly
        // as broken as pointing nowhere, so an empty one counts as stale.
        if (k === 'libretro_directory') return !hasCores(p);
        if (k === 'libretro_info_path') return !hasCoreInfo(p);
        return false;
    };
    // Everything the host knows and we do not. A good value we already hold is never overwritten.
    for (const [k, v] of Object.entries(host)) {
        if (!v || !stale(k)) continue;
        if (k === 'libretro_directory' && !hasCores(abs(v))) continue;       // the host is wrong too
        if (k === 'libretro_info_path' && !hasCoreInfo(abs(v))) continue;
        updates[k] = v;
    }
    // Cores and their .info files: fall back to the machine itself when no config knows.
    if (!updates.libretro_directory && stale('libretro_directory')) {
        const d = coreSearchDirs().find(hasCores);     if (d) updates.libretro_directory = d;
    }
    if (!updates.libretro_info_path && stale('libretro_info_path')) {
        const d = coreInfoSearchDirs().find(hasCoreInfo); if (d) updates.libretro_info_path = d;
    }
    // Video and pad combos: only ever filled in when absent, so anything chosen on purpose stands.
    for (const [k, v] of Object.entries({ ...videoDefaults(), ...inputDefaults(), ...savestateDefaults() }))
        if (cur[k] == null || cur[k] === '') updates[k] = v;
    if (library) {
        updates.system_directory = library.biosRoot();     // always ours
        updates.video_shader_dir = library.shaderRoot();   // ditto: EmuLatte's shaders, not the host's
    }
    if (Object.keys(updates).length) {
        writeRaCfgKeys(file, updates);
        console.log('[retroarch] repaired the owned config:', Object.keys(updates).join(', '));
    }
    return { file, updates: Object.keys(updates) };
}

// Re-derive only the path keys from the local host config (portability / a new machine).
// Re-deriving the path keys from the host must not hand system_directory back to the host's
// own BIOS folder. EmuLatte's BIOS folder is the one the user drops files into.
const reimportRaPaths = () => {
    const f = ensureOwnedRaCfg();
    const keys = readHostPathKeys();
    delete keys.system_directory;     // the BIOS folder is ours
    delete keys.video_shader_dir;     // so are the shaders
    writeRaCfgKeys(f, keys);
    if (library) library.pinBiosDir();
    return f;
};

function readRaCfgKey(key) {
    const cfgDir = getRetroArchCfgDir();
    for (const file of [ownedRaCfgPath(), hostRaCfgPath()]) {   // prefer EmuLatte's owned config
        try {
            const m = fs.readFileSync(file, 'utf8').match(new RegExp(`^\\s*${key}\\s*=\\s*"([^"]*)"`, 'm'));
            if (m && m[1] && m[1] !== 'default') return m[1].replace(/^~(?=[/\\])/, os.homedir()).replace(/^:/, cfgDir);
        } catch {}
    }
    return '';
}
// Render a saved override to a .cfg file (or remove it when disabled). Returns the path or null.
function writeRaOverride(scope, refId) {
    const file = raOverridePath(scope, refId);
    let data = {};
    try { data = JSON.parse(db?.prepare('SELECT data FROM ra_overrides WHERE scope=? AND ref_id=?').get(scope, refId || 0)?.data || '{}'); } catch {}
    if (!data || !data.enabled) { try { fs.unlinkSync(file); } catch {} return null; }
    const lines = ['# Generated by EmuLatte — edit these in EmuLatte, not here.',
                   'config_save_on_exit = "false"'];   // never let our settings leak back into the host config
    const mon = data.monitor, specificMon = mon != null && mon !== '' && mon !== '0';
    if (mon != null && mon !== '') lines.push(`video_monitor_index = "${mon}"`);
    if (specificMon) {
        // A specific monitor only takes effect in EXCLUSIVE fullscreen — borderless/windowed-fullscreen
        // (and Wayland) ignore video_monitor_index, so force exclusive fullscreen on that output.
        lines.push('video_fullscreen = "true"');
        lines.push('video_windowed_fullscreen = "false"');
    } else if (data.fullscreen != null && data.fullscreen !== '') {
        lines.push(`video_fullscreen = "${data.fullscreen}"`);
    }
    if (data.aspect != null && data.aspect !== '') { lines.push(`aspect_ratio_index = "${data.aspect}"`); lines.push('video_aspect_ratio_auto = "false"'); }
    if (data.shaderEnable != null && data.shaderEnable !== '') lines.push(`video_shader_enable = "${data.shaderEnable}"`);
    if (data.shaderEnable === 'true' && data.shader)           lines.push(`video_shader = "${data.shader}"`);
    if (data.custom && data.custom.trim())                     lines.push(data.custom.trim());
    try { fs.writeFileSync(file, lines.join('\n') + '\n', 'utf8'); return file; } catch { return null; }
}
function raOverrideFiles(game) {
    const paths = [];
    for (const [scope, refId] of [['global', 0], ['system', game.system_id], ['game', game.id]]) {
        if (refId == null) continue;
        const p = writeRaOverride(scope, refId);
        if (p) paths.push(p);
    }
    return paths;
}
// Session cfg that disables save-on-exit, so normal gameplay never writes the owned base config
// (keeps per-game/per-system overrides from leaking into it).
function sessionNoSavePath() {
    const f = raOverridePath('_session', 'nosave');
    try { fs.writeFileSync(f, 'config_save_on_exit = "false"\n'); } catch {}
    return f;
}
// The shader that should be active for a game: per-game/system override wins, else the owned base config.
function effectiveShader(game) {
    if (game) for (const [scope, refId] of [['game', game.id], ['system', game.system_id]]) {
        if (refId == null) continue;
        try {
            const d = JSON.parse(db?.prepare('SELECT data FROM ra_overrides WHERE scope=? AND ref_id=?').get(scope, refId || 0)?.data || '{}');
            if (d.enabled && d.shaderEnable) return { enable: d.shaderEnable === 'true', shader: d.shader || '' };
        } catch {}
    }
    const base = parseRaCfg(ownedRaCfgPath());
    return { enable: base.video_shader_enable === 'true', shader: base.video_shader || '' };
}
// --set-shader force-applies the preset every launch (overrides auto-presets), so the chosen
// shader actually shows up even though gameplay never saves the config back.
// ⚠️ A .slangp is often one line: `#reference "shaders_slang/crt/newpixie-crt.slangp"`.
// EmuLatte's own curated presets are exactly that, so they are inert until libretro's slang
// pack has been downloaded next to them. RetroArch says so only in its log
// ("Could not read root preset", "Failed to create preset") and then draws the game with no
// shader at all, which from the outside looks like EmuLatte ignoring the setting.
function shaderResolves(preset, depth = 0) {
    if (!preset || depth > 8) return false;
    let txt;
    try { if (!fs.existsSync(preset)) return false; txt = fs.readFileSync(preset, 'utf8'); }
    catch { return false; }
    const refs = [...txt.matchAll(/^\s*#reference\s+"?([^"\n]+)"?/gm)].map(m => m[1].trim());
    for (const r of refs) {
        const target = path.isAbsolute(r) ? r : path.join(path.dirname(preset), r);
        if (!shaderResolves(target, depth + 1)) return false;
    }
    return true;
}
// What EmuLatte will actually hand RetroArch, and whether it can possibly work.
function shaderStatus(game) {
    const s = effectiveShader(game || null);
    const out = { enabled: !!s.enable, path: s.shader || '', name: s.shader ? path.basename(s.shader).replace(/\.(slangp|glslp|cgp)$/i, '') : '' };
    out.resolves = !!(s.enable && s.shader && shaderResolves(s.shader));
    out.needsPack = !!(s.enable && s.shader && !out.resolves && !(library && library.hasShaderPack()));
    return out;
}

function shaderArg(game) { const s = effectiveShader(game); return (s.enable && s.shader) ? ` --set-shader "${s.shader}"` : ''; }

// Build a per-launch config = owned base + enabled scope overrides (global→system→game, later wins) +
// forced no-save. Passed via --config (which RetroArch honours), instead of --appendconfig (which is
// not reliably applied here). Returns the file path.
function launchConfigFile(game, extra = {}) {
    const cfg = parseRaCfg(ensureOwnedRaCfg());
    // The owned config IS the global layer (edited by Express / RA-Settings / couch RSS), so only
    // per-system and per-game overrides layer on top — never a separate "global" override, which
    // would silently shadow the Screen/Fullscreen/etc. the user just set in those menus.
    const scopes = game ? [['system', game.system_id], ['game', game.id]] : [];
    for (const [scope, refId] of scopes) {
        if (refId == null) continue;
        let data = {};
        try { data = JSON.parse(db?.prepare('SELECT data FROM ra_overrides WHERE scope=? AND ref_id=?').get(scope, refId || 0)?.data || '{}'); } catch {}
        if (!data.enabled) continue;
        const mon = data.monitor, specificMon = mon != null && mon !== '' && mon !== '0';
        if (mon != null && mon !== '') cfg.video_monitor_index = mon;
        if (specificMon) { cfg.video_fullscreen = 'true'; cfg.video_windowed_fullscreen = 'false'; }   // exclusive fullscreen so the index applies
        else if (data.fullscreen != null && data.fullscreen !== '') cfg.video_fullscreen = data.fullscreen;
        if (data.aspect != null && data.aspect !== '') { cfg.aspect_ratio_index = data.aspect; cfg.video_aspect_ratio_auto = 'false'; }
        if (data.shaderEnable != null && data.shaderEnable !== '') cfg.video_shader_enable = data.shaderEnable;
        if (data.shaderEnable === 'true' && data.shader) cfg.video_shader = data.shader;
        if (data.custom && data.custom.trim())
            for (const line of data.custom.trim().split('\n')) { const m = line.match(/^\s*([A-Za-z0-9_]+)\s*=\s*"?(.*?)"?\s*$/); if (m) cfg[m[1]] = m[2]; }
    }
    // ⚠️ Threaded video is a 7% win on software cores and a known source of trouble on the
    // ones that render in hardware, so the systems in that group get it switched back off.
    if (game) {
        let shortName = '';
        try { shortName = db?.prepare('SELECT short_name FROM systems WHERE id=?').get(game.system_id)?.short_name || ''; } catch {}
        if (HW_RENDERED_SYSTEMS.has(shortName)) cfg.video_threaded = 'false';
        // What the core itself says it needs, which beats guessing by system name.
        const swap = applyCoreVideoNeeds(cfg, coreNameFor(game));
        if (swap) log(`video driver for ${coreNameFor(game)}: ${swap} (core requires ${coreHwApi(coreNameFor(game))})`);
    }
    Object.assign(cfg, extra);
    cfg.config_save_on_exit = 'false';
    const file = raOverridePath('_launch', 0);
    try { fs.writeFileSync(file, Object.entries(cfg).map(([k, v]) => `${k} = "${v}"`).join('\n') + '\n', 'utf8'); } catch {}
    return file;
}
function retroarchConfigArgs(game) {
    return ` --config "${launchConfigFile(game)}"${shaderArg(game)}`;
}

// ScummVM's libretro core reads the game's target id from the .scummvm file. Many ROM sets ship
// these files EMPTY → RetroArch "Failed to load contents of game file". Populate an empty one with
// its basename (the conventional ScummVM gameid) so the game just launches. Written in place, since
// the core auto-detects the game's data directory from where the .scummvm file lives.
function ensureScummvmTarget(romPath) {
    try {
        if (!romPath || !/\.scummvm$/i.test(romPath) || !fs.existsSync(romPath)) return;
        if (fs.statSync(romPath).size > 0) return;
        const id = path.basename(romPath).replace(/\.scummvm$/i, '').trim();
        if (id) fs.writeFileSync(romPath, id + '\n', 'utf8');
    } catch {}
}

// Which core this game would run on, as a bare filename ('' when the system names none).
const coreNameFor = (game) => String(game.core_override || game.default_core || '').trim();

function baseLaunchCommand(game) {   // the command WITHOUT EmuLatte's --appendconfig overrides
    let cmd = game.launch_override;
    if (!cmd && game.launch_template && game.rom_path) {
        // ⚠️ Resolved to an absolute path rather than passed through as the bare filename it is
        // stored as. A bare -L leaves RetroArch to find the core under its own
        // libretro_directory, so one wrong line in a config file means nothing launches at all.
        // We know where the core is; say so. The bare name stays as the fallback.
        const core = resolveCoreFile(coreNameFor(game)) || coreNameFor(game);
        cmd = game.launch_template
            .replace('{rom}',      `"${game.rom_path}"`)
            .replace('{core}',     core                  ? `"${core}"`                  : '')
            .replace('{emulator}', game.default_emulator ? `"${game.default_emulator}"` : '');
    }
    return (cmd && cmd.trim()) ? cmd.trim() : '';
}
function buildLaunchCommand(game) {
    let cmd = baseLaunchCommand(game);
    if (cmd && /retroarch/i.test(cmd)) cmd += retroarchConfigArgs(game);   // run on EmuLatte's owned config + overrides
    return cmd;
}

const gameWithSystem = (gameId) => db.prepare(`
    SELECT g.*, s.launch_template, s.default_core, s.default_emulator
    FROM games g LEFT JOIN systems s ON g.system_id = s.id
    WHERE g.id=?
`).get(gameId);

/*
 * Play a game by id. One implementation, reached from the library, from Couch Mode and from
 * `--play=<id>` on the command line.
 *
 * ⚠️ The deeplink calls THIS rather than building a command of its own. A desktop launcher
 * that spawned the emulator itself would be a second implementation of the template
 * resolution, the ScummVM safety net, the RetroArch config overrides and the last-played
 * write: correct on the day it was written and wrong by the next release.
 */
/*
 * Everything that makes a launch impossible before it starts, in one place.
 *
 * A missing ROM and a missing core both used to end as a RetroArch window that flashed and
 * vanished with nothing said. Named here instead, with what the renderer needs to offer the
 * fix. Shared by playGame and launch-game-ex so resuming a save cannot skip the checks that
 * starting fresh performs.
 */
function launchPreflight(game) {
    ensureScummvmTarget(game.rom_path);   // safety net for ScummVM games with an empty .scummvm
    if (game.rom_path && !fs.existsSync(game.rom_path)) {
        return { ok: false, missingRom: true, romPath: game.rom_path,
                 error: `The file for this game is not there any more:\n${game.rom_path}` };
    }
    const wantsCore = coreNameFor(game);
    if (wantsCore && !game.launch_override && !resolveCoreFile(wantsCore)) {
        const base = path.basename(wantsCore).replace(/\.so$/, '');
        return { ok: false, needCore: base, coreName: prettyCoreName(base),
                 error: `${game.title || 'This game'} needs the ${prettyCoreName(base)} core, which is not installed.` };
    }
    return null;
}

function playGame(gameId) {
    if (!db) return { ok: false, error: 'DB not ready' };
    const game = gameWithSystem(gameId);
    if (!game) return { ok: false, error: 'Game not found' };

    const stop = launchPreflight(game);
    if (stop) return stop;

    const cmd = buildLaunchCommand(game);
    if (!cmd) return { ok: false, error: 'No launch command configured. Set a Launch Template in System Manager, or a Launch Override on this ROM.' };

    db.prepare('UPDATE games SET last_played=? WHERE id=?').run(Date.now(), gameId);
    launchEmulator(cmd);   // the one choke point: idle inhibitor, power profile, window rule
    return { ok: true };
}

ipcMain.handle('launch-game', (_, gameId) => playGame(gameId));

// ── RETROARCH SETTINGS (override editor) ──────────────────────────────────────
ipcMain.handle('get-ra-override', (_, scope, refId) => {
    if (!db) return {};
    try { return JSON.parse(db.prepare('SELECT data FROM ra_overrides WHERE scope=? AND ref_id=?').get(scope, refId || 0)?.data || '{}'); }
    catch { return {}; }
});
ipcMain.handle('set-ra-override', (_, scope, refId, data) => {
    if (!db) return { ok: false };
    db.prepare('INSERT OR REPLACE INTO ra_overrides (scope, ref_id, data) VALUES (?,?,?)').run(scope, refId || 0, JSON.stringify(data || {}));
    writeRaOverride(scope, refId || 0);   // keep the .cfg in sync immediately (so Clarity-stored commands pick it up)
    return { ok: true };
});
ipcMain.handle('get-monitors', () => {
    const { screen } = require('electron');
    const primaryId = screen.getPrimaryDisplay().id;
    return screen.getAllDisplays().map((d, i) => ({
        index: i + 1,                                  // RetroArch video_monitor_index is 1-based (0 = auto/primary)
        label: `Monitor ${i + 1} — ${d.size.width}×${d.size.height}${d.id === primaryId ? ' (primary)' : ''}`,
    }));
});
ipcMain.handle('list-ra-shaders', () => {
    const dir = readRaCfgKey('video_shader_dir') || path.join(getRetroArchCfgDir(), 'shaders');
    const out = [];
    (function walk(d, depth) {
        if (depth > 3) return;
        let entries = []; try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
        for (const e of entries) {
            const full = path.join(d, e.name);
            if (e.isDirectory()) walk(full, depth + 1);
            else if (/\.(slangp|glslp|cgp)$/i.test(e.name)) out.push({ path: full, name: e.name });
        }
    })(dir, 0);
    out.sort((a, b) => a.name.localeCompare(b.name));
    return out;
});

// ── SAVE STATE MANAGER ────────────────────────────────────────────────────────
const savestateDir = () => readRaCfgKey('savestate_directory') || path.join(getRetroArchCfgDir(), 'states');
const contentBase  = romPath => path.basename(romPath).replace(/\.[^.]+$/, '');

// All save-state files for a game (slot 0 = ".state", N = ".stateN", auto = ".state.auto"),
// each with its RetroArch thumbnail (.png), timestamp, size and user label.
ipcMain.handle('list-save-states', (_, gameId) => {
    if (!db) return [];
    const g = db.prepare('SELECT rom_path FROM games WHERE id=?').get(gameId);
    if (!g?.rom_path) return [];
    const base = contentBase(g.rom_path);
    const labels = {};
    try { for (const r of db.prepare('SELECT slot,label FROM save_labels WHERE game_id=?').all(gameId)) labels[r.slot] = r.label; } catch {}
    const out = [];
    (function scan(d, depth) {
        if (depth > 2) return;
        let es = []; try { es = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
        for (const e of es) {
            if (e.isDirectory()) { scan(path.join(d, e.name), depth + 1); continue; }
            const n = e.name;
            if (n.endsWith('.png') || !n.startsWith(base + '.state')) continue;
            const suffix = n.slice(base.length);
            let slot;
            if (suffix === '.state') slot = '0';
            else if (suffix === '.state.auto') slot = 'auto';
            else { const m = suffix.match(/^\.state(\d+)$/); if (!m) continue; slot = m[1]; }
            const full = path.join(d, n);
            let st; try { st = fs.statSync(full); } catch { continue; }
            out.push({ slot, file: full, thumb: fs.existsSync(full + '.png') ? full + '.png' : null,
                       mtime: st.mtimeMs, size: st.size, label: labels[slot] || '' });
        }
    })(savestateDir(), 0);
    out.sort((a, b) => (a.slot === 'auto' ? -1 : b.slot === 'auto' ? 1 : Number(a.slot) - Number(b.slot)));
    return out;
});

// Games that have at least one save state — for the cross-library card view.
ipcMain.handle('list-games-with-saves', () => {
    if (!db) return [];
    const games = db.prepare(`SELECT g.id,g.title,g.cover,g.logo,g.rom_path,s.name sys FROM games g LEFT JOIN systems s ON g.system_id=s.id WHERE g.rom_path<>''`).all();
    const byBase = new Map(games.map(g => [contentBase(g.rom_path), g]));
    const agg = new Map();   // gameId -> {count, latest, latestFile}
    (function scan(d, depth) {
        if (depth > 2) return;
        let es = []; try { es = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
        for (const e of es) {
            if (e.isDirectory()) { scan(path.join(d, e.name), depth + 1); continue; }
            const n = e.name;
            if (n.endsWith('.png')) continue;
            const m = n.match(/^(.*)\.state(\d+|\.auto)?$/);
            if (!m) continue;
            const g = byBase.get(m[1]); if (!g) continue;
            const full = path.join(d, n);
            let st; try { st = fs.statSync(full); } catch { continue; }
            const a = agg.get(g.id) || { count: 0, latest: 0, latestFile: null };
            a.count++;
            if (st.mtimeMs >= a.latest) { a.latest = st.mtimeMs; a.latestFile = full; }
            agg.set(g.id, a);
        }
    })(savestateDir(), 0);
    return [...agg.entries()].map(([id, a]) => {
        const g = games.find(x => x.id === id);
        const thumb = a.latestFile && fs.existsSync(a.latestFile + '.png') ? a.latestFile + '.png' : null;
        return { id, title: g.title, cover: g.cover, logo: g.logo, thumb, system: g.sys, count: a.count, latest: a.latest };
    }).sort((x, y) => y.latest - x.latest);
});

ipcMain.handle('set-save-label', (_, gameId, slot, label) => {
    if (!db) return { ok: false };
    if (label && label.trim())
        db.prepare('INSERT OR REPLACE INTO save_labels (game_id, slot, label) VALUES (?,?,?)').run(gameId, String(slot), label.trim());
    else
        db.prepare('DELETE FROM save_labels WHERE game_id=? AND slot=?').run(gameId, String(slot));
    return { ok: true };
});

ipcMain.handle('delete-save-state', (_, file) => {
    try {
        const dir = path.resolve(savestateDir());
        if (!path.resolve(file).startsWith(dir)) return { ok: false, error: 'Refusing to delete outside the save-state folder.' };
        fs.unlinkSync(file);
        try { fs.unlinkSync(file + '.png'); } catch {}
        return { ok: true };
    } catch (e) { return { ok: false, error: e.message }; }
});

// Launch with save-state intent: a specific slot (--entryslot), or fresh (no auto-load).
ipcMain.handle('launch-game-ex', (_, gameId, opts = {}) => {
    if (!db) return { ok: false, error: 'DB not ready' };
    const game = gameWithSystem(gameId);
    if (!game) return { ok: false, error: 'Game not found' };
    const stop = launchPreflight(game);
    if (stop) return stop;
    let cmd = baseLaunchCommand(game);
    if (!cmd) return { ok: false, error: 'No launch command configured.' };
    if (/retroarch/i.test(cmd)) {
        // Start Fresh has to override auto-resume, and picking the auto save has to override it
        // being off, or the choice the user just made is silently ignored either way.
        const extra = opts.fresh ? { savestate_auto_load: 'false' }
                    : opts.slot === 'auto' ? { savestate_auto_load: 'true' }
                    : {};
        cmd += ` --config "${launchConfigFile(game, extra)}"${shaderArg(game)}`;
        if (opts.slot != null && opts.slot !== 'auto') cmd += ` --entryslot ${Number(opts.slot)}`;
    }
    db.prepare('UPDATE games SET last_played=? WHERE id=?').run(Date.now(), gameId);
    launchEmulator(cmd);   // the one choke point: idle inhibitor, power profile, window rule
    return { ok: true };
});

// ── EMULATTE-OWNED RETROARCH CONFIG: management + 1:1 settings ────────────────
ipcMain.handle('ra-config-info', () => {
    const file = ensureOwnedRaCfg();
    let size = 0, mtime = 0, keys = 0;
    try { const st = fs.statSync(file); size = st.size; mtime = st.mtimeMs; } catch {}
    try { keys = Object.keys(parseRaCfg(file)).length; } catch {}
    return { path: file, host: hostRaCfgPath(), size, mtime, keys };
});
ipcMain.handle('ra-config-get-all', () => parseRaCfg(ensureOwnedRaCfg()));            // every key/value, for the editor
ipcMain.handle('ra-config-set', (_, updates) => { writeRaCfgKeys(ensureOwnedRaCfg(), updates || {}); return { ok: true }; });
ipcMain.handle('ra-config-reimport-paths', () => { reimportRaPaths(); return { ok: true }; });
ipcMain.handle('ra-config-reset', () => { ensureOwnedRaCfg(true); return { ok: true }; });
ipcMain.handle('ra-config-open-folder', () => { shell.showItemInFolder(ensureOwnedRaCfg()); return { ok: true }; });
ipcMain.handle('ra-config-relocate', async () => {
    const { canceled, filePath } = await dialog.showSaveDialog({ defaultPath: ownedRaCfgPath(), filters: [{ name: 'RetroArch config', extensions: ['cfg'] }] });
    if (canceled || !filePath) return { ok: false, canceled: true };
    try { fs.copyFileSync(ensureOwnedRaCfg(), filePath); } catch (e) { return { ok: false, error: e.message }; }
    db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run('ra_config_path', filePath);
    return { ok: true, path: filePath };
});
ipcMain.handle('ra-config-import', async () => {
    const { canceled, filePaths } = await dialog.showOpenDialog({ properties: ['openFile'], filters: [{ name: 'RetroArch config', extensions: ['cfg'] }] });
    if (canceled || !filePaths?.length) return { ok: false, canceled: true };
    try { fs.copyFileSync(filePaths[0], ownedRaCfgPath()); } catch (e) { return { ok: false, error: e.message }; }
    return { ok: true };
});
ipcMain.handle('ra-config-export', async () => {
    const { canceled, filePath } = await dialog.showSaveDialog({ defaultPath: `emulatte-retroarch-${dateStamp()}.cfg`, filters: [{ name: 'RetroArch config', extensions: ['cfg'] }] });
    if (canceled || !filePath) return { ok: false, canceled: true };
    try { fs.copyFileSync(ensureOwnedRaCfg(), filePath); } catch (e) { return { ok: false, error: e.message }; }
    return { ok: true, path: filePath };
});
// Open RetroArch's own menu running on EmuLatte's config, with save-on-exit ON (two-way sync).
ipcMain.handle('launch-retroarch-config', () => {
    const variant = db?.prepare('SELECT value FROM settings WHERE key=?').get('retroarch_variant')?.value || detectRetroArch();
    const exec = variant === 'flatpak' ? 'flatpak run org.libretro.RetroArch' : 'retroarch';
    const cmd = `${exec} --config "${ensureOwnedRaCfg()}" --menu`;
    // ⚠️ Deliberately NOT launchEmulator(): this opens RetroArch's own settings menu, which is
    // a configuration tool, not play. Holding the screen awake and switching a laptop to the
    // performance profile for it would be wrong on both counts. The window rule still applies,
    // since that is matched on class by the compositor rather than applied by us here.
    spawn('bash', ['-c', cmd], { detached: true, stdio: 'ignore' }).unref();
    return { ok: true };
});

// ── CORE OPTIONS ──────────────────────────────────────────────────────────────
// Where RetroArch reads/writes per-core options. Pin it explicitly in the owned config
// so EmuLatte and RetroArch agree on the file.
function coreOptionsFile() {
    let p = parseRaCfg(ownedRaCfgPath()).core_options_path;
    if (!p) { p = path.join(path.dirname(ownedRaCfgPath()), 'retroarch-core-options.cfg'); writeRaCfgKeys(ensureOwnedRaCfg(), { core_options_path: p }); }
    return p.replace(/^~(?=[/\\])/, os.homedir());
}
ipcMain.handle('ra-core-options-get', () => {
    const f = coreOptionsFile();
    const map = parseRaCfg(f);
    return { path: f, options: Object.entries(map).map(([k, v]) => ({ k, v })).sort((a, b) => a.k.localeCompare(b.k)) };
});
ipcMain.handle('ra-core-options-set', (_, updates) => { writeRaCfgKeys(coreOptionsFile(), updates || {}); return { ok: true }; });

// ── SHADER BROWSER (folder-by-folder, like RetroArch's preset browser) ────────
ipcMain.handle('ra-browse-shaders', (_, rel = '') => {
    const root = readRaCfgKey('video_shader_dir') || path.join(getRetroArchCfgDir(), 'shaders');
    const cur = path.resolve(path.join(root, rel));
    if (!cur.startsWith(path.resolve(root))) return { root, rel: '', dirs: [], presets: [], hasParent: false };
    let entries = []; try { entries = fs.readdirSync(cur, { withFileTypes: true }); } catch {}
    const dirs = [], presets = [];
    for (const e of entries) {
        if (e.isDirectory()) dirs.push(e.name);
        else { const m = e.name.match(/\.(slangp|glslp|cgp)$/i); if (m) presets.push({ name: e.name.replace(/\.(slangp|glslp|cgp)$/i, ''), file: path.join(cur, e.name), type: m[1].toLowerCase() }); }
    }
    dirs.sort((a, b) => a.localeCompare(b));
    presets.sort((a, b) => a.name.localeCompare(b.name));
    return { root, rel, dirs, presets, hasParent: !!rel };
});

// Download a URL to a file, following GitHub redirects, reporting progress.
function httpsDownload(url, dest, onProgress) {
    return new Promise((resolve, reject) => {
        const file = fs.createWriteStream(dest);
        const get = (u, redirects = 0) => {
            https.get(u, { headers: { 'User-Agent': 'EmuLatte' } }, res => {
                if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location && redirects < 6) {
                    res.resume(); return get(res.headers.location, redirects + 1);
                }
                if (res.statusCode !== 200) { res.resume(); return reject(new Error('HTTP ' + res.statusCode)); }
                const total = parseInt(res.headers['content-length'] || '0', 10); let got = 0;
                res.on('data', c => { got += c.length; onProgress && onProgress(got, total); });
                res.pipe(file);
                file.on('finish', () => file.close(() => resolve()));
            }).on('error', err => { try { fs.unlinkSync(dest); } catch {} reject(err); });
        };
        get(url);
    });
}
// EmuLatte's own shader folder wins over anything a host config says, so a download has
// somewhere writable to land and the collection belongs to this app.
const shaderDir = () => (library && library.shaderRoot()) || readRaCfgKey('video_shader_dir') || path.join(getRetroArchCfgDir(), 'shaders');

// Download libretro's official slang-shaders into <shaders>/shaders_slang (same layout RetroArch's updater uses).
async function fetchShaderPack(win) {
    const dest = path.join(os.tmpdir(), 'emulatte-slang-shaders.zip');
    try {
        await httpsDownload('https://github.com/libretro/slang-shaders/archive/refs/heads/master.zip', dest,
            (got, total) => win?.webContents.send('shader-pack-progress', { got, total }));
        win?.webContents.send('shader-pack-progress', { extracting: true });
        const zip = new AdmZip(dest);
        const target = path.join(shaderDir(), 'shaders_slang');
        fs.mkdirSync(target, { recursive: true });
        let n = 0;
        for (const entry of zip.getEntries()) {
            if (entry.isDirectory) continue;
            const rel = entry.entryName.replace(/^slang-shaders-[^/]+\//, '');   // strip the top "slang-shaders-master/" folder
            if (!rel) continue;
            const out = path.join(target, rel);
            fs.mkdirSync(path.dirname(out), { recursive: true });
            fs.writeFileSync(out, entry.getData()); n++;
        }
        try { fs.unlinkSync(dest); } catch {}
        return { ok: true, files: n, dir: target };
    } catch (err) { return { ok: false, error: err.message }; }
}
ipcMain.handle('download-shader-pack', async (e) => whileBusy('The shader pack is downloading.', () => fetchShaderPack(BrowserWindow.fromWebContents(e.sender))));

// Copy EmuLatte's bundled curated presets into the shader root.
//
// ⚠️ Each of these is a one-line `#reference` into libretro's slang pack, so copying them
// on their own installs a menu of shaders that every one of them fails to load. The pack comes
// first, or the presets are decoration.
ipcMain.handle('install-bundled-presets', async (e) => {
    const win = BrowserWindow.fromWebContents(e.sender);
    const root = shaderDir(); fs.mkdirSync(root, { recursive: true });
    let fetched = null;
    if (!(library && library.hasShaderPack())) {
        fetched = await fetchShaderPack(win);
        if (!fetched.ok) return { ok: false, error: `The shader pack these presets build on could not be downloaded: ${fetched.error}` };
    }
    const src = path.join(__dirname, 'assets', 'shaders');
    let names = [];
    for (const f of safeReaddir(src)) if (/\.(slangp|glslp|cgp)$/i.test(f)) { try { fs.copyFileSync(path.join(src, f), path.join(root, f)); names.push(f.replace(/\.[^.]+$/, '')); } catch {} }
    return { ok: true, names, packFiles: fetched?.files || 0 };
});

// ── INPUT REMAPS (.rmp files) ─────────────────────────────────────────────────
const remapsDir = () => readRaCfgKey('input_remapping_directory') || path.join(getRetroArchCfgDir(), 'config', 'remaps');
ipcMain.handle('ra-list-remaps', () => {
    const root = remapsDir(); const out = [];
    (function walk(d, depth) {
        if (depth > 3) return;
        let es = []; try { es = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
        for (const e of es) {
            const full = path.join(d, e.name);
            if (e.isDirectory()) { walk(full, depth + 1); continue; }
            if (!/\.rmp(\.disabled)?$/i.test(e.name)) continue;
            out.push({ path: full, name: e.name.replace(/\.rmp(\.disabled)?$/i, ''), core: path.basename(path.dirname(full)), enabled: !/\.disabled$/i.test(e.name) });
        }
    })(root, 0);
    return out.sort((a, b) => (a.core + a.name).localeCompare(b.core + b.name));
});
ipcMain.handle('ra-remap-toggle', (_, file, enable) => {
    try {
        // Same containment guard as ra-remap-delete below: only touch paths inside the remaps folder.
        const dir = path.resolve(remapsDir());
        if (!path.resolve(file).startsWith(dir)) return { ok: false, error: 'Refusing to rename outside the remaps folder.' };
        const target = enable ? file.replace(/\.disabled$/i, '') : (/\.disabled$/i.test(file) ? file : file + '.disabled');
        if (target !== file) fs.renameSync(file, target);
        return { ok: true, path: target };
    } catch (e) { return { ok: false, error: e.message }; }
});
ipcMain.handle('ra-remap-delete', (_, file) => {
    try {
        const dir = path.resolve(remapsDir());
        if (!path.resolve(file).startsWith(dir)) return { ok: false, error: 'Refusing to delete outside the remaps folder.' };
        fs.unlinkSync(file); return { ok: true };
    } catch (e) { return { ok: false, error: e.message }; }
});

// The RetroArch remap folder for a core = its short "corename" (from the .info file).
function coreRemapFolder(coreSoPath) {
    if (!coreSoPath) return '';
    const base = path.basename(coreSoPath).replace(/\.so$/i, '');
    const infoDir = readRaCfgKey('libretro_info_path') || path.join(getRetroArchCfgDir(), 'info');
    try {
        const name = infoField(fs.readFileSync(path.join(infoDir, base + '.info'), 'utf8'), 'corename');
        if (name) return name;
    } catch {}
    return base.replace(/_libretro$/i, '');   // fallback
}
const controlTemplates = () => { try { return JSON.parse(fs.readFileSync(path.join(__dirname, 'assets', 'control_templates.json'), 'utf8')); } catch { return []; } };

// Templates + which of the user's systems each applies to (with resolved remap folder + installed state).
ipcMain.handle('get-control-templates', () => {
    if (!db) return [];
    const systems = db.prepare('SELECT id, name, short_name, default_core FROM systems').all();
    const root = remapsDir();
    return controlTemplates().map(t => {
        const wants = new Set(t.systems.map(s => s.toLowerCase()));
        const targets = systems.filter(s => wants.has((s.short_name || '').toLowerCase()))
            .map(s => {
                const folder = coreRemapFolder(s.default_core);
                const rmp = path.join(root, folder, folder + '.rmp');
                return { systemId: s.id, systemName: s.name, folder, installed: fs.existsSync(rmp) };
            }).filter(t2 => t2.folder);
        return { id: t.id, name: t.name, desc: t.desc, targets };
    }).filter(t => t.targets.length);
});

ipcMain.handle('install-control-template', (_, templateId, systemId) => {
    if (!db) return { ok: false, error: 'DB not ready' };
    const t = controlTemplates().find(x => x.id === templateId);
    const sys = db.prepare('SELECT default_core FROM systems WHERE id=?').get(systemId);
    if (!t || !sys) return { ok: false, error: 'Not found' };
    const folder = coreRemapFolder(sys.default_core);
    if (!folder) return { ok: false, error: 'Could not resolve the core for this system.' };
    const updates = {};
    for (const line of t.lines) { const m = line.match(/^\s*([A-Za-z0-9_+-]+)\s*=\s*"?(.*?)"?\s*$/); if (m) updates[m[1]] = m[2]; }
    try {
        const dir = path.join(remapsDir(), folder);
        fs.mkdirSync(dir, { recursive: true });
        writeRaCfgKeys(path.join(dir, folder + '.rmp'), updates);
        return { ok: true, folder };
    } catch (e) { return { ok: false, error: e.message }; }
});

// ── BACKUP / RESTORE ──────────────────────────────────────────────────────────
// ── BACKUP / RESTORE ──────────────────────────────────────────────────────────
const savefileDir = () => readRaCfgKey('savefile_directory') || path.join(getRetroArchCfgDir(), 'saves');
const dateStamp   = () => new Date().toISOString().slice(0, 10);
const gameBase    = id => { const g = db.prepare('SELECT rom_path FROM games WHERE id=?').get(id); return g?.rom_path ? contentBase(g.rom_path) : null; };
const safeReaddir = d => { try { return fs.readdirSync(d).filter(f => { try { return fs.statSync(path.join(d, f)).isFile(); } catch { return false; } }); } catch { return []; } };

function saveFilesForScope(scope, refId) {
    let bases = null;   // null = everything
    if (scope === 'game')   { const b = gameBase(refId); bases = new Set(b ? [b] : []); }
    if (scope === 'system') bases = new Set(db.prepare('SELECT rom_path FROM games WHERE system_id=?').all(refId).map(r => contentBase(r.rom_path)));
    const hit = f => !bases || [...bases].some(b => f === b + '.srm' || f.startsWith(b + '.state'));
    const out = [];
    for (const f of safeReaddir(savestateDir())) if (hit(f)) out.push({ abs: path.join(savestateDir(), f), folder: 'states' });
    for (const f of safeReaddir(savefileDir()))  if (hit(f)) out.push({ abs: path.join(savefileDir(),  f), folder: 'saves'  });
    return out;
}
function labelsForScope(scope, refId) {
    let rows = [];
    if (scope === 'game') rows = db.prepare('SELECT * FROM save_labels WHERE game_id=?').all(refId);
    else if (scope === 'system') { const ids = db.prepare('SELECT id FROM games WHERE system_id=?').all(refId).map(r => r.id); rows = ids.length ? db.prepare(`SELECT * FROM save_labels WHERE game_id IN (${ids.map(() => '?').join(',')})`).all(...ids) : []; }
    else rows = db.prepare('SELECT * FROM save_labels').all();
    return rows.map(r => ({ base: gameBase(r.game_id), slot: r.slot, label: r.label })).filter(r => r.base);
}

ipcMain.handle('backup-saves', async (_, scope, refId) => {
    if (!db) return { ok: false, error: 'DB not ready' };
    const files = saveFilesForScope(scope, refId);
    if (!files.length) return { ok: false, error: 'No save files found for this selection.' };
    const tag = scope === 'game' ? '-' + (gameBase(refId) || 'game').replace(/[^\w-]+/g, '_').slice(0, 40) : scope === 'system' ? '-system' : '';
    const { canceled, filePath } = await dialog.showSaveDialog({ defaultPath: `emulatte-saves${tag}-${dateStamp()}.zip`, filters: [{ name: 'Zip archive', extensions: ['zip'] }] });
    if (canceled || !filePath) return { ok: false, canceled: true };
    try {
        const zip = new AdmZip();
        for (const f of files) zip.addLocalFile(f.abs, f.folder);
        zip.addFile('emulatte-saves.json', Buffer.from(JSON.stringify({ kind: 'saves', app: 'EmuLatte', created: Date.now(), scope, labels: labelsForScope(scope, refId) }, null, 2)));
        zip.writeZip(filePath);
        return { ok: true, path: filePath, files: files.length };
    } catch (e) { return { ok: false, error: e.message }; }
});

ipcMain.handle('restore-saves', async () => {
    if (!db) return { ok: false, error: 'DB not ready' };
    const { canceled, filePaths } = await dialog.showOpenDialog({ properties: ['openFile'], filters: [{ name: 'Zip archive', extensions: ['zip'] }] });
    if (canceled || !filePaths?.length) return { ok: false, canceled: true };
    try {
        const zip = new AdmZip(filePaths[0]);
        const stDir = savestateDir(), svDir = savefileDir();
        fs.mkdirSync(stDir, { recursive: true }); fs.mkdirSync(svDir, { recursive: true });
        let restored = 0;
        for (const e of zip.getEntries()) {
            if (e.isDirectory) continue;
            const dest = e.entryName.startsWith('states/') ? stDir : e.entryName.startsWith('saves/') ? svDir : null;
            if (!dest) continue;
            fs.writeFileSync(path.join(dest, path.basename(e.entryName)), e.getData());
            restored++;
        }
        try {
            const meta = JSON.parse(zip.readAsText('emulatte-saves.json') || '{}');
            const games = db.prepare("SELECT id, rom_path FROM games WHERE rom_path<>''").all();
            for (const l of (meta.labels || [])) {
                const g = games.find(x => contentBase(x.rom_path) === l.base);
                if (g && l.label) db.prepare('INSERT OR REPLACE INTO save_labels (game_id, slot, label) VALUES (?,?,?)').run(g.id, String(l.slot), l.label);
            }
        } catch {}
        return { ok: true, restored };
    } catch (e) { return { ok: false, error: e.message }; }
});

ipcMain.handle('backup-ra-settings', async () => {
    if (!db) return { ok: false, error: 'DB not ready' };
    const { canceled, filePath } = await dialog.showSaveDialog({ defaultPath: `emulatte-retroarch-settings-${dateStamp()}.zip`, filters: [{ name: 'Zip archive', extensions: ['zip'] }] });
    if (canceled || !filePath) return { ok: false, canceled: true };
    try {
        const zip = new AdmZip();
        const hostCfg = path.join(getRetroArchCfgDir(), 'retroarch.cfg');
        if (fs.existsSync(hostCfg)) zip.addLocalFile(hostCfg);                 // reference copy of the host config
        const ovr = raOverrideDir();
        if (fs.existsSync(ovr)) for (const f of safeReaddir(ovr)) zip.addLocalFile(path.join(ovr, f), 'emulatte_overrides');
        zip.addFile('emulatte-settings.json', Buffer.from(JSON.stringify({ kind: 'settings', app: 'EmuLatte', created: Date.now(), overrides: db.prepare('SELECT scope, ref_id, data FROM ra_overrides').all() }, null, 2)));
        zip.writeZip(filePath);
        return { ok: true, path: filePath };
    } catch (e) { return { ok: false, error: e.message }; }
});

ipcMain.handle('restore-ra-settings', async () => {
    if (!db) return { ok: false, error: 'DB not ready' };
    const { canceled, filePaths } = await dialog.showOpenDialog({ properties: ['openFile'], filters: [{ name: 'Zip archive', extensions: ['zip'] }] });
    if (canceled || !filePaths?.length) return { ok: false, canceled: true };
    try {
        const zip = new AdmZip(filePaths[0]);
        const meta = JSON.parse(zip.readAsText('emulatte-settings.json') || '{}');
        let n = 0;
        for (const o of (meta.overrides || [])) {
            db.prepare('INSERT OR REPLACE INTO ra_overrides (scope, ref_id, data) VALUES (?,?,?)').run(o.scope, o.ref_id, o.data);
            writeRaOverride(o.scope, o.ref_id);
            n++;
        }
        return { ok: true, restored: n };
    } catch (e) { return { ok: false, error: e.message }; }
});

// ── FULL BACKUP / RESTORE (config folder + RetroArch saves) ───────────────────
// scope 'emulatte' → Emulatte_Stuff, everything EmuLatte owns; scope 'suite' → that plus the
// sibling app's GameManagerConfig folder, for one archive of both. Both bundle RetroArch save
// states + savefiles (which live outside either folder) under a known prefix so restore can
// re-home them. ROMS and BIOS are deliberately NOT in the zip: a backup of a library is its
// metadata, not tens of gigabytes of ROMs. The folder layout is what makes them replaceable.
const BK_STATES = '__ra_saves__/states/';
const BK_SAVES  = '__ra_saves__/saves/';
ipcMain.handle('create-backup', async (_, scope = 'emulatte') => {
    const isSuite = scope === 'suite';
    const { canceled, filePath } = await dialog.showSaveDialog({
        title: isSuite ? 'Back Up Clarity Suite' : 'Back Up EmuLatte',
        defaultPath: isSuite ? `Clarity Suite ${dateStamp()}.zip` : `EmuLatte ${dateStamp()}.zip`,
        filters: [{ name: 'Zip archive', extensions: ['zip'] }],
    });
    if (canceled || !filePath) return { ok: false, canceled: true };
    try {
        try { db?.pragma('wal_checkpoint(TRUNCATE)'); } catch {}            // flush WAL so emulatte.db is consistent in the zip
        const zip = new AdmZip();
        // ⚠️ adm-zip hands the filter the path INSIDE the zip, prefix and all, so the prefix has
        // to come off before the first segment means anything. Getting this wrong is silent and
        // expensive: it put the whole ROMS folder in the archive.
        const skipBulk = (entry) => {
            const rel = String(entry).replace(/\\/g, '/').replace(/^Emulatte_Stuff\/?/, '');
            const top = rel.split('/')[0];
            return top === 'ROMS' || top === 'BIOS';
        };
        zip.addLocalFolder(configDir, 'Emulatte_Stuff', e => !skipBulk(e));
        if (isSuite && fs.existsSync(path.join(baseDir, 'GameManagerConfig')))
            zip.addLocalFolder(path.join(baseDir, 'GameManagerConfig'), 'GameManagerConfig');
        const stateDir = savestateDir(), saveDir = savefileDir();
        let withSaves = false;
        if (stateDir && fs.existsSync(stateDir)) { zip.addLocalFolder(stateDir, BK_STATES.slice(0, -1)); withSaves = true; }
        if (saveDir && fs.existsSync(saveDir) && path.resolve(saveDir) !== path.resolve(stateDir || '')) { zip.addLocalFolder(saveDir, BK_SAVES.slice(0, -1)); withSaves = true; }
        zip.addFile('__emulatte_backup__.json', Buffer.from(JSON.stringify({ app: 'EmuLatte', scope, created: Date.now(), withSaves }, null, 2)));
        zip.writeZip(filePath);
        return { ok: true, path: filePath, withSaves };
    } catch (e) { return { ok: false, error: e.message }; }
});

ipcMain.handle('restore-backup', async () => {
    const { canceled, filePaths } = await dialog.showOpenDialog({ properties: ['openFile'], filters: [{ name: 'Zip archive', extensions: ['zip'] }] });
    if (canceled || !filePaths?.length) return { ok: false, canceled: true };
    let result;
    try {
        const zip = new AdmZip(filePaths[0]);
        const entries = zip.getEntries();
        const LEGACY_PREFIX = 'GameManagerConfig/EmuLatte/';
        if (!entries.some(e => e.entryName.startsWith('Emulatte_Stuff/') || e.entryName.startsWith('GameManagerConfig/')))
            return { ok: false, error: 'This ZIP is not an EmuLatte or Clarity Suite backup.' };
        const stateDir = savestateDir(), saveDir = savefileDir();
        // Finalize + close the DB before overwriting it, so a later WAL checkpoint can't clobber the restore.
        try { db?.pragma('wal_checkpoint(TRUNCATE)'); } catch {}
        try { db?.close(); } catch {}
        db = null;
        let cfgN = 0, saveN = 0;
        for (const e of entries) {
            if (e.isDirectory) continue;
            const name = e.entryName;
            let out = null;
            // A zip written before EmuLatte moved out of the sibling app's folder carries the old
            // prefix; it lands in the new home so an old backup restores into a current install.
            if (name.startsWith('Emulatte_Stuff/'))          { out = path.join(configDir, name.slice('Emulatte_Stuff/'.length)); cfgN++; }
            else if (name.startsWith(LEGACY_PREFIX))         { out = path.join(configDir, name.slice(LEGACY_PREFIX.length)); cfgN++; }
            else if (name.startsWith('GameManagerConfig/'))  { out = path.join(baseDir, name); cfgN++; }
            else if (name.startsWith(BK_STATES) && stateDir) { out = path.join(stateDir, name.slice(BK_STATES.length)); saveN++; }
            else if (name.startsWith(BK_SAVES)  && saveDir)  { out = path.join(saveDir,  name.slice(BK_SAVES.length));  saveN++; }
            if (!out) continue;
            fs.mkdirSync(path.dirname(out), { recursive: true });
            fs.writeFileSync(out, e.getData());
        }
        result = { ok: true, configFiles: cfgN, saveFiles: saveN };
    } catch (e) { result = { ok: false, error: e.message }; }
    // DB is closed either way → relaunch so EmuLatte reopens the restored data cleanly.
    if (result.ok) setTimeout(relaunchApp, 900);   // same AppImage trap as relaunchSoon
    return result;
});

// Push a game into Clarity's library under the Emulation category. Clarity shares the
// GameManagerConfig folder, buckets by the Store column, stores art as relative
// GameManagerConfig/images/<file> paths, and shell-execs LaunchCommand — so we copy the art
// across and write a row whose LaunchCommand is EmuLatte's own RetroArch command.
function copyArtToClarity(srcAbs, clarityImagesDir, gameId, type) {
    if (!srcAbs || !fs.existsSync(srcAbs)) return '';
    const ext = path.extname(srcAbs) || '.jpg';
    const fn  = `emulatte_${gameId}_${type}${ext}`;
    try { fs.copyFileSync(srcAbs, path.join(clarityImagesDir, fn)); }
    catch { return ''; }
    return `GameManagerConfig/images/${fn}`;
}

ipcMain.handle('add-to-clarity', (_, gameId) => {
    if (!db) return { ok: false, error: 'DB not ready' };
    const game = gameWithSystem(gameId);
    if (!game) return { ok: false, error: 'Game not found' };

    ensureScummvmTarget(game.rom_path);   // safety net for already-imported ScummVM games with an empty .scummvm
    const cmd = buildLaunchCommand(game);
    if (!cmd) return { ok: false, error: 'No launch command for this game — set a Launch Template/core first.' };

    const clarityDir = path.join(baseDir, 'GameManagerConfig');
    const clarityDb  = path.join(clarityDir, 'games.db');
    if (!fs.existsSync(clarityDb)) return { ok: false, error: 'Clarity database not found in the shared GameManagerConfig folder.' };
    const clarityImages = path.join(clarityDir, 'images');
    fs.mkdirSync(clarityImages, { recursive: true });

    let cdb;
    try {
        cdb = new Database(clarityDb, { timeout: 4000 });
        const cover = copyArtToClarity(game.cover, clarityImages, gameId, 'cover');
        const hero  = copyArtToClarity(game.hero,  clarityImages, gameId, 'hero');
        const logo  = copyArtToClarity(game.logo,  clarityImages, gameId, 'logo');
        const shots = (game.screenshot || '').split('|').filter(Boolean)
            .map((s, i) => copyArtToClarity(s, clarityImages, gameId, `ss${i}`)).filter(Boolean).join('|');

        // Dedupe on the launch command (unique per rom+core): update in place if present.
        const existing = cdb.prepare('SELECT id FROM games WHERE LaunchCommand=?').get(cmd);
        if (existing) {
            cdb.prepare(`UPDATE games SET Game=?, Store='Emulation', GENRE=?, DEV=?, PUB=?, RELEASED=?,
                Description=?, CoverArt=?, HeroArt=?, Logo=?, Screenshot=?, Installed=1 WHERE id=?`)
               .run(game.title, game.genre || '', game.developer || '', game.publisher || '', game.year || '',
                    game.description || '', cover, hero, logo, shots, existing.id);
            cdb.close();
            return { ok: true, updated: true };
        }
        cdb.prepare(`INSERT INTO games (Store, Game, GENRE, DEV, PUB, RELEASED, Description,
            CoverArt, HeroArt, Logo, Screenshot, LaunchCommand, Installed)
            VALUES ('Emulation', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`)
           .run(game.title, game.genre || '', game.developer || '', game.publisher || '', game.year || '',
                game.description || '', cover, hero, logo, shots, cmd);
        cdb.close();
        return { ok: true };
    } catch (e) {
        try { cdb?.close(); } catch {}
        return { ok: false, error: e.message };
    }
});

// ── SCREENSCRAPER HELPERS ─────────────────────────────────────────────────────

function computeFileCrc32(filePath) {
    return new Promise((resolve, reject) => {
        const stream = fs.createReadStream(filePath, { highWaterMark: 65536 });
        let crc = 0;
        stream.on('data', chunk => { crc = zlib.crc32(chunk, crc); });
        stream.on('end',  () => resolve(crc.toString(16).toUpperCase().padStart(8, '0')));
        stream.on('error', reject);
    });
}

function httpsGet(url) {
    return new Promise((resolve, reject) => {
        const req = https.get(url, { headers: { 'User-Agent': 'EmuLatte/1.0' } }, res => {
            const chunks = [];
            res.on('data', c => chunks.push(c));
            res.on('end', () => {
                const raw = Buffer.concat(chunks);
                const enc = res.headers['content-encoding'];
                if (enc === 'gzip' || enc === 'deflate' || enc === 'br') {
                    zlib.unzip(raw, (err, buf) => {
                        if (err) reject(err);
                        else resolve({ status: res.statusCode, body: buf, headers: res.headers });
                    });
                } else {
                    resolve({ status: res.statusCode, body: raw, headers: res.headers });
                }
            });
        });
        req.on('error', reject);
        req.setTimeout(20000, () => { req.destroy(); reject(new Error('timeout')); });
    });
}

async function downloadFile(url, destPath) {
    const { status, body } = await httpsGet(url);
    if (status !== 200) throw new Error(`HTTP ${status}`);
    fs.writeFileSync(destPath, body);
}

// Maps system short_name → { igdb: platform_id, tgdb: platform_id, moby: platform_id }
const PLATFORM_MAP = {
    nes:    { igdb: 18,  tgdb: 7,    moby: 22  }, fds:    { igdb: 51,  tgdb: 4918, moby: 52  },
    snes:   { igdb: 19,  tgdb: 6,    moby: 15  }, n64:    { igdb: 4,   tgdb: 3,    moby: 9   },
    gc:     { igdb: 21,  tgdb: 2,    moby: 14  }, wii:    { igdb: 5,   tgdb: 9,    moby: 82  },
    gb:     { igdb: 33,  tgdb: 4,    moby: 10  }, gbc:    { igdb: 22,  tgdb: 41,   moby: 11  },
    gba:    { igdb: 24,  tgdb: 5,    moby: 12  }, nds:    { igdb: 20,  tgdb: 8,    moby: 44  },
    '3ds':  { igdb: 37,  tgdb: 4911, moby: 101 }, vb:     { igdb: 87,  tgdb: null, moby: 29  },
    sms:    { igdb: 64,  tgdb: 35,   moby: 26  }, genesis:{ igdb: 29,  tgdb: 36,   moby: 16  },
    '32x':  { igdb: 30,  tgdb: 33,   moby: 21  }, segacd: { igdb: 78,  tgdb: 21,   moby: 20  },
    saturn: { igdb: 32,  tgdb: 17,   moby: 23  }, dc:     { igdb: 23,  tgdb: 16,   moby: 8   },
    gg:     { igdb: 35,  tgdb: 20,   moby: 25  }, sg1000: { igdb: 84,  tgdb: null, moby: 43  },
    ps1:    { igdb: 7,   tgdb: 10,   moby: 6   }, ps2:    { igdb: 8,   tgdb: 11,   moby: 7   },
    psp:    { igdb: 38,  tgdb: 13,   moby: 46  }, vita:   { igdb: 46,  tgdb: 39,   moby: 105 },
    a2600:  { igdb: 59,  tgdb: 22,   moby: 28  }, a5200:  { igdb: 66,  tgdb: 26,   moby: 33  },
    a7800:  { igdb: 60,  tgdb: 27,   moby: 34  }, lynx:   { igdb: 61,  tgdb: 4924, moby: 18  },
    jaguar: { igdb: 62,  tgdb: 32,   moby: 17  }, atarist:{ igdb: 63,  tgdb: 4938, moby: 24  },
    pce:    { igdb: 86,  tgdb: 34,   moby: 40  }, pcecd:  { igdb: 150, tgdb: 4955, moby: 45  },
    sgfx:   { igdb: 128, tgdb: null, moby: null }, pcfx:  { igdb: 274, tgdb: 4930, moby: 59  },
    neogeo: { igdb: 80,  tgdb: 24,   moby: 36  }, neocd:  { igdb: 136, tgdb: null, moby: 54  },
    ngp:    { igdb: 119, tgdb: 4922, moby: 52  }, ngpc:   { igdb: 120, tgdb: null, moby: 53  },
    c64:    { igdb: 15,  tgdb: 40,   moby: 27  }, amiga:  { igdb: 16,  tgdb: 4911, moby: 19  },
    cpc:    { igdb: 25,  tgdb: 4914, moby: 60  }, zxs:    { igdb: 26,  tgdb: 4913, moby: 41  },
    msx:    { igdb: 27,  tgdb: 4929, moby: 57  }, msx2:   { igdb: 53,  tgdb: null, moby: 57  },
    coleco: { igdb: 68,  tgdb: 29,   moby: 29  }, intv:   { igdb: 67,  tgdb: 30,   moby: 30  },
    '3do':  { igdb: 50,  tgdb: 50,   moby: 35  }, ws:     { igdb: 57,  tgdb: 4925, moby: 49  },
    wsc:    { igdb: 123, tgdb: 4926, moby: 50  }, vectrex:{ igdb: 70,  tgdb: 4931, moby: 37  },
    mame:   { igdb: 52,  tgdb: 23,   moby: 143 }, fbn:    { igdb: 52,  tgdb: 23,   moby: 143 },
    dos:    { igdb: 13,  tgdb: 1,    moby: 2   }, ps3:    { igdb: 9,   tgdb: 12,   moby: 81  },
    switch: { igdb: 130, tgdb: 4971, moby: 203 },
};

// ScreenScraper developer credentials, see ss-dev.js for where they come from and why the key
// lives there alone.
let ssDev = { devid: '', devpassword: '', softname: 'EmuLatte' };
{
    const datPath  = path.join(__dirname, 'assets', 'ss_dev.dat');
    const jsonPath = path.join(__dirname, 'assets', 'ss_dev.json');
    if (fs.existsSync(datPath)) {
        // ⚠️ Present but undecodable is a broken build, not a missing file, so say so. This was a
        // bare catch once, and a renamed key turned into "Dev credentials missing" on every call.
        try { ssDev = { ...ssDev, ...require('./ss-dev').unscramble(fs.readFileSync(datPath, 'utf8')) }; }
        catch (e) { console.error(`[screenscraper] assets/ss_dev.dat does not decode with this build's key (${e.message}); ScreenScraper is off.`); }
    } else if (fs.existsSync(jsonPath)) {
        // `npm start` in a dev tree, before predist has ever run.
        try { ssDev = { ...ssDev, ...JSON.parse(fs.readFileSync(jsonPath, 'utf8')) }; }
        catch (e) { console.error(`[screenscraper] assets/ss_dev.json is not valid JSON (${e.message}); ScreenScraper is off.`); }
    }
}

function ssBaseParams(ssUser, ssPass) {
    return {
        devid: ssDev.devid, devpassword: ssDev.devpassword,
        softname: ssDev.softname, output: 'json',
        ssid: ssUser, sspassword: ssPass,
    };
}

const SS_CRED_KEYS = ['devid', 'devpassword', 'softname', 'ssid', 'sspassword', 'output'];
// Drop any credential/API params already baked into a ScreenScraper media URL. SS now returns
// media URLs with the request's creds embedded, so we strip them to (a) keep the password out of
// the renderer/DOM and (b) avoid duplicate params when we add our own.
function ssStripCreds(url) {
    const [base, qs = ''] = url.split('?');
    const keep = new URLSearchParams();
    for (const [k, v] of new URLSearchParams(qs)) if (!SS_CRED_KEYS.includes(k)) keep.set(k, v);
    const s = keep.toString();
    return s ? `${base}?${s}` : base;
}
function ssMediaUrl(url, ssUser, ssPass) {
    const clean = ssStripCreds(url);
    const creds = new URLSearchParams({
        devid: ssDev.devid, devpassword: ssDev.devpassword, softname: ssDev.softname,
        ssid: ssUser, sspassword: ssPass, output: 'image',
    });
    return `${clean}${clean.includes('?') ? '&' : '?'}${creds.toString()}`;
}

function ssApiUrl(endpoint, params) {
    return `https://www.screenscraper.fr/api2/${endpoint}?${new URLSearchParams(params).toString()}`;
}

async function ssApiCall(endpoint, params) {
    if (!ssDev.devid || !ssDev.devpassword) throw new Error('Dev credentials missing from this build (assets/ss_dev.json)');
    const { status, body } = await httpsGet(ssApiUrl(endpoint, params));
    const text = body.toString('utf8');
    // ScreenScraper explains a refusal in the body ("Erreur de login", quota messages). A bare
    // status code hid which of those it was.
    if (status !== 200) {
        // ⚠️ A rejected login is not a missing game, and the difference decides where the
        // user looks. ScreenScraper answers 403 with "Erreur de login : Verifier les
        // identifiants utilisateurs" for a bad or empty account, which used to arrive in the
        // interface as one more anonymous "failed" among dozens.
        const err = new Error(`HTTP ${status}${text.trim() ? ': ' + text.trim().slice(0, 160) : ''}`);
        if (status === 401 || status === 403 || /erreur de login|identifiants/i.test(text)) err.authFailed = true;
        throw err;
    }
    try { return JSON.parse(text); }
    catch { throw new Error(text.slice(0, 120) || 'Invalid JSON from ScreenScraper'); }
}

const REGION_PREF = ['wor', 'us', 'eu', 'fr', 'jp', 'ss'];
const LANG_PREF   = ['en', 'fr', 'es', 'de', 'pt'];

function ssPickRegion(arr) {
    if (!arr?.length) return '';
    for (const r of REGION_PREF) { const f = arr.find(n => n.region === r); if (f?.text) return f.text; }
    return arr[0]?.text || '';
}
function ssPickLang(arr) {
    if (!arr?.length) return '';
    for (const l of LANG_PREF) { const f = arr.find(n => n.langue === l); if (f?.text) return f.text; }
    return arr[0]?.text || '';
}
function ssPickYear(arr) {
    const t = ssPickRegion(arr);
    return t ? t.slice(0, 4) : '';
}
function ssPickMedia(medias, type) {
    const candidates = medias.filter(m => m.type === type);
    if (!candidates.length) return null;
    for (const r of REGION_PREF) { const f = candidates.find(m => m.region === r); if (f) return f; }
    return candidates[0];
}

async function scrapeGameById(gameId, ssUser, ssPass, win, metaOnly = false, searchName = '') {
    const game = db.prepare(`
        SELECT g.*, s.screenscraper_id AS system_ss_id
        FROM games g LEFT JOIN systems s ON g.system_id = s.id WHERE g.id=?
    `).get(gameId);
    if (!game) return { ok: false, error: 'Game not found' };

    let apiResult, jeu;
    const refine = (searchName || '').trim();
    if (refine) {
        // Refine-by-name: jeuRecherche returns full jeu objects (incl. medias), best match first.
        const params = { ...ssBaseParams(ssUser, ssPass), recherche: refine };
        if (game.system_ss_id) params.systemeid = game.system_ss_id;
        try { apiResult = await ssApiCall('jeuRecherche.php', params); }
        catch (e) {
            if (/HTTP 404/.test(e.message)) return { ok: false, notFound: true, error: `No ScreenScraper match for “${refine}”.` };
            return { ok: false, error: `API error: ${e.message}` };
        }
        jeu = apiResult.response?.jeux?.[0];
        if (!jeu) return { ok: false, notFound: true, error: `No ScreenScraper match for “${refine}”.` };
    } else {
        // Default: match by ROM filename + CRC/size.
        let crc = '', romSize = 0;
        const romFileName = game.rom_path ? path.basename(game.rom_path) : '';
        if (game.rom_path && fs.existsSync(game.rom_path)) {
            try {
                crc     = await computeFileCrc32(game.rom_path);
                romSize = fs.statSync(game.rom_path).size;
            } catch {}
        }
        const params = { ...ssBaseParams(ssUser, ssPass), romtype: 'rom', romnom: romFileName };
        if (crc)               params.crc       = crc;
        if (romSize)           params.romtaille = romSize;
        if (game.system_ss_id) params.systemeid = game.system_ss_id;
        try { apiResult = await ssApiCall('jeuInfos.php', params); }
        catch (e) {
            // ScreenScraper returns HTTP 404 ("Rom/Iso/Dossier non trouvée") when nothing matches — soft "not found" so the UI can offer a name refine.
            if (/HTTP 404/.test(e.message)) return { ok: false, notFound: true, error: 'Not found on ScreenScraper — try refining the name.' };
            return { ok: false, authFailed: !!e.authFailed, error: `API error: ${e.message}` };
        }
        jeu = apiResult.response?.jeu;
        if (!jeu) return { ok: false, notFound: true, error: apiResult.response?.msg || 'Not found on ScreenScraper — try refining the name.' };
    }

    // Session info (rate limits)
    const session = {
        requestsToday: apiResult.response?.requeststoday,
        requestsLimit: apiResult.response?.requestslimit,
    };

    // Extract metadata
    const updates = {
        screenscraper_id: jeu.id     || null,
        title:            ssPickRegion(jeu.noms)     || game.title,
        description:      ssPickLang(jeu.synopsis)   || '',
        year:             ssPickYear(jeu.dates)       || '',
        developer:        jeu.developpeur?.text       || '',
        publisher:        jeu.editeur?.text           || '',
        genre:            jeu.genres?.[0]?.noms?.find(n => n.langue === 'en')?.text || '',
        players:          jeu.joueurs?.text           || '',
        rating:           jeu.note?.text              || '',
    };

    // Download media
    if (!metaOnly) {
        const medias = jeu.medias || [];
        const mediaMap = { 'box-2D': 'cover', fanart: 'hero', wheel: 'logo', ss: 'screenshot' };
        const subdirMap = { cover: 'covers', hero: 'heroes', logo: 'logos', screenshot: 'screenshots' };

        for (const [ssType, field] of Object.entries(mediaMap)) {
            const media = ssPickMedia(medias, ssType);
            if (!media?.url) continue;
            const ext     = media.format ? `.${media.format}` : '.jpg';
            const subdir  = subdirMap[field];
            const dest    = path.join(imagesDir, subdir, `${gameId}_${field}${ext}`);
            const dlUrl   = ssMediaUrl(media.url, ssUser, ssPass);
            try { await downloadFile(dlUrl, dest); updates[field] = dest; } catch {}
        }
    }

    // Persist
    const allowed = metaOnly
        ? ['title','description','year','developer','publisher','genre','players','rating','screenscraper_id']
        : ['title','description','year','developer','publisher','genre','players','rating','screenscraper_id','cover','hero','logo','screenshot'];
    const keys   = Object.keys(updates).filter(k => allowed.includes(k));
    const fields = keys.map(k => `${k}=@${k}`).join(', ');
    db.prepare(`UPDATE games SET ${fields} WHERE id=${gameId}`).run(updates);

    return { ok: true, updates, session };
}

let batchScrapeCancel = false;

ipcMain.handle('scrape-game', async (event, gameId, metaOnly = false, searchName = '') => {
    if (!db) return { ok: false, error: 'DB not ready' };
    const ssUser = db.prepare('SELECT value FROM settings WHERE key=?').get('ss_user')?.value;
    const ssPass = db.prepare('SELECT value FROM settings WHERE key=?').get('ss_pass')?.value;
    if (!ssUser || !ssPass) return { ok: false, authFailed: true, error: 'No ScreenScraper account saved. Settings \u203a Scrapers, enter it and press Test Credentials.' };
    return scrapeGameById(gameId, ssUser, ssPass, BrowserWindow.fromWebContents(event.sender), metaOnly, searchName);
});

ipcMain.handle('scrape-batch', async (event, gameIds) => {
    if (!db) return { ok: false, error: 'DB not ready' };
    const ssUser = db.prepare('SELECT value FROM settings WHERE key=?').get('ss_user')?.value;
    const ssPass = db.prepare('SELECT value FROM settings WHERE key=?').get('ss_pass')?.value;
    if (!ssUser || !ssPass) return { ok: false, authFailed: true, error: 'No ScreenScraper account saved. Settings \u203a Scrapers, enter it and press Test Credentials.' };

    batchScrapeCancel = false;
    const win   = BrowserWindow.fromWebContents(event.sender);
    const total = gameIds.length;
    let done = 0, failed = 0;
    let lastSession = null;

    for (const id of gameIds) {
        if (batchScrapeCancel) break;
        const game = db.prepare('SELECT title FROM games WHERE id=?').get(id);
        win?.webContents.send('scrape-progress', { current: done + 1, total, title: game?.title || '', status: 'scraping', session: lastSession });

        const result = await scrapeGameById(id, ssUser, ssPass, win);
        if (result.ok) { if (result.session) lastSession = result.session; }
        else { failed++; }
        done++;

        if (!batchScrapeCancel && done < total) await new Promise(r => setTimeout(r, 1500));
    }

    win?.webContents.send('scrape-progress', { current: done, total, done, status: 'done', failed, session: lastSession });
    return { ok: true, done, failed };
});

ipcMain.handle('cancel-scrape',   () => { batchScrapeCancel = true; });
ipcMain.handle('compute-crc32', async (_, filePath) => {
    try { return await computeFileCrc32(filePath); } catch { return null; }
});

// ⚠️ Two calls, because one cannot tell the two ways this fails apart. Measured against the live
// API rather than assumed:
//   systemesListe  needs only EmuLatte's developer credentials. It answered a made-up account
//                  with 250 systems, which is how this test used to report "Connected" for a
//                  mistyped password. With a wrong developer password it says "Verifier vos
//                  identifiants developpeur".
//   ssuserInfos    checks the user's login FIRST, and says "identifiants utilisateurs" even when
//                  the developer credentials are the thing that is wrong.
// So the build is proved first and the account second, and a broken build is never reported as
// the user's password.
const SS_DEV_REFUSED = /Dev credentials missing|d[ée]veloppeur/i;
ipcMain.handle('test-ss-credentials', async (_, ssUser, ssPass) => {
    if (!ssUser || !ssPass) return { ok: false, error: 'Enter username and password first.' };
    try {
        await ssApiCall('systemesListe.php', ssBaseParams(ssUser, ssPass));
    } catch (e) {
        return { ok: false, error: SS_DEV_REFUSED.test(e.message) ? 'ScreenScraper is not available in this build of EmuLatte. Your account is not the problem.'
                                 : e.message.includes('timeout') ? 'Connection timed out.' : e.message };
    }
    try {
        const result = await ssApiCall('ssuserInfos.php', ssBaseParams(ssUser, ssPass));
        const u = result.response?.ssuser;
        if (!u?.id) return { ok: false, error: 'ScreenScraper did not accept this username and password.' };
        return { ok: true, username: u.id, requestsToday: u.requeststoday, maxRequestsPerDay: u.maxrequestsperday };
    } catch (e) {
        return { ok: false, error: /utilisateur|identifiants|login|40[13]/i.test(e.message) ? 'ScreenScraper did not accept this username and password.'
                                 : e.message.includes('timeout') ? 'Connection timed out.' : e.message };
    }
});

ipcMain.handle('fetch-ss-systems', async () => {
    if (!db) return { ok: false, error: 'DB not ready' };
    const ssUser = db.prepare('SELECT value FROM settings WHERE key=?').get('ss_user')?.value;
    const ssPass = db.prepare('SELECT value FROM settings WHERE key=?').get('ss_pass')?.value;
    if (!ssUser || !ssPass) return { ok: false, error: 'ScreenScraper credentials not set in Settings.' };
    try {
        const result = await ssApiCall('systemesListe.php', ssBaseParams(ssUser, ssPass));
        const systems = result.response?.systemes || [];
        return { ok: true, systems: systems.map(s => ({ id: s.id, name: s.noms?.nom_eu || s.noms?.nom_us || s.noms?.nom_jp || String(s.id) })).sort((a,b) => a.name.localeCompare(b.name)) };
    } catch(e) {
        return { ok: false, error: e.message };
    }
});

// ── RETROARCH DETECTION ───────────────────────────────────────────────────────
function detectRetroArch() {
    const which = spawnSync('which', ['retroarch'], { encoding: 'utf8' });
    if (which.status === 0 && which.stdout.trim()) return 'native';

    const flatpakPaths = [
        '/var/lib/flatpak/app/org.libretro.RetroArch',
        path.join(os.homedir(), '.local', 'share', 'flatpak', 'app', 'org.libretro.RetroArch'),
    ];
    if (flatpakPaths.some(p => fs.existsSync(p))) return 'flatpak';

    return 'none';
}

ipcMain.handle('detect-retroarch', () => {
    if (!db) return 'none';
    const variant = detectRetroArch();
    db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run('retroarch_variant', variant);
    return variant;
});

// ── SYSTEM PRESETS ────────────────────────────────────────────────────────────
// Every system EmuLatte ships, with the folder its ROMs go in. Read once: seeding, the folder
// names and the Systems manager all work off the same list.
let _systemPresets = null;
function systemPresets() {
    if (_systemPresets) return _systemPresets;
    try { _systemPresets = JSON.parse(fs.readFileSync(path.join(__dirname, 'assets', 'systems.json'), 'utf8')); }
    catch { _systemPresets = []; }
    return _systemPresets;
}
ipcMain.handle('get-system-presets', () => systemPresets());

// ── CORES ─────────────────────────────────────────────────────────────────────
// Pull a "key = value" / 'key = "value"' field out of a RetroArch .info file.
function infoField(txt, key) {
    const q = txt.match(new RegExp(`^${key}\\s*=\\s*"([^"]*)"`, 'm'));
    if (q) return q[1].trim();
    const u = txt.match(new RegExp(`^${key}\\s*=\\s*(.+?)\\s*$`, 'm'));
    return u ? u[1].trim() : '';
}

// ── WHERE THE CORES ARE ───────────────────────────────────────────────────────
// Not one folder. RetroArch's own `libretro_directory`, the per-user folder, the Flatpak
// sandbox, and the system-wide folders a package manager uses.
//
// ⚠️ That last group is the one that matters on Arch and its derivatives: `pacman -S
// libretro-nestopia` puts cores in /usr/lib/libretro, which no amount of looking in
// ~/.config/retroarch/cores will ever find. Searching only the per-user folder meant a machine
// with 42 working cores installed reported zero and could not launch a single game.
const SYSTEM_CORE_DIRS = [
    '/usr/lib/libretro', '/usr/lib64/libretro', '/usr/local/lib/libretro',
    '/usr/lib/x86_64-linux-gnu/libretro', '/usr/lib/aarch64-linux-gnu/libretro',
];
const SYSTEM_CORE_INFO_DIRS = ['/usr/share/libretro/info', '/usr/local/share/libretro/info'];
// ⚠️ Deduped by REAL path, not the written one: /usr/lib64 is a symlink to /usr/lib on Arch,
// so the naive version found every core twice and the core list came out doubled.
const uniqExisting = (dirs) => {
    const out = [], seen = new Set();
    for (const d of dirs) {
        if (!d) continue;
        let r;
        try { r = fs.realpathSync(path.resolve(d.replace(/^~(?=[/\\])/, os.homedir()))); } catch { continue; }
        if (seen.has(r)) continue;
        seen.add(r);
        try { if (fs.statSync(r).isDirectory()) out.push(r); } catch {}
    }
    return out;
};
const dirHas = (dir, test) => {
    try { return fs.readdirSync(dir).some(test); } catch { return false; }
};
const hasCores = d => dirHas(d, f => f.endsWith('_libretro.so'));
const hasCoreInfo = d => dirHas(d, f => f.endsWith('.info'));
const userCoresDir = () => path.join(os.homedir(), '.config', 'retroarch', 'cores');
const flatpakCoresDir = () => path.join(os.homedir(), '.var', 'app', 'org.libretro.RetroArch', 'config', 'retroarch', 'cores');
function coreSearchDirs() {
    return uniqExisting([
        readRaCfgKey('libretro_directory'),
        userCoresDir(), flatpakCoresDir(),
        path.join(getRetroArchCfgDir(), 'cores'),
        ...SYSTEM_CORE_DIRS,
    ]);
}
function coreInfoSearchDirs() {
    return uniqExisting([
        readRaCfgKey('libretro_info_path'),
        path.join(os.homedir(), '.config', 'retroarch', 'info'),
        path.join(os.homedir(), '.var', 'app', 'org.libretro.RetroArch', 'config', 'retroarch', 'info'),
        path.join(getRetroArchCfgDir(), 'info'),
        ...SYSTEM_CORE_INFO_DIRS,
    ]);
}
// A system's `default_core` is a bare filename like "nestopia_libretro.so". Turn it into the
// absolute path of a core that is really on this machine, or '' when there is none.
function resolveCoreFile(nameOrPath) {
    const raw = String(nameOrPath || '').trim();
    if (!raw) return '';
    if (raw.includes('/')) return fs.existsSync(raw) ? raw : (resolveCoreFile(path.basename(raw)) || '');
    const file = /\.so$/.test(raw) ? raw : `${raw}.so`;
    // The newest build of the core wins, not the first directory that happens to hold one.
    // On a packaged install libretro_directory is /usr/lib/libretro, which is root-owned, so
    // a core EmuLatte downloads goes to the user's own folder instead; taking the first hit
    // meant the distro's older copy kept running and "update your cores" did nothing at all.
    let best = '', bestAt = -1;
    for (const d of coreSearchDirs()) {
        const p = path.join(d, file);
        try {
            const at = fs.statSync(p).mtimeMs;
            if (at > bestAt) { best = p; bestAt = at; }
        } catch {}
    }
    return best;
}

function scanCoresNow() {
    if (!db) return { ok: false, error: 'DB not ready' };
    const coreDirs = coreSearchDirs();
    // RetroArch keeps the .info files in a sibling `info/` dir, NOT next to the .so. Look there first
    // (then next to the .so as a fallback) — otherwise no core metadata is found at all.
    const insert = db.prepare(`INSERT OR REPLACE INTO cores
        (path, name, system_names, display_name, supported_extensions, db_names, description)
        VALUES (@path, @name, @system_names, @display_name, @supported_extensions, @db_names, @description)`);
    // Scanning only ever inserted, so a core that had been deleted from disk stayed in the list
    // forever and kept getting offered as a system's default — it just failed at launch. Prune the
    // rows whose .so is gone in the same transaction as the insert.
    const prune = db.prepare('DELETE FROM cores WHERE path = ?');
    const insertAll = db.transaction((items, dead) => {
        for (const c of items) insert.run(c);
        for (const p of dead) prune.run(p);
    });
    const found = [];
    const infoDirs = coreInfoSearchDirs();
    for (const dir of coreDirs) {
        if (!fs.existsSync(dir)) continue;
        const infoDir = path.join(path.dirname(dir), 'info');
        let files;
        try { files = fs.readdirSync(dir); } catch { continue; }
        for (const file of files.filter(f => f.endsWith('_libretro.so'))) {
            const corePath = path.join(dir, file);
            const base     = file.replace(/\.so$/, '.info');
            const infoPath = [path.join(infoDir, base), path.join(dir, base), ...infoDirs.map(d => path.join(d, base))]
                .find(p => fs.existsSync(p));
            const rec = {
                path: corePath,
                name: file.replace('_libretro.so', '').replace(/_/g, ' '),
                system_names: '', display_name: '', supported_extensions: '', db_names: '', description: '',
            };
            if (infoPath) {
                try {
                    const txt = fs.readFileSync(infoPath, 'utf8');
                    rec.display_name         = infoField(txt, 'display_name');
                    rec.system_names         = infoField(txt, 'systemname');
                    rec.db_names             = infoField(txt, 'database');
                    rec.supported_extensions = infoField(txt, 'supported_extensions');
                    rec.description          = infoField(txt, 'description');
                    rec.name = rec.display_name || infoField(txt, 'corename') || rec.name;
                } catch {}
            }
            found.push(rec);
        }
    }
    const dead = db.prepare('SELECT path FROM cores').all()
        .map(r => r.path)
        .filter(p => !fs.existsSync(p));
    insertAll(found, dead);
    return { ok: true, count: found.length, pruned: dead.length };
}
ipcMain.handle('scan-cores', () => scanCoresNow());

// ── CAN THIS LIBRARY ACTUALLY PLAY? ───────────────────────────────────────────
// Everything that stands between the user and a game starting, answered in one call: is there
// a RetroArch at all, can its config see the cores, and does every system holding games have
// the core it names. The renderer turns this into one button.
ipcMain.handle('play-readiness', () => {
    if (!db) return { ok: false, error: 'DB not ready' };
    const variant = db.prepare("SELECT value FROM settings WHERE key='retroarch_variant'").get()?.value || detectRetroArch();
    const rows = db.prepare(`
        SELECT s.id, s.name, s.short_name, s.default_core, s.launch_template, COUNT(g.id) AS games
        FROM systems s JOIN games g ON g.system_id = s.id
        GROUP BY s.id HAVING games > 0 ORDER BY games DESC`).all();
    const missing = [], ready = [];
    for (const r of rows) {
        const core = String(r.default_core || '').trim();
        const usesRa = /retroarch/i.test(r.launch_template || '');
        if (!usesRa) { ready.push({ ...r, core: '', standalone: true }); continue; }
        if (!core) { missing.push({ ...r, core: '', reason: 'no core set' }); continue; }
        const found = resolveCoreFile(core);
        if (found) ready.push({ ...r, core, path: found });
        else missing.push({ ...r, core, base: path.basename(core).replace(/\.so$/, ''), reason: 'core not installed' });
    }
    const raCfg = parseRaCfg(ensureOwnedRaCfg());
    return {
        ok: true, retroarch: variant,
        // What EmuLatte is actually telling RetroArch to render with, and whether it has its
        // own shaders yet. Both decide whether a game looks and runs the way it should.
        videoDriver: raCfg.video_driver || '(RetroArch default)',
        recommendedDriver: detectVideoDriver(),
        shaderDir: library ? library.shaderRoot() : '',
        hasShaders: library ? library.hasShaderPack() : false,
        shader: shaderStatus(null),
        autoShaders: (raCfg.auto_shaders_enable || 'false') === 'true',
        coreDirs: coreSearchDirs(), coresFound: coreSearchDirs().reduce((n, d) => {
            try { return n + fs.readdirSync(d).filter(f => f.endsWith('_libretro.so')).length; } catch { return n; }
        }, 0),
        installDir: coresInstallDir(),
        ready, missing,
        // One entry per core to fetch, so the UI can offer a single button for the lot.
        needed: [...new Set(missing.filter(m => m.base).map(m => m.base))],
    };
});

ipcMain.handle('get-cores', () => {
    if (!db) return [];
    return db.prepare('SELECT * FROM cores ORDER BY name').all();
});

// ── CORE DOWNLOADER (libretro buildbot) ───────────────────────────────────────
// Cores install into the SAME dirs scan-cores reads from, so they're picked up immediately.
function buildbotCoreBase() {
    const arch = { x64: 'x86_64', ia32: 'i686', arm64: 'arm64', arm: 'armhf' }[process.arch] || 'x86_64';
    return `https://buildbot.libretro.com/nightly/linux/${arch}/latest`;
}
// ⚠️ NOT simply `libretro_directory`: on a packaged install that is /usr/lib/libretro, which
// is root-owned, so a download there fails with EACCES. Cores we fetch go somewhere this user
// can actually write, and coreSearchDirs() looks there too, so they are found either way.
const writableDir = (d) => {
    try { fs.mkdirSync(d, { recursive: true }); fs.accessSync(d, fs.constants.W_OK); return true; }
    catch { return false; }
};
function coresInstallDir() {
    const cfg = readRaCfgKey('libretro_directory');
    if (cfg && writableDir(cfg)) return cfg;
    const user = getRetroArchCfgDir() === path.join(os.homedir(), '.config', 'retroarch')
        ? userCoresDir() : path.join(getRetroArchCfgDir(), 'cores');
    return writableDir(user) ? user : userCoresDir();
}
function coreInfoInstallDir() {
    const cfg = readRaCfgKey('libretro_info_path');
    if (cfg && writableDir(cfg)) return cfg;
    return path.join(path.dirname(coresInstallDir()), 'info');
}
const prettyCoreName = base => base.replace(/_libretro$/, '').replace(/_/g, ' ').replace(/\b\w/g, c => c.toUpperCase());

let _coreIndexCache = null;
async function fetchCoreIndex(force) {
    if (_coreIndexCache && !force) return _coreIndexCache;
    const { status, body } = await httpsGet(`${buildbotCoreBase()}/.index-extended`);
    if (status !== 200) throw new Error('Core list unavailable (HTTP ' + status + ')');
    const list = body.toString('utf8').split('\n').map(line => {
        const parts = line.trim().split(/\s+/);                  // "<date> <crc> name_libretro.so.zip"
        const file = parts.pop();
        if (!file || !file.endsWith('_libretro.so.zip')) return null;
        const so   = file.replace(/\.zip$/, '');                 // name_libretro.so
        const base = so.replace(/\.so$/, '');                    // name_libretro
        // The date the buildbot published this nightly, which is what an update check compares
        // against. Kept here rather than re-fetched, since the index is already in hand.
        const built = /^\d{4}-\d{2}-\d{2}$/.test(parts[0] || '') ? parts[0] : '';
        return { file, so, base, name: prettyCoreName(base), built };
    }).filter(Boolean);
    list.sort((a, b) => a.name.localeCompare(b.name));
    _coreIndexCache = list;
    return list;
}
// ── UPDATES ───────────────────────────────────────────────────────────────────
// Two separate questions, and they have different answers.
//
// RetroArch: a version string against the latest tagged release. EmuLatte does NOT try to
// update it. On this machine it comes from pacman, and a program that silently replaces a
// distro package is a program that breaks the system it is running on. So this reports, and
// the user decides.
//
// Cores: the libretro buildbot publishes a date per nightly, and a core on disk has an mtime.
// A build newer than the file is a core worth refreshing, and that one EmuLatte can do itself,
// because its downloads go to a folder the user owns. Comparing a distro's build date with a
// nightly's is approximate by nature, so the wording says "a newer build" rather than inventing
// a version number neither side publishes.
const DAY_MS = 24 * 60 * 60 * 1000;

// The newest copy of every core on this machine, keyed by base name, matching the rule
// resolveCoreFile() now follows.
function installedCores() {
    const found = new Map();
    for (const d of coreSearchDirs()) {
        let names = [];
        try { names = fs.readdirSync(d).filter(f => f.endsWith('_libretro.so')); } catch { continue; }
        for (const f of names) {
            const full = path.join(d, f);
            let at = 0;
            try { at = fs.statSync(full).mtimeMs; } catch { continue; }
            const base = f.replace(/\.so$/, '');
            const prev = found.get(base);
            if (!prev || at > prev.at) found.set(base, { base, at, path: full });
        }
    }
    return found;
}

// `retroarch --version` prints "Version: 1.22.2 (Git ...)". Asked through the same variant
// the launcher uses, so a Flatpak install is read rather than guessed at.
function raVersionInstalled() {
    const variant = db?.prepare('SELECT value FROM settings WHERE key=?').get('retroarch_variant')?.value || detectRetroArch();
    if (variant === 'none') return { version: '', variant };
    const [bin, args] = variant === 'flatpak'
        ? ['flatpak', ['run', 'org.libretro.RetroArch', '--version']]
        : ['retroarch', ['--version']];
    try {
        const r = spawnSync(bin, args, { encoding: 'utf8', timeout: 8000 });
        const m = `${r.stdout || ''}${r.stderr || ''}`.match(/Version:\s*([0-9]+(?:\.[0-9]+)*)/);
        return { version: m ? m[1] : '', variant };
    } catch { return { version: '', variant }; }
}
const cmpVersion = (a, b) => {
    const pa = String(a).split('.').map(Number), pb = String(b).split('.').map(Number);
    for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
        const d = (pa[i] || 0) - (pb[i] || 0);
        if (d) return d < 0 ? -1 : 1;
    }
    return 0;
};

let _updateCache = null;
async function checkUpdates({ force = false } = {}) {
    if (_updateCache && !force && Date.now() - _updateCache.checkedAt < DAY_MS) return _updateCache;
    const out = { ok: true, checkedAt: Date.now(), retroarch: null, cores: [], error: '' };

    const { version: installed, variant } = raVersionInstalled();
    try {
        const r = await httpsGet('https://api.github.com/repos/libretro/RetroArch/releases/latest');
        const tag = r.status === 200 ? (JSON.parse(r.body.toString('utf8')).tag_name || '') : '';
        const latest = String(tag).replace(/^v/, '');
        out.retroarch = { installed, latest, variant,
                          newer: !!(installed && latest && cmpVersion(installed, latest) < 0) };
    } catch (e) { out.retroarch = { installed, latest: '', variant, newer: false, error: e.message }; }

    try {
        const index = await fetchCoreIndex(force);
        const byBase = new Map(index.map(c => [c.base, c]));
        for (const [base, mine] of installedCores()) {
            const up = byBase.get(base);
            if (!up || !up.built) continue;
            // Compare whole days: a nightly carries a date, a file carries a clock time, and
            // pretending that difference is meaningful would mark everything out of date.
            const builtMs = Date.parse(up.built + 'T23:59:59Z');
            if (!(builtMs > mine.at)) continue;
            out.cores.push({ base, name: up.name, built: up.built, path: mine.path,
                             installed: new Date(mine.at).toISOString().slice(0, 10) });
        }
        out.cores.sort((a, b) => a.name.localeCompare(b.name));
    } catch (e) { out.error = e.message; }

    _updateCache = out;
    return out;
}
ipcMain.handle('check-updates', (_, opts) => checkUpdates(opts || {}));

// Asked once per launch, a day apart at most, and only if the user has not turned it off.
// It runs well after the window is up: nothing here is worth delaying the library for.
function startupUpdateCheck() {
    if (!settingFlag('update_check', true)) return;
    const last = Number(settingGet('update_checked_at') || 0);
    if (Date.now() - last < DAY_MS) return;
    setTimeout(async () => {
        try {
            const res = await checkUpdates({});
            settingSet('update_checked_at', String(Date.now()));
            const any = res.cores.length || res.retroarch?.newer;
            if (!any) return;
            const w = libraryWindow();
            if (w && !w.isDestroyed()) w.webContents.send('updates-found', res);
        } catch {}
    }, 6000);
}

ipcMain.handle('list-available-cores', async () => {
    try { return { ok: true, cores: await fetchCoreIndex() }; }
    catch (err) { return { ok: false, error: err.message }; }
});
// Download a single core (+ its .info) and install it where RetroArch/EmuLatte look for cores.
ipcMain.handle('install-core', async (e, coreArg) => whileBusy('A core is downloading.', () => installCoreNow(e, coreArg)));
async function installCoreNow(e, coreArg) {
    const win = BrowserWindow.fromWebContents(e.sender);
    let base = String(coreArg || '').split('/').pop().replace(/\.zip$/, '').replace(/\.so$/, '');   // accept name / name_libretro / .so / path
    if (!base) return { ok: false, error: 'No core specified' };
    if (!/_libretro$/.test(base)) base += '_libretro';
    const so = base + '.so', zipName = so + '.zip';
    const tmp = path.join(os.tmpdir(), 'emulatte-' + zipName);
    try {
        await httpsDownload(`${buildbotCoreBase()}/${zipName}`, tmp,
            (got, total) => win?.webContents.send('core-install-progress', { base, got, total }));
        win?.webContents.send('core-install-progress', { base, extracting: true });
        const dir = coresInstallDir(); fs.mkdirSync(dir, { recursive: true });
        const zip = new AdmZip(tmp);
        const entry = zip.getEntries().find(en => en.entryName.endsWith(so)) || zip.getEntries().find(en => en.entryName.endsWith('.so'));
        if (!entry) throw new Error('No .so core found in the downloaded archive');
        fs.writeFileSync(path.join(dir, so), entry.getData());
        try { fs.unlinkSync(tmp); } catch {}
        // best-effort: fetch the matching .info so scan-cores can categorise the new core
        try {
            const info = await httpsGet(`https://raw.githubusercontent.com/libretro/libretro-core-info/master/${base}.info`);
            if (info.status === 200 && info.body?.length) {
                const idir = coreInfoInstallDir(); fs.mkdirSync(idir, { recursive: true });
                fs.writeFileSync(path.join(idir, base + '.info'), info.body);
            }
        } catch {}
        scanCoresNow();
        win?.webContents.send('core-install-progress', { base, done: true });
        return { ok: true, so, path: path.join(dir, so) };
    } catch (err) {
        try { fs.unlinkSync(tmp); } catch {}
        return { ok: false, error: err.message };
    }
}

// ── RETROACHIEVEMENTS ────────────────────────────────────────────────────────

function raApiUrl(endpoint, params) {
    return `https://retroachievements.org/API/${endpoint}?${new URLSearchParams(params).toString()}`;
}
async function raApiCall(endpoint, params) {
    const { status, body } = await httpsGet(raApiUrl(endpoint, params));
    if (status !== 200) throw new Error(`HTTP ${status}`);
    const text = body.toString('utf8');
    try { return JSON.parse(text); }
    catch { throw new Error(text.slice(0, 120) || 'Invalid JSON from RetroAchievements'); }
}
function computeFileMd5(filePath) {
    return new Promise((resolve, reject) => {
        const hash   = crypto.createHash('md5');
        const stream = fs.createReadStream(filePath);
        stream.on('data',  chunk => hash.update(chunk));
        stream.on('end',   ()    => resolve(hash.digest('hex')));
        stream.on('error', err   => reject(err));
    });
}
function raMapAchievements(rows) {
    return rows.map(a => ({
        name:           a.title,
        description:    a.description,
        points:         a.points,
        date_unlocked:  a.date_earned || null,
        image_unlocked: `https://media.retroachievements.org/Badge/${a.badge_name}.png`,
        image_locked:   `https://media.retroachievements.org/Badge/${a.badge_name}_lock.png`,
    }));
}

ipcMain.handle('test-ra-credentials', async (_, user, key) => {
    if (!user || !key) return { ok: false, error: 'Enter username and API key first.' };
    try {
        const result = await raApiCall('API_GetUserSummary.php', { z: user, y: key, u: user, g: 1 });
        if (result.Error) return { ok: false, error: result.Error };
        return { ok: true, username: result.User || user };
    } catch(e) { return { ok: false, error: e.message }; }
});

ipcMain.handle('fetch-ra-achievements', async (_, gameId) => {
    if (!db) return { ok: false, error: 'DB not ready' };
    const raUser = db.prepare('SELECT value FROM settings WHERE key=?').get('ra_user')?.value;
    const raKey  = db.prepare('SELECT value FROM settings WHERE key=?').get('ra_api_key')?.value;
    if (!raUser || !raKey) return { ok: false, error: 'RetroAchievements credentials not set in Settings.' };

    const game = db.prepare('SELECT * FROM games WHERE id=?').get(gameId);
    if (!game) return { ok: false, error: 'Game not found.' };

    let raGameId = game.ra_game_id;
    if (!raGameId && game.rom_path && fs.existsSync(game.rom_path)) {
        try {
            const md5 = await computeFileMd5(game.rom_path);
            const r   = await raApiCall('API_GetGameInfoByHash.php', { z: raUser, y: raKey, m: md5 });
            raGameId  = r?.GameID || 0;
            if (raGameId) db.prepare('UPDATE games SET ra_game_id=? WHERE id=?').run(raGameId, gameId);
        } catch {}
    }
    if (!raGameId) return { ok: false, error: 'Game not found on RetroAchievements. Set the RA Game ID manually in Edit ROM.' };

    try {
        const data = await raApiCall('API_GetGameInfoAndUserProgress.php', { z: raUser, y: raKey, u: raUser, g: raGameId });
        if (data.Error) return { ok: false, error: data.Error };

        const achievements = Object.values(data.Achievements || {}).map(a => ({
            ach_id:      String(a.ID),
            title:       a.Title       || '',
            description: a.Description || '',
            points:      a.Points      || 0,
            badge_name:  a.BadgeName   || '',
            date_earned: a.DateEarned  ? a.DateEarned.replace(' ', 'T') : null,
        }));

        const ins = db.prepare(`INSERT OR REPLACE INTO ra_achievements
            (ra_game_id,ach_id,title,description,points,badge_name,date_earned)
            VALUES (@ra_game_id,@ach_id,@title,@description,@points,@badge_name,@date_earned)`);
        db.transaction(list => list.forEach(a => ins.run({ ra_game_id: raGameId, ...a })))(achievements);

        return { ok: true, raGameId, achievements: raMapAchievements(achievements) };
    } catch(e) { return { ok: false, error: e.message }; }
});

ipcMain.handle('get-ra-achievements', (_, raGameId) => {
    if (!db || !raGameId) return { ok: false, achievements: [] };
    const rows = db.prepare('SELECT * FROM ra_achievements WHERE ra_game_id=?').all(raGameId);
    if (!rows.length) return { ok: false, achievements: [] };
    return { ok: true, achievements: raMapAchievements(rows) };
});

// ── ART PICKER ────────────────────────────────────────────────────────────────
ipcMain.handle('sgdb-search-art', async (_, gameName, assetType) => {
    const apiKey = db?.prepare('SELECT value FROM settings WHERE key=?').get('sgdb_api_key')?.value;
    if (!apiKey) return { ok: false, error: 'No SteamGridDB API key set in Settings.' };
    try {
        const headers = { 'Authorization': `Bearer ${apiKey}` };
        const searchRes  = await fetch(`https://www.steamgriddb.com/api/v2/search/autocomplete/${encodeURIComponent(gameName)}`, { headers });
        const searchData = await searchRes.json();
        if (!searchData.success || !searchData.data?.length) return { ok: true, results: [] };
        const sgdbId = searchData.data[0].id;

        const endpointMap = { cover: 'grids', hero: 'heroes', logo: 'logos', screenshot: 'grids' };
        const endpoint = endpointMap[assetType] || 'grids';
        const query    = assetType === 'cover' ? '?dimensions=600x900' : '';
        const artRes   = await fetch(`https://www.steamgriddb.com/api/v2/${endpoint}/game/${sgdbId}${query}`, { headers });
        const artData  = await artRes.json();
        if (!artData.success) return { ok: true, results: [] };
        return { ok: true, results: artData.data.map(g => ({ thumb: g.thumb, url: g.url })) };
    } catch(e) { return { ok: false, error: e.message }; }
});

ipcMain.handle('sgdb-apply-art', async (_, gameId, url, assetType) => {
    if (!db) return { ok: false };
    const subdir = { cover: 'covers', hero: 'heroes', logo: 'logos', screenshot: 'screenshots' }[assetType] || 'covers';
    const ext  = url.split('.').pop().split('?')[0] || 'jpg';
    const dest = path.join(imagesDir, subdir, `${gameId}_${assetType}_${Date.now()}.${ext}`);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    // ScreenScraper media arrives as a credential-free base URL; add the user's credentials here
    // (in the main process) rather than ever exposing them to the renderer. Other sources' URLs
    // are already complete and pass through untouched.
    let fetchUrl = url;
    if (url.includes('screenscraper.fr')) {
        const ssUser = db.prepare('SELECT value FROM settings WHERE key=?').get('ss_user')?.value;
        const ssPass = db.prepare('SELECT value FROM settings WHERE key=?').get('ss_pass')?.value;
        if (ssUser && ssPass) fetchUrl = ssMediaUrl(url, ssUser, ssPass);
    }
    try {
        const res = await fetch(fetchUrl);
        if (!res.ok) return { ok: false };
        fs.writeFileSync(dest, Buffer.from(await res.arrayBuffer()));
        if (assetType === 'screenshot') {
            const cur    = db.prepare('SELECT screenshot FROM games WHERE id=?').get(gameId)?.screenshot || '';
            const newVal = cur ? `${cur}|${dest}` : dest;
            db.prepare('UPDATE games SET screenshot=? WHERE id=?').run(newVal, gameId);
        } else {
            db.prepare(`UPDATE games SET ${assetType}=? WHERE id=?`).run(dest, gameId);
        }
        return { ok: true, path: dest };
    } catch(e) {
        // Never echo the URL back — fetch errors can embed it, and SS URLs carry credentials.
        return { ok: false, error: String(e?.message || e).replace(/https?:\/\/\S+/gi, '[url]') };
    }
});

ipcMain.handle('delete-game-art', (_, gameId, assetType) => {
    if (!db) return false;
    const allowed = ['cover', 'hero', 'logo', 'screenshot'];
    if (!allowed.includes(assetType)) return false;
    db.prepare(`UPDATE games SET ${assetType}=NULL WHERE id=?`).run(gameId);
    return true;
});

ipcMain.handle('ss-search-art', async (_, gameId, assetType) => {
    if (!db) return { ok: false, error: 'DB not ready' };
    const ssUser = db.prepare('SELECT value FROM settings WHERE key=?').get('ss_user')?.value;
    const ssPass = db.prepare('SELECT value FROM settings WHERE key=?').get('ss_pass')?.value;
    if (!ssUser || !ssPass) return { ok: false, error: 'ScreenScraper credentials not set in Settings.' };

    const game = db.prepare(`SELECT g.*, s.screenscraper_id AS system_ss_id
        FROM games g LEFT JOIN systems s ON g.system_id=s.id WHERE g.id=?`).get(gameId);
    if (!game) return { ok: false, error: 'Game not found.' };

    const romFileName = game.rom_path ? path.basename(game.rom_path) : (game.title + '.rom');
    let crc = '', romSize = 0;
    if (game.rom_path && fs.existsSync(game.rom_path)) {
        try { crc = await computeFileCrc32(game.rom_path); romSize = fs.statSync(game.rom_path).size; } catch {}
    }
    const params = {
        ...ssBaseParams(ssUser, ssPass),
        romtype: 'rom', romnom: romFileName,
    };
    if (crc)               params.crc       = crc;
    if (romSize)           params.romtaille = romSize;
    if (game.system_ss_id) params.systemeid = game.system_ss_id;

    let apiResult;
    try { apiResult = await ssApiCall('jeuInfos.php', params); }
    catch(e) { return { ok: false, error: e.message }; }

    const jeu = apiResult.response?.jeu;
    if (!jeu) return { ok: false, error: apiResult.response?.msg || 'Game not found on ScreenScraper.' };

    const typeMap = {
        cover:      ['box-2D', 'box-2D-side', 'box-3D'],
        hero:       ['fanart', 'ss', 'sstitle'],
        logo:       ['wheel', 'wheel-carbon', 'wheel-steel'],
        screenshot: ['ss', 'sstitle', 'fanart'],
    };
    const wanted = new Set(typeMap[assetType] || ['box-2D']);
    // Return the credential-free base URL only (SS now embeds creds in m.url — strip them). The
    // renderer displays it via the ssimg:// proxy and passes it back to sgdb-apply-art, both of
    // which add credentials in the main process.
    const results = (jeu.medias || [])
        .filter(m => wanted.has(m.type))
        .map(m => ({ thumb: ssStripCreds(m.url), url: ssStripCreds(m.url) }));
    return { ok: true, results };
});

ipcMain.handle('tgdb-search-art', async (_, gameName, assetType, systemShortName) => {
    const apiKey = db?.prepare('SELECT value FROM settings WHERE key=?').get('tgdb_api_key')?.value;
    if (!apiKey) return { ok: false, error: 'TheGamesDB API key not set in Settings.' };
    try {
        const tgdbPlatId = systemShortName ? PLATFORM_MAP[systemShortName]?.tgdb : null;
        const platformFilter = tgdbPlatId ? `&filter[platform]=${tgdbPlatId}` : '';
        const { status, body } = await httpsGet(
            `https://api.thegamesdb.net/v1/Games/ByGameName?apikey=${encodeURIComponent(apiKey)}&name=${encodeURIComponent(gameName)}&fields=overview&include=boxart${platformFilter}`
        );
        if (status !== 200) return { ok: false, error: `HTTP ${status}` };
        const data = JSON.parse(body.toString('utf8'));
        if (!data.data?.games?.length) return { ok: true, results: [] };

        const gId        = data.data.games[0].id;
        const boxartBase = data.include?.boxart?.base_url?.original || '';
        const boxarts    = data.include?.boxart?.data?.[String(gId)] || [];
        const typeMap    = { cover: ['boxart'], hero: ['fanart'], logo: ['clearlogo'], screenshot: ['screenshot', 'titlescreen'] };
        const wanted     = new Set(typeMap[assetType] || ['boxart']);

        const results = boxarts
            .filter(b => wanted.has(b.type))
            .map(b => ({ thumb: `${boxartBase}${b.filename}`, url: `${boxartBase}${b.filename}` }));
        return { ok: true, results };
    } catch(e) { return { ok: false, error: e.message }; }
});

ipcMain.handle('igdb-search-art', async (_, gameName, assetType, systemShortName) => {
    if (assetType === 'logo') return { ok: false, error: 'IGDB does not provide logo/wheel artwork.' };
    const clientId     = db?.prepare('SELECT value FROM settings WHERE key=?').get('igdb_client_id')?.value;
    const clientSecret = db?.prepare('SELECT value FROM settings WHERE key=?').get('igdb_client_secret')?.value;
    if (!clientId || !clientSecret) return { ok: false, error: 'IGDB credentials not set in Settings.' };
    try {
        const token      = await getIgdbToken(clientId, clientSecret);
        const escaped    = gameName.replace(/"/g, '');
        const igdbPlatId = systemShortName ? PLATFORM_MAP[systemShortName]?.igdb : null;
        const whereClause = igdbPlatId ? `where platforms = [${igdbPlatId}];` : '';
        const results = await igdbQuery('games',
            `fields cover.url,screenshots.url; search "${escaped}"; ${whereClause} limit 1;`,
            clientId, token);
        if (!results.length) return { ok: true, results: [] };
        const g = results[0];
        let items = [];
        if (assetType === 'cover' && g.cover?.url) {
            items = [{ url: igdbImg(g.cover.url, 'cover_big'), thumb: igdbImg(g.cover.url, 'cover_big') }];
        } else if ((assetType === 'hero' || assetType === 'screenshot') && g.screenshots?.length) {
            items = g.screenshots.map(s => ({
                url:   igdbImg(s.url, 'screenshot_big'),
                thumb: igdbImg(s.url, 'screenshot_med'),
            }));
        }
        return { ok: true, results: items };
    } catch(e) { return { ok: false, error: e.message }; }
});

// ── BIOS MANAGER ──────────────────────────────────────────────────────────────
// EmuLatte never downloads BIOS (copyrighted firmware). It only verifies and installs
// files the user already owns into RetroArch's system/ folder. Database in assets/bios_db.json.
let biosDb = {};
try { biosDb = JSON.parse(fs.readFileSync(path.join(__dirname, 'assets', 'bios_db.json'), 'utf8')); } catch {}

// One copy of each of these lives in rom-library.js.
const { md5File, walkFiles } = romLib;

function getRetroArchSystemDir() {
    const variant = db?.prepare('SELECT value FROM settings WHERE key=?').get('retroarch_variant')?.value || detectRetroArch();
    const cfgDir = variant === 'flatpak'
        ? path.join(os.homedir(), '.var', 'app', 'org.libretro.RetroArch', 'config', 'retroarch')
        : path.join(os.homedir(), '.config', 'retroarch');
    try {
        const m = fs.readFileSync(path.join(cfgDir, 'retroarch.cfg'), 'utf8').match(/^\s*system_directory\s*=\s*"([^"]*)"/m);
        if (m && m[1] && m[1] !== 'default') {
            const dir = m[1].replace(/^~(?=[/\\])/, os.homedir()).replace(/^:/, cfgDir);
            if (fs.existsSync(dir)) return dir;
        }
    } catch {}
    return path.join(cfgDir, 'system');
}

// The BIOS folder in Emulatte_Stuff IS the system directory EmuLatte's RetroArch config points
// at, so every one of these reads and writes the folder the user drops files into.
ipcMain.handle('bios-status', (_, shortName) => library
    ? library.biosStatus(shortName)
    : { ok: false, error: 'DB not ready', files: [] });
ipcMain.handle('bios-overview', () => library ? library.biosOverview() : { ok: false, error: 'DB not ready' });

ipcMain.handle('bios-add-file', async (event, shortName, biosFile) => {
    const spec = biosDb[shortName]?.files?.find(b => b.file === biosFile);
    if (!spec) return { ok: false, error: 'Unknown BIOS file.' };
    const win = BrowserWindow.fromWebContents(event.sender);
    const res = await dialog.showOpenDialog(win, { title: `Select ${biosFile}`, properties: ['openFile'] });
    if (res.canceled || !res.filePaths[0]) return { ok: false, canceled: true };
    const verified = spec.md5 ? (md5File(res.filePaths[0]) === spec.md5.toLowerCase()) : null;
    const sysDir = library.biosRoot();
    try {
        fs.mkdirSync(sysDir, { recursive: true });
        fs.copyFileSync(res.filePaths[0], path.join(sysDir, biosFile));
    } catch (e) { return { ok: false, error: e.message }; }
    return { ok: true, verified, md5Known: !!spec.md5 };
});

ipcMain.handle('bios-scan-folder', async (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    const res = await dialog.showOpenDialog(win, { title: 'Select a folder containing your BIOS files', properties: ['openDirectory'] });
    if (res.canceled || !res.filePaths[0]) return { ok: false, canceled: true };

    const byMd5 = {}, byName = {};
    for (const sys of Object.values(biosDb)) {
        for (const b of (sys.files || [])) {
            if (b.md5) byMd5[b.md5.toLowerCase()] = b.file;
            byName[b.file.toLowerCase()] = b.file;
        }
    }
    const sysDir = library.biosRoot();
    try { fs.mkdirSync(sysDir, { recursive: true }); } catch (e) { return { ok: false, error: e.message }; }

    const installed = new Set();
    for (const f of walkFiles(res.filePaths[0])) {
        let size = 0; try { size = fs.statSync(f).size; } catch { continue; }
        const byHash = size <= 16 * 1024 * 1024 ? byMd5[md5File(f)] : null;   // hash only small files (skip ROMs)
        const target = byHash || byName[path.basename(f).toLowerCase()];
        if (!target) continue;
        try { fs.copyFileSync(f, path.join(sysDir, target)); installed.add(target); } catch {}
    }
    return { ok: true, installed: [...installed], systemDir: sysDir };
});

// ── Clarity CREDENTIAL IMPORT ────────────────────────────────────────────────────
ipcMain.handle('import-clarity-credentials', () => {
    const clarityDb = path.join(baseDir, 'GameManagerConfig', 'games.db');
    if (!fs.existsSync(clarityDb)) return { ok: false, error: 'Clarity database not found. Make sure Clarity is installed in the same folder.' };
    try {
        const cdb = new Database(clarityDb, { readonly: true, timeout: 3000 });
        const get = (key) => cdb.prepare('SELECT value FROM settings WHERE key=?').get(key)?.value || '';
        const result = {
            igdb_client_id:     get('igdb_client_id'),
            igdb_client_secret: get('igdb_client_secret'),
            sgdb_api_key:       get('steamgriddb_api'),
        };
        cdb.close();
        const found = Object.values(result).some(v => v);
        if (!found) return { ok: false, error: 'No IGDB or SteamGridDB credentials found in Clarity.' };
        return { ok: true, ...result };
    } catch(e) { return { ok: false, error: e.message }; }
});

// ── IGDB ──────────────────────────────────────────────────────────────────────
let _igdbToken = null;
let _igdbTokenExp = 0;

async function getIgdbToken(clientId, clientSecret) {
    if (_igdbToken && Date.now() < _igdbTokenExp) return _igdbToken;
    const res = await fetch(
        `https://id.twitch.tv/oauth2/token?client_id=${encodeURIComponent(clientId)}&client_secret=${encodeURIComponent(clientSecret)}&grant_type=client_credentials`,
        { method: 'POST' }
    );
    if (!res.ok) throw new Error(`Twitch OAuth error ${res.status}`);
    const data = await res.json();
    _igdbToken    = data.access_token;
    _igdbTokenExp = Date.now() + (data.expires_in - 60) * 1000;
    return _igdbToken;
}

async function igdbQuery(endpoint, body, clientId, token) {
    const res = await fetch(`https://api.igdb.com/v4/${endpoint}`, {
        method: 'POST',
        headers: { 'Client-ID': clientId, 'Authorization': `Bearer ${token}`, 'Content-Type': 'text/plain' },
        body,
    });
    if (!res.ok) throw new Error(`IGDB HTTP ${res.status}`);
    return res.json();
}

function igdbImg(url, size) {
    if (!url) return null;
    return `https:${url.replace('t_thumb', `t_${size}`)}`;
}

ipcMain.handle('test-igdb-credentials', async (_, clientId, clientSecret) => {
    if (!clientId || !clientSecret) return { ok: false, error: 'Enter Client ID and Client Secret first.' };
    try {
        _igdbToken = null;
        await getIgdbToken(clientId, clientSecret);
        return { ok: true };
    } catch(e) { return { ok: false, error: e.message }; }
});

ipcMain.handle('igdb-scrape-game', async (_, gameId, metaOnly = false) => {
    if (!db) return { ok: false, error: 'DB not ready' };
    const game = db.prepare(`SELECT g.*, s.short_name AS system_short
        FROM games g LEFT JOIN systems s ON g.system_id=s.id WHERE g.id=?`).get(gameId);
    if (!game) return { ok: false, error: 'Game not found.' };

    const clientId     = db.prepare('SELECT value FROM settings WHERE key=?').get('igdb_client_id')?.value;
    const clientSecret = db.prepare('SELECT value FROM settings WHERE key=?').get('igdb_client_secret')?.value;
    if (!clientId || !clientSecret) return { ok: false, error: 'IGDB credentials not set in Settings.' };

    try {
        const token      = await getIgdbToken(clientId, clientSecret);
        const escaped    = game.title.replace(/"/g, '');
        const igdbPlatId = PLATFORM_MAP[game.system_short]?.igdb;
        const whereClause = igdbPlatId ? `where platforms = [${igdbPlatId}];` : '';
        const results = await igdbQuery('games',
            `fields name,summary,first_release_date,genres.name,involved_companies.developer,involved_companies.publisher,involved_companies.company.name,cover.url,screenshots.url,videos.video_id,rating; search "${escaped}"; ${whereClause} limit 1;`,
            clientId, token);
        if (!results.length) return { ok: false, error: `No IGDB results for "${game.title}"` };

        const g = results[0];
        const updates = {};
        if (g.summary)              updates.description = g.summary;
        if (g.first_release_date)   updates.year        = new Date(g.first_release_date * 1000).getFullYear().toString();
        if (g.rating)               updates.rating      = (g.rating / 10).toFixed(1);
        if (g.genres?.length)       updates.genre       = g.genres.map(x => x.name).join(', ');

        const devs = (g.involved_companies || []).filter(c => c.developer).map(c => c.company?.name).filter(Boolean);
        const pubs = (g.involved_companies || []).filter(c => c.publisher).map(c => c.company?.name).filter(Boolean);
        if (devs.length) updates.developer = devs[0];
        if (pubs.length) updates.publisher = pubs[0];
        if (g.videos?.length) updates.igdb_trailer = g.videos[0].video_id;

        if (!metaOnly) {
            if (g.cover?.url) {
                const dest = path.join(imagesDir, 'covers', `${gameId}.jpg`);
                fs.mkdirSync(path.dirname(dest), { recursive: true });
                await downloadFile(igdbImg(g.cover.url, 'cover_big'), dest);
                updates.cover = dest;
            }
            if (g.screenshots?.length) {
                const heroUrl  = igdbImg(g.screenshots[0].url, 'screenshot_big');
                const heroDest = path.join(imagesDir, 'heroes', `${gameId}.jpg`);
                fs.mkdirSync(path.dirname(heroDest), { recursive: true });
                await downloadFile(heroUrl, heroDest);
                updates.hero = heroDest;
                const ssDest = path.join(imagesDir, 'screenshots', `${gameId}.jpg`);
                fs.mkdirSync(path.dirname(ssDest), { recursive: true });
                await downloadFile(igdbImg(g.screenshots[0].url, 'screenshot_big'), ssDest);
                updates.screenshot = ssDest;
            }
        }

        if (Object.keys(updates).length) {
            const sets = Object.keys(updates).map(k => `${k}=@${k}`).join(',');
            db.prepare(`UPDATE games SET ${sets} WHERE id=@id`).run({ ...updates, id: gameId });
        }
        return { ok: true, updated: Object.keys(updates) };
    } catch(e) { return { ok: false, error: e.message }; }
});

// ── THEGAMESDB ────────────────────────────────────────────────────────────────
ipcMain.handle('test-tgdb-key', async (_, apiKey) => {
    if (!apiKey) return { ok: false, error: 'Enter API key first.' };
    try {
        const { status, body } = await httpsGet(
            `https://api.thegamesdb.net/v1/Games/ByGameName?apikey=${encodeURIComponent(apiKey)}&name=mario&fields=overview`
        );
        if (status === 403) return { ok: false, error: 'Invalid API key.' };
        if (status !== 200) return { ok: false, error: `HTTP ${status}` };
        const data = JSON.parse(body.toString('utf8'));
        if (data.code !== 200) return { ok: false, error: data.status || 'API error' };
        return { ok: true };
    } catch(e) { return { ok: false, error: e.message }; }
});

ipcMain.handle('tgdb-scrape-game', async (_, gameId, metaOnly = false) => {
    if (!db) return { ok: false, error: 'DB not ready' };
    const game = db.prepare(`SELECT g.*, s.short_name AS system_short
        FROM games g LEFT JOIN systems s ON g.system_id=s.id WHERE g.id=?`).get(gameId);
    if (!game) return { ok: false, error: 'Game not found.' };

    const apiKey = db.prepare('SELECT value FROM settings WHERE key=?').get('tgdb_api_key')?.value;
    if (!apiKey) return { ok: false, error: 'TheGamesDB API key not set in Settings.' };

    try {
        const tgdbPlatId = PLATFORM_MAP[game.system_short]?.tgdb;
        const platformFilter = tgdbPlatId ? `&filter[platform]=${tgdbPlatId}` : '';
        const { status, body } = await httpsGet(
            `https://api.thegamesdb.net/v1/Games/ByGameName?apikey=${encodeURIComponent(apiKey)}&name=${encodeURIComponent(game.title)}&fields=overview,rating,players,release_date&include=boxart${platformFilter}`
        );
        if (status !== 200) return { ok: false, error: `HTTP ${status}` };
        const data = JSON.parse(body.toString('utf8'));
        if (!data.data?.games?.length) return { ok: false, error: `No TheGamesDB results for "${game.title}"` };

        const g    = data.data.games[0];
        const gId  = g.id;
        const updates = {};
        if (g.overview)     updates.description = g.overview;
        if (g.rating)       updates.rating      = g.rating;
        if (g.players)      updates.players     = String(g.players);
        if (g.release_date) updates.year        = g.release_date.slice(0, 4);

        const boxartBase = data.include?.boxart?.base_url?.original;
        const boxarts    = data.include?.boxart?.data?.[String(gId)] || [];
        const byType     = (t) => boxarts.find(b => b.type === t);

        async function fetchBoxart(type, subdir, field) {
            const b = byType(type);
            if (!b || !boxartBase) return;
            const ext  = b.filename.split('.').pop() || 'jpg';
            const dest = path.join(imagesDir, subdir, `${gameId}.${ext}`);
            fs.mkdirSync(path.dirname(dest), { recursive: true });
            await downloadFile(`${boxartBase}${b.filename}`, dest);
            updates[field] = dest;
        }

        if (!metaOnly) {
            await fetchBoxart('boxart',    'covers',      'cover');
            await fetchBoxart('fanart',    'heroes',      'hero');
            await fetchBoxart('clearlogo', 'logos',       'logo');

            const ss = byType('screenshot') || byType('titlescreen');
            if (ss && boxartBase) {
                const ext  = ss.filename.split('.').pop() || 'jpg';
                const dest = path.join(imagesDir, 'screenshots', `${gameId}.${ext}`);
                fs.mkdirSync(path.dirname(dest), { recursive: true });
                await downloadFile(`${boxartBase}${ss.filename}`, dest);
                updates.screenshot = dest;
            }
        }

        if (Object.keys(updates).length) {
            const sets = Object.keys(updates).map(k => `${k}=@${k}`).join(',');
            db.prepare(`UPDATE games SET ${sets} WHERE id=@id`).run({ ...updates, id: gameId });
        }
        return { ok: true, updated: Object.keys(updates) };
    } catch(e) { return { ok: false, error: e.message }; }
});

// ── STEAMGRIDDB ───────────────────────────────────────────────────────────────
async function sgdbFetch(sgdbPath, apiKey) {
    const res = await fetch(`https://www.steamgriddb.com/api/v2${sgdbPath}`, {
        headers: { 'Authorization': `Bearer ${apiKey}` },
    });
    if (!res.ok) throw new Error(`SGDB HTTP ${res.status}`);
    return res.json();
}

ipcMain.handle('test-sgdb-key', async (_, apiKey) => {
    if (!apiKey) return { ok: false, error: 'Enter API key first.' };
    try {
        const data = await sgdbFetch('/search/autocomplete/mario', apiKey);
        if (!data.success) return { ok: false, error: data.errors?.join(', ') || 'API error' };
        return { ok: true };
    } catch(e) { return { ok: false, error: e.message }; }
});

ipcMain.handle('sgdb-scrape-game', async (_, gameId) => {
    if (!db) return { ok: false, error: 'DB not ready' };
    const game = db.prepare('SELECT * FROM games WHERE id=?').get(gameId);
    if (!game) return { ok: false, error: 'Game not found.' };

    const apiKey = db.prepare('SELECT value FROM settings WHERE key=?').get('sgdb_api_key')?.value;
    if (!apiKey) return { ok: false, error: 'SteamGridDB API key not set in Settings.' };

    try {
        const search = await sgdbFetch(`/search/autocomplete/${encodeURIComponent(game.title)}`, apiKey);
        if (!search.success || !search.data?.length) return { ok: false, error: `No SteamGridDB results for "${game.title}"` };

        const sgdbId = search.data[0].id;
        const updates = {};

        async function fetchSgdbArt(type, subdir, field, query = '') {
            try {
                const data = await sgdbFetch(`/${type}/game/${sgdbId}${query}`, apiKey);
                if (!data.success || !data.data?.length) return;
                const url  = data.data[0].url;
                const ext  = url.split('.').pop().split('?')[0] || 'png';
                const dest = path.join(imagesDir, subdir, `${gameId}.${ext}`);
                fs.mkdirSync(path.dirname(dest), { recursive: true });
                await downloadFile(url, dest);
                updates[field] = dest;
            } catch {}
        }

        await fetchSgdbArt('grids',  'covers', 'cover', '?dimensions=600x900');
        await fetchSgdbArt('heroes', 'heroes', 'hero');
        await fetchSgdbArt('logos',  'logos',  'logo');

        if (Object.keys(updates).length) {
            const sets = Object.keys(updates).map(k => `${k}=@${k}`).join(',');
            db.prepare(`UPDATE games SET ${sets} WHERE id=@id`).run({ ...updates, id: gameId });
        }
        return { ok: true, updated: Object.keys(updates) };
    } catch(e) { return { ok: false, error: e.message }; }
});

// ── MOBYGAMES ─────────────────────────────────────────────────────────────────

function mobyApiUrl(endpoint, params = {}) {
    const apiKey = db?.prepare('SELECT value FROM settings WHERE key=?').get('moby_api_key')?.value || '';
    return `https://api.mobygames.com/v1/${endpoint}?api_key=${encodeURIComponent(apiKey)}&${new URLSearchParams(params).toString()}`;
}

function cleanRomTitle(raw) {
    return (raw || '')
        .replace(/\.[^.]+$/, '')
        .replace(/\s*\([^)]*\)/g, '')
        .replace(/\s*\[[^\]]*\]/g, '')
        .replace(/_/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

ipcMain.handle('test-moby-key', async (_, key) => {
    if (!key) return { ok: false, error: 'Enter API key first.' };
    try {
        const res = await fetch(`https://api.mobygames.com/v1/games?api_key=${encodeURIComponent(key)}&title=Pac-Man&limit=1`);
        if (res.status === 401) return { ok: false, error: 'Invalid API key.' };
        if (res.status === 429) return { ok: false, error: 'Rate limit hit — key is valid but try again later.' };
        if (!res.ok) return { ok: false, error: `HTTP ${res.status}` };
        return { ok: true };
    } catch(e) { return { ok: false, error: e.message }; }
});

ipcMain.handle('moby-scrape-game', async (_, gameId, metaOnly = false) => {
    if (!db) return { ok: false, error: 'DB not ready' };
    const apiKey = db.prepare('SELECT value FROM settings WHERE key=?').get('moby_api_key')?.value;
    if (!apiKey) return { ok: false, error: 'MobyGames API key not set in Settings.' };

    const game = db.prepare(`SELECT g.*, s.short_name AS system_short
        FROM games g LEFT JOIN systems s ON g.system_id=s.id WHERE g.id=?`).get(gameId);
    if (!game) return { ok: false, error: 'Game not found.' };

    try {
        const searchTitle = cleanRomTitle(game.title);
        const mobyPlatId  = PLATFORM_MAP[game.system_short]?.moby || null;
        const platParam   = mobyPlatId ? { platform: mobyPlatId } : {};
        const searchRes   = await fetch(mobyApiUrl('games', { title: searchTitle, limit: 5, ...platParam }));
        if (searchRes.status === 401) return { ok: false, error: 'Invalid MobyGames API key.' };
        if (searchRes.status === 429) return { ok: false, error: 'MobyGames rate limit reached (360/hr). Try again later.' };
        if (!searchRes.ok) return { ok: false, error: `Search failed: HTTP ${searchRes.status}` };
        const searchData = await searchRes.json();
        if (!searchData.games?.length) return { ok: false, error: `No MobyGames results for "${searchTitle}"` };

        const mg      = searchData.games[0];
        const mobyId  = mg.game_id;
        const updates = {};

        if (mg.description && !game.description)
            updates.description = mg.description.replace(/<[^>]+>/g, '');
        if (mg.genres?.length && !game.genre)
            updates.genre = mg.genres.map(g => g.genre_name).join(', ');

        // Year: earliest release across all platforms
        const dates = (mg.platforms || [])
            .map(p => p.first_release_date).filter(Boolean)
            .map(d => parseInt(d.slice(0, 4))).filter(n => !isNaN(n));
        if (dates.length && !game.year)
            updates.year = String(Math.min(...dates));

        if (metaOnly) {
            if (Object.keys(updates).length) {
                const sets = Object.keys(updates).map(k => `${k}=@${k}`).join(',');
                db.prepare(`UPDATE games SET ${sets} WHERE id=@id`).run({ ...updates, id: gameId });
            }
            return { ok: true, updated: Object.keys(updates) };
        }

        // Cover art
        const coversRes = await fetch(mobyApiUrl(`games/${mobyId}/covers`));
        if (coversRes.ok) {
            const coversData = await coversRes.json();
            let frontUrl = null;
            // Prefer platform-matched group, fall back to any group
            for (const pass of [true, false]) {
                for (const group of coversData.cover_groups || []) {
                    if (pass && mobyPlatId && group.platform?.platform_id !== mobyPlatId) continue;
                    const front = (group.covers || []).find(c => c.scan_of === 'Front Cover');
                    if (front?.image) { frontUrl = front.image; break; }
                }
                if (frontUrl) break;
            }
            if (frontUrl && !game.cover) {
                const ext  = path.extname(new URL(frontUrl).pathname) || '.jpg';
                const dest = path.join(imagesDir, 'covers', `${gameId}${ext}`);
                await downloadFile(frontUrl, dest);
                updates.cover = dest;
            }
        }

        // Screenshots
        const ssParams = mobyPlatId ? { platform: mobyPlatId } : {};
        const ssRes = await fetch(mobyApiUrl(`games/${mobyId}/screenshots`, ssParams));
        if (ssRes.ok) {
            const ssData = await ssRes.json();
            const first  = ssData.screenshots?.[0]?.image;
            if (first && !game.screenshot) {
                const ext  = path.extname(new URL(first).pathname) || '.jpg';
                const dest = path.join(imagesDir, 'screenshots', `${gameId}${ext}`);
                await downloadFile(first, dest);
                updates.screenshot = dest;
            }
            if (first && !game.hero) {
                const ext  = path.extname(new URL(first).pathname) || '.jpg';
                const dest = path.join(imagesDir, 'heroes', `${gameId}${ext}`);
                await downloadFile(first, dest);
                updates.hero = dest;
            }
        }

        if (Object.keys(updates).length) {
            const sets = Object.keys(updates).map(k => `${k}=@${k}`).join(',');
            db.prepare(`UPDATE games SET ${sets} WHERE id=@id`).run({ ...updates, id: gameId });
        }
        return { ok: true, updated: Object.keys(updates) };
    } catch(e) { return { ok: false, error: e.message }; }
});

ipcMain.handle('moby-search-art', async (_, gameName, assetType, systemShortName) => {
    const apiKey = db?.prepare('SELECT value FROM settings WHERE key=?').get('moby_api_key')?.value;
    if (!apiKey) return { ok: false, error: 'MobyGames API key not set in Settings.' };
    if (assetType === 'logo') return { ok: false, error: 'MobyGames does not provide logo/wheel artwork.' };
    try {
        const mobyPlatId = systemShortName ? PLATFORM_MAP[systemShortName]?.moby : null;
        const platParam  = mobyPlatId ? { platform: mobyPlatId } : {};
        const searchRes  = await fetch(mobyApiUrl('games', { title: gameName, limit: 5, ...platParam }));
        if (!searchRes.ok) return { ok: false, error: `HTTP ${searchRes.status}` };
        const searchData = await searchRes.json();
        if (!searchData.games?.length) return { ok: true, results: [] };
        const mobyId = searchData.games[0].game_id;

        if (assetType === 'cover') {
            const res = await fetch(mobyApiUrl(`games/${mobyId}/covers`));
            if (!res.ok) return { ok: true, results: [] };
            const data = await res.json();
            const results = [];
            for (const group of data.cover_groups || []) {
                for (const cover of group.covers || []) {
                    if (cover.image) results.push({ url: cover.image, thumb: cover.image });
                }
            }
            return { ok: true, results: results.slice(0, 20) };
        } else {
            const res = await fetch(mobyApiUrl(`games/${mobyId}/screenshots`, mobyPlatId ? { platform: mobyPlatId } : {}));
            if (!res.ok) return { ok: true, results: [] };
            const data = await res.json();
            const results = (data.screenshots || [])
                .filter(s => s.image)
                .map(s => ({ url: s.image, thumb: s.image }));
            return { ok: true, results: results.slice(0, 20) };
        }
    } catch(e) { return { ok: false, error: e.message }; }
});

// ── EMULATOR SCANNER ─────────────────────────────────────────────────────────
ipcMain.handle('scan-emulators', () => {
    const dirs = [
        '/usr/share/applications',
        '/usr/local/share/applications',
        path.join(os.homedir(), '.local/share/applications'),
        '/var/lib/flatpak/exports/share/applications',
        path.join(os.homedir(), '.local/share/flatpak/exports/share/applications'),
    ];
    const seen = new Set();
    const emulators = [];
    for (const dir of dirs) {
        if (!fs.existsSync(dir)) continue;
        let files;
        try { files = fs.readdirSync(dir).filter(f => f.endsWith('.desktop')); }
        catch { continue; }
        for (const file of files) {
            try {
                const content = fs.readFileSync(path.join(dir, file), 'utf8');
                const entrySection = content.split('\n');
                const get = (key) => {
                    const line = entrySection.find(l => l.startsWith(key + '='));
                    return line ? line.slice(key.length + 1).trim() : '';
                };
                if (get('Type') && get('Type') !== 'Application') continue;
                if (!get('Categories').toLowerCase().includes('emulator')) continue;
                const name = get('Name');
                const execRaw = get('Exec');
                if (!name || !execRaw) continue;
                const exec = execRaw.replace(/\s*%[a-zA-Z]\s*/g, '').trim();
                if (!exec || seen.has(exec)) continue;
                seen.add(exec);
                emulators.push({ name, exec, icon: get('Icon'), comment: get('Comment') });
            } catch {}
        }
    }
    return emulators.sort((a, b) => a.name.localeCompare(b.name));
});

// ── PLAYLISTS ─────────────────────────────────────────────────────────────────
ipcMain.handle('get-playlists', () => {
    if (!db) return [];
    return db.prepare('SELECT * FROM playlists ORDER BY name').all();
});

ipcMain.handle('add-playlist', (_, name) => {
    if (!db) return null;
    return db.prepare('INSERT INTO playlists (name) VALUES (?)').run(name.trim()).lastInsertRowid;
});

ipcMain.handle('update-playlist', (_, id, name) => {
    if (!db) return false;
    db.prepare('UPDATE playlists SET name=? WHERE id=?').run(name.trim(), id);
    return true;
});

ipcMain.handle('delete-playlist', (_, id) => {
    if (!db) return false;
    db.prepare('DELETE FROM playlist_games WHERE playlist_id=?').run(id);
    db.prepare('DELETE FROM playlists WHERE id=?').run(id);
    return true;
});

ipcMain.handle('get-playlist-games', (_, playlistId) => {
    if (!db) return [];
    return db.prepare(`
        SELECT g.*, s.name AS system_name, s.short_name AS system_short,
               s.launch_template, s.default_core, s.default_emulator, pg.sort_order
        FROM playlist_games pg
        JOIN games g ON g.id = pg.game_id
        LEFT JOIN systems s ON s.id = g.system_id
        WHERE pg.playlist_id = ?
        ORDER BY pg.sort_order, g.title
    `).all(playlistId);
});

ipcMain.handle('add-game-to-playlist', (_, playlistId, gameId) => {
    if (!db) return { ok: false };
    const max = db.prepare('SELECT MAX(sort_order) AS m FROM playlist_games WHERE playlist_id=?').get(playlistId);
    const order = (max?.m ?? -1) + 1;
    try {
        db.prepare('INSERT INTO playlist_games (playlist_id, game_id, sort_order) VALUES (?, ?, ?)').run(playlistId, gameId, order);
        return { ok: true };
    } catch { return { ok: false, error: 'Already in playlist' }; }
});

ipcMain.handle('remove-game-from-playlist', (_, playlistId, gameId) => {
    if (!db) return false;
    db.prepare('DELETE FROM playlist_games WHERE playlist_id=? AND game_id=?').run(playlistId, gameId);
    return true;
});

ipcMain.handle('get-game-playlists', (_, gameId) => {
    if (!db) return [];
    return db.prepare('SELECT playlist_id FROM playlist_games WHERE game_id=?').all(gameId).map(r => r.playlist_id);
});

// ── FILE / FOLDER PICKERS ─────────────────────────────────────────────────────
ipcMain.handle('select-file', async (_, filters) => {
    const { canceled, filePaths } = await dialog.showOpenDialog({
        properties: ['openFile'],
        filters: filters || [{ name: 'All Files', extensions: ['*'] }]
    });
    return canceled ? null : filePaths[0];
});

// ── FOLDER SCANNING & THE LIBRARY SCAN ────────────────────────────────────────
// The disc-aware scanner, the folder names and the scan itself live in rom-library.js. What
// stays here is the IPC surface and the one place that decides when a scan happens.
// Read every system's folder and make the library match it: new files become games, rows whose
// file has gone are dropped. The BIOS folder is filed at the same time, since both are "what is
// on disk right now".
function runLibraryScan(opts = {}) {
    if (!library) return { ok: false, error: 'The library is not open yet.' };
    // The scan is synchronous, but these reach the renderer as they are sent: it is a separate
    // process and paints them while this one is still working.
    const tell = (info) => {
        const w = libraryWindow();
        if (w && !w.isDestroyed()) w.webContents.send('library-scan-progress', info);
    };
    tell({ phase: 'bios' });
    let bios = null;
    try { bios = library.biosScan(); } catch (e) { console.error('BIOS scan failed:', e.message); }
    let res;
    try { res = library.scan({ ...opts, onProgress: tell }); } catch (e) { res = { ok: false, error: e.message }; }
    lastScan = { ...res, bios, at: Date.now(), startup: !!opts.startup };
    return lastScan;
}
ipcMain.handle('scan-library', (_, opts) => runLibraryScan(opts || {}));

// ⚠️ The offer to scrape what was just imported is ONE SHOT. `lastScan` lives for the whole
// session and every face that loads reads it, so leaving Couch Mode reloaded the desktop face,
// which read the launch scan again and offered to scrape games that had been scraped half an
// hour earlier. Handing the ids over consumes them; the counts stay, because they are a
// description of what happened rather than a job to do.
function takeScanOffer() {
    if (!lastScan) return null;
    const out = { ...lastScan };
    if (lastScan.newIds?.length) lastScan = { ...lastScan, newIds: [] };
    return out;
}
ipcMain.handle('get-last-scan', () => takeScanOffer());

// Every launch reads the folder, the way ES-DE and Batocera do, so the user never has to ask for
// it. It runs just after createWindow so a large collection can never hold the window back: a
// face that loads before the scan finishes hears about it through 'library-scanned', and one
// that loads after it reads the result from get-last-scan.
function startupLibraryScan() {
    setTimeout(() => {
        if (splashWin) splashSay({ phase: 'Reading your ROM folders' });
        runLibraryScan({ startup: true });
        // ⚠️ The event is only any use once a face is actually listening. Sent before that,
        // it vanishes, and since delivery consumes the offer it would vanish WITH the ids. So
        // it goes out only when a renderer has announced itself; otherwise the face claims the
        // offer itself through get-last-scan as it initialises. Exactly one of the two.
        const w = libraryWindow();
        if (rendererReady && w && !w.isDestroyed()) w.webContents.send('library-scanned', takeScanOffer());
    }, 250);
}

// ── WHERE THE FOLDERS ARE ─────────────────────────────────────────────────────
ipcMain.handle('library-folders', () => library ? library.folderReport() : { ok: false, error: 'DB not ready' });
ipcMain.handle('open-library-folder', (_, which) => {
    if (!library) return { ok: false };
    const dir = which === 'bios' ? library.biosRoot() : library.romsRoot();
    try { fs.mkdirSync(dir, { recursive: true }); } catch {}
    shell.openPath(dir);
    return { ok: true, path: dir };
});
// Point EmuLatte at a collection that already exists somewhere else (an external drive, a NAS
// mount) instead of moving it. The folders are created there and the library is re-read at once.
ipcMain.handle('set-library-root', async (_, which, dir) => {
    if (!library) return { ok: false, error: 'DB not ready' };
    if (!dir) return { ok: false, canceled: true };
    if (which === 'bios') { library.setBiosRoot(dir); library.pinBiosDir(); }
    else { library.setRomsRoot(dir); library.ensureFolders(); }
    return { ok: true, path: dir, scan: runLibraryScan({}) };
});
ipcMain.handle('reset-library-root', (_, which) => {
    if (!library) return { ok: false, error: 'DB not ready' };
    if (which === 'bios') { library.setBiosRoot(''); library.pinBiosDir(); }
    else { library.setRomsRoot(''); library.ensureFolders(); }
    return { ok: true, path: which === 'bios' ? library.biosRoot() : library.romsRoot() };
});
// A default system the user deleted stays deleted (see rom-library.js); this takes them all back.
ipcMain.handle('restore-default-systems', () => {
    if (!library) return { ok: false, error: 'DB not ready' };
    library.undismissAll();
    const seeded = library.seedSystems();
    library.ensureFolders();
    return { ok: true, ...seeded, scan: runLibraryScan({}) };
});

// Write a .m3u playlist (one disc path per line, absolute) into EmuLatte's own data
// dir so it works even when the ROM folder is read-only (e.g. an external SSD).

// ── REPAIR DISC REFERENCES ────────────────────────────────────────────────────
// Disc index files (.cue/.gdi/.toc) name their track files (.bin/.raw/.iso). When a ROM set is
// lowercased on disk but the text inside the index isn't, case-sensitive Linux can't find the
// tracks ("Could not open track file"). This rewrites each reference to the file that actually
// exists (case-insensitive match), backing up the original as <file>.bak.
const DISC_INDEX_RE = /\.(cue|gdi|toc|m3u)$/i;

function repairDiscFile(indexPath, seen = new Set()) {
    const res = { file: indexPath, fixed: [], unresolved: [] };
    if (seen.has(indexPath)) return res;
    seen.add(indexPath);
    const ext = path.extname(indexPath).toLowerCase().replace('.', '');
    const dir = path.dirname(indexPath);
    let text;
    try { text = fs.readFileSync(indexPath, 'utf8'); } catch { res.error = 'cannot read'; return res; }
    let entries = [];
    try { entries = fs.readdirSync(dir); } catch {}
    const byLower = new Map(entries.map(f => [f.toLowerCase(), f]));
    // resolve a referenced filename to the real on-disk name; null = already correct, undefined = missing
    const resolve = ref => {
        const base = ref.replace(/^.*[/\\]/, '');
        if (fs.existsSync(path.join(dir, base))) return null;
        const actual = byLower.get(base.toLowerCase());
        if (actual && actual !== base) return actual;
        res.unresolved.push(base);
        return undefined;
    };

    let out = text;
    if (ext === 'm3u') {
        // disc paths — recurse into each referenced index so its own track refs get fixed
        for (const raw of text.split(/\r?\n/)) {
            const l = raw.trim();
            if (!l || l.startsWith('#')) continue;
            const disc = path.isAbsolute(l) ? l : path.join(dir, l);
            if (DISC_INDEX_RE.test(disc) && fs.existsSync(disc)) {
                const sub = repairDiscFile(disc, seen);
                res.fixed.push(...sub.fixed); res.unresolved.push(...sub.unresolved);
            }
        }
    } else if (ext === 'cue' || ext === 'toc') {
        out = text.replace(/^(\s*FILE\s+)"([^"]+)"/gim, (m, pre, name) => {
            const a = resolve(name);
            if (a) { res.fixed.push([name, a]); return `${pre}"${a}"`; }
            return m;
        });
    } else if (ext === 'gdi') {
        out = text.replace(/"?([^\s"]+\.(?:bin|raw|iso))"?/gi, (m, name) => {
            const a = resolve(name);
            if (a) { res.fixed.push([name, a]); return m.includes('"') ? `"${a}"` : a; }
            return m;
        });
    }
    if (res.fixed.length && out !== text) {
        try {
            const bak = indexPath + '.bak';
            if (!fs.existsSync(bak)) fs.copyFileSync(indexPath, bak);
            fs.writeFileSync(indexPath, out, 'utf8');
        } catch (e) { res.error = e.message; }
    }
    return res;
}

function summarizeRepairs(results) {
    let filesFixed = 0, refsFixed = 0;
    const unresolved = [];
    for (const r of results) {
        if (r.fixed?.length) { filesFixed++; refsFixed += r.fixed.length; }
        for (const u of (r.unresolved || [])) unresolved.push(u);
    }
    return { ok: true, discFiles: results.length, filesFixed, refsFixed, unresolved: [...new Set(unresolved)].slice(0, 12) };
}

ipcMain.handle('repair-disc-refs-game', (_, gameId) => {
    if (!db) return { ok: false, error: 'DB not ready' };
    const g = db.prepare('SELECT rom_path FROM games WHERE id=?').get(gameId);
    if (!g?.rom_path) return { ok: false, error: 'This game has no ROM path.' };
    if (!DISC_INDEX_RE.test(g.rom_path)) return { ok: true, notDisc: true, discFiles: 0, filesFixed: 0, refsFixed: 0, unresolved: [] };
    return summarizeRepairs([repairDiscFile(g.rom_path)]);
});

ipcMain.handle('repair-disc-refs-system', (_, systemId) => {
    if (!db) return { ok: false, error: 'DB not ready' };
    const games = db.prepare('SELECT rom_path FROM games WHERE system_id=?').all(systemId);
    const disc = games.filter(g => g.rom_path && DISC_INDEX_RE.test(g.rom_path));
    if (!disc.length) return { ok: true, notDisc: true, discFiles: 0, filesFixed: 0, refsFixed: 0, unresolved: [] };
    return summarizeRepairs(disc.map(g => repairDiscFile(g.rom_path)));
});

// ── IMAGE MANAGEMENT ──────────────────────────────────────────────────────────
ipcMain.handle('select-local-image', async (_, gameId, type) => {
    const { canceled, filePaths } = await dialog.showOpenDialog({
        properties: ['openFile'],
        filters: [{ name: 'Images', extensions: ['jpg', 'jpeg', 'png', 'webp', 'gif'] }]
    });
    if (canceled || !filePaths[0]) return null;
    const src = filePaths[0];
    const ext = path.extname(src);
    const subdir = { cover: 'covers', hero: 'heroes', logo: 'logos', screenshot: 'screenshots' }[type] || 'covers';
    const dest = path.join(imagesDir, subdir, `${gameId}_${type}${ext}`);
    try { fs.copyFileSync(src, dest); } catch { return null; }
    return dest;
});

ipcMain.handle('read-file-base64', (_, filePath) => {
    try { return fs.readFileSync(filePath).toString('base64'); } catch { return null; }
});

// ── TRAILERS ──────────────────────────────────────────────────────────────────
function trailerFilePath(title) { return path.join(trailersDir, `${title.replace(/[\\/:*?"<>|#]/g, '').trim()}.mp4`); }

ipcMain.handle('check-local-trailer', (_, title) => {
    const p = trailerFilePath(title);
    return fs.existsSync(p) ? `file://${p}` : null;
});

ipcMain.handle('delete-trailer', (_, title) => {
    const p = trailerFilePath(title);
    try { if (fs.existsSync(p)) { fs.unlinkSync(p); return true; } } catch {}
    return false;
});

// ── GAME MANUALS (ScreenScraper PDFs, viewed in an independent second window) ───
// A "kept" manual lives permanently under manualsDir (offline library, keyed by game id).
// A "cache-only" manual is written to the OS temp dir and discarded when its viewer closes,
// so people who don't want PDFs piling up on disk can still read one on demand.
const manualsCacheDir = path.join(os.tmpdir(), 'emulatte-manuals');
const keptManualPath  = gameId => path.join(manualsDir,      `${gameId}_manual.pdf`);
const cacheManualPath = gameId => path.join(manualsCacheDir, `${gameId}_manual.pdf`);
function discardManualCache(p) {
    try { if (p && p.startsWith(manualsCacheDir) && fs.existsSync(p)) fs.unlinkSync(p); } catch {}
}
// Tell every window (chiefly the main one) a game's offline-manual state changed, so its hero
// button can re-sync live when the user keeps or deletes a manual from the viewer window.
function broadcastManualChanged(gameId, kept) {
    for (const w of BrowserWindow.getAllWindows()) { try { w.webContents.send('manual-changed', { gameId, kept }); } catch {} }
}
let manualWin = null;   // the single, reused manual-viewer window (its own top-level BrowserWindow)

ipcMain.handle('manual-status', (_, gameId) => {
    const p = keptManualPath(gameId);
    return fs.existsSync(p) ? { kept: true, path: p } : { kept: false, path: null };
});

// Fetch a game's manual from ScreenScraper. keep=true stores it permanently; otherwise it's a
// throwaway cache file the viewer deletes on close. Matches by ROM filename + CRC/size (same as
// art/metadata scraping) and picks the region-preferred `manuel` media.
ipcMain.handle('fetch-manual', async (event, gameId, keep) => whileBusy('A game manual is downloading.', () => fetchManualNow(event, gameId, keep)));
async function fetchManualNow(event, gameId, keep) {
    if (!db) return { ok: false, error: 'DB not ready' };

    const kp = keptManualPath(gameId);
    if (fs.existsSync(kp)) return { ok: true, path: kp, kept: true };   // already offline — no network needed

    const ssUser = db.prepare('SELECT value FROM settings WHERE key=?').get('ss_user')?.value;
    const ssPass = db.prepare('SELECT value FROM settings WHERE key=?').get('ss_pass')?.value;
    if (!ssUser || !ssPass) return { ok: false, error: 'ScreenScraper credentials are not set. Add them in Settings → Scrapers.' };

    const game = db.prepare(`SELECT g.*, s.screenscraper_id AS system_ss_id
        FROM games g LEFT JOIN systems s ON g.system_id=s.id WHERE g.id=?`).get(gameId);
    if (!game) return { ok: false, error: 'Game not found.' };

    const romFileName = game.rom_path ? path.basename(game.rom_path) : (game.title + '.rom');
    let crc = '', romSize = 0;
    if (game.rom_path && fs.existsSync(game.rom_path)) {
        try { crc = await computeFileCrc32(game.rom_path); romSize = fs.statSync(game.rom_path).size; } catch {}
    }
    const params = { ...ssBaseParams(ssUser, ssPass), romtype: 'rom', romnom: romFileName };
    if (crc)               params.crc       = crc;
    if (romSize)           params.romtaille = romSize;
    if (game.system_ss_id) params.systemeid = game.system_ss_id;

    let apiResult;
    try { apiResult = await ssApiCall('jeuInfos.php', params); }
    catch (e) {
        if (/HTTP 404/.test(e.message)) return { ok: false, notFound: true, error: 'This game wasn’t found on ScreenScraper.' };
        return { ok: false, error: `ScreenScraper error: ${e.message}` };
    }
    const jeu = apiResult.response?.jeu;
    if (!jeu) return { ok: false, notFound: true, error: apiResult.response?.msg || 'This game wasn’t found on ScreenScraper.' };

    const media = ssPickMedia(jeu.medias || [], 'manuel');
    if (!media?.url) return { ok: false, noManual: true, error: 'No manual is available for this game on ScreenScraper.' };

    const dest = keep ? kp : cacheManualPath(gameId);
    try { fs.mkdirSync(path.dirname(dest), { recursive: true }); } catch {}
    const win = BrowserWindow.fromWebContents(event.sender);
    try {
        await httpsDownload(ssMediaUrl(media.url, ssUser, ssPass), dest,
            (got, total) => win?.webContents.send('manual-progress', { gameId, got, total }));
    } catch (e) {
        try { fs.unlinkSync(dest); } catch {}
        return { ok: false, error: `Download failed: ${e.message}` };
    }
    // Guard against ScreenScraper handing back an HTML error page instead of the PDF.
    try {
        const head = Buffer.alloc(5);
        const fd = fs.openSync(dest, 'r'); fs.readSync(fd, head, 0, 5, 0); fs.closeSync(fd);
        if (head.toString('latin1') !== '%PDF-') { fs.unlinkSync(dest); return { ok: false, error: 'ScreenScraper did not return a valid PDF for this game.' }; }
    } catch {}
    return { ok: true, path: dest, kept: !!keep };
}

// Promote a cache-only manual to the permanent offline library (from the viewer's "Keep" button).
ipcMain.handle('keep-manual', (_, gameId) => {
    const src = cacheManualPath(gameId), dst = keptManualPath(gameId);
    try {
        if (fs.existsSync(dst)) { if (manualWin && !manualWin.isDestroyed() && manualWin._cachePath === src) manualWin._cachePath = null; broadcastManualChanged(gameId, true); return { ok: true, path: dst }; }
        if (!fs.existsSync(src)) return { ok: false, error: 'Nothing to keep.' };
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        fs.copyFileSync(src, dst); fs.unlinkSync(src);
        if (manualWin && !manualWin.isDestroyed() && manualWin._cachePath === src) manualWin._cachePath = null;   // don't re-delete on close
        broadcastManualChanged(gameId, true);
        return { ok: true, path: dst };
    } catch (e) { return { ok: false, error: e.message }; }
});

// Delete a game's offline manual copy (from the viewer's "Delete" button).
ipcMain.handle('delete-manual', (_, gameId) => {
    const p = keptManualPath(gameId);
    try {
        if (fs.existsSync(p)) fs.unlinkSync(p);
        broadcastManualChanged(gameId, false);
        return { ok: true };
    } catch (e) { return { ok: false, error: e.message }; }
});

// Independent, freely-movable manual viewer window (its own top-level BrowserWindow, so it can be
// dragged to a second monitor and survives the main window moving or a game launching). A single
// viewer is reused across games; cache-only manuals are deleted when it finally closes.
function manualQuery(opts) {
    return {
        file:   opts.path || '',
        title:  opts.title || 'Manual',
        system: opts.system || '',
        logo:   opts.logo || '',
        gameId: String(opts.gameId ?? ''),
        cache:  opts.cache ? '1' : '0',
        theme:  JSON.stringify(opts.theme || {}),
    };
}
ipcMain.handle('open-manual-viewer', (event, opts = {}) => {
    const pdfPath = opts.path;
    if (!pdfPath || !fs.existsSync(pdfPath)) return { ok: false, error: 'Manual file not found.' };
    const newCachePath = opts.cache ? pdfPath : null;

    if (manualWin && !manualWin.isDestroyed()) {
        if (manualWin._cachePath && manualWin._cachePath !== newCachePath) discardManualCache(manualWin._cachePath);
        manualWin._cachePath = newCachePath;
        manualWin.loadFile('manual.html', { query: manualQuery(opts) });
        if (manualWin.isMinimized()) manualWin.restore();
        manualWin.focus();
        return { ok: true };
    }

    const parent = BrowserWindow.fromWebContents(event.sender);
    const pb = parent ? parent.getBounds() : { x: 80, y: 60, width: 1200, height: 900 };
    manualWin = new BrowserWindow({
        width: 860, height: 980,
        x: (pb.x || 0) + 60, y: Math.max(0, (pb.y || 0) + 30),
        frame: false,
        backgroundColor: (opts.theme && opts.theme.bg) || '#141414',
        title: opts.title ? `Manual — ${opts.title}` : 'Manual',
        webPreferences: {
            preload: path.join(__dirname, 'preload.js'),
            contextIsolation: true,
            nodeIntegration: false,
            webSecurity: false,
            plugins: true,          // enable Chromium's built-in PDF viewer inside the iframe
        }
    });
    manualWin._cachePath = newCachePath;
    manualWin.setMenu(null);
    bindQuitShortcut(manualWin);
    manualWin.loadFile('manual.html', { query: manualQuery(opts) });
    manualWin.on('closed', () => { discardManualCache(manualWin?._cachePath); manualWin = null; });
    return { ok: true };
});

// Art paths are stored absolute, and baseDir follows the AppImage. Restoring a backup into a
// different folder (or onto another machine, or under a different username) therefore puts the
// image files in the right place while every row still points at the *old* absolute path, and
// all artwork silently disappears. Re-point anything that used to live in some EmuLatte
// images/<subdir>/ at the current one.
//
// Only paths that still resolve to a real file under the current imagesDir are rewritten, so a
// user-picked local image kept outside the config folder is left exactly as it is.
function rehomeArtPaths() {
    const FIELDS = ['cover', 'hero', 'logo', 'screenshot'];
    const SUBDIRS = ['covers', 'heroes', 'logos', 'screenshots'];

    const rehomeOne = p => {
        if (!p) return p;
        if (p.startsWith(imagesDir)) return p;                       // already local
        const norm = p.replace(/\\/g, '/');                          // tolerate Windows-style separators
        const m = norm.match(new RegExp(`/images/(${SUBDIRS.join('|')})/([^/]+)$`));
        if (!m) return p;                                            // not one of ours — leave alone
        const candidate = path.join(imagesDir, m[1], m[2]);
        return fs.existsSync(candidate) ? candidate : p;             // only if the file really is there
    };

    let changed = 0;
    try {
        const rows = db.prepare('SELECT id, cover, hero, logo, screenshot FROM games').all();
        const upd = db.prepare('UPDATE games SET cover=?, hero=?, logo=?, screenshot=? WHERE id=?');
        const tx = db.transaction(() => {
            for (const r of rows) {
                const next = {};
                for (const f of FIELDS) {
                    // screenshot holds a pipe-delimited list; the rest are single paths.
                    next[f] = f === 'screenshot'
                        ? (r[f] ? r[f].split('|').map(rehomeOne).join('|') : r[f])
                        : rehomeOne(r[f]);
                }
                if (FIELDS.some(f => next[f] !== r[f])) {
                    upd.run(next.cover, next.hero, next.logo, next.screenshot, r.id);
                    changed++;
                }
            }
        });
        tx();
    } catch (e) { console.error('art re-home failed:', e.message); return; }
    if (changed) console.log(`Re-homed art paths for ${changed} game(s) after a move/restore.`);
}

// Find (and optionally delete) managed art/trailers no longer referenced by any game.
ipcMain.handle('clean-unused-media', (_, dryRun = true) => {
    if (!db) return { ok: false, error: 'DB not ready' };
    const games = db.prepare('SELECT id, title, cover, hero, logo, screenshot FROM games').all();
    const refImages = new Set();
    for (const g of games)
        [g.cover, g.hero, g.logo, ...(g.screenshot ? g.screenshot.split('|') : [])]
            .filter(Boolean).forEach(p => refImages.add(path.resolve(p)));
    const refTrailers = new Set(games.map(g => path.resolve(trailerFilePath(g.title || ''))));
    const refManuals  = new Set(games.map(g => path.resolve(keptManualPath(g.id))));

    const orphans = [];
    let bytes = 0;
    const sweep = (dir, refSet) => {
        let files = []; try { files = fs.readdirSync(dir); } catch { return; }
        for (const f of files) {
            const full = path.join(dir, f);
            try {
                const st = fs.statSync(full);
                if (!st.isFile()) continue;
                if (!refSet.has(path.resolve(full))) { orphans.push(full); bytes += st.size; }
            } catch {}
        }
    };
    for (const sub of ['covers', 'heroes', 'logos', 'screenshots']) sweep(path.join(imagesDir, sub), refImages);
    sweep(trailersDir, refTrailers);
    sweep(manualsDir, refManuals);

    if (!dryRun) for (const p of orphans) { try { fs.unlinkSync(p); } catch {} }
    return { ok: true, count: orphans.length, bytes };
});

ipcMain.handle('search-youtube', async (_, query) => {
    return new Promise((resolve) => {
        const args = ['--config-location', ytDlpConfigPath, `ytsearch5:${query}`, '--print', '%(id)s|%(thumbnail)s|%(title)s', '--no-playlist'];
        execFile(ytDlpPath, args, { timeout: 20000 }, (error, stdout) => {
            if (!stdout?.trim()) { resolve([]); return; }
            resolve(stdout.split('\n').filter(l => l.trim()).map(line => {
                const parts = line.split('|');
                return { id: parts[0], thumbnail: parts[1], title: parts.slice(2).join('|') };
            }));
        });
    });
});

ipcMain.handle('download-trailer', (event, title, videoId) => whileBusy('A trailer is downloading.', () => downloadTrailerNow(event, title, videoId)));
function downloadTrailerNow(event, title, videoId) {
    const filePath = trailerFilePath(title);
    const win = event.sender.getOwnerBrowserWindow();
    const args = ['--config-location', ytDlpConfigPath, '--ffmpeg-location', ffmpegPath,
        `https://www.youtube.com/watch?v=${videoId}`,
        '-f', 'bestvideo[ext=mp4][height<=720]+bestaudio[ext=m4a]/best[ext=mp4]/best',
        '-o', filePath, '--no-part', '--newline'];
    return new Promise((resolve) => {
        const ytdlp = spawn(ytDlpPath, args);
        ytdlp.stdout.on('data', (data) => {
            const match = data.toString().match(/\[download\]\s+(\d+(\.\d+)?)%/);
            if (match && win) win.webContents.send('download-progress', parseFloat(match[1]));
        });
        ytdlp.on('close', (code) => resolve(code === 0));
    });
}

// ── MISC ──────────────────────────────────────────────────────────────────────
// ── THE APP MENU ──────────────────────────────────────────────────────────────
// A .desktop entry per face, written the same way the sibling app writes its own: one file in
// ~/.local/share/applications, the icon beside the binary, and update-desktop-database told
// about it afterwards so the launcher notices without a logout.
const appsDir = () => path.join(os.homedir(), '.local', 'share', 'applications');
// ⚠️ % is a field code in a desktop entry (%f, %U), so a path containing one has to write
// it as %% or the launcher eats it.
const desktopArg = a => '"' + String(a).replace(/(["$`\\])/g, '\\$1').replace(/%/g, '%%') + '"';
function launcherContent(entry) {
    const args = (entry.args || []).length ? ' ' + entry.args.map(desktopArg).join(' ') : '';
    const lines = [
        '[Desktop Entry]', 'Version=1.0', 'Type=Application',
        `Name=${String(entry.name || '').replace(/[\r\n]/g, ' ')}`,
    ];
    if (entry.comment) lines.push(`Comment=${String(entry.comment).replace(/[\r\n]/g, ' ')}`);
    lines.push(`Exec="${entry.exec}"${args}`);
    if (entry.icon) lines.push(`Icon=${entry.icon}`);
    lines.push('Terminal=false');
    lines.push(`Categories=${(entry.categories || ['Game']).join(';')};`);
    if (entry.keywords?.length) lines.push(`Keywords=${entry.keywords.join(';')};`);
    if (entry.wmClass) lines.push(`StartupWMClass=${entry.wmClass}`);
    return lines.join('\n') + '\n';
}
/*
 * Put EmuLatte's icon where a launcher will find it, and answer with the name to use.
 *
 * ⚠️ The source is read through __dirname, NOT process.resourcesPath. In a packaged build the
 * assets live inside app.asar, which __dirname resolves into; resourcesPath/assets holds only
 * the extraResources (the bin folder). Looking there found nothing, the copy was skipped, and
 * the entry was written with no Icon line at all, which is why the menu showed a generic one.
 *
 * ⚠️ Installed into the hicolor theme under a plain name rather than referenced by absolute
 * path. A themed name is what every launcher resolves, and it keeps working when the AppImage
 * is moved. The absolute path stays as the fallback for a machine with no icon theme.
 */
const ICON_NAME = 'emulatte';
function installIcon() {
    const src = path.join(__dirname, 'assets', 'icons', 'EmuLatte.svg');
    let data = null;
    try { data = fs.readFileSync(src); } catch { return ''; }
    const themed = path.join(os.homedir(), '.local', 'share', 'icons', 'hicolor', 'scalable', 'apps', `${ICON_NAME}.svg`);
    try {
        fs.mkdirSync(path.dirname(themed), { recursive: true });
        fs.writeFileSync(themed, data);
        // Best effort: most launchers read scalable/apps directly, but a cache makes it instant.
        try { spawn('gtk-update-icon-cache', ['-q', '-t', '-f', path.join(os.homedir(), '.local', 'share', 'icons', 'hicolor')], { detached: true, stdio: 'ignore' }).unref(); } catch {}
        return ICON_NAME;
    } catch {}
    // No theme folder to write to: fall back to a copy beside the binary, by absolute path.
    try {
        const dir = path.join(baseDir, 'icons');
        fs.mkdirSync(dir, { recursive: true });
        const out = path.join(dir, 'EmuLatte.svg');
        fs.writeFileSync(out, data);
        return out;
    } catch { return ''; }
}

function writeLauncher(dir, entry) {
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${entry.id}.desktop`);
    fs.writeFileSync(file, launcherContent(entry));
    try { fs.chmodSync(file, '755'); } catch {}
    return file;
}
// Which file the menu should actually run. The AppImage we were launched from is the
// authoritative answer; a directory scan is the fallback for a dev run.
function selfLaunchTarget() {
    if (process.env.APPIMAGE) return { exec: process.env.APPIMAGE, args: [] };
    const hit = safeReaddir(baseDir).find(f => /^EmuLatte.*\.AppImage$/i.test(f));
    if (hit) return { exec: path.join(baseDir, hit), args: [] };
    if (app.isPackaged) return { exec: process.execPath, args: [] };
    return { exec: process.execPath, args: [__dirname] };     // dev: Electron needs the app folder
}
ipcMain.handle('install-to-menu', () => installMenuEntries());
function installMenuEntries() {
    try {
        const dir = appsDir();
        const { exec, args } = selfLaunchTarget();
        if (!exec || !fs.existsSync(exec)) return { ok: false, error: 'Could not work out which file to launch.' };
        try { fs.chmodSync(exec, '755'); } catch {}
        const icon = installIcon();
        const made = [];
        writeLauncher(dir, {
            id: 'emulatte', name: 'EmuLatte',
            comment: 'Your ROM library: scraping, art, RetroArch and Couch Mode in one.',
            exec, args, icon, categories: ['Game', 'Emulator'],
            wmClass: 'emulatte_electron_build',
            keywords: ['emulator', 'rom', 'retroarch', 'retro', 'games', 'emulatte'],
        });
        made.push('EmuLatte');
        writeLauncher(dir, {
            id: 'emulatte-couch', name: 'EmuLatte Couch Mode',
            comment: 'EmuLatte fullscreen and gamepad-first, made for the living room.',
            exec, args: [...args, '--couch'], icon, categories: ['Game', 'Emulator'],
            wmClass: 'emulatte_electron_build',
            keywords: ['couch', 'tv', 'living room', 'gamepad', 'controller', 'fullscreen', 'emulatte'],
        });
        made.push('Couch Mode');
        try { spawn('update-desktop-database', [dir], { detached: true, stdio: 'ignore' }).unref(); } catch {}
        return { ok: true, installed: made, dir };
    } catch (err) { return { ok: false, error: err.message }; }
}

/*
 * Repair entries this app wrote before it could find its own icon.
 *
 * Only ever touches the two files EmuLatte created, only when they exist, and only when they
 * have no Icon line to lose. Someone who never added EmuLatte to their menu gets nothing
 * written, and an entry a user has edited to point at their own icon is left alone.
 */
function healMenuEntries() {
    try {
        const dir = appsDir();
        const files = ['emulatte', 'emulatte-couch']
            .map(id => path.join(dir, `${id}.desktop`))
            .filter(f => { try { return fs.existsSync(f); } catch { return false; } });
        if (!files.length) return;
        const iconless = files.some(f => !/^Icon=/m.test(fs.readFileSync(f, 'utf8')));
        if (!iconless) return;
        const r = installMenuEntries();
        if (r.ok) console.log('[menu] gave the app-menu entries their icon back');
    } catch {}
}
ipcMain.handle('remove-from-menu', () => {
    const dir = appsDir(); let n = 0;
    for (const id of ['emulatte', 'emulatte-couch']) {
        try { fs.unlinkSync(path.join(dir, `${id}.desktop`)); n++; } catch {}
    }
    try { spawn('update-desktop-database', [dir], { detached: true, stdio: 'ignore' }).unref(); } catch {}
    return { ok: true, removed: n };
});
ipcMain.handle('menu-entries-present', () => {
    const dir = appsDir();
    const present = ['emulatte', 'emulatte-couch'].filter(id => { try { return fs.existsSync(path.join(dir, `${id}.desktop`)); } catch { return false; } });
    return { ok: true, present, dir };
});

// ── THE LIBRARY ON A DRIVE ────────────────────────────────────────────────────
// Everything that IS the library as opposed to the content it describes: the database, the
// scraped artwork, the trailers, the manuals, the generated playlists and the RetroArch
// configuration. ROMS, BIOS and the shader pack are deliberately not here. They have their
// own roots, they are large, and they are replaceable.
const LIBRARY_PARTS = ['emulatte.db', 'images', 'videos', 'manuals', 'playlists', 'retroarch', 'retroarch_overrides'];
const looksLikeLibrary = dir => { try { return fs.existsSync(path.join(dir, 'emulatte.db')); } catch { return false; } };
const dirBytes = (dir) => {
    let n = 0;
    (function walk(d) {
        let es = []; try { es = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
        for (const e of es) {
            const f = path.join(d, e.name);
            if (e.isDirectory()) walk(f);
            else { try { n += fs.statSync(f).size; } catch {} }
        }
    })(dir);
    return n;
};
function writePointer(target) {
    fs.mkdirSync(localHome, { recursive: true });
    const file = path.join(localHome, LOCATION_FILE);
    if (target) fs.writeFileSync(file, target + '\n', 'utf8');
    else { try { fs.unlinkSync(file); } catch {} }
}
// Flush and let go of the database before its file is copied or left behind.
function releaseDb() {
    try { db?.pragma('wal_checkpoint(TRUNCATE)'); } catch {}
    try { db?.close(); } catch {}
    db = null;
}
/*
 * Restart EmuLatte.
 *
 * ⚠️ An AppImage must be relaunched by its OWN path, never by process.execPath.
 * execPath points inside the ephemeral FUSE mount (/tmp/.mount_XXXXXX/...), which is torn
 * down the moment the process exits, so a plain app.relaunch() spawns a file that no longer
 * exists: EmuLatte closes and never comes back, which from the outside is indistinguishable
 * from a crash. $APPIMAGE is the real file on disk and survives the exit.
 */
function relaunchApp() {
    const self = process.env.APPIMAGE;
    if (self && fs.existsSync(self)) app.relaunch({ execPath: self, args: [] });
    else app.relaunch();
    app.exit(0);
}
const relaunchSoon = () => setTimeout(relaunchApp, 700);

/*
 * Browse folders inside EmuLatte instead of opening the desktop's file chooser.
 *
 * ⚠️ The chooser is a portal call, which on Wayland is served by a separate process (GTK, via
 * xdg-desktop-portal) that can and does fall over: Nautilus dumped core on this machine
 * minutes before EmuLatte did. A library move that depends on it inherits every one of its
 * failures, and for a feature whose whole job is to be trustworthy with somebody's data, that
 * is the wrong dependency. This lists directories with readdir and nothing else.
 */
ipcMain.handle('list-dirs', (_, dir) => {
    const here = dir && path.isAbsolute(dir) ? dir : os.homedir();
    const out = [];
    try {
        for (const e of fs.readdirSync(here, { withFileTypes: true })) {
            if (e.name.startsWith('.')) continue;
            let isDir = e.isDirectory();
            if (!isDir && e.isSymbolicLink()) {                      // a symlinked folder is a folder
                try { isDir = fs.statSync(path.join(here, e.name)).isDirectory(); } catch {}
            }
            if (isDir) out.push({ name: e.name, path: path.join(here, e.name) });
        }
    } catch (e) { return { ok: false, error: e.message, path: here }; }
    out.sort((a, b) => a.name.localeCompare(b.name));
    let writable = false;
    try { fs.accessSync(here, fs.constants.W_OK); writable = true; } catch {}
    // Somewhere to start: home, and whatever is mounted right now.
    const places = [{ name: 'Home', path: os.homedir() }];
    for (const root of ['/run/media/' + os.userInfo().username, '/media/' + os.userInfo().username, '/mnt', '/run/media']) {
        try {
            for (const e of fs.readdirSync(root, { withFileTypes: true })) {
                if (e.isDirectory() || e.isSymbolicLink()) places.push({ name: e.name, path: path.join(root, e.name) });
            }
        } catch {}
    }
    return {
        ok: true, path: here,
        parent: path.dirname(here) === here ? null : path.dirname(here),
        dirs: out, writable,
        isLibrary: looksLikeLibrary(here),
        places: places.filter((p, i, a) => a.findIndex(x => x.path === p.path) === i).slice(0, 12),
    };
});

/*
 * Bring the artwork and metadata from another EmuLatte library into this one.
 *
 * Scraping a big collection twice is a waste of a day and of ScreenScraper's quota. The games
 * are the same files; only the paths differ between machines. So rows are matched on **the
 * system plus the ROM's filename**, the same key the scanner uses to recognise a game that has
 * moved, and the scraped fields are filled in from the other library.
 *
 * ⚠️ rom_path is never touched. The point is to keep this machine's own paths and borrow only
 * what was scraped. Nothing in the source library is written to either.
 */
const SCRAPED_FIELDS = ['description', 'year', 'developer', 'publisher', 'genre', 'players',
                        'rating', 'screenscraper_id', 'ra_game_id', 'igdb_trailer'];
const ART_FIELDS = { cover: 'covers', hero: 'heroes', logo: 'logos', screenshot: 'screenshots' };

// A game is worth carrying only if something was actually scraped onto it.
const isScraped = (g) => SCRAPED_FIELDS.some(f => g[f] !== null && g[f] !== undefined && g[f] !== '')
                      || Object.keys(ART_FIELDS).some(f => g[f]);

/*
 * Write a bundle holding the scraped games and nothing else.
 *
 * ⚠️ Not a copy of the library. A collection can be tens of thousands of rows of which a few
 * hundred have been scraped, and the rest is this machine's ROM paths, which are useless
 * anywhere else. The bundle is a list keyed by system and filename, plus the art those rows
 * point at: small enough for a USB stick, and portable because it names no paths at all.
 */
async function exportArtworkTo(event, dir) {
    if (!db) return { ok: false, error: 'DB not ready' };
    if (!dir) return { ok: false, canceled: true };
    const win = BrowserWindow.fromWebContents(event.sender);
    const tell = (phase, done, total, detail) => {
        try { if (win && !win.isDestroyed()) win.webContents.send('import-progress', { phase, done, total, detail }); } catch {}
    };
    try {
        const out = path.join(dir, 'EmuLatte_Artwork');
        fs.mkdirSync(out, { recursive: true });
        const sys = new Map(db.prepare('SELECT id, short_name FROM systems').all().map(r => [r.id, r.short_name]));
        const all = db.prepare(`SELECT id, system_id, rom_path, ${[...SCRAPED_FIELDS, ...Object.keys(ART_FIELDS)].join(', ')} FROM games`).all();
        const games = [];
        let art = 0, n = 0;
        for (const g of all) {
            n++;
            if (n % 100 === 0) tell('exporting', n, all.length,
                `${games.length.toLocaleString()} scraped so far, ${art.toLocaleString()} artwork file${art !== 1 ? 's' : ''} copied`);
            if (!g.rom_path || !sys.get(g.system_id) || !isScraped(g)) continue;
            const rec = { system: sys.get(g.system_id), file: path.basename(g.rom_path) };
            for (const f of SCRAPED_FIELDS) if (g[f] !== null && g[f] !== '') rec[f] = g[f];
            for (const [f, kind] of Object.entries(ART_FIELDS)) {
                if (!g[f]) continue;
                const names = [];
                for (const one of String(g[f]).split('|').filter(Boolean)) {
                    const base = path.basename(one);
                    const to = path.join(out, 'images', kind, base);
                    try {
                        if (!fs.existsSync(one)) continue;
                        fs.mkdirSync(path.dirname(to), { recursive: true });
                        if (!fs.existsSync(to)) fs.copyFileSync(one, to);
                        names.push(base); art++;
                    } catch {}
                }
                if (names.length) rec[f] = names.join('|');
            }
            games.push(rec);
        }
        tell('writing', 0, 0, `${games.length.toLocaleString()} games`);
        fs.writeFileSync(path.join(out, 'metadata.json'),
            JSON.stringify({ app: 'EmuLatte', kind: 'artwork-bundle', created: Date.now(), games }, null, 1), 'utf8');
        tell('writing', 1, 1, '');
        return { ok: true, dir: out, games: games.length, art, scanned: all.length };
    } catch (e) { return { ok: false, error: e.message }; }
}
ipcMain.handle('export-metadata-to', (e, dir) => exportArtworkTo(e, dir));

async function importArtworkFrom(event, dir, opts = {}) {
    if (!db) return { ok: false, error: 'DB not ready' };
    if (!dir) return { ok: false, canceled: true };
    // A backup archive is just the bundle in a box: unpack it and carry on down the same path,
    // so Restore and Import are one piece of code rather than two that drift apart.
    let unpacked = '';
    try {
        // Pointed at a folder that holds backups rather than at the archive itself: take the
        // newest one. It means Restore works through the in-app folder browser, with no file
        // dialog and no desktop portal involved.
        if (fs.statSync(dir).isDirectory()
            && !fs.existsSync(path.join(dir, 'metadata.json'))
            && !fs.existsSync(path.join(dir, 'EmuLatte_Artwork', 'metadata.json'))
            && !fs.existsSync(path.join(dir, 'emulatte.db'))) {
            const zips = fs.readdirSync(dir)
                .filter(f => /^EmuLatte_Artwork.*\.zip$/i.test(f))
                .map(f => ({ f, at: (() => { try { return fs.statSync(path.join(dir, f)).mtimeMs; } catch { return 0; } })() }))
                .sort((a, b) => b.at - a.at);
            if (zips.length) dir = path.join(dir, zips[0].f);
        }
    } catch (e) { return { ok: false, error: `That folder could not be read: ${e.message}` }; }
    try {
        if (/\.zip$/i.test(dir) && fs.statSync(dir).isFile()) {
            unpacked = fs.mkdtempSync(path.join(os.tmpdir(), 'emulatte-artres-'));
            new AdmZip(dir).extractAllTo(unpacked, true);
            dir = unpacked;
        }
    } catch (e) { return { ok: false, error: `That archive could not be opened: ${e.message}` }; }
    try {
        return await importArtworkInner(event, dir, opts);
    } finally {
        if (unpacked) { try { fs.rmSync(unpacked, { recursive: true, force: true }); } catch {} }
    }
}

async function importArtworkInner(event, dir, opts = {}) {
    if (path.resolve(dir) === path.resolve(configDir)) return { ok: false, error: 'That is this library.' };
    // Either an exported bundle or a whole Emulatte_Stuff folder; a bundle is the small one.
    const bundleFile = fs.existsSync(path.join(dir, 'metadata.json')) ? path.join(dir, 'metadata.json')
                     : fs.existsSync(path.join(dir, 'EmuLatte_Artwork', 'metadata.json')) ? path.join(dir, 'EmuLatte_Artwork', 'metadata.json')
                     : null;
    const srcDb = path.join(dir, 'emulatte.db');
    if (!bundleFile && !fs.existsSync(srcDb))
        return { ok: false, error: 'That folder holds neither an exported artwork bundle nor an EmuLatte library.' };

    const win = BrowserWindow.fromWebContents(event.sender);
    const tell = (phase, done, total, detail) => {
        try { if (win && !win.isDestroyed()) win.webContents.send('import-progress', { phase, done, total, detail }); } catch {}
    };

    let src = null, srcImages;
    const key = (shortName, file) => `${shortName}::${path.basename(String(file || '')).toLowerCase()}`;
    const byKey = new Map();
    try {
        tell('reading', 0, 0, '');
        if (bundleFile) {
            srcImages = path.join(path.dirname(bundleFile), 'images');
            const data = JSON.parse(fs.readFileSync(bundleFile, 'utf8'));
            for (const r of (data.games || [])) {
                if (r.system && r.file) byKey.set(key(r.system, r.file), r);
            }
        } else {
            srcImages = path.join(dir, 'images');
            src = new Database(srcDb, { readonly: true, timeout: 4000 });
            const srcSystems = new Map(src.prepare('SELECT id, short_name FROM systems').all().map(r => [r.id, r.short_name]));
            const have = new Set(src.prepare('PRAGMA table_info(games)').all().map(r => r.name));
            const cols = ['id', 'system_id', 'rom_path', ...SCRAPED_FIELDS, ...Object.keys(ART_FIELDS)]
                .filter(c => have.has(c) || ['id', 'system_id', 'rom_path'].includes(c));
            for (const r of src.prepare(`SELECT ${cols.join(', ')} FROM games`).all()) {
                const sn = srcSystems.get(r.system_id);
                // ⚠️ Only rows with something on them. A huge library is mostly blank rows whose
                // only content is the other machine's paths, and indexing those is pure cost.
                if (!sn || !r.rom_path || !isScraped(r)) continue;
                byKey.set(key(sn, r.rom_path), r);
            }
        }

        const mySystems = new Map(db.prepare('SELECT id, short_name FROM systems').all().map(r => [r.id, r.short_name]));
        const mine = db.prepare('SELECT id, system_id, rom_path, ' + [...SCRAPED_FIELDS, ...Object.keys(ART_FIELDS)].join(', ') + ' FROM games').all();

        // Art lives beside the source database, whatever absolute path its rows happen to hold.
        const copyArt = (stored, kind) => {
            if (!stored) return '';
            const outs = [];
            for (const one of String(stored).split('|').filter(Boolean)) {
                const base = path.basename(one);
                const from = path.join(srcImages, ART_FIELDS[kind], base);
                if (!fs.existsSync(from)) continue;
                const to = path.join(imagesDir, ART_FIELDS[kind], base);
                try {
                    fs.mkdirSync(path.dirname(to), { recursive: true });
                    if (!fs.existsSync(to)) fs.copyFileSync(from, to);
                    outs.push(to);
                } catch {}
            }
            return outs.join('|');
        };

        const upd = db.prepare(`UPDATE games SET ${[...SCRAPED_FIELDS, ...Object.keys(ART_FIELDS)].map(f => `${f}=@${f}`).join(', ')} WHERE id=@id`);
        let matched = 0, art = 0, n = 0;
        const fillOnlyEmpty = opts.overwrite !== true;
        // Collected, then written in one transaction. One UPDATE per statement means one commit
        // (and one fsync) per game, which on a thirty-thousand game library is most of the wait.
        const pending = [];

        for (const g of mine) {
            n++;
            if (n % 100 === 0) tell('matching', n, mine.length, `${matched.toLocaleString()} matched, ${art.toLocaleString()} artwork file${art !== 1 ? 's' : ''} copied`);
            const sn = mySystems.get(g.system_id);
            if (!sn || !g.rom_path) continue;
            const hit = byKey.get(key(sn, g.rom_path));
            if (!hit) continue;
            matched++;
            const row = { id: g.id };
            let touched = false;
            for (const f of SCRAPED_FIELDS) {
                const mineHas = g[f] !== null && g[f] !== undefined && g[f] !== '';
                row[f] = (fillOnlyEmpty && mineHas) ? g[f] : (hit[f] ?? g[f] ?? null);
                if (row[f] !== g[f]) touched = true;
            }
            for (const f of Object.keys(ART_FIELDS)) {
                const mineHas = g[f] !== null && g[f] !== undefined && g[f] !== '';
                if (fillOnlyEmpty && mineHas) { row[f] = g[f]; continue; }
                const copied = copyArt(hit[f], f);
                row[f] = copied || g[f] || null;
                if (copied) { art += copied.split('|').length; touched = true; }
            }
            if (touched) pending.push(row);
        }
        tell('matching', mine.length, mine.length, `${matched.toLocaleString()} matched`);
        if (pending.length) {
            tell('writing', 0, pending.length, 'saving to the library');
            db.transaction(rows => { for (const r of rows) upd.run(r); })(pending);
            tell('writing', pending.length, pending.length, '');
        }
        return { ok: true, source: dir, sourceGames: byKey.size, myGames: mine.length, matched, updated: pending.length, art };
    } catch (e) {
        return { ok: false, error: e.message };
    } finally {
        try { src.close(); } catch {}
    }
}
ipcMain.handle('import-metadata-from', (e, dir, opts) => importArtworkFrom(e, dir, opts || {}));

// ── ARTWORK BACKUP ────────────────────────────────────────────────────────────
// The same bundle the machine-to-machine transfer builds, packed into one file instead of a
// folder, because a backup you keep wants to be a single thing you can copy and forget.
//
// Two properties make it worth having as a backup at all, and both are the transfer's doing:
//
//  * Nothing in it is a path. An entry is a system plus a bare ROM filename, so restoring it
//    does not care where your ROMS folder is, how it is organised, or that it is a different
//    drive than when the backup was made.
//  * Restoring only ever UPDATEs games you already have. A backup covering ROMs you no longer
//    own cannot add them to the gallery, so a restore never invents a game you cannot play.
//
// ROMS and BIOS stay out, as they do everywhere else here: this is the scraped work, which is
// the part that took hours and an API quota.
ipcMain.handle('backup-artwork', async (event, dir) => {
    if (!db) return { ok: false, error: 'DB not ready' };
    if (!dir) return { ok: false, canceled: true };
    const stamp = new Date().toISOString().slice(0, 10);
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'emulatte-artbak-'));
    try {
        const made = await exportArtworkTo(event, tmp);
        if (!made.ok) return made;
        if (!made.games) return { ok: true, games: 0, scanned: made.scanned };
        const win = BrowserWindow.fromWebContents(event.sender);
        try { win?.webContents.send('import-progress', { phase: 'packing', done: 0, total: 0, detail: 'building the archive' }); } catch {}
        let file = path.join(dir, `EmuLatte_Artwork_${stamp}.zip`);
        for (let n = 2; fs.existsSync(file); n++) file = path.join(dir, `EmuLatte_Artwork_${stamp}_${n}.zip`);
        const zip = new AdmZip();
        zip.addLocalFolder(made.dir);
        zip.writeZip(file);
        const bytes = fs.statSync(file).size;
        return { ok: true, file, bytes, games: made.games, art: made.art, scanned: made.scanned };
    } catch (e) {
        return { ok: false, error: e.message };
    } finally {
        try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
    }
});

ipcMain.handle('library-location', () => ({
    ok: true,
    dir: configDir,
    localHome,
    external: dataHome.external,
    unreachable: !!dataHome.unreachable,
    wanted: dataHome.wanted || '',
    bytes: dirBytes(configDir) - dirBytes(path.join(configDir, 'ROMS')) - dirBytes(path.join(configDir, 'BIOS')) - dirBytes(path.join(configDir, 'shaders')),
}));

// Every file under a folder, so a copy can be counted before it starts.
function listFilesUnder(dir, base = dir, acc = []) {
    let es = [];
    try { es = fs.readdirSync(dir, { withFileTypes: true }); } catch { return acc; }
    for (const e of es) {
        const full = path.join(dir, e.name);
        if (e.isDirectory()) listFilesUnder(full, base, acc);
        else acc.push(path.relative(base, full));
    }
    return acc;
}
/*
 * Copy a tree one file at a time, reporting as it goes.
 *
 * ⚠️ Not fs.cpSync. That blocks the main process from first byte to last, so the window
 * freezes, nothing can be drawn, and a copy of any size looks exactly like a hang. Awaiting
 * each file hands the loop back between them, which is what lets the progress actually paint.
 */
async function copyTreeWithProgress(from, to, say) {
    const files = listFilesUnder(from);
    let n = 0;
    for (const rel of files) {
        const src = path.join(from, rel), dst = path.join(to, rel);
        await fsp.mkdir(path.dirname(dst), { recursive: true });
        await fsp.copyFile(src, dst);
        n++;
        if (n % 20 === 0 || n === files.length) say(n, files.length, rel);
    }
    if (!files.length) await fsp.mkdir(to, { recursive: true });
    return files.length;
}

// Copy the library onto a drive and start using it from there. The folder comes from
// EmuLatte's own browser, not the desktop's file chooser.
ipcMain.handle('move-library-to', async (event, target) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!target) return { ok: false, canceled: true };
    const tell = (phase, done, total, detail) => {
        try { if (win && !win.isDestroyed()) win.webContents.send('library-move-progress', { phase, done, total, detail }); } catch {}
    };
    const inside = p => path.resolve(p).startsWith(path.resolve(configDir) + path.sep);
    if (path.resolve(target) === path.resolve(configDir)) return { ok: false, error: 'That is where the library already is.' };
    if (inside(target)) return { ok: false, error: 'Pick a folder outside the current library, not one inside it.' };
    if (looksLikeLibrary(target)) return { ok: false, error: 'There is already a library in that folder. Use "Use a library on a drive" to adopt it instead, which will not overwrite it.' };
    try { fs.mkdirSync(target, { recursive: true }); fs.accessSync(target, fs.constants.W_OK); }
    catch { return { ok: false, error: 'That folder cannot be written to.' }; }

    // ⚠️ Pin the ROMS and BIOS folders to where they are NOW, before the move.
    // Both default to "inside the library folder", so moving the library would silently drag
    // them to the drive: the next scan would read an empty ROMS folder there while the real
    // collection sat untouched on this machine. The user asked to move the artwork and the
    // metadata, not their ROMs.
    try {
        if (library) {
            if (!library.setting('roms_root')) library.setRomsRoot(library.romsRoot());
            if (!library.setting('bios_root')) library.setBiosRoot(library.biosRoot());
        }
    } catch {}

    tell('preparing', 0, 0, '');
    releaseDb();
    const stamp = dateStamp();
    const copied = [];
    try {
        for (const part of LIBRARY_PARTS) {
            const from = path.join(configDir, part);
            if (!fs.existsSync(from)) continue;
            const dest = path.join(target, part);
            if (fs.statSync(from).isDirectory()) {
                await copyTreeWithProgress(from, dest, (d, t, rel) => tell('copying', d, t, `${part}/${rel}`));
            } else {
                await fsp.mkdir(path.dirname(dest), { recursive: true });
                await fsp.copyFile(from, dest);
                tell('copying', 1, 1, part);
            }
            copied.push(part);
        }
    } catch (e) { relaunchSoon(); return { ok: false, error: `Copy failed: ${e.message}. Nothing was removed; EmuLatte will restart where it was.` }; }
    tell('checking', 0, 0, '');

    // ⚠️ Verified before anything is stood down. A half-copied library that the pointer is
    // already aimed at would be worse than no move at all.
    if (!looksLikeLibrary(target)) { relaunchSoon(); return { ok: false, error: 'The copy finished but no database arrived. Nothing was removed.' }; }

    // The originals are renamed rather than deleted, and rather than left in place: left as
    // they were, an unplugged drive would silently show a stale library that looks real.
    let setAside = 0;
    for (const part of copied) {
        const from = path.join(configDir, part);
        try { fs.renameSync(from, path.join(configDir, `${part}.moved-${stamp}`)); setAside++; } catch {}
    }
    writePointer(target);
    relaunchSoon();
    return { ok: true, target, copied: copied.length, setAside, restarting: true };
});

// Point at a library that is already on a drive, written by this or another machine.
ipcMain.handle('use-library-at', async (_, target) => {
    if (!target) return { ok: false, canceled: true };
    if (!looksLikeLibrary(target)) return { ok: false, error: 'No emulatte.db in that folder, so it is not an EmuLatte library. Pick the folder that holds it.' };
    if (path.resolve(target) === path.resolve(configDir)) return { ok: false, error: 'That is the library already in use.' };
    releaseDb();
    writePointer(target);
    relaunchSoon();
    return { ok: true, target, restarting: true };
});

// Stop using the drive and go back to the folder beside the binary.
ipcMain.handle('library-back-home', () => {
    if (!dataHome.external) return { ok: false, error: 'The library is already beside EmuLatte.' };
    releaseDb();
    writePointer('');
    relaunchSoon();
    return { ok: true, target: localHome, restarting: true };
});

ipcMain.handle('get-basedir',    () => baseDir);
ipcMain.handle('get-config-dir', () => configDir);
ipcMain.handle('open-path',  (_, p) => shell.openPath(p));
// ⚠️ A separate channel from open-path: shell.openPath is for files and silently does
// nothing with an https URL. Only http(s) is passed on, so a renderer cannot be talked into
// handing the desktop an arbitrary scheme.
ipcMain.handle('open-external', (_, url) => {
    const u = String(url || '');
    if (!/^https?:\/\//i.test(u)) return { ok: false };
    shell.openExternal(u);
    return { ok: true };
});
