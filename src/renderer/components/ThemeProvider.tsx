import { type ReactNode, useLayoutEffect, useState } from 'react';
import type { Theme } from '../../shared/themes';
import { applyTheme, readTheme, saveTheme, ThemeContext } from '../theme';

export function ThemeProvider({ children }: { children: ReactNode }) {
  const [theme, setTheme] = useState(readTheme);
  const [saveFailed, setSaveFailed] = useState(false);

  useLayoutEffect(() => {
    applyTheme(theme);
    window.benri.setWindowTheme(theme.id);
  }, [theme]);

  function selectTheme(next: Theme) {
    setTheme(next);
    setSaveFailed(!saveTheme(next));
  }

  return <ThemeContext value={{ theme, selectTheme, saveFailed }}>{children}</ThemeContext>;
}
