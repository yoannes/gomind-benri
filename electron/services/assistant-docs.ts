import fs from 'node:fs';
import path from 'node:path';
import {
  type AssistantManualContent,
  type AssistantManualDoc,
  isSafeManualFile,
} from '../../src/shared/assistant';

const MAX_DOC_BYTES = 256 * 1024;

const PREFERRED_DOC_ORDER = [
  'INDEX.md',
  'getting-started.md',
  'projects.md',
  'shared-relay.md',
  'ai-providers.md',
  'gomind.md',
  'workspaces-and-skills.md',
  'autopilot-and-code-rules.md',
  'cli.md',
  'troubleshooting.md',
];

function extractTitleAndSummary(
  file: string,
  markdown: string
): { title: string; summary: string } {
  const lines = markdown.split(/\r?\n/);
  const heading = lines.find((line) => /^#\s+/.test(line.trim()));
  const title = heading ? heading.replace(/^#\s+/, '').trim() : file.replace(/\.md$/i, '');
  const summaryLine = lines.find((line) => {
    const t = line.trim();
    return (
      t.length > 0 &&
      !t.startsWith('#') &&
      !t.startsWith('|') &&
      !t.startsWith('>') &&
      !t.startsWith('```') &&
      !t.startsWith('---')
    );
  });
  const summary = (summaryLine ?? '').replace(/\[([^\]]+)\]\([^)]+\)/g, '$1').slice(0, 160);
  return { title, summary };
}

function hasMarkdownFiles(dir: string): boolean {
  try {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    return entries.some((entry) => entry.isFile() && entry.name.endsWith('.md'));
  } catch {
    return false;
  }
}

/** Resolves the bundled or checkout `docs/` directory on disk. */
export function resolveAssistantDocsDir(extraCandidates: string[] = []): string | null {
  const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  const candidates = [
    ...extraCandidates,
    ...(resourcesPath ? [path.join(resourcesPath, 'docs')] : []),
    path.resolve(__dirname, '../../../docs'),
    path.resolve(__dirname, '../../docs'),
    path.resolve(process.cwd(), 'docs'),
  ];
  for (const candidate of candidates) {
    if (!candidate) continue;
    try {
      const real = fs.realpathSync(candidate);
      if (fs.statSync(real).isDirectory() && hasMarkdownFiles(real)) return real;
    } catch {
      // Try next location.
    }
  }
  return null;
}

function safeResolveDocPath(docsDir: string, file: string): string | null {
  if (!isSafeManualFile(file)) return null;
  try {
    const realRoot = fs.realpathSync(docsDir);
    const joined = path.resolve(realRoot, file);
    const realFile = fs.realpathSync(joined);
    if (!realFile.startsWith(`${realRoot}${path.sep}`)) return null;
    const stat = fs.statSync(realFile);
    if (!stat.isFile() || stat.size > MAX_DOC_BYTES) return null;
    return realFile;
  } catch {
    return null;
  }
}

function sortDocs(docs: AssistantManualDoc[]): AssistantManualDoc[] {
  return docs.sort((a, b) => {
    const ai = PREFERRED_DOC_ORDER.indexOf(a.file);
    const bi = PREFERRED_DOC_ORDER.indexOf(b.file);
    if (ai !== -1 && bi !== -1) return ai - bi;
    if (ai !== -1) return -1;
    if (bi !== -1) return 1;
    return a.file.localeCompare(b.file);
  });
}

/** Lists readable Markdown manual pages inside the resolved `docs/` folder. */
export function listAssistantDocs(docsDir: string | null): AssistantManualDoc[] {
  if (!docsDir) return [];
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(docsDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const docs: AssistantManualDoc[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || !isSafeManualFile(entry.name)) continue;
    const resolved = safeResolveDocPath(docsDir, entry.name);
    if (!resolved) continue;
    try {
      const markdown = fs.readFileSync(resolved, 'utf8');
      const { title, summary } = extractTitleAndSummary(entry.name, markdown);
      docs.push({ file: entry.name, title, summary });
    } catch {
      // Skip unreadable doc file.
    }
  }
  return sortDocs(docs);
}

/** Reads one validated Markdown manual page from `docs/`, blocking path traversal and symlink escapes. */
export function readAssistantDoc(
  docsDir: string | null,
  file: string
): AssistantManualContent | null {
  if (!docsDir) return null;
  const resolved = safeResolveDocPath(docsDir, file);
  if (!resolved) return null;
  try {
    const markdown = fs.readFileSync(resolved, 'utf8');
    const { title } = extractTitleAndSummary(file, markdown);
    return { file, title, markdown };
  } catch {
    return null;
  }
}
