import { AlertTriangle, FileText } from 'lucide-react';
import { useState } from 'react';
import type { ContainerInfo } from '../../shared/types';
import { ContainerHealthBadge } from './StatusBadge';

const SHOW_MORE_STEP = 20;

interface Props {
  containers: ContainerInfo[];
  initialLimit?: number;
  onInspectLogs: (container: ContainerInfo) => void;
}

export function ContainerTable({ containers, initialLimit, onInspectLogs }: Props) {
  const [limit, setLimit] = useState(initialLimit ?? Number.POSITIVE_INFINITY);

  if (containers.length === 0) {
    return <div className="empty-state-box">No containers found matching the current filter.</div>;
  }

  const bounded = initialLimit !== undefined && containers.length > initialLimit;
  const visible = bounded ? containers.slice(0, limit) : containers;
  const remaining = containers.length - visible.length;

  return (
    <div className="table-wrap">
      <table>
        <thead>
          <tr>
            <th>Container</th>
            <th>Health</th>
            <th>CPU</th>
            <th>Memory</th>
            <th>Restarts</th>
            <th>Status</th>
            <th>Ports</th>
            <th style={{ textAlign: 'right' }}>Logs</th>
          </tr>
        </thead>
        <tbody>
          {visible.map((c) => (
            <tr key={c.id}>
              <td>
                <div className="cell-primary">{c.name}</div>
                <div className="cell-sub">
                  {c.image} • {c.shortId}
                </div>
              </td>
              <td>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                  <ContainerHealthBadge health={c.health} />
                  {c.oomKilled && (
                    <span className="badge badge-red">
                      <AlertTriangle size={10} /> OOM
                    </span>
                  )}
                </div>
              </td>
              <td className="mono">{c.cpuText}</td>
              <td>
                <div className="mono">{c.memUsageText}</div>
                {c.memPercent !== null && (
                  <div className="cell-sub">{c.memPercent.toFixed(1)}%</div>
                )}
              </td>
              <td
                className="mono"
                style={{ color: c.restartCount > 0 ? 'var(--amber)' : undefined }}
              >
                {c.restartCount}
              </td>
              <td style={{ color: 'var(--text-secondary)' }}>{c.statusText}</td>
              <td
                className="mono"
                style={{ fontSize: 11.5, maxWidth: 220, wordBreak: 'break-all' }}
              >
                {c.ports || '—'}
              </td>
              <td style={{ textAlign: 'right' }}>
                <button type="button" className="btn btn-sm" onClick={() => onInspectLogs(c)}>
                  <FileText size={12} />
                  Logs
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {bounded && (
        <div className="table-footer">
          <span className="table-footer-count">
            Showing {visible.length} of {containers.length}
          </span>
          <div className="table-footer-actions">
            {limit > initialLimit && (
              <button type="button" className="btn btn-sm" onClick={() => setLimit(initialLimit)}>
                Show less
              </button>
            )}
            {remaining > 0 && (
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => setLimit((current) => current + SHOW_MORE_STEP)}
              >
                Show more ({Math.min(remaining, SHOW_MORE_STEP)})
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
