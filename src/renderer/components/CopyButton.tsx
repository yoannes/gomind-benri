// Adapted from Bruno Delorence's Chat Panel (MIT, see THIRD_PARTY_NOTICES.md).

import { Check, CircleAlert, Copy } from 'lucide-react';
import { useEffect, useState } from 'react';

export function CopyButton({ text, label }: { text: string; label: string }) {
  const [result, setResult] = useState<{ text: string; message: string }>();
  const feedback = result?.text === text ? result.message : '';

  useEffect(() => {
    if (!result) return;
    const timer = setTimeout(() => setResult(undefined), 1400);
    return () => clearTimeout(timer);
  }, [result]);

  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
      setResult({ text, message: 'Copied' });
    } catch {
      setResult({ text, message: 'Copy failed' });
    }
  }

  return (
    <button
      type="button"
      className="chat-icon"
      aria-label={feedback || label}
      title={feedback || label}
      disabled={!text}
      onClick={copy}
    >
      {feedback === 'Copied' ? (
        <Check size={15} color="var(--green)" />
      ) : feedback ? (
        <CircleAlert size={15} color="var(--red)" />
      ) : (
        <Copy size={15} />
      )}
    </button>
  );
}
