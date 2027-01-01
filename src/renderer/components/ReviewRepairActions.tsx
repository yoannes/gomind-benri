import { FastForward, RotateCcw, Wrench } from 'lucide-react';

interface Props {
  verificationStep: number;
  hasNextStep: boolean;
  busy: boolean;
  onResume: (mode: 'repair_review' | 'retry' | 'continue') => void;
}

export function ReviewRepairActions({ verificationStep, hasNextStep, busy, onResume }: Props) {
  return (
    <div>
      <div className="autopilot-repair-hint">
        Step {verificationStep - 2} will use the failure report and review history to make a fix.
        Benri will review just the changes and rerun Step {verificationStep} once.
      </div>
      <div className="autopilot-recovery-bar">
        <button
          type="button"
          className="btn btn-sm btn-primary"
          disabled={busy}
          onClick={() => onResume('repair_review')}
        >
          <Wrench size={12} /> Repair &amp; retry review
        </button>
        <button
          type="button"
          className="btn btn-sm"
          disabled={busy}
          title="Run verification again on the same commit"
          onClick={() => onResume('retry')}
        >
          <RotateCcw size={12} /> Rerun checks only
        </button>
        {hasNextStep && (
          <button
            type="button"
            className="btn btn-sm"
            disabled={busy}
            title="Bypass the failed verification and start the next step"
            onClick={() => onResume('continue')}
          >
            <FastForward size={12} /> Skip checks &amp; start Step {verificationStep + 1}
          </button>
        )}
      </div>
    </div>
  );
}
