import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SEATS } from '../../src/protocol';
import {
  matchRoute,
  parseRouteRules,
  readRouteHints,
  readRouteMappingConfig,
  readRouteRules,
  validateRouteMappingConfig,
} from '../../src/worker/adapters/routes-conf';

const temp = () => mkdtempSync(join(tmpdir(), 'observer-routes-'));

test('parseRouteRules supports all seats, comments, blank lines, *.route, and generic prefix wildcards', () => {
  const lines = [
    '# header comment',
    '',
    ...SEATS.map(seat => `${seat}.route=route_${seat}`),
    '*.route=route_fallback',
    'channel:alpha=route_ch_alpha',
    'channel:alpha*=route_ch_alpha_wc',
    'channel:*=route_ch_all',
    'svc-a.v1:node_1=route_svc_node',
    '  # indented comment',
    'worker-a.route=route_worker-a', // identical duplicate allowed
  ];
  const rules = parseRouteRules(lines.join('\n'));
  assert.equal(rules.filter(r => r.kind === 'seat').length, SEATS.length);
  assert.equal(rules.filter(r => r.kind === 'seat_wildcard').length, 1);
  assert.equal(rules.filter(r => r.kind === 'prefix').length, 4);
});

test('parseRouteRules rejects conflicting duplicates, unapproved prefixes, and invalid seats', () => {
  assert.throws(
    () => parseRouteRules('worker-a.route=r1\nworker-a.route=r2\n'),
    /冲突/,
  );
  assert.throws(
    () => parseRouteRules('channel:a=r1\nchannel:a=r2\n'),
    /冲突/,
  );
  assert.throws(
    () => parseRouteRules('*.route=r1\n*.route=r2\n'),
    /冲突/,
  );
  assert.throws(
    () => parseRouteRules('other:foo=r1\n', { allowedPrefixes: ['channel'] }),
    /未获批准/,
  );
  assert.throws(() => parseRouteRules('unknown-seat.route=r1\n'), /未获批准/);
  assert.throws(() => parseRouteRules('channel:foo*bar=r1\n'), /未获批准/);
});

test('parseRouteRules rejects secrets, control chars, and oversized input with zero echo', () => {
  const secrets = [
    'access_token=SECRET_ECHO_CHECK_1',
    'refresh_token=SECRET_ECHO_CHECK_2',
    'worker-a.route=ghp_1234567890abcdef1234567890abcdef',
    'worker-a.route=sk-1234567890abcdef1234567890',
    'worker-a.route=xoxb-1234567890-abcdef',
    'password=SECRET_ECHO_CHECK_3',
    '# bearer SECRET_ECHO_CHECK_4',
    '-----BEGIN RSA PRIVATE KEY-----SECRET_ECHO_CHECK_5',
    'api_key=SECRET_ECHO_CHECK_6',
  ];
  for (const line of secrets) {
    assert.throws(
      () => parseRouteRules(line),
      err => {
        const msg = String(err);
        assert.doesNotMatch(msg, /SECRET_ECHO_CHECK/);
        assert.doesNotMatch(msg, /ghp_/);
        assert.doesNotMatch(msg, /sk-/);
        assert.doesNotMatch(msg, /xoxb-/);
        assert.doesNotMatch(msg, /PRIVATE KEY/);
        return true;
      },
    );
  }

  for (const ctrl of ['\u0000', '\u0007', '\u001b', '\u007f']) {
    const payload = `worker-a.route=ok${ctrl}PAYLOAD_MARKER`;
    assert.throws(
      () => parseRouteRules(payload),
      err => {
        assert.doesNotMatch(String(err), /PAYLOAD_MARKER/);
        return true;
      },
    );
  }

  const oversized = `worker-a.route=ok\n#${'a'.repeat(66000)}\n`;
  assert.throws(() => parseRouteRules(oversized), /安全策略/);
});

test('matchRoute enforces precedence: exact_seat > exact_target > wildcard_target (longest) > seat_wildcard', () => {
  const rules = parseRouteRules([
    '*.route=fallback',
    'channel:*=ch_all',
    'channel:team-*=ch_team',
    'channel:team-alpha*=ch_alpha_wc',
    'channel:team-alpha-1=ch_alpha_exact',
    'worker-a.route=seat_wa',
  ].join('\n'));
  const mapping = {
    seatTargets: {
      'worker-a': 'channel:team-alpha-1',
      'worker-b': 'channel:team-alpha-1',
      qa: 'channel:team-alpha-2',
      scout: 'channel:team-beta',
      coordinator: 'channel:other',
      assistant: 'other:unmatched',
    },
  };

  const r1 = matchRoute(rules, { seat: 'worker-a', target: 'channel:team-alpha-1' }, mapping);
  assert.equal(r1?.specificity, 'exact_seat');
  assert.equal(r1?.value, 'seat_wa');
  assert.equal(r1?.advisoryOnly, true);

  const r2 = matchRoute(rules, { seat: 'worker-b' }, mapping);
  assert.equal(r2?.specificity, 'exact_target');
  assert.equal(r2?.value, 'ch_alpha_exact');
  assert.equal(r2?.advisoryOnly, true);

  const r3 = matchRoute(rules, { seat: 'qa' }, mapping);
  assert.equal(r3?.specificity, 'wildcard_target');
  assert.equal(r3?.value, 'ch_alpha_wc');

  const r4 = matchRoute(rules, { seat: 'scout' }, mapping);
  assert.equal(r4?.specificity, 'wildcard_target');
  assert.equal(r4?.value, 'ch_team');

  const r5 = matchRoute(rules, { seat: 'coordinator' }, mapping);
  assert.equal(r5?.specificity, 'wildcard_target');
  assert.equal(r5?.value, 'ch_all');

  const r6 = matchRoute(rules, { seat: 'assistant' }, mapping);
  assert.equal(r6?.specificity, 'seat_wildcard');
  assert.equal(r6?.value, 'fallback');

  const rTargetOnly = matchRoute(rules, { target: 'channel:team-alpha-9' });
  assert.equal(rTargetOnly?.specificity, 'wildcard_target');
  assert.equal(rTargetOnly?.value, 'ch_alpha_wc');
});

test('matchRoute fails closed (null) on ambiguous ties with differing values', () => {
  const rules = parseRouteRules([
    'alpha:team-*=route_one',
    'beta:team-*=route_two',
    'alpha:exact=route_x',
    'beta:exact=route_y',
    'alpha:same=route_same',
    'beta:same=route_same',
  ].join('\n'));

  const mapping = {
    seatTargets: {
      'worker-a': ['alpha:team-1', 'beta:team-1'],
      'worker-b': ['alpha:exact', 'beta:exact'],
      qa: ['alpha:same', 'beta:same'],
    },
  };

  assert.equal(matchRoute(rules, { seat: 'worker-a' }, mapping), null);
  assert.equal(matchRoute(rules, { seat: 'worker-b' }, mapping), null);
  const agreed = matchRoute(rules, { seat: 'qa' }, mapping);
  assert.equal(agreed?.value, 'route_same');
  assert.equal(agreed?.specificity, 'exact_target');
});

test('readRouteRules restricts basename to routes.conf and respects root allowlist', async () => {
  const dir = temp();
  const outside = temp();
  try {
    const valid = join(dir, 'routes.conf');
    const wrongName = join(dir, 'other.conf');
    const outsideFile = join(outside, 'routes.conf');
    writeFileSync(valid, 'worker-a.route=ok_route\n');
    writeFileSync(wrongName, 'worker-a.route=ok_route\n');
    writeFileSync(outsideFile, 'worker-a.route=outside_route\n');

    const rules = await readRouteRules(valid, [dir]);
    assert.equal(rules.length, 1);
    await assert.rejects(readRouteRules(wrongName, [dir]), /仅允许 routes\.conf/);
    await assert.rejects(readRouteRules(outsideFile, [dir]), /白名单/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test('validateRouteMappingConfig & readRouteMappingConfig enforce schema, limits, and symlink safety', async () => {
  const valid = validateRouteMappingConfig({
    allowedPrefixes: ['chan', 'svc'],
    seatTargets: {
      'worker-a': 'chan:one',
      'worker-b': ['chan:two', 'svc:sub'],
    },
    mappings: [{ pattern: 'chan:qa*', seat: 'qa' }],
  });
  assert.deepEqual(valid.allowedPrefixes, ['chan', 'svc']);

  assert.throws(() => validateRouteMappingConfig(null));
  assert.throws(() => validateRouteMappingConfig([]));
  assert.throws(() => validateRouteMappingConfig({ extra: true }));
  assert.throws(() => validateRouteMappingConfig({ seatTargets: { invalid: 'chan:one' } }));
  assert.throws(() => validateRouteMappingConfig({ seatTargets: { qa: 'no-colon' } }));
  assert.throws(() => validateRouteMappingConfig({ mappings: [{ pattern: 'chan:a', seat: 'qa', extra: 1 }] }));
  assert.throws(() => validateRouteMappingConfig({ allowedPrefixes: ['oauth'] }));

  const dir = temp();
  const outside = temp();
  try {
    const mapFile = join(dir, 'mapping.json');
    writeFileSync(mapFile, JSON.stringify({ allowedPrefixes: ['chan'], seatTargets: { qa: 'chan:qa' } }));
    const loaded = await readRouteMappingConfig(mapFile, [dir]);
    assert.deepEqual(loaded.seatTargets, { qa: 'chan:qa' });

    writeFileSync(mapFile, '{bad-json');
    await assert.rejects(readRouteMappingConfig(mapFile, [dir]), /映射配置无效/);

    writeFileSync(mapFile, JSON.stringify({ allowedPrefixes: ['a'.repeat(16400)] }));
    await assert.rejects(readRouteMappingConfig(mapFile, [dir]), /映射配置无效/);

    writeFileSync(mapFile, '{"allowedPrefixes":["SECRET_VAL_password"]}');
    await assert.rejects(
      readRouteMappingConfig(mapFile, [dir]),
      err => {
        assert.doesNotMatch(String(err), /SECRET_VAL_password/);
        return true;
      },
    );

    const target = join(outside, 'outside-map.json');
    const link = join(dir, 'link-map.json');
    writeFileSync(target, JSON.stringify({ allowedPrefixes: ['chan'] }));
    symlinkSync(target, link);
    await assert.rejects(readRouteMappingConfig(link, [dir]), /白名单/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test('readRouteHints never guesses unmapped prefix rules onto seats and applies mapping when provided', async () => {
  const dir = temp();
  try {
    const file = join(dir, 'routes.conf');
    writeFileSync(
      file,
      'worker-a.route=direct_wa\nchan:qa-bot=mapped_qa\n*.route=default_all\n',
    );
    const unmapped = await readRouteHints(file, [dir]);
    assert.deepEqual(unmapped, [
      { seat: 'worker-a', value: 'direct_wa' },
      { seat: '*', value: 'default_all' },
    ]);

    const mapped = await readRouteHints(file, [dir], {
      allowedPrefixes: ['chan'],
      mappings: [{ pattern: 'chan:qa-bot', seat: 'qa' }],
    });
    assert.deepEqual(mapped, [
      { seat: 'worker-a', value: 'direct_wa' },
      { seat: 'qa', value: 'mapped_qa' },
      { seat: '*', value: 'default_all' },
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
