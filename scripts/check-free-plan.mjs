// Run the production cron code against a fresh local D1, never a remote binding.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { getPlatformProxy } from 'wrangler';

// D1 counts a batch as one call. Keep bound statements intact when batching.
function countCalls(db) {
  let calls = 0;
  const originals = new WeakMap();
  function wrap(stmt) {
    const counted = { bind: (...args) => wrap(stmt.bind(...args)) };
    for (const method of ['all', 'first', 'run', 'raw']) {
      counted[method] = (...args) => { calls++; return stmt[method](...args); };
    }
    originals.set(counted, stmt);
    return counted;
  }
  return {
    get calls() { return calls; },
    prepare: sql => wrap(db.prepare(sql)),
    batch: stmts => { calls++; return db.batch(stmts.map(stmt => originals.get(stmt))); },
  };
}

const now = Date.parse('2026-07-29T10:30:00Z'); // within the initial migrated partition
const day = 86400000;
const sites = ['test1', 'test2', 'test3', 'test4'];
async function test(env, { cron, runAnomalyDetection, localDaySpan, localYMD }) {
  // Reusing a formatter must not reuse an offset across DST transitions.
  for (const [zone, month, date, hours] of [
    ['UTC', 1, 1, 24], ['America/New_York', 3, 8, 23], ['America/New_York', 11, 1, 25],
    ['Australia/Lord_Howe', 4, 5, 24.5], ['Asia/Shanghai', 7, 29, 24], ['Asia/Kathmandu', 7, 29, 24],
  ]) {
    const span = localDaySpan(zone, 2026, month - 1, date);
    assert.equal(span.endTs - span.startTs, hours * 3600000);
    assert.deepEqual(localYMD(span.startTs, zone), { y: 2026, m0: month - 1, d: date });
    assert.deepEqual(localYMD(span.endTs - 1, zone), { y: 2026, m0: month - 1, d: date });
    assert.notDeepEqual(localYMD(span.endTs, zone), localYMD(span.startTs, zone));
  }
  const db = env.DB;
  const sql = (s, ...args) => db.prepare(s).bind(...args);
  for (const id of sites) {
    await db.batch([
      sql(`INSERT INTO sites(site_id, name, owner_id, allowed_domains, created_at, timezone)
           VALUES(?, ?, 'local', '["example.test"]', ?, 'UTC')`, id, id, now - 14 * day),
      sql(`INSERT INTO events_202607(site_id,event,visitor_id,session_id,url,hostname,path,ts,created_at)
           VALUES(?, 'pageview', ?, ?, 'https://example.test/', 'example.test', '/', ?, ?)`,
        id, id, id, now - 3600000, now),
    ]);
  }
  for (const expression of ['5 * * * *', '30 3 * * *']) {
    const counted = countCalls(db);
    await cron.scheduled({ cron: expression, scheduledTime: now }, { ...env, DB: counted });
    console.log(expression, 'D1 calls for four small sites:', counted.calls);
    assert(counted.calls > 0 && counted.calls <= 50, 'Unexpected D1 usage on Workers Free');
  }
  const total = await db.prepare('SELECT sum(pv) pv, sum(uv) uv FROM rollup_site_daily').first();
  assert.deepEqual(total, { pv: 4, uv: 4 });
  const wm = await db.prepare("SELECT count(*) n FROM instance_settings WHERE key IN ('batch_wm_profiles_ts','batch_wm_clusters_ts')").first();
  assert.equal(wm.n, 2);

  // Verify the order and meaning of all six SELECT results, including empty sites.
  for (let i = 1; i <= 8; i++) {
    const date = new Date(now - day * i).toISOString().slice(0, 10);
    await db.batch([
      sql(`INSERT OR REPLACE INTO rollup_site_daily(site_id, day, pv, bot_count)
           VALUES('test1', ?, ?, ?)`, date, i === 1 ? 900 : 180, i === 1 ? 240 : 0),
      sql(`INSERT INTO rollup_source_daily(site_id, day, source, uv)
           VALUES('test1', ?, 'news', ?)`, date, i === 1 ? 300 : 50),
    ]);
  }
  for (const [n, daysAgo, groups] of [[720, 7, 9], [240, 1, 1]]) {
    const ts = now - daysAgo * day;
    const sample = 'WITH RECURSIVE sample(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM sample WHERE i<?) ';
    await db.batch([
      sql(sample + `INSERT INTO events_202607(site_id,event,visitor_id,session_id,url,hostname,path,browser,ts,created_at)
        SELECT 'test1','pageview','v'||i,'s'||i,'https://example.test/','example.test','/','b'||(i%?),?,? FROM sample`,
        n, groups, ts, ts),
      sql(sample + `INSERT INTO sessions(site_id,session_id,visitor_id,entry_page,started_at,last_active_at)
        SELECT 'test1',?||'-'||i,'v'||i,'/home'||(i%?),?,? FROM sample`, n, daysAgo, groups, ts, ts),
    ]);
  }
  for (let run = 0; run < 2; run++) {
    await runAnomalyDetection(env, now);
    const rows = await db.prepare('SELECT site_id, dimension, actual FROM anomaly_reports ORDER BY dimension').all();
    assert(rows.results.every(r => r.site_id === 'test1'));
    assert.deepEqual(rows.results.map(r => [r.dimension, r.actual]), [
      ['dist:device', 1], ['dist:entry_page', 1], ['invalid_share', 240 / 900], ['pageviews', 900], ['source:news', 300],
    ]);
  }
  console.log('Verified hourly rollups, daily watermarks, anomaly reports and replay.');
}

mkdirSync('.wrangler', { recursive: true });
const tmp = mkdtempSync(resolve('.wrangler', 'free-test-'));
try {
  execFileSync(process.execPath, ['node_modules/wrangler/bin/wrangler.js', 'd1', 'migrations',
    'apply', 'pvuv-db', '--local', '--persist-to', tmp], { stdio: 'inherit' });
  const outfile = join(tmp, 'jobs.mjs');
  await build({
    stdin: { resolveDir: process.cwd(), contents: `
      export { default as cron } from './workers/cron/src/index.ts';
      export { runAnomalyDetection } from './workers/cron/src/anomaly.ts';
      export { localDaySpan, localYMD } from './shared/tz.ts';
    ` },
    bundle: true, outfile, format: 'esm', platform: 'node',
    define: { 'Date.now': 'fixtureNow' }, banner: { js: 'const fixtureNow = () => ' + now + ';' },
  });
  const platform = await getPlatformProxy({
    configPath: 'workers/cron/wrangler.toml', persist: { path: join(tmp, 'v3') },
    envFiles: [], remoteBindings: false,
  });
  try {
    await test(platform.env, await import(pathToFileURL(outfile).href));
  } finally {
    await platform.dispose();
  }
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
