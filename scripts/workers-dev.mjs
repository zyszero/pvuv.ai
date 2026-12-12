// Manual workers.dev deployment. Keep all account data out of tracked configs.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { parse, stringify } from 'smol-toml';

const mode = process.argv[2];
assert(['--dry-run', '--publish'].includes(mode), 'Specify --dry-run or --publish');
const live = mode === '--publish';
const env = process.env;
const workers = ['consumer', 'ingest', 'api', 'cron', 'console'];
const publicWorkers = new Set(['console', 'ingest', 'api']);
const subdomain = live ? env.PVUV_WORKERS_SUBDOMAIN : 'test-account';
const account = live ? env.CLOUDFLARE_ACCOUNT_ID : '0'.repeat(32);
const host = (name) => 'pvuv-' + name + '.' + subdomain + '.workers.dev';
const origin = (name) => 'https://' + host(name);
const dbName = 'pvuv-db';
const kvNames = { BLOCKLIST: 'pvuv-blocklist', SITE_CONFIG: 'pvuv-site-config' };
const queues = ['pvuv-ingest', 'pvuv-ingest-dlq'];
const generated = [];
if (live) {
  assert(env.GITHUB_ACTIONS === 'true' && env.GITHUB_REF === 'refs/heads/main' &&
    env.GITHUB_ACTOR === env.GITHUB_REPOSITORY_OWNER, 'Use the owner-only main branch workflow');
  for (const key of ['CLOUDFLARE_ACCOUNT_ID', 'CLOUDFLARE_API_TOKEN', 'PVUV_WORKERS_SUBDOMAIN',
    'PVUV_HMAC_KEY', 'PVUV_ADMIN_EMAIL', 'PVUV_GH_CLIENT_ID', 'PVUV_GH_CLIENT_SECRET']) {
    assert(env[key]?.trim(), 'Missing secret ' + key);
  }
  assert(/^[a-f0-9]{32}$/.test(account) && /^[a-z0-9-]{1,63}$/.test(subdomain), 'Invalid account settings');
  assert(env.PVUV_HMAC_KEY.length >= 43 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(env.PVUV_ADMIN_EMAIL),
    'Check HMAC length and admin email');
}

async function cf(path, body) {
  const res = await fetch('https://api.cloudflare.com/client/v4/accounts/' + account + '/' + path, {
    method: body ? 'POST' : 'GET', redirect: 'error', signal: AbortSignal.timeout(30000),
    headers: { authorization: 'Bearer ' + env.CLOUDFLARE_API_TOKEN, 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json();
  if (!res.ok || !data.success) {
    throw new Error(path + ' failed (' + res.status + '): ' + data.errors?.map(e => e.code + ' ' + e.message).join(', '));
  }
  return data;
}

async function ensure(path, field, name) {
  for (let page = 1; ; page++) {
    const { result, result_info: info } = await cf(path + '?page=' + page);
    const existing = result.find(item => item[field] === name);
    if (existing) {
      console.log('Reusing', name);
      return existing;
    }
    if (!result.length || page >= (info?.total_pages ?? 1)) break;
  }
  console.log('Creating', name);
  return (await cf(path, { [field]: name })).result;
}

async function resources() {
  if (!live) return { DB: '00000000-0000-4000-8000-000000000000', BLOCKLIST: '1'.repeat(32), SITE_CONFIG: '2'.repeat(32) };
  assert((await cf('workers/subdomain')).result.subdomain === subdomain, 'workers.dev subdomain mismatch');
  const ids = { DB: (await ensure('d1/database', 'name', dbName)).uuid };
  for (const [binding, title] of Object.entries(kvNames)) {
    ids[binding] = (await ensure('storage/kv/namespaces', 'title', title)).id;
  }
  for (const q of queues) await ensure('queues', 'queue_name', q);
  for (const id of Object.values(ids)) {
    assert(/^[0-9a-f-]{32,36}$/i.test(id), 'Invalid resource ID');
    console.log('::add-mask::' + id);
  }
  return ids;
}

function config(worker, ids) {
  const dir = worker ? 'workers/' + worker : '.';
  const cfg = parse(readFileSync(join(dir, 'wrangler.toml'), 'utf8'));
  cfg.account_id = account;
  cfg.d1_databases[0].database_id = ids.DB;
  assert.equal(cfg.d1_databases[0].database_name, dbName);
  if (worker) {
    assert.equal(cfg.name, 'pvuv-' + worker);
    delete cfg.routes;
    cfg.workers_dev = publicWorkers.has(worker);
    cfg.preview_urls = false;
    for (const kv of cfg.kv_namespaces || []) {
      assert(kv.binding in kvNames);
      kv.id = ids[kv.binding];
    }
    if (worker === 'console') {
      cfg.vars = { INGEST_HOST: host('ingest') };
      cfg.assets.run_worker_first = ['/', '/index.html', '/f.js', '/api/*'];
    }
    // Limit the D1 statements per delivery even when all events contain identities.
    if (worker === 'consumer') cfg.queues.consumers[0].max_batch_size = 5;
  }
  const contents = stringify(cfg);
  assert(!contents.includes('PLACEHOLDER_') && !contents.includes('pvuv.ai') && !cfg.routes);
  const filename = join(dir, 'wrangler.pvuv.generated.toml');
  writeFileSync(filename, contents, { flag: 'wx', mode: 0o600 });
  generated.push(filename);
  return filename;
}

function run(args, childEnv) {
  const p = spawnSync(process.execPath, args, { env: childEnv, stdio: 'inherit' });
  if (p.error) throw p.error;
  if (p.status !== 0) throw new Error(args.slice(0, 3).join(' ') + ' failed');
}

const cleanEnv = Object.fromEntries(Object.entries(env).filter(([k]) =>
  !k.startsWith('PVUV_') && !k.startsWith('CLOUDFLARE_')));
function wrangler(args) {
  run(['node_modules/wrangler/bin/wrangler.js', ...args], live
    ? { ...cleanEnv, CLOUDFLARE_API_TOKEN: env.CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID: account }
    : cleanEnv);
}

function deploy(worker, filename) {
  const args = ['deploy', '--config', filename];
  if (!live) return wrangler([...args, '--dry-run']);
  if (!publicWorkers.has(worker)) return wrangler(args);
  const secrets = { HMAC_KEY: env.PVUV_HMAC_KEY };
  if (worker === 'console') Object.assign(secrets, {
    ADMIN_EMAILS: env.PVUV_ADMIN_EMAIL,
    GITHUB_CLIENT_ID: env.PVUV_GH_CLIENT_ID,
    GITHUB_CLIENT_SECRET: env.PVUV_GH_CLIENT_SECRET,
  });
  // Linux Actions runner, RAM-backed storage. Include credentials at first publication.
  const temp = mkdtempSync('/dev/shm/pvuv-');
  try {
    const file = join(temp, 'secrets.json');
    writeFileSync(file, JSON.stringify(secrets), { mode: 0o600 });
    wrangler([...args, '--secrets-file', file]);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

async function verify() {
  async function check(worker, path, status, options) {
    const res = await fetch(origin(worker) + path, {
      ...options, redirect: 'manual', signal: AbortSignal.timeout(10000),
      headers: { 'user-agent': 'PVUV deployment verification/1.0' },
    });
    assert.equal(res.status, status, worker + path + ' returned ' + res.status);
    return res;
  }
  for (let attempt = 1; attempt <= 12; attempt++) {
    try {
      const providers = await (await check('console', '/api/auth/providers', 200)).json();
      assert.deepEqual(providers.providers, ['github']);
      await check('console', '/api/me', 401);
      await check('api', '/v1/sites', 401);
      await check('ingest', '/in', 204, { method: 'POST', body: '[]' });
      const sdk = await (await check('console', '/f.js', 200)).text();
      assert(sdk.includes(origin('ingest')) && !sdk.includes('in.pvuv.ai'), 'SDK origin mismatch');
      const login = await check('console', '/api/auth/github/start', 302);
      const redirect = new URL(login.headers.get('location'));
      assert(redirect.origin === 'https://github.com' &&
        redirect.searchParams.get('redirect_uri') === origin('console') + '/api/auth/github/callback' &&
        redirect.searchParams.get('client_id') === env.PVUV_GH_CLIENT_ID, 'Check OAuth settings');
      const triggers = (await cf('workers/scripts/pvuv-cron/schedules')).result;
      assert.deepEqual(triggers.schedules.map(t => t.cron).sort(), ['30 3 * * *', '5 * * * *']);
      console.log('Verified OAuth, anonymous access restrictions, ingest, SDK and both cron registrations.');
      return;
    } catch (error) {
      if (attempt === 12) throw error;
      console.log('Waiting for deployment:', error.message);
      await delay(5000);
    }
  }
}

try {
  run(['sdk/build.mjs'], { ...cleanEnv, PVUV_INGEST_ORIGIN: origin('ingest') });
  const sdk = readFileSync('sdk/dist/f.js', 'utf8');
  assert(sdk.includes(origin('ingest')) && !sdk.includes('in.pvuv.ai'), 'Wrong SDK ingest URL');
  copyFileSync('sdk/dist/f.js', 'workers/console/public/f.js');
  const ids = await resources();
  const root = config(null, ids);
  const configs = workers.map(w => [w, config(w, ids)]);
  if (live) wrangler(['d1', 'migrations', 'apply', dbName, '--remote', '--config', root]);
  for (const [worker, file] of configs) deploy(worker, file);
  if (live) await verify();
} finally {
  for (const file of generated) rmSync(file, { force: true });
}
