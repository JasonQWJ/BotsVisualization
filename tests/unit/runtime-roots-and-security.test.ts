import test from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  isDeniedPath,
  redact,
  safeReadPath,
  safeReadSqlitePath,
} from '../../src/worker/security/allowlist-and-redact';
import {
  assertNoCrossSeatOverlap,
  loadRuntimeRootsConfig,
  resolveAgyAllowedRoots,
  resolveSessionDomainRoots,
} from '../../src/worker/security/runtime-roots';
import { openReadOnly } from '../../src/worker/adapters/schema-probe';

const temp = () => mkdtempSync(join(tmpdir(), 'observer-sec-'));

test('isDeniedPath enforces word-boundary and camelCase rules without false positives', () => {
  const shouldDeny = [
    '/data/Keychains/login.keychain-db',
    '/data/.ssh/id_rsa',
    '/data/.aws/config',
    '/data/.gnupg/pubring.kbx',
    '/data/.env',
    '/data/.env.production',
    '/data/.envrc',
    '/data/cert.pem',
    '/data/bundle.p12',
    '/data/key.p8',
    '/data/oauth/state.db',
    '/data/oauth2-cache.db',
    '/data/user-auth.db',
    '/data/authentication.db',
    '/data/authorization.db',
    '/data/credentials.db',
    '/data/cookies.sqlite',
    '/data/secret.db',
    '/data/password.db',
    '/data/private_key.db',
    '/data/api_key.db',
    '/data/client_secret.db',
    '/data/access_token.db',
    '/data/refresh_token.db',
    '/data/auth_token.db',
    '/data/bearer_token.db',
    '/data/session_token.db',
    '/data/id_token.db',
    '/data/csrf_token.db',
    '/data/token.json',
    '/data/tokens.txt',
    '/data/userAuth.db',
    '/data/myOAuth2Store.db',
    '/data/apiKeyStore.db',
    '/data/accessTokenCache.db',
    '/data/clientSecretData.db',
    '/data/secretStore.db',
  ];
  for (const p of shouldDeny) {
    assert.equal(isDeniedPath(p), true, `expected denied: ${p}`);
  }

  const shouldAllow = [
    '/data/token-stats.db',
    '/data/tokens-usage.db',
    '/data/authoring.db',
    '/data/authority-metrics.sqlite',
    '/data/orchestration.db',
    '/data/agent-session-domain.db',
    '/data/sessions.sqlite3',
  ];
  for (const p of shouldAllow) {
    assert.equal(isDeniedPath(p), false, `expected allowed: ${p}`);
  }
});

test('safeReadPath enforces realpath, path.sep boundary, sibling prefix non-bypass, and file type', async () => {
  const base = temp();
  const outside = temp();
  try {
    const qaRoot = join(base, 'qa');
    const qa2Root = join(base, 'qa-2');
    mkdirSync(qaRoot, { recursive: true });
    mkdirSync(qa2Root, { recursive: true });
    const insideFile = join(qaRoot, 'sessions.db');
    const siblingFile = join(qa2Root, 'sessions.db');
    const outsideFile = join(outside, 'sessions.db');
    const escapeLink = join(qaRoot, 'escape.db');
    const deniedTarget = join(qaRoot, 'secret.db');
    const deniedLink = join(qaRoot, 'alias.db');
    writeFileSync(insideFile, 'ok');
    writeFileSync(siblingFile, 'sibling');
    writeFileSync(outsideFile, 'outside');
    writeFileSync(deniedTarget, 'nope');
    symlinkSync(outsideFile, escapeLink);
    symlinkSync(deniedTarget, deniedLink);

    assert.equal(await safeReadPath(insideFile, [qaRoot]), realpathSync(insideFile));
    await assert.rejects(safeReadPath('relative/sessions.db', [qaRoot]), /拒绝/);
    await assert.rejects(safeReadPath(siblingFile, [qaRoot]), /白名单/);
    await assert.rejects(safeReadPath(escapeLink, [qaRoot]), /白名单/);
    await assert.rejects(safeReadPath(deniedLink, [qaRoot]), /拒绝/);
    await assert.rejects(safeReadPath(qaRoot, [base]), /只允许读取文件/);
    await assert.rejects(safeReadPath(join(qaRoot, 'missing.db'), [qaRoot]));
  } finally {
    rmSync(base, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test('safeReadSqlitePath rejects bad extensions and symlinked WAL/SHM/journal sidecars, openReadOnly enforces query_only=ON', async () => {
  const base = temp();
  const outside = temp();
  let writer: DatabaseSync | null = null;
  let reader: DatabaseSync | null = null;
  try {
    const dbFile = join(base, 'metrics.db');
    const txtFile = join(base, 'metrics.txt');
    writeFileSync(txtFile, 'not a db');
    writer = new DatabaseSync(dbFile);
    writer.exec('PRAGMA journal_mode=WAL; CREATE TABLE items(id INTEGER PRIMARY KEY, val TEXT); INSERT INTO items VALUES(1, \'a\');');
    writer.close();
    writer = null;

    assert.equal(await safeReadSqlitePath(dbFile, [base]), realpathSync(dbFile));
    await assert.rejects(safeReadSqlitePath(txtFile, [base]), /后缀不在白名单/);
    assert.equal(
      await safeReadSqlitePath(txtFile, [base], { allowedExtensions: ['.txt'] }),
      realpathSync(txtFile),
    );

    // openReadOnly sets PRAGMA query_only=ON and forbids writes
    reader = await openReadOnly(dbFile, [base]);
    const qo = reader.prepare('PRAGMA query_only').get() as { query_only: number };
    assert.equal(qo.query_only, 1);
    assert.equal((reader.prepare('SELECT COUNT(*) AS n FROM items').get() as { n: number }).n, 1);
    assert.throws(() => reader!.exec("INSERT INTO items VALUES(2, 'b')"));
    reader.close();
    reader = null;

    // Test symlink sidecars for -wal, -shm, -journal
    const decoy = join(outside, 'decoy');
    writeFileSync(decoy, 'x');
    for (const suffix of ['-wal', '-shm', '-journal']) {
      const sideDb = join(base, `side${suffix.slice(1)}.db`);
      const w = new DatabaseSync(sideDb);
      w.exec('CREATE TABLE t(id INTEGER);');
      w.close();
      symlinkSync(decoy, sideDb + suffix);
      await assert.rejects(safeReadSqlitePath(sideDb, [base]), /伴生文件不能是符号链接/);
      await assert.rejects(openReadOnly(sideDb, [base]), /伴生文件不能是符号链接/);
    }
  } finally {
    writer?.close();
    reader?.close();
    rmSync(base, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test('runtime-roots: default-deny, sibling prefix ok, cross-seat overlap rejected, broad roots rejected', async () => {
  const base = temp();
  try {
    const missingDefault = join(base, 'nonexistent-homes');
    assert.deepEqual(
      await resolveAgyAllowedRoots('worker-a', { defaultBaseDir: missingDefault }),
      [],
    );

    const homes = join(base, 'homes');
    const waDir = join(homes, 'worker-a');
    const wbDir = join(homes, 'worker-b');
    const qaDir = join(homes, 'qa');
    const qa2Dir = join(homes, 'qa-2');
    const nested = join(waDir, 'sub');
    mkdirSync(waDir, { recursive: true });
    mkdirSync(wbDir, { recursive: true });
    mkdirSync(qaDir, { recursive: true });
    mkdirSync(qa2Dir, { recursive: true });
    mkdirSync(nested, { recursive: true });

    // Sibling prefix directories (`qa` vs `qa-2`) must NOT collide
    await assertNoCrossSeatOverlap({ qa: [qaDir], scout: [qa2Dir] });

    // Equal and parent/child overlaps must fail closed
    await assert.rejects(assertNoCrossSeatOverlap({ 'worker-a': [waDir], 'worker-b': [waDir] }), /冲突/);
    await assert.rejects(assertNoCrossSeatOverlap({ 'worker-a': [waDir], 'worker-b': [nested] }), /冲突/);

    // Policy seatBaseDirs + profileAllowedRoots containment
    const resolved = await resolveAgyAllowedRoots('worker-a', {
      policy: { seatBaseDirs: [homes] },
      profileAllowedRoots: [nested],
    });
    assert.deepEqual(resolved, [realpathSync(nested)]);

    await assert.rejects(
      resolveAgyAllowedRoots('worker-a', {
        policy: { seatBaseDirs: [homes] },
        profileAllowedRoots: [wbDir],
      }),
      /超出运行时白名单根目录/,
    );

    // Broad roots (tmpdir / filesystem root) rejected
    await assert.rejects(
      resolveAgyAllowedRoots('worker-a', { policy: { perSeatRoots: { 'worker-a': [tmpdir()] } } }),
      /配置无效/,
    );
    await assert.rejects(
      resolveAgyAllowedRoots('worker-a', { policy: { perSeatRoots: { 'worker-a': ['/'] } } }),
      /配置无效/,
    );

    // Session domain roots default-deny & explicit
    assert.deepEqual(await resolveSessionDomainRoots(join(base, 'no-orca')), []);
    assert.deepEqual(await resolveSessionDomainRoots(join(base, 'no-orca'), { sessionDomainRoots: [qaDir] }), [
      realpathSync(qaDir),
    ]);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('loadRuntimeRootsConfig handles missing, valid, symlink, secret, and invalid configs', () => {
  const base = temp();
  const outside = temp();
  try {
    assert.equal(loadRuntimeRootsConfig(join(base, 'absent')), null);

    const priv = join(base, 'private');
    mkdirSync(priv, { recursive: true });
    assert.equal(loadRuntimeRootsConfig(priv), null);

    const cfgFile = join(priv, 'runtime-config.json');
    writeFileSync(
      cfgFile,
      JSON.stringify({
        agyAllowedRoots: {
          seatBaseDirs: [join(base, 'homes')],
          perSeatRoots: { qa: [join(base, 'qa')] },
        },
        sessionDomainRoots: [join(base, 'sessions')],
      }),
    );
    const loaded = loadRuntimeRootsConfig(priv);
    assert.equal(loaded?.agyAllowedRoots?.perSeatRoots?.qa?.length, 1);

    // Reject unknown top-level key, relative path, invalid seat, secret string
    writeFileSync(cfgFile, JSON.stringify({ unknownKey: true }));
    assert.throws(() => loadRuntimeRootsConfig(priv), /无效/);
    writeFileSync(cfgFile, JSON.stringify({ sessionDomainRoots: ['relative/path'] }));
    assert.throws(() => loadRuntimeRootsConfig(priv), /无效/);
    writeFileSync(cfgFile, JSON.stringify({ agyAllowedRoots: { perSeatRoots: { bogus: ['/abs'] } } }));
    assert.throws(() => loadRuntimeRootsConfig(priv), /无效/);
    writeFileSync(cfgFile, JSON.stringify({ sessionDomainRoots: ['/tmp/access_token_xyz'] }));
    assert.throws(() => loadRuntimeRootsConfig(priv), /无效/);

    // Reject symlinked config file and symlinked privateDir
    const realCfg = join(outside, 'runtime-config.json');
    writeFileSync(realCfg, '{}');
    rmSync(cfgFile);
    symlinkSync(realCfg, cfgFile);
    assert.throws(() => loadRuntimeRootsConfig(priv), /符号链接/);

    const privLink = join(base, 'priv-link');
    symlinkSync(outside, privLink);
    assert.throws(() => loadRuntimeRootsConfig(privLink), /符号链接/);
  } finally {
    rmSync(base, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test('redact sanitizes secret keys, inline values, non-finite numbers, and enforces depth limit', () => {
  const deep: Record<string, unknown> = {};
  let cur = deep;
  for (let i = 0; i < 15; i++) {
    cur.next = {};
    cur = cur.next as Record<string, unknown>;
  }
  const out = redact({
    usage_tokens: 900,
    input_tokens: 600,
    token: 'raw-tok',
    api_key: 'k',
    note: 'api_key=abc123; Bearer xyz.987',
    badNum: Number.NaN,
    infNum: Number.POSITIVE_INFINITY,
    deep,
  }) as Record<string, unknown>;
  assert.equal(out.usage_tokens, 900);
  assert.equal(out.input_tokens, 600);
  assert.equal(out.token, '[已脱敏]');
  assert.equal(out.api_key, '[已脱敏]');
  assert.doesNotMatch(String(out.note), /abc123|xyz\.987/);
  assert.equal(out.badNum, null);
  assert.equal(out.infNum, null);
  assert.match(JSON.stringify(out.deep), /深度限制/);
});
