import {
  File,
  FileCode2,
  FileImage,
  FileJson2,
  FileTerminal,
  FileText,
  Settings2,
} from 'lucide-react';

function fileIcon(name: string) {
  if (/\.(?:tsx?|jsx?|mjs|cjs|py|go|rs|java|rb|cpp|c|h|swift|php|sql)$/i.test(name))
    return [FileCode2, 'var(--accent-hover)'] as const;
  if (/\.(?:css|scss|html|vue|svg|svelte)$/i.test(name))
    return [FileCode2, 'var(--purple)'] as const;
  if (/\.(?:jsonc?|yaml|yml|toml)$/i.test(name)) return [FileJson2, 'var(--amber)'] as const;
  if (/\.(?:sh|bash|zsh|ps1)$/i.test(name)) return [FileTerminal, 'var(--green)'] as const;
  if (/\.(?:png|webp|gif|jpe?g|ico)$/i.test(name)) return [FileImage, 'var(--purple)'] as const;
  if (/\.(?:mdx?|txt|rst)$/i.test(name)) return [FileText, 'var(--text-secondary)'] as const;
  return [name.startsWith('.') ? Settings2 : File, 'var(--text-muted)'] as const;
}

export function WorkspaceFileIcon({ path }: { path: string }) {
  const [Icon, color] = fileIcon(path.slice(path.lastIndexOf('/') + 1));
  return <Icon size={15} color={color} aria-hidden="true" />;
}
