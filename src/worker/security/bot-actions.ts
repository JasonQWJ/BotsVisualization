import { execFile } from 'node:child_process';
import { realpath } from 'node:fs/promises';
import { promisify } from 'node:util';
import type { SeatId } from '../../protocol';

const execFileAsync = promisify(execFile);

const TRUSTED_ORCA_CANDIDATES = [
  '/usr/local/bin/orca',
  '/opt/homebrew/bin/orca',
  '/usr/bin/orca',
  '/Applications/Orca.app/Contents/Resources/bin/orca',
] as const;

const SAFE_BOT_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const SAFE_CHAT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,160}$/;
const SAFE_SESSION_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SAFE_ORCA_SESSION_ID_RE = /^orca_session_id:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MESSAGE_CONTROL_CHAR_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;

export const MAX_ACTION_MESSAGE_CHARS = 500;
export const ACTION_SEND_COOLDOWN_MS = 2000;
const ACTION_CLI_TIMEOUT_MS = 10_000;
const ACTION_CLI_MAX_BUFFER = 1024 * 1024;

export type ActionFailureCode =
  | 'invalid_argument'
  | 'seat_not_mapped'
  | 'chat_not_found'
  | 'session_not_found'
  | 'rate_limited'
  | 'cli_unavailable'
  | 'timeout'
  | 'command_failed';

export class BotActionError extends Error {
  readonly code: ActionFailureCode;
  constructor(code: ActionFailureCode, message: string) {
    super(message);
    this.name = 'BotActionError';
    this.code = code;
  }
}

export interface CliExecFn {
  (
    file: string,
    args: readonly string[],
    options: {
      shell: false;
      timeout: number;
      maxBuffer: number;
      encoding: 'utf8';
      windowsHide: true;
    },
  ): Promise<{ stdout: string; stderr?: string }>;
}

const defaultExecFn: CliExecFn = async (file, args, options) => {
  const res = await execFileAsync(file, [...args], options);
  return { stdout: String(res.stdout ?? ''), stderr: String(res.stderr ?? '') };
};

export async function resolveTrustedOrcaBinary(
  candidates: readonly string[] = TRUSTED_ORCA_CANDIDATES,
  realpathFn: (path: string) => Promise<string> = p => realpath(p),
): Promise<string> {
  const seen = new Set<string>();
  for (const candidate of candidates) {
    try {
      const resolved = await realpathFn(candidate);
      if (!resolved || seen.has(resolved)) continue;
      seen.add(resolved);
      return resolved;
    } catch {
      continue;
    }
  }
  throw new BotActionError('cli_unavailable', '未找到可信路径中的 Orca CLI');
}

export function validateBotName(raw: string): string {
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  if (!SAFE_BOT_NAME_RE.test(trimmed)) {
    throw new BotActionError('invalid_argument', 'Bot 名称格式无效');
  }
  return trimmed;
}

export function normalizeChatId(raw: string): string {
  if (typeof raw !== 'string') {
    throw new BotActionError('invalid_argument', '会话 ID 无效');
  }
  let trimmed = raw.trim();
  if (trimmed.toLowerCase().startsWith('chat:')) {
    trimmed = trimmed.slice('chat:'.length).trim();
  }
  if (!trimmed || trimmed.startsWith('-') || !SAFE_CHAT_ID_RE.test(trimmed)) {
    throw new BotActionError('invalid_argument', '会话 ID 格式无效');
  }
  return trimmed;
}

export function normalizeOrcaSessionId(raw: string): string {
  if (typeof raw !== 'string') {
    throw new BotActionError('invalid_argument', '会话 ID 无效');
  }
  const trimmed = raw.trim();
  if (SAFE_ORCA_SESSION_ID_RE.test(trimmed)) {
    return `orca_session_id:${trimmed.slice('orca_session_id:'.length).toLowerCase()}`;
  }
  if (SAFE_SESSION_UUID_RE.test(trimmed)) {
    return `orca_session_id:${trimmed.toLowerCase()}`;
  }
  throw new BotActionError('invalid_argument', '目标会话不是有效的 Orca 会话 ID');
}

export function validateActionMessage(raw: string): string {
  if (typeof raw !== 'string') {
    throw new BotActionError('invalid_argument', '消息内容必须是文本');
  }
  if (MESSAGE_CONTROL_CHAR_RE.test(raw)) {
    throw new BotActionError('invalid_argument', '消息内容包含不允许的控制字符');
  }
  const normalized = raw.replace(/\r\n?/g, '\n').replace(/\t/g, ' ').trim();
  const count = Array.from(normalized).length;
  if (count === 0) {
    throw new BotActionError('invalid_argument', '消息内容不能为空');
  }
  if (count > MAX_ACTION_MESSAGE_CHARS) {
    throw new BotActionError('invalid_argument', `消息内容不能超过 ${MAX_ACTION_MESSAGE_CHARS} 字`);
  }
  return normalized;
}

export function buildOpenBotChatArgs(chatId: string, botName: string): string[] {
  return [
    'bot',
    'chats',
    'open',
    normalizeChatId(chatId),
    '--bot',
    validateBotName(botName),
    '--focus',
    '--json',
  ];
}

export function buildAgentSendArgs(sessionId: string, message: string): string[] {
  const cleanSession = normalizeOrcaSessionId(sessionId);
  const cleanMessage = validateActionMessage(message);
  // Use `--text=<value>` so messages beginning with `-` are never parsed as CLI flags.
  return ['agent', 'send', '--id', cleanSession, `--text=${cleanMessage}`, '--json'];
}

export function buildListBotChatsArgs(botName: string): string[] {
  return ['bot', 'chats', '--bot', validateBotName(botName), '--json'];
}

export interface DiscoveredBot {
  id: string;
  name: string;
}

export interface DiscoveredChat {
  id: string;
  title: string;
  home: boolean;
  closed: boolean;
  lastActivityAt: number;
}

function classifyCliError(err: unknown, fallbackCode: ActionFailureCode): BotActionError {
  if (err instanceof BotActionError) return err;
  const record = err as { code?: unknown; killed?: unknown; message?: unknown; stderr?: unknown } | null;
  const codeStr = typeof record?.code === 'string' ? record.code.toLowerCase() : '';
  const msgStr = [record?.message, record?.stderr]
    .filter((v): v is string => typeof v === 'string')
    .join(' ')
    .toLowerCase();
  if (record?.killed === true || codeStr === 'etimedout' || msgStr.includes('timed out')) {
    return new BotActionError('timeout', 'Orca CLI 调用超时，请稍后重试');
  }
  if (codeStr === 'enoent' || msgStr.includes('not found')) {
    return new BotActionError('cli_unavailable', '未找到可用的 Orca CLI');
  }
  return new BotActionError(fallbackCode, '操作未能完成，请确认 Orca 正在运行');
}

function parseJsonObject(stdout: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(stdout);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export async function runTrustedActionCli(
  args: readonly string[],
  options?: {
    binaryPath?: string;
    execFn?: CliExecFn;
    timeoutMs?: number;
  },
): Promise<string> {
  const binary = options?.binaryPath ?? (await resolveTrustedOrcaBinary());
  const execFn = options?.execFn ?? defaultExecFn;
  try {
    const { stdout } = await execFileAsyncSafe(execFn, binary, args, options?.timeoutMs ?? ACTION_CLI_TIMEOUT_MS);
    return stdout;
  } catch (err) {
    throw classifyCliError(err, 'command_failed');
  }
}

async function execFileAsyncSafe(
  execFn: CliExecFn,
  binary: string,
  args: readonly string[],
  timeoutMs: number,
): Promise<{ stdout: string; stderr?: string }> {
  return await execFn(binary, args, {
    shell: false,
    timeout: timeoutMs,
    maxBuffer: ACTION_CLI_MAX_BUFFER,
    encoding: 'utf8',
    windowsHide: true,
  });
}

export async function listOrcaBotsViaCli(options?: {
  binaryPath?: string;
  execFn?: CliExecFn;
}): Promise<DiscoveredBot[]> {
  const stdout = await runTrustedActionCli(['bot', 'list', '--json'], options);
  const parsed = parseJsonObject(stdout);
  const rawBots = (parsed?.result as { bots?: unknown } | undefined)?.bots;
  if (!Array.isArray(rawBots)) return [];
  const out: DiscoveredBot[] = [];
  for (const item of rawBots) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.id !== 'string' || typeof rec.name !== 'string') continue;
    if (!SAFE_BOT_NAME_RE.test(rec.name.trim())) continue;
    out.push({ id: rec.id.trim().toLowerCase(), name: rec.name.trim() });
  }
  return out;
}

export async function listBotChatsViaCli(
  botName: string,
  options?: { binaryPath?: string; execFn?: CliExecFn },
): Promise<DiscoveredChat[]> {
  const stdout = await runTrustedActionCli(buildListBotChatsArgs(botName), options);
  const parsed = parseJsonObject(stdout);
  const rawChats = (parsed?.result as { chats?: unknown } | undefined)?.chats;
  if (!Array.isArray(rawChats)) return [];
  const out: DiscoveredChat[] = [];
  for (const item of rawChats) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.id !== 'string') continue;
    const id = rec.id.trim();
    if (!SAFE_CHAT_ID_RE.test(id)) continue;
    out.push({
      id,
      title: typeof rec.title === 'string' ? rec.title : '',
      home: rec.home === true,
      closed: rec.closed === true,
      lastActivityAt: typeof rec.lastActivityAt === 'number' && Number.isFinite(rec.lastActivityAt) ? rec.lastActivityAt : 0,
    });
  }
  return out;
}

export interface TargetResolutionInput {
  seat: SeatId;
  preferredSessionId?: string | null;
  preferredBotId?: string | null;
  botIdBySeat: ReadonlyMap<SeatId, string>;
  liveSessionIdsBySeat: ReadonlyMap<SeatId, readonly string[]>;
  liveChatHintsBySeat: ReadonlyMap<SeatId, string>;
  execFn?: CliExecFn;
  binaryPath?: string;
}

export interface ResolvedBotTarget {
  botName: string;
  chatId: string | null;
  sessionId: string | null;
  source: 'preferred' | 'live' | 'recent_chat' | 'home_chat';
}

const sendCooldownBySeat = new Map<SeatId, number>();

export function resetActionCooldownsForTest(): void {
  sendCooldownBySeat.clear();
}

export function enforceSendCooldown(seat: SeatId, nowMs = Date.now()): void {
  const prev = sendCooldownBySeat.get(seat) ?? 0;
  if (nowMs - prev < ACTION_SEND_COOLDOWN_MS) {
    throw new BotActionError('rate_limited', '发送过于频繁，请 2 秒后再试');
  }
  sendCooldownBySeat.set(seat, nowMs);
}

function pickBestChat(
  chats: readonly DiscoveredChat[],
  preferredIds: readonly string[],
): { chatId: string; source: ResolvedBotTarget['source'] } | null {
  const byLowerId = new Map<string, DiscoveredChat>();
  for (const c of chats) {
    byLowerId.set(c.id.toLowerCase(), c);
  }
  for (const pref of preferredIds) {
    const clean = pref.trim().toLowerCase().replace(/^chat:/, '');
    const hit = byLowerId.get(clean);
    if (hit) {
      return { chatId: hit.id, source: 'preferred' };
    }
  }
  const openNonGroup = chats
    .filter(c => !c.closed && !c.id.startsWith('bot-group-member-'))
    .sort((a, b) => b.lastActivityAt - a.lastActivityAt);
  if (openNonGroup.length > 0) {
    return { chatId: openNonGroup[0].id, source: openNonGroup[0].home ? 'home_chat' : 'recent_chat' };
  }
  const home = chats.find(c => c.home);
  if (home) return { chatId: home.id, source: 'home_chat' };
  if (chats.length > 0) return { chatId: chats[0].id, source: 'recent_chat' };
  return null;
}

export async function resolveBotTarget(input: TargetResolutionInput): Promise<ResolvedBotTarget> {
  const cliOpts = { binaryPath: input.binaryPath, execFn: input.execFn };
  const bots = await listOrcaBotsViaCli(cliOpts);
  const botId = (input.preferredBotId ?? input.botIdBySeat.get(input.seat) ?? '').trim().toLowerCase();
  const matchedBot = botId ? bots.find(b => b.id === botId) : undefined;
  if (!matchedBot) {
    throw new BotActionError('seat_not_mapped', '该席位尚未映射到本机 Orca Bot');
  }

  const preferredCandidates: string[] = [];
  if (typeof input.preferredSessionId === 'string' && input.preferredSessionId.trim()) {
    preferredCandidates.push(input.preferredSessionId.trim());
  }
  const liveSessions = input.liveSessionIdsBySeat.get(input.seat) ?? [];
  for (const sid of liveSessions) {
    if (typeof sid === 'string' && sid.trim()) preferredCandidates.push(sid.trim());
  }
  const hintChat = input.liveChatHintsBySeat.get(input.seat);
  if (hintChat) preferredCandidates.push(hintChat);

  const chats = await listBotChatsViaCli(matchedBot.name, cliOpts);
  const picked = pickBestChat(chats, preferredCandidates);
  const chatId = picked?.chatId ?? null;
  const sessionId =
    chatId && SAFE_SESSION_UUID_RE.test(chatId)
      ? chatId
      : preferredCandidates.find(c => SAFE_SESSION_UUID_RE.test(c)) ?? null;

  return {
    botName: matchedBot.name,
    chatId,
    sessionId,
    source: picked?.source ?? (sessionId ? 'live' : 'recent_chat'),
  };
}

export async function executeOpenBotChat(
  target: ResolvedBotTarget,
  options?: { binaryPath?: string; execFn?: CliExecFn },
): Promise<{ ok: boolean; botName: string; chatId: string; reason: string }> {
  if (!target.chatId) {
    throw new BotActionError('chat_not_found', `未找到 ${target.botName} 可跳转的会话`);
  }
  const args = buildOpenBotChatArgs(target.chatId, target.botName);
  const stdout = await runTrustedActionCli(args, options);
  const parsed = parseJsonObject(stdout);
  if (parsed && parsed.ok === false) {
    throw new BotActionError('command_failed', 'Orca 未能打开目标会话');
  }
  return {
    ok: true,
    botName: target.botName,
    chatId: target.chatId,
    reason: `已跳转到 ${target.botName} 会话`,
  };
}

export async function executeSendBotMessage(
  seat: SeatId,
  target: ResolvedBotTarget,
  message: string,
  options?: { binaryPath?: string; execFn?: CliExecFn; itemId?: string | null; nowMs?: number },
): Promise<{ ok: boolean; botName: string; sessionId: string; reason: string }> {
  if (!target.sessionId) {
    throw new BotActionError('session_not_found', `未找到 ${target.botName} 可接收消息的活跃会话`);
  }
  const cleanBody = validateActionMessage(message);
  const itemPrefix =
    typeof options?.itemId === 'string' && /^[A-Za-z0-9_.:#-]{1,40}$/.test(options.itemId.trim())
      ? `[${options.itemId.trim()}] `
      : '';
  const finalBody = itemPrefix ? `${itemPrefix}${cleanBody}` : cleanBody;
  if (Array.from(finalBody).length > MAX_ACTION_MESSAGE_CHARS) {
    throw new BotActionError('invalid_argument', `消息内容不能超过 ${MAX_ACTION_MESSAGE_CHARS} 字`);
  }
  enforceSendCooldown(seat, options?.nowMs);
  const args = buildAgentSendArgs(target.sessionId, finalBody);
  const stdout = await runTrustedActionCli(args, options);
  const parsed = parseJsonObject(stdout);
  if (parsed && parsed.ok === false) {
    throw new BotActionError('command_failed', 'Orca 未接受该消息，请确认目标会话处于可用状态');
  }
  return {
    ok: true,
    botName: target.botName,
    sessionId: normalizeOrcaSessionId(target.sessionId),
    reason: `已发送到 ${target.botName}`,
  };
}
