import { useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { ProviderKind, RelayAccountInfo } from '../../shared/types';
import { AccountLoginForm, type AccountLoginTarget } from './AccountLoginForm';
import './account-login-modal.css';

interface Props {
  projectId: string;
  provider: ProviderKind;
  existingAccount?: AccountLoginTarget;
  candidates?: AccountLoginTarget[];
  onClose: (refresh: boolean) => void;
  onSuccess: (account: RelayAccountInfo) => void;
}

export function AccountLoginModal({
  projectId,
  provider,
  existingAccount,
  candidates,
  onClose,
  onSuccess,
}: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const selectId = useId();
  const options = candidates && candidates.length > 1 ? candidates : null;
  const [selectedId, setSelectedId] = useState(existingAccount?.id ?? options?.[0]?.id ?? '');
  const activeAccount =
    (options ? options.find((item) => item.id === selectedId) : undefined) ?? existingAccount;

  useEffect(() => {
    const el = dialog.current;
    if (!el) return;
    el.showModal();
    return () => {
      if (el.open) el.close();
    };
  }, []);

  return createPortal(
    <dialog
      ref={dialog}
      className="account-login-modal"
      aria-label="Sign in to AI provider account"
      onCancel={(event) => {
        event.preventDefault();
        onClose(true);
      }}
    >
      {options && (
        <div className="account-login-picker">
          <label htmlFor={selectId}>Account</label>
          <select
            id={selectId}
            value={activeAccount?.id ?? ''}
            onChange={(event) => setSelectedId(event.target.value)}
          >
            {options.map((account) => (
              <option key={account.id} value={account.id}>
                {account.label}
              </option>
            ))}
          </select>
        </div>
      )}
      <AccountLoginForm
        key={`${projectId}:${provider}:${activeAccount?.id ?? 'new'}`}
        projectId={projectId}
        provider={provider}
        existingAccount={activeAccount}
        autoStart={!options && provider !== 'claude'}
        onClose={onClose}
        onSuccess={onSuccess}
      />
    </dialog>,
    document.body
  );
}
