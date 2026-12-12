/**
 * SQL statement splitter shared by reverse-SQL generation and compensating
 * recovery (issue #19).
 *
 * Splits a script on `;` while understanding the constructs that may legally
 * contain `;` or comment markers:
 *   - single-quoted strings (`''` escapes; backslash escapes in `E'...'`)
 *   - double-quoted, backtick-quoted and `[bracket]` identifiers
 *   - `-- line` and `/* block *&#47;` comments (stripped from the output)
 *   - PostgreSQL dollar-quoted bodies (`$$ ... $$`, `$tag$ ... $tag$`)
 *
 * Statements are returned trimmed, without the terminating `;`, and with
 * comments removed; blank fragments are dropped.
 */

const IDENT_CHAR = /[A-Za-z0-9_$]/;
const TAG_START = /[A-Za-z_\u0080-￿]/;
const TAG_CHAR = /[A-Za-z0-9_\u0080-￿]/;

/** Return the dollar-quote delimiter (`$$` or `$tag$`) starting at `i`, if any. */
function dollarDelimiter(sql: string, i: number): string | undefined {
  if (sql[i] !== '$') return undefined;
  // `a$b$` is an identifier, and `$1` is a parameter: neither opens a quote.
  const prev = sql[i - 1];
  if (prev !== undefined && IDENT_CHAR.test(prev)) return undefined;
  let j = i + 1;
  if (sql[j] === '$') return '$$';
  if (sql[j] === undefined || !TAG_START.test(sql[j] as string)) return undefined;
  while (sql[j] !== undefined && TAG_CHAR.test(sql[j] as string)) j += 1;
  return sql[j] === '$' ? sql.slice(i, j + 1) : undefined;
}

export function splitStatements(sql: string): string[] {
  const statements: string[] = [];
  let current = '';
  const n = sql.length;
  let i = 0;

  const flush = (): void => {
    const trimmed = current.trim();
    if (trimmed.length > 0) statements.push(trimmed);
    current = '';
  };

  while (i < n) {
    const ch = sql[i] as string;
    const next = sql[i + 1];

    // -- line comment (newline is kept so tokens never fuse)
    if (ch === '-' && next === '-') {
      while (i < n && sql[i] !== '\n') i += 1;
      continue;
    }
    // /* block comment */ (replaced by a space; unterminated eats the rest)
    if (ch === '/' && next === '*') {
      const end = sql.indexOf('*/', i + 2);
      i = end === -1 ? n : end + 2;
      current += ' ';
      continue;
    }
    // 'string' (with '' escapes; backslash escapes only for E'...')
    if (ch === "'") {
      const prev = sql[i - 1];
      const before = sql[i - 2];
      const escapeString =
        (prev === 'E' || prev === 'e') && (before === undefined || !IDENT_CHAR.test(before));
      let j = i + 1;
      while (j < n) {
        if (escapeString && sql[j] === '\\') {
          j += 2;
          continue;
        }
        if (sql[j] === "'") {
          if (sql[j + 1] === "'") {
            j += 2;
            continue;
          }
          break;
        }
        j += 1;
      }
      current += sql.slice(i, Math.min(j + 1, n));
      i = j + 1;
      continue;
    }
    // "identifier" / `identifier` / [identifier]
    if (ch === '"' || ch === '`' || ch === '[') {
      const close = ch === '[' ? ']' : ch;
      let j = i + 1;
      while (j < n) {
        if (sql[j] === close) {
          if (ch !== '[' && sql[j + 1] === close) {
            j += 2;
            continue;
          }
          break;
        }
        j += 1;
      }
      current += sql.slice(i, Math.min(j + 1, n));
      i = j + 1;
      continue;
    }
    // $tag$ ... $tag$
    if (ch === '$') {
      const delimiter = dollarDelimiter(sql, i);
      if (delimiter !== undefined) {
        const end = sql.indexOf(delimiter, i + delimiter.length);
        const stop = end === -1 ? n : end + delimiter.length;
        current += sql.slice(i, stop);
        i = stop;
        continue;
      }
    }
    if (ch === ';') {
      flush();
      i += 1;
      continue;
    }
    current += ch;
    i += 1;
  }
  flush();
  return statements;
}
