export const DEFAULT_THEME = { id: 'benri-dark', name: 'Benri Dark', scheme: 'dark' } as const;

export const THEMES = [
  DEFAULT_THEME,
  { id: 'evergreen', name: 'Evergreen', scheme: 'dark' },
  { id: 'orchid', name: 'Orchid', scheme: 'dark' },
  { id: 'benri-light', name: 'Benri Light', scheme: 'light' },
  { id: 'lagoon', name: 'Lagoon', scheme: 'light' },
  { id: 'sandstone', name: 'Sandstone', scheme: 'light' },
] as const;

export type Theme = (typeof THEMES)[number];

export function findTheme(id: unknown) {
  return THEMES.find((theme) => theme.id === id);
}
