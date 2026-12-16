import { execFileSync } from 'node:child_process';
import { lstatSync, readFileSync } from 'node:fs';
import ts from 'typescript';

// Knip treats public, beta and alias tags as exemptions for unused exports.
const directive =
  /\bbiome-ignore(?:-all|-start|-end)?\b|@ts-(?:ignore|expect-error|nocheck)|@(?:public|beta|alias)\b|\b(?:eslint|stylelint|oxlint)-disable(?:-next-line|-line)?\b|\b(?:prettier|knip)-ignore\b/i;

function report(path: string, source: string, offset: number, name: string) {
  const line = source.slice(0, offset).split(/\r\n?|\n/).length;
  console.error(`${path}:${line}  Forbidden suppression ${name}. Fix the diagnostic instead.`);
  process.exitCode = 1;
}

function checkComments(path: string, source: string) {
  if (!directive.test(source)) return;
  const directives = new RegExp(directive, 'gi');
  const check = (comment: string, offset: number) => {
    for (const match of comment.matchAll(directives)) {
      report(path, source, offset + match.index, match[0]);
    }
  };

  if (path.endsWith('.css') || path.endsWith('.html')) {
    const tokens = path.endsWith('.css')
      ? /"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|(\/\*[\s\S]*?\*\/)/g
      : /(<!--[\s\S]*?-->)/g;
    for (const match of source.matchAll(tokens)) {
      if (match[1]) check(match[1], match.index);
    }
    return;
  }

  // Inspect the trivia preceding each token, including EOF. String literals,
  // regular expressions and JSX text may contain examples of directives.
  const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest);
  function visit(node: ts.Node) {
    if (ts.isToken(node)) {
      check(source.slice(node.pos, node.getStart(file)), node.pos);
      return;
    }
    node.getChildren(file).forEach(visit);
  }
  visit(file);
}

function checkRust(path: string, source: string) {
  // Keep offsets intact across multi-line attributes and conditional cfg_attr.
  const code = source.replace(
    /\/\/[^\n]*|\/\*[\s\S]*?\*\/|r(#*)"[\s\S]*?"\1|'(?:\\.|[^'\\])'|"(?:\\[\s\S]|[^"\\])*"/g,
    (text) => ' '.repeat(text.length)
  );
  for (const attribute of code.matchAll(/#\s*!?\s*\[[^\]]*\]/g)) {
    const suppression =
      /\b(?:allow|expect)(?=\s*\()|\brustfmt(?:\s*::\s*|_)skip\b|\bclippy\s*::\s*cognitive_complexity(?=\s*=)/g;
    for (const match of attribute[0].matchAll(suppression)) {
      report(path, source, attribute.index + match.index, match[0].trim());
    }
  }
}

const paths = execFileSync(
  'git',
  ['ls-files', '-z', '--cached', '--others', '--exclude-standard'],
  {
    encoding: 'utf8',
  }
);
for (const path of paths.split('\0')) {
  if (!/\.(?:[cm]?[jt]s|[jt]sx|css|html|jsonc?|rs)$/.test(path)) continue;
  // Git also lists locally deleted paths. Never follow a symlink outside the checkout.
  if (!lstatSync(path, { throwIfNoEntry: false })?.isFile()) continue;
  const source = readFileSync(path, 'utf8');
  if (path.endsWith('.rs')) checkRust(path, source);
  else checkComments(path, source);
}
