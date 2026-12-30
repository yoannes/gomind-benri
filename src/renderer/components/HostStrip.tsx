import { Clock, Cpu, Server } from 'lucide-react';
import type { ReactNode } from 'react';
import type { HostMetrics } from '../../shared/types';
import './host-strip.css';

function Usage({
  label,
  percent,
  value,
  details,
}: {
  label: string;
  percent: number | null;
  value: string;
  details?: string;
}) {
  const reading = percent === null ? value : `${value} (${percent}%)`;
  return (
    <span
      className="host-stat host-usage"
      title={[`${label}: ${reading}`, details].filter(Boolean).join('\n')}
    >
      <span className="usage-label">{label}</span>
      {percent !== null && (
        <>
          <meter
            aria-label={label}
            aria-valuetext={reading}
            value={percent}
            max={100}
            high={90}
            optimum={0}
          />
          <strong>{percent}%</strong>
        </>
      )}
      <span className={percent !== null ? 'usage-detail' : undefined}>{value}</span>
    </span>
  );
}

export function HostStrip({ host, endSlot }: { host: HostMetrics; endSlot?: ReactNode }) {
  const memoryUsed = host.memUsedMb !== null ? `${(host.memUsedMb / 1024).toFixed(1)} / ` : '';
  const diskDetails = host.diskDevice
    ? [host.diskDevice, host.diskPath].filter(Boolean).join('\n')
    : host.diskPath
      ? `Cannot read disk usage for ${host.diskPath}`
      : 'Project folder unavailable';
  return (
    <div className="host-strip">
      <span className="host-stat" title={`${host.hostname} (${host.os})`}>
        <Server size={13} />
        <strong>{host.hostname}</strong> {host.os}
      </span>
      <span className="host-stat" title={`Load averages: ${host.loadAvg}`}>
        <Cpu size={13} /> Load <strong>{host.loadAvg}</strong>
      </span>
      {host.memTotalMb !== null && (
        <Usage
          label="RAM"
          percent={host.memPercent}
          value={`${memoryUsed}${(host.memTotalMb / 1024).toFixed(1)} GB`}
        />
      )}
      <Usage
        label={host.diskMount ? `Disk ${host.diskMount}` : 'Disk'}
        percent={host.diskUsedPercent}
        value={host.diskSummary}
        details={diskDetails}
      />
      <span className="host-stat" title={`Uptime: ${host.uptimeText}`}>
        <Clock size={13} /> Uptime <strong>{host.uptimeText}</strong>
      </span>
      {endSlot && <div className="host-strip-end">{endSlot}</div>}
    </div>
  );
}
