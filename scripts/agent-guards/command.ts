import { resolve } from 'node:path';
import { policyReason, protection } from './lint-policy';

// Check the submitted text only. Never evaluate shell input in a hook.
function skipsChecks(command: string) {
  const literal = command.replace(/\\\r?\n|['"]|\\(?=\S)/g, '');
  if (/\bLEFTHOOK(?:=(?:0|false)\b|_(?:EXCLUDE|CONFIG|SKIP|EXCLUDE_TAGS)=)/i.test(literal))
    return true;
  if (/\b(?:core\.hooksPath=|GIT_CONFIG_KEY_\d+=core\.hooksPath\b)/i.test(literal)) return true;
  const options = literal.match(/(?<![\w.-])--no-v[\w.-]*/g) ?? [];
  if (options.some((option) => '--no-verify'.startsWith(option))) return true;

  return literal.split(/[|;&\n]/).some((part) => {
    if (!/\bgit\s/.test(part)) return false;
    if (/\bconfig\b.*\bcore\.hooksPath\b/i.test(part)) {
      return (
        !/\bconfig\s+(?:--get\b|get\b)|\bcore\.hooksPath\s*$/i.test(part) ||
        /(?:--unset|unset\s)/.test(part)
      );
    }
    return /\bcommit\b.*?\s-[aepioqsvz]*n/.test(part.split(/\s--\s/)[0]);
  });
}

function readOnly(command: string) {
  const plain = command
    .replace(/'[^']*'|"[^"$`\\]*"/g, (quoted) =>
      quoted.slice(1, -1).replace(/[;&|<>$`\\()\n]/g, ' ')
    )
    .replace(/(?:^|\s)(?:[012]?>>?\s*\/dev\/null|[012]?>&[012])(?=$|[\s|;&])/g, ' ');
  if (/[$`()\\<>'"]|&(?!&)/.test(plain.replaceAll('&&', ';'))) return false;
  if (
    /\s(?:--(?:pre|hostname-bin|output|ext-diff|textconv|open-files-in-pager|compress-program|temporary-directory)\b|-O)/.test(
      plain
    )
  )
    return false;
  return plain.split(/&&|\|\||[;|\r\n]/).every((part) => {
    const segment = part.trim();
    if (!segment) return true;
    if (/^sort\s.*?-[a-zA-Z]*[oT]/.test(segment)) return false;
    return (
      /^(?:cat|cd|ls|head|tail|grep|rg|nl|stat|wc|sort|jq|pwd|echo|printf|true|git\s+(?:diff|grep|status|log|show|blame|ls-files))(\s|$)/.test(
        segment
      ) ||
      /^bun (?:test tests\/agent-guards\.test\.ts|scripts\/check-suppressions\.ts)$/.test(segment)
    );
  });
}

export function blockedCommand(command: string, cwd: string, isCode: boolean) {
  if (skipsChecks(command)) return 'Keep Git hooks enabled and fix the failing check.';
  if (!isCode && readOnly(command)) return;
  const words = command
    .replace(/['"]/g, '')
    .replaceAll('\\', '/')
    .split(/[\s`<>=;|&():,[\]{}]+/);
  if (words.some((word) => word && protection(resolve(cwd, word)))) {
    return policyReason;
  }
}
