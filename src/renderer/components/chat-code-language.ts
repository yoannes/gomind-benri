const signatures: [RegExp, string][] = [
  [/^(?:\[\s*)?\{\s*"[^"]+"\s*:/, 'json'],
  [/^(?:<!doctype html|<html\b)/i, 'html'],
  [/^#!.*\b(?:ba|z)?sh\b/, 'shell'],
  [/^(?:#!.*\bpython3?\b|(?:async )?def \w+\(|from [\w.]+ import |print\()/, 'python'],
  [/^(?:pub )?(?:async )?fn \w+\(/, 'rust'],
  [/^(?:export )?(?:interface \w+|type \w+\s*=|(?:const|let) \w+:\s)/, 'typescript'],
  [
    /^(?:export )?(?:(?:const|let|var) \w+\s*=|(?:async )?function \w+\(|console\.log\()/,
    'javascript',
  ],
];

export function codeLanguage(className: string | undefined, text: string) {
  // An explicit fence always wins, even when it requests unhighlighted text.
  if (className) {
    const tag = /^language-([\w.+#-]{1,32})$/.exec(className)?.[1] ?? '';
    return /^(?:text|txt|plain|plaintext)$/i.test(tag) ? '' : tag;
  }

  // Limit guessing to the start of a block, which may still be streaming.
  const sample = text.slice(0, 2048).trimStart();
  for (const [pattern, language] of signatures) {
    if (pattern.test(sample)) return language;
  }
  if ((sample.match(/^[ \t]*(?:- )?[\w.-]+:(?=[ \t]|$)/gm)?.length ?? 0) >= 2) return 'yaml';
  return '';
}
