import { createContext, useContext } from 'react';
import { DEFAULT_THEME, findTheme, type Theme } from '../shared/themes';

const STORAGE_KEY = 'benri:theme:v1';

export function readTheme() {
  try {
    return findTheme(window.localStorage.getItem(STORAGE_KEY)) ?? DEFAULT_THEME;
  } catch {
    return DEFAULT_THEME;
  }
}

export function saveTheme(theme: Theme) {
  try {
    window.localStorage.setItem(STORAGE_KEY, theme.id);
    return true;
  } catch {
    return false;
  }
}

export function applyTheme(theme: Theme) {
  const root = document.documentElement;
  root.dataset.theme = theme.id;
  root.dataset.scheme = theme.scheme;
}

export const ThemeContext = createContext<{
  theme: Theme;
  selectTheme: (theme: Theme) => void;
  saveFailed: boolean;
} | null>(null);

export function useTheme() {
  const value = useContext(ThemeContext);
  if (!value) throw new Error('Missing theme provider.');
  return value;
}
