import { Sparkles } from 'lucide-react';
import './benri-assistant-button.css';

interface TriggerProps {
  open: boolean;
  onToggle: () => void;
  variant?: 'strip' | 'topbar';
}

export function BenriAssistantButton({ open, onToggle, variant = 'strip' }: TriggerProps) {
  return (
    <button
      type="button"
      className={`btn btn-sm assistant-trigger assistant-trigger-${variant} ${open ? 'active' : ''}`}
      aria-expanded={open}
      aria-haspopup="dialog"
      onClick={onToggle}
      title="Open Benri Assistant & Manual"
    >
      <Sparkles size={13} aria-hidden="true" />
      <span>Assistant</span>
    </button>
  );
}
