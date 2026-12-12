import { describe, expect, it } from 'vitest';

import { quoteIdent, schemaFromUrl } from '../../src/drivers/postgres-driver.js';

describe('schemaFromUrl / quoteIdent (issue #20)', () => {
  it('reads the Prisma ?schema= parameter', () => {
    expect(schemaFromUrl('postgresql://u:p@h:5432/db?schema=app')).toBe('app');
    expect(schemaFromUrl('postgresql://u:p@h/db?connection_limit=5&schema=my%20app')).toBe('my app');
  });

  it('is undefined when absent, empty or unparseable', () => {
    expect(schemaFromUrl('postgresql://u:p@h/db')).toBeUndefined();
    expect(schemaFromUrl('postgresql://u:p@h/db?schema=')).toBeUndefined();
    expect(schemaFromUrl('not a url')).toBeUndefined();
  });

  it('quotes identifiers safely', () => {
    expect(quoteIdent('app')).toBe('"app"');
    expect(quoteIdent('we"ird')).toBe('"we""ird"');
  });
});
