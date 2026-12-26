import type { ProviderKind, RelayAccountInfo } from '../shared/types';
import type { AccountLoginTarget } from './components/AccountLoginForm';

const SIGN_IN_ERROR_PATTERN =
  /sign in again|select (?:your|a signed-in) account|credentials directory missing/i;

export function needsAccountSignIn(message: string | null | undefined): boolean {
  return Boolean(message && SIGN_IN_ERROR_PATTERN.test(message));
}

export function pickSignInTarget(
  accounts: readonly RelayAccountInfo[],
  provider: ProviderKind,
  preferredAccountId?: string
): { existingAccount?: AccountLoginTarget; candidates?: AccountLoginTarget[] } {
  const matching = accounts.filter((account) => account.provider === provider);
  if (!matching.length) return {};
  const signedOut = matching.filter((account) => !account.loggedIn);
  const pool = signedOut.length ? signedOut : matching;
  const preferred = preferredAccountId
    ? pool.find((account) => account.id === preferredAccountId)
    : undefined;
  const ordered = preferred
    ? [preferred, ...pool.filter((account) => account.id !== preferred.id)]
    : pool;
  const toTarget = (account: RelayAccountInfo): AccountLoginTarget => ({
    id: account.id,
    label: account.label,
    authMode: account.authMode,
  });
  const candidates = ordered.map(toTarget);
  return {
    existingAccount: candidates[0],
    candidates: candidates.length > 1 ? candidates : undefined,
  };
}
