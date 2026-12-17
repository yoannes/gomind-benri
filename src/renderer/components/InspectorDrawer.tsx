import { Box, Copy, Pause, Play, X } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import type { ContainerInfo } from '../../shared/types';
import { ContainerHealthBadge } from './StatusBadge';
import { useInspectorStream, useOutputLines } from './use-inspector-stream';

export interface InspectorTarget {
  kind: 'container';
  projectId: string;
  container: ContainerInfo;
}

interface Props {
  target: InspectorTarget | null;
  onClose: () => void;
}

export function InspectorDrawer({ target, onClose }: Props) {
  if (!target) return null;
  const key = JSON.stringify([target.projectId, target.container.id]);
  return <ContainerLogs key={key} target={target} onClose={onClose} />;
}

function ContainerLogs({ target, onClose }: { target: InspectorTarget; onClose: () => void }) {
  const { projectId, container } = target;
  const [live, setLive] = useState(true);
  const [copied, setCopied] = useState(false);
  const { lines, scrollRef, onScroll, receiveLines } = useOutputLines();
  const request = useMemo(
    () => ({
      kind: 'container' as const,
      projectId,
      containerId: container.id,
      tail: 200,
    }),
    [projectId, container.id]
  );
  const { loading, error, source } = useInspectorStream(request, live, receiveLines);
  useEffect(() => {
    if (!copied) return;
    const timeout = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(timeout);
  }, [copied]);
  const subtitle = `${container.image} • ${container.shortId}`;

  return (
    <div className="drawer-backdrop">
      <button
        type="button"
        className="drawer-dismiss"
        aria-label="Close inspector"
        onClick={onClose}
      />
      <div className="drawer">
        <div className="drawer-header">
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0 }}>
            <Box size={16} />
            <div className="drawer-heading" style={{ minWidth: 0 }}>
              <div style={{ fontWeight: 700, fontSize: 14 }} title={container.name}>
                {container.name}
              </div>
              <div className="cell-sub" title={subtitle}>
                {subtitle}
              </div>
            </div>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
            <button
              type="button"
              className={`badge-btn ${live ? 'badge-green' : 'badge-gray'}`}
              onClick={() => setLive((prev) => !prev)}
              title={live ? 'Pause live stream' : 'Resume live stream'}
            >
              {live ? <Pause size={11} /> : <Play size={11} />}
              {live ? 'Live' : 'Paused'}
            </button>
            <button
              type="button"
              className="btn btn-sm"
              onClick={() =>
                void navigator.clipboard
                  .writeText(container.id)
                  .then(() => setCopied(true))
                  .catch(() => {})
              }
              disabled={!container.id}
              title={container.id}
            >
              <Copy size={12} />
              {copied ? 'Copied' : 'Copy ID'}
            </button>
            <button
              type="button"
              className="btn btn-icon btn-sm"
              aria-label="Close inspector"
              onClick={onClose}
            >
              <X size={15} />
            </button>
          </div>
        </div>
        <div className="drawer-meta">
          <ContainerHealthBadge health={container.health} />
          <span>State: {container.statusText}</span>
          <span>CPU: {container.cpuText}</span>
          <span>Mem: {container.memUsageText}</span>
          <span>Restarts: {container.restartCount}</span>
          {container.oomKilled && <span className="badge badge-red">OOMKilled</span>}
          {source && <span className="badge badge-green">{source}</span>}
        </div>
        {error ? (
          <div style={{ padding: 18 }}>
            <div className="banner banner-error">
              <div className="banner-detail">{error}</div>
            </div>
          </div>
        ) : (
          <pre className="drawer-terminal" ref={scrollRef} onScroll={onScroll}>
            {loading && lines.length === 0
              ? 'Streaming live logs via server relay…'
              : lines.length === 0
                ? '(Waiting for output…)'
                : lines.join('\n')}
          </pre>
        )}
      </div>
    </div>
  );
}
