import type { ProviderKind } from './types';

export interface UsageWindow {
  label: string | null;
  windowMinutes: number | null;
  usedPercent: number;
  resetsAt: number | null;
  resetDescription: string | null;
}

export interface AccountUsage {
  accountId: string;
  provider: ProviderKind;
  accountLabel: string;
  authMode?: string;
  loggedIn?: boolean;
  selected: boolean;
  error: string | null;
  plan: string | null;
  updatedAt: number | null;
  windows: UsageWindow[];
}

export interface UsageSnapshot {
  accounts: AccountUsage[];
  error: string | null;
}
