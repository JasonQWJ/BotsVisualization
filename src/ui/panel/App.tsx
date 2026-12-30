import React, { useEffect, useMemo, useState } from 'react';
import { useCockpit, connect } from '../store/cockpit-store';
import { zh } from '../locales/zh-CN';
import {
  buildSeatTelemetryMap,
  formatCompactTokens,
  formatRatePct,
  formatTps,
} from '../telemetry';
import {
  buildAttentionItems,
  buildDisplaySnapshot,
  buildRoleCardModels,
  formatClockTime,
} from '../human-display';

export function App() {
  const { snapshot, error, resetNotice, refreshing, lastRefreshedAt, open, refresh, jumpToBot, sendToBot } = useCockpit();
  const [notice, setNotice] = useState('');
  const [actionBusySeat, setActionBusySeat] = useState<string | null>(null);
  const [replyTargetId, setReplyTargetId] = useState<string | null>(null);
  const [replyDraft, setReplyDraft] = useState('');
  const [replyBusy, setReplyBusy] = useState(false);

  useEffect(() => {
    connect('panel');
  }, []);

  const displayView = useMemo(
    () =>
      snapshot
        ? buildDisplaySnapshot(snapshot, snapshot, snapshot.generated_at, false)
        : null,
    [snapshot],
  );

  const effectiveLinks = snapshot?.links ?? displayView?.links ?? [];

  const seatTelemetryMap = useMemo(
    () =>
      displayView
        ? buildSeatTelemetryMap({
            events: displayView.events,
            links: effectiveLinks,
            seats: displayView.seats,
            fallbackSeats: snapshot?.seats,
            atIso: displayView.generated_at,
            isReplay: false,
          })
        : new Map(),
    [displayView, effectiveLinks, snapshot?.seats],
  );

  const roleModels = useMemo(
    () =>
      displayView
        ? buildRoleCardModels({
            view: displayView,
            links: effectiveLinks,
            telemetryMap: seatTelemetryMap,
            atIso: displayView.generated_at,
            isReplay: false,
            inReplayGap: false,
          })
        : [],
    [displayView, effectiveLinks, seatTelemetryMap],
  );

  const attentionItems = useMemo(
    () =>
      displayView
        ? buildAttentionItems({
            roleModels,
            view: displayView,
            links: effectiveLinks,
            atIso: displayView.generated_at,
            inReplayGap: false,
            isReplay: false,
          })
        : [],
    [displayView, roleModels, effectiveLinks],
  );

  const workingCount = useMemo(
    () => roleModels.filter(r => r.primaryBucket === 'working').length,
    [roleModels],
  );

  const openGapCount = useMemo(
    () => (snapshot?.open_gaps ?? []).filter(g => !g.to).length,
    [snapshot],
  );
  const closedGapCount = useMemo(() => {
    const fromEvents = (snapshot?.events ?? []).filter(
      e => e.evidence_type === 'gap' || e.type === 'gap' || e.event_kind === 'gap',
    ).length;
    const closedFromGaps = (snapshot?.open_gaps ?? []).filter(g => Boolean(g.to)).length;
    return Math.max(fromEvents, closedFromGaps);
  }, [snapshot]);

  const sourceHealthSummary = useMemo(() => {
    const sources = snapshot?.sources ?? [];
    let problemCount = 0;
    let staleCount = 0;
    for (const s of sources) {
      if (s.state === 'incompatible' || s.state === 'degraded') problemCount += 1;
      else if (s.state === 'ok' && s.stale) staleCount += 1;
    }
    if (problemCount > 0) return `部分数据源状态受限（${problemCount}），详情在主区核验`;
    if (staleCount > 0) return `${staleCount} 个数据源待刷新`;
    return null;
  }, [snapshot]);

  const gapHintText =
    openGapCount > 0
      ? '部分时段采集未覆盖 · 期间状态未记录'
      : closedGapCount > 0
        ? '部分历史时段采集未覆盖 · 期间状态未记录'
        : null;

  const primaryAttention = attentionItems[0] ?? null;
  const lastUpdatedClock = formatClockTime(lastRefreshedAt ?? snapshot?.generated_at);

  const handleOpenCockpit = async () => {
    setNotice(await open());
  };

  const handleJumpSeat = async (seatId: typeof roleModels[number]['id']) => {
    if (actionBusySeat) return;
    setActionBusySeat(seatId);
    try {
      const res = await jumpToBot({ seat: seatId });
      setNotice(res.reason);
    } finally {
      setActionBusySeat(null);
    }
  };

  const handleSendReply = async (item: typeof attentionItems[number]) => {
    const body = replyDraft.trim();
    if (!body || replyBusy) return;
    setReplyBusy(true);
    try {
      const res = await sendToBot({
        seat: item.seatId,
        message: body,
        item_id: item.title ? undefined : undefined,
      });
      setNotice(res.reason);
      if (res.ok) {
        setReplyDraft('');
        setReplyTargetId(null);
      }
    } finally {
      setReplyBusy(false);
    }
  };

  return (
    <main className="panel" data-testid="summary-panel">
      <div className="panel-kicker">
        <span>ORCA · 侧栏概览</span>
        <button
          type="button"
          className="panel-refresh-btn"
          data-testid="panel-refresh"
          disabled={refreshing}
          aria-busy={refreshing || undefined}
          onClick={() => void refresh()}
        >
          {refreshing && <span className="refresh-spinner" aria-hidden="true" />}
          <span>{refreshing ? zh.refreshing : zh.refresh}</span>
        </button>
      </div>

      <div className="panel-heading">
        <h1>团队概览</h1>
        <p className="panel-sub">
          今天 · 6 个角色{workingCount > 0 ? ` · ${workingCount} 位工作中` : ''}
          {lastUpdatedClock && (
            <>
              {' · '}
              <span className="panel-updated-at" data-testid="panel-last-updated">
                已更新 {lastUpdatedClock}
              </span>
            </>
          )}
        </p>
      </div>

      {snapshot?.mode === 'mock' && <p className="demo-label panel-demo">{zh.mock}</p>}

      {error && (
        <p role="alert" className="panel-notice panel-notice-error">
          暂时无法读取观察数据，请稍后重试。
        </p>
      )}

      {resetNotice && (
        <p role="status" className="panel-notice panel-notice-muted">
          {resetNotice}
        </p>
      )}

      <section
        className={`panel-need${attentionItems.length === 0 ? ' is-calm' : ''}`}
        data-testid="panel-needs-you"
        aria-label="需要你"
      >
        {primaryAttention ? (
          <>
            <div className="panel-need-top">
              <span aria-hidden="true">◇</span>
              <span>需要你 · {attentionItems.length} 项</span>
            </div>
            <h2 className="panel-need-title">{primaryAttention.title}</h2>
            <div className="panel-need-foot">
              <span className="panel-need-meta">{primaryAttention.meta.roleName}</span>
              <div className="panel-need-actions">
                <button
                  type="button"
                  className="text-action"
                  data-testid="panel-attention-jump"
                  disabled={actionBusySeat === primaryAttention.seatId}
                  onClick={() => void handleJumpSeat(primaryAttention.seatId)}
                >
                  跳转会话
                </button>
                <button
                  type="button"
                  className="text-action"
                  data-testid="panel-attention-reply-toggle"
                  onClick={() =>
                    setReplyTargetId(prev =>
                      prev === primaryAttention.id ? null : primaryAttention.id,
                    )
                  }
                >
                  {replyTargetId === primaryAttention.id ? '收起回复' : '回复'}
                </button>
                <button
                  type="button"
                  className="text-action"
                  onClick={() => void handleOpenCockpit()}
                >
                  在主区查看 →
                </button>
              </div>
            </div>
            {replyTargetId === primaryAttention.id && (
              <form
                className="panel-reply-form"
                data-testid="panel-reply-form"
                onSubmit={e => {
                  e.preventDefault();
                  void handleSendReply(primaryAttention);
                }}
              >
                <input
                  type="text"
                  className="action-input"
                  data-testid="panel-reply-input"
                  placeholder={`回复 ${primaryAttention.meta.roleName}…`}
                  maxLength={500}
                  value={replyDraft}
                  onChange={e => setReplyDraft(e.target.value)}
                />
                <button
                  type="submit"
                  className="action-submit-btn"
                  data-testid="panel-reply-send"
                  disabled={replyBusy || !replyDraft.trim()}
                >
                  {replyBusy ? '发送中…' : '发送'}
                </button>
              </form>
            )}
          </>
        ) : (
          <div className="panel-need-calm">
            <span className="panel-need-label">需要你</span>
            <span className="panel-need-empty">当前无待确认事项</span>
          </div>
        )}
      </section>

      {gapHintText && (
        <p
          className={`panel-gap-indicator${openGapCount > 0 ? ' is-open' : ''}`}
          data-testid="panel-gap-indicator"
          role="status"
        >
          {gapHintText}
        </p>
      )}

      {sourceHealthSummary && (
        <p
          className="panel-source-notice"
          data-testid="panel-source-notice"
          role="status"
        >
          {sourceHealthSummary}
        </p>
      )}

      <div className="panel-section-head">
        <span>团队成员</span>
        <span>{roleModels.length || 6} 位</span>
      </div>

      <div className="panel-role-list" data-testid="panel-role-list">
        {roleModels.map(r => {
          const t = seatTelemetryMap.get(r.id);
          const usageParts: string[] = [];
          if (t?.totalTokens !== null && t?.totalTokens !== undefined) {
            usageParts.push(`${formatCompactTokens(t.totalTokens)} tok`);
          }
          if (t?.cacheHitRate !== null && t?.cacheHitRate !== undefined) {
            usageParts.push(`缓存 ${formatRatePct(t.cacheHitRate)}`);
          }
          if (t?.tokensPerSec !== null && t?.tokensPerSec !== undefined) {
            usageParts.push(formatTps(t.tokensPerSec));
          }
          const usageLine = usageParts.length > 0 ? usageParts.join(' · ') : null;

          return (
            <div
              className={`panel-role bucket-${r.primaryBucket}`}
              key={r.id}
              data-testid={`panel-seat-${r.id}`}
              data-state={r.state}
              data-bucket={r.primaryBucket}
            >
              <span className={`avatar avatar-sm ${r.meta.tone}`} aria-hidden="true">
                {r.meta.mark}
              </span>
              <div className="panel-role-body">
                <div className="panel-role-top">
                  <span className="panel-role-name">{r.meta.roleName}</span>
                  <span className="panel-role-id">{r.id}</span>
                  {r.qaApplicable && r.qaRound !== null && (
                    <span className="panel-qa-pill">QA {r.qaRound}/2</span>
                  )}
                </div>
                <span className={`panel-role-task${r.hasExplicitTask ? '' : ' is-fallback'}`}>
                  {r.taskTitle}
                </span>
                {r.secondaryNote && (
                  <span className="panel-role-secondary" title={r.secondaryNote}>
                    {r.secondaryNote}
                  </span>
                )}
                {r.vitalityLabel && (
                  <span className="panel-role-vitality" title={r.vitalityLabel}>
                    {r.vitalityLabel}
                  </span>
                )}
                {usageLine && <span className="panel-role-usage">{usageLine}</span>}
              </div>
              <div className="panel-role-right">
                <span className={`status bucket-${r.primaryBucket}`}>
                  <i aria-hidden="true" />
                  {r.primaryStatusLabel}
                </span>
                <button
                  type="button"
                  className="panel-jump-btn"
                  data-testid={`panel-jump-${r.id}`}
                  aria-label={`跳转到 ${r.meta.roleName} 会话`}
                  title={`跳转到 ${r.meta.roleName} 会话`}
                  disabled={actionBusySeat === r.id}
                  onClick={() => void handleJumpSeat(r.id)}
                >
                  {actionBusySeat === r.id ? '跳转中…' : '↗ 会话'}
                </button>
              </div>
            </div>
          );
        })}
      </div>

      <button
        type="button"
        className="panel-primary-btn"
        data-testid="panel-open-cockpit"
        onClick={() => void handleOpenCockpit()}
      >
        打开主区指挥台
      </button>

      <p className="panel-bottom">{notice || zh.manual}</p>
    </main>
  );
}
