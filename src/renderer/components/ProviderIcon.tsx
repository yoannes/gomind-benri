import type { ProviderKind } from '../../shared/types';

export function ProviderIcon({ provider }: { provider: ProviderKind }) {
  return (
    <svg width="19" height="19" viewBox="0 0 24 24" aria-hidden="true">
      {provider === 'claude' ? (
        <path
          fill="#ef895a"
          d="M11 1 13 0l.2 8.5 4-7 1.8 1-3.7 7.1 7-3.9 1 2-7.6 3.6 8.3.8-.3 2.2-8.3-1 6.8 5.1-1.5 1.7-6.4-5.4 3.3 7.9-2.2.7-2.8-8.1-.8 8.6-2.2-.3 1.3-8.3-5.5 6.5-1.6-1.6 5.8-6.2-8.2 3.2-.6-2.1 8.2-2.6L0 11.2 0.3 9l8.6 1.6L2.5 5l1.6-1.5 6.1 6L7.7 1.4 9.9 1l1.8 7.5Z"
        />
      ) : provider === 'codex' ? (
        <g fill="none" stroke="currentColor" strokeWidth="1.65" strokeLinejoin="round">
          {[0, 60, 120, 180, 240, 300].map((angle) => (
            <path
              key={angle}
              transform={`rotate(${angle} 12 12)`}
              d="M8.5 14V6.75a5.65 5.65 0 0 1 10.77-2.38M8.5 10l6.4-3.7"
            />
          ))}
        </g>
      ) : (
        <g
          fill="none"
          stroke="#7aa2f7"
          strokeWidth="1.7"
          strokeLinejoin="round"
          strokeLinecap="round"
        >
          <path d="M12 3.2 14.2 9.8 20.8 12 14.2 14.2 12 20.8 9.8 14.2 3.2 12 9.8 9.8Z" />
          <circle cx="12" cy="12" r="1.35" fill="#7aa2f7" stroke="none" />
        </g>
      )}
    </svg>
  );
}
