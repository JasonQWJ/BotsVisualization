import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BotActionError,
  buildAgentSendArgs,
  buildListBotChatsArgs,
  buildOpenBotChatArgs,
  enforceSendCooldown,
  executeOpenBotChat,
  executeSendBotMessage,
  normalizeChatId,
  normalizeOrcaSessionId,
  resetActionCooldownsForTest,
  resolveBotTarget,
  validateActionMessage,
  type CliExecFn,
} from '../../src/worker/security/bot-actions';

const UUID_BOT_1 = 'e8777ef3-37e2-4cad-bf62-f4775557eeae';
const UUID_CHAT_HOME = '6ff5d644-9c96-4240-8b31-1ea5dca7c675';
const UUID_CHAT_ACTIVE = 'ba259845-d27e-49d0-919b-0cc99186d5ee';

test('bot-actions: validates chat IDs, session IDs, and message bodies strictly', () => {
  assert.equal(normalizeChatId(`chat:${UUID_CHAT_ACTIVE}`), UUID_CHAT_ACTIVE);
  assert.throws(() => normalizeChatId('--focus'), BotActionError);
  assert.throws(() => normalizeChatId('chat:bad id with space'), BotActionError);

  assert.equal(
    normalizeOrcaSessionId(UUID_CHAT_ACTIVE.toUpperCase()),
    `orca_session_id:${UUID_CHAT_ACTIVE}`,
  );
  assert.equal(
    normalizeOrcaSessionId(`orca_session_id:${UUID_CHAT_ACTIVE}`),
    `orca_session_id:${UUID_CHAT_ACTIVE}`,
  );
  assert.throws(() => normalizeOrcaSessionId('bot-group-member-123'), BotActionError);

  assert.equal(validateActionMessage('  你好\t世界\r\n继续  '), '你好 世界\n继续');
  assert.throws(() => validateActionMessage('   '), BotActionError);
  assert.throws(() => validateActionMessage('hi\0there'), BotActionError);
  assert.throws(() => validateActionMessage('a'.repeat(501)), BotActionError);
});

test('bot-actions: builds safe execFile vectors preventing flag injection', () => {
  assert.deepEqual(buildListBotChatsArgs('seat1'), ['bot', 'chats', '--bot', 'seat1', '--json']);
  assert.deepEqual(buildOpenBotChatArgs(`chat:${UUID_CHAT_ACTIVE}`, 'seat1'), [
    'bot',
    'chats',
    'open',
    UUID_CHAT_ACTIVE,
    '--bot',
    'seat1',
    '--focus',
    '--json',
  ]);
  const sendArgs = buildAgentSendArgs(UUID_CHAT_ACTIVE, '--now override');
  assert.deepEqual(sendArgs, [
    'agent',
    'send',
    '--id',
    `orca_session_id:${UUID_CHAT_ACTIVE}`,
    '--text=--now override',
    '--json',
  ]);
});

test('bot-actions: resolves target prioritizing preferred session, then live, then newest non-group chat', async () => {
  const calls: string[][] = [];
  const execFn: CliExecFn = async (_bin, args, opts) => {
    assert.equal(opts.shell, false);
    calls.push([...args]);
    if (args[0] === 'bot' && args[1] === 'list') {
      return {
        stdout: JSON.stringify({
          ok: true,
          result: { bots: [{ id: UUID_BOT_1, name: 'seat1' }] },
        }),
      };
    }
    if (args[0] === 'bot' && args[1] === 'chats') {
      return {
        stdout: JSON.stringify({
          ok: true,
          result: {
            chats: [
              { id: UUID_CHAT_HOME, title: 'Home', home: true, closed: false, lastActivityAt: 100 },
              { id: UUID_CHAT_ACTIVE, title: 'Work', home: false, closed: false, lastActivityAt: 500 },
              { id: 'bot-group-member-abc', title: 'Group', home: false, closed: false, lastActivityAt: 999 },
            ],
          },
        }),
      };
    }
    return { stdout: JSON.stringify({ ok: true }) };
  };

  const botIdBySeat = new Map([['coordinator' as const, UUID_BOT_1]]);

  const targetRecent = await resolveBotTarget({
    seat: 'coordinator',
    botIdBySeat,
    liveSessionIdsBySeat: new Map(),
    liveChatHintsBySeat: new Map(),
    binaryPath: '/usr/local/bin/orca',
    execFn,
  });
  assert.equal(targetRecent.botName, 'seat1');
  assert.equal(targetRecent.chatId, UUID_CHAT_ACTIVE);
  assert.equal(targetRecent.sessionId, UUID_CHAT_ACTIVE);
  assert.equal(targetRecent.source, 'recent_chat');

  const targetPref = await resolveBotTarget({
    seat: 'coordinator',
    preferredSessionId: UUID_CHAT_HOME,
    botIdBySeat,
    liveSessionIdsBySeat: new Map(),
    liveChatHintsBySeat: new Map(),
    binaryPath: '/usr/local/bin/orca',
    execFn,
  });
  assert.equal(targetPref.chatId, UUID_CHAT_HOME);
  assert.equal(targetPref.source, 'preferred');

  const openRes = await executeOpenBotChat(targetPref, { binaryPath: '/usr/local/bin/orca', execFn });
  assert.equal(openRes.ok, true);
  assert.deepEqual(calls.at(-1), ['bot', 'chats', 'open', UUID_CHAT_HOME, '--bot', 'seat1', '--focus', '--json']);

  resetActionCooldownsForTest();
  const sendRes = await executeSendBotMessage('coordinator', targetPref, '继续推进', {
    binaryPath: '/usr/local/bin/orca',
    execFn,
    itemId: 'item-114',
    nowMs: 10_000,
  });
  assert.equal(sendRes.ok, true);
  assert.deepEqual(calls.at(-1), [
    'agent',
    'send',
    '--id',
    `orca_session_id:${UUID_CHAT_HOME}`,
    '--text=[item-114] 继续推进',
    '--json',
  ]);
  assert.throws(() => enforceSendCooldown('coordinator', 10_500), BotActionError);
  assert.doesNotThrow(() => enforceSendCooldown('coordinator', 12_500));
});

test('bot-actions: fails closed when seat is unmapped', async () => {
  await assert.rejects(
    () =>
      resolveBotTarget({
        seat: 'scout',
        botIdBySeat: new Map(),
        liveSessionIdsBySeat: new Map(),
        liveChatHintsBySeat: new Map(),
        binaryPath: '/usr/local/bin/orca',
        execFn: async () => ({ stdout: JSON.stringify({ ok: true, result: { bots: [] } }) }),
      }),
    err => err instanceof BotActionError && err.code === 'seat_not_mapped',
  );
});
