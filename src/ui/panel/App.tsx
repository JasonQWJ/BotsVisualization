import React, { useEffect, useMemo, useState } from 'react';
import type { SourceHealth } from '../../protocol';
import { useCockpit, connect } from '../store/cockpit-store';
import { zh } from '../locales/zh-CN';

const labels: Record<string, string> = {
  working: '执行中',
  waiting_human: '等待人',
  source_error: '来源异常',
  suspected_stall: '疑似停滞',
  blocked: '阻塞',
  done: '完成',
  idle: '空闲',
  unknown: '未知',
};

interface ClassifiedSource {
  source: SourceHealth;
  rank: number;
  badge: string;
  severityClass: 'sev-critical' | 'sev-warning' | 'sev-stale' | 'sev-muted' | 'sev-ok';
}

function classifySource(source: SourceHealth): ClassifiedSource {
  if (source.state === 'incompatible') {
    return { source, rank: 0, badge: '不兼容', severityClass: 'sev-critical' };
  }
  if (source.state === 'degraded') {
    return { source, rank: 1, badge: '降级', severityClass: 'sev-warning' };
  }
  if ((source.state === 'ok' && Boolean(source.stale)) || source.state === 'unknown') {
    return {
      source,
      rank: 2,
      badge: source.stale ? '已过期' : '待确认',
      severityClass: 'sev-stale',
    };
  }
  if (source.state === 'disabled') {
    return { source, rank: 3, badge: '未启用', severityClass: 'sev-muted' };
  }
  return { source, rank: 4, badge: '正常', severityClass: 'sev-ok' };
}

export function App() {
  const { snapshot, error, open, refresh } = useCockpit();
  const [notice, setNotice] = useState('');

  useEffect(() => connect('panel'), []);

  const known = snapshot?.seats.reduce((n, s) => n + (s.needs_you ?? 0), 0) ?? 0;
  const incomplete = snapshot?.seats.some(s => s.needs_you === null) ?? true;

  const health = useMemo(() => {
    const all = (snapshot?.sources ?? []).map(classifySource).sort((a, b) => a.rank - b.rank);
    const criticalCount = all.filter(x => x.rank === 0).length;
    const degradedCount = all.filter(x => x.rank === 1).length;
    const staleCount = all.filter(x => x.rank === 2).length;
    const disabledCount = all.filter(x => x.rank === 3).length;
    const okCount = all.filter(x => x.rank === 4).length;
    const alerts = all.filter(x => x.rank < 4);
    const problemCount = criticalCount + degradedCount;
    const overallClass =
      criticalCount > 0
        ? 'sev-critical'
        : degradedCount > 0
          ? 'sev-warning'
          : staleCount > 0
            ? 'sev-stale'
            : 'sev-ok';
    return {
      total: all.length,
      criticalCount,
      degradedCount,
      staleCount,
      disabledCount,
      okCount,
      problemCount,
      alerts,
      overallClass,
    };
  }, [snapshot]);

  const gapCount = useMemo(
    () =>
      (snapshot?.events ?? []).filter(e => e.evidence_type === 'gap' || e.type === 'gap').length,
    [snapshot],
  );

  return (
    <main className="panel">
      <div className="panel-head">
        <h1>席位态势</h1>
        <button type="button" onClick={() => void refresh()}>
          刷新
        </button>
      </div>
      {snapshot?.mode === 'mock' && <p className="mock">{zh.mock}</p>}
      {error && (
        <p role="alert" className="warning">
          {error}
        </p>
      )}
      {health.total > 0 && (
        <section className={`panel-health ${health.overallClass}`} aria-label="来源健康态势">
          <div className="health-summary">
            <strong className="health-title">
              {health.problemCount > 0
                ? `来源异常 ${health.problemCount}`
                : health.staleCount > 0
                  ? `来源陈旧 ${health.staleCount}`
                  : `来源状态 · 正常 ${health.okCount}/${health.total}`}
            </strong>
            <div className="health-counts">
              {health.criticalCount > 0 && (
                <span className="sev-chip sev-critical">不兼容 {health.criticalCount}</span>
              )}
              {health.degradedCount > 0 && (
                <span className="sev-chip sev-warning">降级 {health.degradedCount}</span>
              )}
              {health.staleCount > 0 && (
                <span className="sev-chip sev-stale">陈旧 {health.staleCount}</span>
              )}
              {health.disabledCount > 0 && (
                <span className="sev-chip sev-muted">未启用 {health.disabledCount}</span>
              )}
            </div>
          </div>
          {health.alerts.length > 0 && (
            <ul className="health-list">
              {health.alerts.map(item => (
                <li
                  key={item.source.id}
                  data-severity={item.severityClass}
                  className={`health-row ${item.severityClass}`}
                >
                  <span className={`sev-chip ${item.severityClass}`}>{item.badge}</span>
                  <div className="health-copy">
                    <b className="health-source-id">{item.source.id}</b>
                    <span className="health-message">
                      {item.source.message}
                      {item.source.stale && item.source.state !== 'ok' ? ' · 已过期' : ''}
                    </span>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}
      {gapCount > 0 && (
        <p className="panel-gap-pill" role="status">
          含 {gapCount} 处采集/保留缺口 · 非空闲
        </p>
      )}
      <div className="need-box">
        <span>需要你{incomplete ? '（至少）' : ''}</span>
        <strong>{incomplete && known === 0 ? '未知' : `${incomplete ? '≥' : ''}${known}`}</strong>
      </div>
      <div className="capsules">
        {snapshot?.seats.map(s => (
          <div className="capsule" data-state={s.state} key={s.id}>
            <div className="capsule-ident">
              <b className="capsule-id">{s.id}</b>
              <small className="capsule-role">{s.role}</small>
            </div>
            <div className="capsule-badges">
              <span className={`state-pill state-${s.state}`}>{labels[s.state] ?? '未知'}</span>
              {s.needs_you !== null && s.needs_you > 0 && (
                <em className="needs-pill" aria-label={`需要你 ${s.needs_you}`}>
                  待办 {s.needs_you}
                </em>
              )}
              {s.qa_applicable && s.qa_round !== null && (
                <i className="qa-pill">QA {s.qa_round}/2</i>
              )}
            </div>
          </div>
        ))}
      </div>
      <button type="button" className="primary" onClick={async () => setNotice(await open())}>
        打开主区指挥台
      </button>
      <p className="hint">{notice || zh.manual}</p>
    </main>
  );
}
