import type { ProjectConfig, ProviderKind } from '../../src/shared/types';
import type { RelayManager } from './relay-manager';
import { accountEnvironment } from './skill-agents';

function parseServerDefaults(providers: ProviderKind[], requested: unknown): Set<ProviderKind> {
  if (!Array.isArray(requested) || requested.length > providers.length) {
    throw new Error('Invalid Autopilot account selection.');
  }
  const defaults = new Set<ProviderKind>();
  for (const item of requested) {
    const provider = providers.find((kind) => kind === item);
    if (!provider || defaults.has(provider)) {
      throw new Error('Invalid Autopilot account selection.');
    }
    defaults.add(provider);
  }
  return defaults;
}

export async function resolveAutopilotAccounts(
  project: ProjectConfig,
  providers: ProviderKind[],
  relay: Pick<RelayManager, 'listAccounts'>,
  requestedDefaults: unknown = []
): Promise<Partial<Record<ProviderKind, string>>> {
  const defaults = parseServerDefaults(providers, requestedDefaults);
  const accounts: Partial<Record<ProviderKind, string>> = {};
  for (const provider of providers) {
    // The relay uses its default CLI profile for omitted IDs. Check that choice
    // through the same shared-mode and ownership rules as a manual launch.
    const accountId = defaults.has(provider) ? undefined : project[`${provider}AccountId`]?.trim();
    await accountEnvironment(
      project,
      { name: 'autopilot', arguments: '', agent: provider, accountId },
      relay
    );
    if (accountId) accounts[provider] = accountId;
  }
  return accounts;
}
