// End-to-end test of the artwork backup. Run it with:  npm test
//
// End-to-end test of the artwork backup: the real exportArtworkTo / importArtworkFrom out of
// main.js, against real SQLite databases and a real zip round-trip.
const fs = require('fs'), path = require('path'), os = require('os');
const Database = require('better-sqlite3');
const AdmZip = require('adm-zip');
const MAIN = path.join(__dirname, '..', 'main.js');
const src = fs.readFileSync(MAIN, 'utf8');

// Sliced on exact anchors rather than by counting braces: the real functions contain braces
// inside template literals and regexes, which a naive counter mis-terminates.
function slice(startAnchor, endAnchor) {
  const i = src.indexOf(startAnchor);
  const j = src.indexOf(endAnchor, i + startAnchor.length);
  if (i < 0 || j < 0) throw new Error('could not slice ' + startAnchor);
  return src.slice(i, j);
}
const PARTS = [
  slice('async function exportArtworkTo', "\nipcMain.handle('export-metadata-to'"),
  slice('async function importArtworkFrom', 'async function importArtworkInner'),
  slice('async function importArtworkInner', "\nipcMain.handle('import-metadata-from'"),
];
const SCRAPED_FIELDS = ['description','year','developer','publisher','genre','players','rating','screenscraper_id','ra_game_id','igdb_trailer'];
const ART_FIELDS = { cover: 'covers', hero: 'heroes', logo: 'logos', screenshot: 'screenshots' };
const isScraped = (g) => SCRAPED_FIELDS.some(f => g[f] !== null && g[f] !== undefined && g[f] !== '')
                      || Object.keys(ART_FIELDS).some(f => g[f]);
const BrowserWindow = { fromWebContents: () => null };

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'el-artbak-'));
const SCHEMA = `CREATE TABLE systems (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, short_name TEXT);
CREATE TABLE games (id INTEGER PRIMARY KEY AUTOINCREMENT, system_id INTEGER, title TEXT, rom_path TEXT,
 description TEXT, year TEXT, developer TEXT, publisher TEXT, genre TEXT, players TEXT, rating TEXT,
 screenscraper_id INTEGER, ra_game_id INTEGER, igdb_trailer TEXT,
 cover TEXT, hero TEXT, logo TEXT, screenshot TEXT);`;

function makeLib(name, romRoot) {
  const dir = path.join(root, name); fs.mkdirSync(path.join(dir, 'images', 'covers'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'images', 'heroes'), { recursive: true });
  const d = new Database(path.join(dir, 'emulatte.db'));
  d.exec(SCHEMA);
  d.prepare("INSERT INTO systems (name,short_name) VALUES ('Nintendo 64','n64')").run();
  d.prepare("INSERT INTO systems (name,short_name) VALUES ('Sega Master System','sms')").run();
  return { dir, db: d, romRoot };
}
let fails = 0;
const ok = (c, label, extra) => { console.log(`${c ? ' ✓' : ' ✗'} ${label}${!c && extra !== undefined ? '  → ' + JSON.stringify(extra) : ''}`); if (!c) fails++; };

// ── the SOURCE library: scraped, ROMs in one layout ──
const A = makeLib('source', '/mnt/bigdrive/Games/ROMS');
{
  const mk = (sys, title, file, n) => {
    const cov = path.join(A.dir, 'images', 'covers', `c${n}.jpg`);
    const her = path.join(A.dir, 'images', 'heroes', `h${n}.jpg`);
    fs.writeFileSync(cov, 'COVER' + n); fs.writeFileSync(her, 'HERO' + n);
    A.db.prepare(`INSERT INTO games (system_id,title,rom_path,description,year,developer,screenscraper_id,cover,hero)
      VALUES (?,?,?,?,?,?,?,?,?)`).run(sys, title, `${A.romRoot}/${sys === 1 ? 'n64' : 'sms'}/# COLLECTION #/${file}`,
      `Notes about ${title}`, '1996', 'Some Studio', 1000 + n, cov, her);
  };
  mk(1, 'Super Mario 64', 'Super Mario 64 (USA).z64', 1);
  mk(1, 'GoldenEye 007',  'GoldenEye 007 (Europe).n64', 2);
  mk(2, 'Action Fighter', 'Action Fighter (USA, Europe) (v1.2).zip', 3);
  // a scraped game the destination will NOT own
  mk(1, 'Rare Cart', 'Rare Cart (Japan).z64', 4);
  // an unscraped game, which must be left out of the backup entirely
  A.db.prepare("INSERT INTO games (system_id,title,rom_path) VALUES (1,'Blank Game',?)").run(`${A.romRoot}/n64/Blank Game.z64`);
}

// ── run the real export, then zip it exactly as backup-artwork does ──
let db = A.db, configDir = A.dir, imagesDir = path.join(A.dir, 'images');
const mkFns = () => new Function(
  'fs','path','os','Database','AdmZip','BrowserWindow','SCRAPED_FIELDS','ART_FIELDS','isScraped','db','configDir','imagesDir',
  PARTS.join('\n') +
  '; return { exportArtworkTo, importArtworkFrom };');

(async () => {
  let fns = mkFns()(fs,path,os,Database,AdmZip,BrowserWindow,SCRAPED_FIELDS,ART_FIELDS,isScraped,db,configDir,imagesDir);
  const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'el-stage-'));
  const made = await fns.exportArtworkTo({ sender: null }, stage);
  ok(made.ok, 'export ran', made);
  ok(made.games === 4, `only the scraped games are in it (${made.games} of ${made.scanned})`, made);
  const backupDir = path.join(root, 'backups'); fs.mkdirSync(backupDir, { recursive: true });
  const zipFile = path.join(backupDir, 'EmuLatte_Artwork_2026-12-12.zip');
  const z = new AdmZip(); z.addLocalFolder(made.dir); z.writeZip(zipFile);
  ok(fs.existsSync(zipFile), `one archive written (${(fs.statSync(zipFile).size / 1024).toFixed(1)} KB)`);

  // the two properties Jose asked about, checked on the archive itself
  const entries = new AdmZip(zipFile).getEntries().map(e => e.entryName);
  ok(entries.includes('metadata.json'), 'the archive carries metadata.json at its root', entries.slice(0, 5));
  const meta = JSON.parse(new AdmZip(zipFile).readAsText('metadata.json'));
  const asText = JSON.stringify(meta);
  ok(!/\/mnt\/bigdrive|\/home\//.test(asText), 'NOT ONE absolute path anywhere in the archive');
  ok(meta.games.every(g => g.system && g.file && !g.file.includes('/')), 'every entry is a system plus a bare filename');
  ok(!asText.includes('COLLECTION'), 'the source folder layout is not recorded either');
  ok(!meta.games.some(g => g.file === 'Blank Game.z64'), 'an unscraped game is left out');

  // ── the DESTINATION: same ROMs, totally different layout, nothing scraped,
  //    missing one game the backup covers, and owning one the backup does not ──
  const B = makeLib('dest', '/run/media/jose/USB/retro');
  const put = (sys, title, file) =>
    B.db.prepare('INSERT INTO games (system_id,title,rom_path) VALUES (?,?,?)')
      .run(sys, title, `${B.romRoot}/${sys === 1 ? 'Nintendo 64' : 'Master System'}/${file}`).lastInsertRowid;
  const id1 = put(1, 'Super Mario 64 (USA)', 'Super Mario 64 (USA).z64');
  const id2 = put(1, 'GoldenEye 007 (Europe)', 'GoldenEye 007 (Europe).n64');
  const id3 = put(2, 'Action Fighter', 'Action Fighter (USA, Europe) (v1.2).zip');
  const own = put(1, 'Only Mine', 'Only Mine (USA).z64');     // not in the backup at all
  const beforeCount = B.db.prepare('SELECT COUNT(*) c FROM games').get().c;
  const beforePaths = B.db.prepare('SELECT id, rom_path FROM games ORDER BY id').all();

  db = B.db; configDir = B.dir; imagesDir = path.join(B.dir, 'images');
  fns = mkFns()(fs,path,os,Database,AdmZip,BrowserWindow,SCRAPED_FIELDS,ART_FIELDS,isScraped,db,configDir,imagesDir);

  // pointed at the FOLDER of backups, not the file: the newest archive should be found
  const res = await fns.importArtworkFrom({ sender: null }, backupDir, {});
  ok(res.ok, 'restore ran from the folder holding the archive', res);
  ok(res.matched === 3, `matched the 3 games it owns (got ${res.matched})`, res);
  ok(res.art === 6, `copied their 6 artwork files (got ${res.art})`, res);

  const afterCount = B.db.prepare('SELECT COUNT(*) c FROM games').get().c;
  ok(afterCount === beforeCount, `NO new games were invented (${beforeCount} before, ${afterCount} after)`);
  ok(!B.db.prepare("SELECT 1 FROM games WHERE title LIKE '%Rare Cart%'").get(),
     'the backup\'s game that this library does not own was skipped, not added');

  const afterPaths = B.db.prepare('SELECT id, rom_path FROM games ORDER BY id').all();
  ok(JSON.stringify(beforePaths) === JSON.stringify(afterPaths), 'not one rom_path was touched');
  ok(afterPaths.every(r => r.rom_path.startsWith('/run/media/jose/USB/retro')),
     'and they all still point at this machine\'s own drive');

  const g1 = B.db.prepare('SELECT * FROM games WHERE id=?').get(id1);
  ok(g1.description === 'Notes about Super Mario 64' && g1.year === '1996' && g1.screenscraper_id === 1001,
     'the scraped details arrived', { d: g1.description, y: g1.year });
  ok(!!g1.cover && fs.existsSync(g1.cover) && fs.readFileSync(g1.cover, 'utf8') === 'COVER1',
     'the cover file arrived, in this library\'s own images folder', g1.cover);
  ok(g1.cover.startsWith(path.join(B.dir, 'images')), 'art paths are local, not the source machine\'s', g1.cover);
  ok(B.db.prepare('SELECT * FROM games WHERE id=?').get(own).description === null,
     'a game the backup never mentioned is untouched');

  // fill-only-empty vs overwrite
  B.db.prepare("UPDATE games SET description='my own words' WHERE id=?").run(id2);
  await fns.importArtworkFrom({ sender: null }, backupDir, {});
  ok(B.db.prepare('SELECT description FROM games WHERE id=?').get(id2).description === 'my own words',
     'a restore does not clobber what you already wrote');
  await fns.importArtworkFrom({ sender: null }, backupDir, { overwrite: true });
  ok(B.db.prepare('SELECT description FROM games WHERE id=?').get(id2).description === 'Notes about GoldenEye 007',
     'unless you ask it to');

  // a library with nothing in common
  const C = makeLib('stranger', '/other');
  C.db.prepare("INSERT INTO games (system_id,title,rom_path) VALUES (1,'Nothing Alike','/other/n64/Nothing Alike.z64')").run();
  db = C.db; configDir = C.dir; imagesDir = path.join(C.dir, 'images');
  fns = mkFns()(fs,path,os,Database,AdmZip,BrowserWindow,SCRAPED_FIELDS,ART_FIELDS,isScraped,db,configDir,imagesDir);
  const none = await fns.importArtworkFrom({ sender: null }, backupDir, {});
  ok(none.ok && none.matched === 0, 'a library with nothing in common matches nothing and says so', none);
  ok(C.db.prepare('SELECT COUNT(*) c FROM games').get().c === 1, 'and still invents nothing');

  console.log(`\n${fails ? '✗' : '✓'} ${fails} failed`);
  try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
  process.exit(fails ? 1 : 0);
})().catch(e => { console.error('HARNESS ERROR:', e.message); process.exit(2); });
