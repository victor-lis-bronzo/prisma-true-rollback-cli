import { describe, expect, it } from 'vitest';

import { splitStatements } from '../../src/sql/split-statements.js';

describe('splitStatements', () => {
  it('splits on ; and drops blank fragments', () => {
    expect(splitStatements('A;; B ;\n')).toEqual(['A', 'B']);
  });

  it('strips line and block comments, even with ; inside them', () => {
    expect(splitStatements('-- x; y\nSELECT 1; /* a; b */ SELECT 2')).toEqual(['SELECT 1', 'SELECT 2']);
  });

  it("keeps ; and -- inside single-quoted strings, with '' escapes", () => {
    expect(splitStatements("SET d = 'a;b -- c'; SELECT 'it''s; fine'")).toEqual([
      "SET d = 'a;b -- c'",
      "SELECT 'it''s; fine'",
    ]);
  });

  it('keeps ; inside quoted identifiers', () => {
    expect(splitStatements('SELECT "a;b", `c;d`, [e;f]; SELECT 2')).toEqual(['SELECT "a;b", `c;d`, [e;f]', 'SELECT 2']);
  });

  it("honours backslash escapes only in E'...' strings", () => {
    expect(splitStatements("SELECT E'it\\'s; ok'; SELECT 2")).toEqual(["SELECT E'it\\'s; ok'", 'SELECT 2']);
    // a plain string ends at the first quote: the backslash is an ordinary char
    expect(splitStatements("SELECT 'a\\'; SELECT 2")).toEqual(["SELECT 'a\\'", 'SELECT 2']);
  });

  it('keeps dollar-quoted bodies intact', () => {
    const fn = 'CREATE FUNCTION f() RETURNS int AS $$ BEGIN RETURN 1; END; $$ LANGUAGE plpgsql';
    expect(splitStatements(`${fn}; SELECT 2`)).toEqual([fn, 'SELECT 2']);
    const tagged = "DO $body$ BEGIN RAISE NOTICE '$$;'; END $body$";
    expect(splitStatements(`${tagged}; SELECT 3`)).toEqual([tagged, 'SELECT 3']);
  });

  it('does not treat parameters or identifiers with $ as dollar quotes', () => {
    expect(splitStatements('SELECT $1; SELECT a$b$c; SELECT 3')).toEqual(['SELECT $1', 'SELECT a$b$c', 'SELECT 3']);
  });

  it('tolerates unterminated strings and comments without hanging', () => {
    expect(splitStatements("SELECT 'oops; more")).toEqual(["SELECT 'oops; more"]);
    expect(splitStatements('SELECT 1; /* never closed; SELECT 2')).toEqual(['SELECT 1']);
  });

  it('returns nothing for comment-only or empty input', () => {
    expect(splitStatements('-- just a comment\n/* and a block */')).toEqual([]);
    expect(splitStatements('   \n ')).toEqual([]);
  });
});
