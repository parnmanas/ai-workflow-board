// @requires-db postgres
// Before synchronize sets NOT NULL, rows that would violate it are repaired. Columns the database already protects must
// be left alone: looking through every one of them read each table dozens of times on every start.
import test from 'node:test';
import assert from 'node:assert/strict';

test('pre-sync repairs NULLs only where the database still accepts them', {
  skip: process.env.DB_TYPE !== 'postgres' ? 'requires DB_TYPE=postgres (isolated CI Postgres database)' : false,
}, async () => {
  const { Client } = await import('pg');
  await import('../dist/entities/index.js');
  const { preSyncPostgres } = await import('../dist/database/pre-sync-postgres.js');
  const db = new Client({
    host: process.env.DB_HOST || 'localhost', port: Number(process.env.DB_PORT || 5432),
    user: process.env.DB_USER || 'postgres', password: process.env.DB_PASS || '', database: process.env.DB_NAME || 'ai_workflow',
  });
  const schema = `qa_presync_nulls_${process.pid}`;
  const previousSchema = process.env.DB_SCHEMA;
  const id = (n) => `00000000-0000-4000-8000-00000000000${n}`;
  await db.connect();
  try {
    await db.query(`CREATE SCHEMA "${schema}"`);
    await db.query(`SET search_path = "${schema}"`);
    // `name` has no default in the entity, `scope` defaults to 'full'. The other declared columns do not exist yet.
    await db.query('CREATE TABLE api_keys (id uuid PRIMARY KEY, name varchar, scope varchar)');
    await db.query('INSERT INTO api_keys VALUES ($1, $2, $3), ($4, NULL, $5), ($6, $7, NULL)',
      [id(1), 'complete', 'read', id(2), 'full', id(3), 'no scope']);
    // A statement trigger fires even when no row matches, so any look through this table fails the run.
    await db.query('CREATE TABLE accounts (id uuid PRIMARY KEY, name varchar NOT NULL)');
    await db.query('INSERT INTO accounts VALUES ($1, $2)', [id(4), 'protected']);
    await db.query(`CREATE FUNCTION refuse() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'searched a protected column'; END $$`);
    await db.query('CREATE TRIGGER untouched BEFORE UPDATE OR DELETE ON accounts FOR EACH STATEMENT EXECUTE FUNCTION refuse()');

    process.env.DB_SCHEMA = schema;
    await preSyncPostgres();

    assert.deepEqual((await db.query('SELECT id, name, scope FROM api_keys ORDER BY id')).rows, [
      { id: id(1), name: 'complete', scope: 'read' },
      { id: id(3), name: 'no scope', scope: 'full' },
    ], 'a missing default is filled in, a row without its required name is removed, the rest is untouched');
    assert.equal((await db.query('SELECT count(*)::int AS n FROM accounts')).rows[0].n, 1);
  } finally {
    if (previousSchema === undefined) delete process.env.DB_SCHEMA;
    else process.env.DB_SCHEMA = previousSchema;
    await db.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await db.end();
  }
});
