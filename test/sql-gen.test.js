'use strict';
/** 產生 SQL 指令與判斷單一資料表（backend/sql-gen.js，不需要資料庫） */
const test = require('node:test');
const assert = require('node:assert/strict');
const { literal, generateSql, parseSingleTable, guessTable, buildEditQuery, buildChanges, parseTableName, quoteIdent } = require('../backend/sql-gen');

test('字面值：跳脫、換行、日期、數字、NULL', () => {
  assert.equal(literal("O'Neil", 'VARCHAR2'), "'O''Neil'");
  assert.equal(literal('', 'VARCHAR2'), 'NULL');
  assert.equal(literal('a;\n\nb', 'VARCHAR2'), "'a;' || CHR(10) || CHR(10) || 'b'");
  assert.equal(literal('中', 'NVARCHAR2'), "N'中'");
  assert.equal(literal('12345678901234567890.12', 'NUMBER'), '12345678901234567890.12');
  assert.equal(literal(1.5, 'BINARY_DOUBLE'), '1.5d');
  assert.equal(literal('2026-02-28 00:00:00', 'DATE'), "TO_DATE('2026-02-28', 'YYYY-MM-DD')");
  assert.equal(literal('2026-02-28 08:05', 'DATE'), "TO_DATE('2026-02-28 08:05:00', 'YYYY-MM-DD HH24:MI:SS')");
  assert.equal(literal('2026-02-28 08:05:09.120', 'TIMESTAMP(6)'), "TO_TIMESTAMP('2026-02-28 08:05:09.120', 'YYYY-MM-DD HH24:MI:SS.FF')");
  assert.equal(literal('2026-02-28 08:05:09 +0800', 'TIMESTAMP(6) WITH TIME ZONE'), "TO_TIMESTAMP_TZ('2026-02-28 08:05:09 +08:00', 'YYYY-MM-DD HH24:MI:SS TZH:TZM')");
  assert.equal(literal('0x0A0B', 'RAW'), "HEXTORAW('0A0B')");
  assert.match(literal('字'.repeat(1500), 'CLOB'), /^TO_CLOB\('字{1000}'\) \|\| TO_CLOB\('字{500}'\)$/);
});

test('字面值：格式不正確時拒絕，不會夾帶其他 SQL', () => {
  for (const [v, t] of [['1 OR 1=1', 'NUMBER'], ['2026-02-30', 'DATE'], ["2026-01-01' OR '1'='1", 'DATE'], ['xyz', 'RAW'], ['<BLOB 99 bytes>', 'BLOB'], ['maybe', 'BOOLEAN'], ['1', 'INTERVAL DAY TO SECOND']]) {
    assert.throws(() => literal(v, t), undefined, `${t} ${v}`);
  }
});

test('名稱：保留字、小寫、schema', () => {
  assert.equal(quoteIdent('DATE'), '"DATE"');
  assert.equal(quoteIdent('Name'), '"Name"');
  assert.deepEqual(parseTableName('hr."Emp"'), { owner: 'HR', name: 'Emp', sql: 'HR."Emp"' });
  assert.throws(() => parseTableName('emp; DROP TABLE emp'));
  assert.throws(() => parseTableName('emp@remote'));
});

const columns = [{ name: 'ID', type: 'NUMBER' }, { name: 'NAME', type: 'VARCHAR2' }, { name: 'DATE', type: 'DATE' }, { name: 'DOC', type: 'BLOB' }];
const rows = [[1, "A'b", '2026-01-02 00:00:00', null], [2, null, null, '<BLOB 99 bytes>']];
const gen = (kind, extra) => generateSql({ kind, table: 'emp', columns, rows, use: [0, 1, 2, 3], keys: [0], ...extra });

test('SELECT：單一欄位用 IN，多欄位用 OR，NULL 用 IS NULL', () => {
  assert.equal(gen('select').sql, 'SELECT *\nFROM EMP\nWHERE ID IN (1, 2);\n');
  assert.equal(gen('select', { keys: [1] }).sql, "SELECT *\nFROM EMP\nWHERE NAME = 'A''b'\n   OR NAME IS NULL;\n");
  assert.equal(gen('select', { keys: [0, 1] }).sql, "SELECT *\nFROM EMP\nWHERE (ID = 1 AND NAME = 'A''b')\n   OR (ID = 2 AND NAME IS NULL);\n");
  const many = generateSql({ kind: 'select', table: 'emp', columns, rows: Array.from({ length: 1001 }, (_, i) => [i]), use: [], keys: [0] }).sql;
  assert.equal(many.match(/ID IN \(|ID = 1000/g)?.length, 2);
});

test('INSERT：每列一個完整指令；無法還原的值改為 NULL 並警告', () => {
  const r = gen('insert');
  assert.equal(r.count, 2);
  assert.equal(r.sql, `INSERT INTO EMP (ID, NAME, "DATE", DOC) VALUES (1, 'A''b', TO_DATE('2026-01-02', 'YYYY-MM-DD'), NULL);
INSERT INTO EMP (ID, NAME, "DATE", DOC) VALUES (2, NULL, NULL, NULL);\n`);
  assert.match(r.warnings.join(), /DOC/);
});

test('DELETE：每列一個指令，重複的條件合併；不能比較的欄位拒絕', () => {
  assert.equal(gen('delete').sql, 'DELETE FROM EMP WHERE ID = 1;\nDELETE FROM EMP WHERE ID = 2;\n');
  assert.equal(gen('delete', { rows: [rows[0], rows[0]] }).count, 1);
  assert.throws(() => gen('delete', { keys: [] }), /條件欄位/);
  assert.throws(() => gen('delete', { keys: [3] }), /不能當成條件/);
});

test('單一資料表的判斷', () => {
  assert.deepEqual(parseSingleTable("SELECT * FROM hr.emp e WHERE e.name = 'GROUP BY' ORDER BY 1"), { table: 'hr.emp', alias: 'e', tail: "WHERE e.name = 'GROUP BY' ORDER BY 1" });
  assert.deepEqual(parseSingleTable('select id, name n from emp;'), { table: 'emp', alias: '', tail: '' });
  assert.deepEqual(parseSingleTable('SELECT /* x */ * FROM "My Emp" -- 註解\nWHERE id IN (SELECT id FROM b GROUP BY id)'), { table: '"My Emp"', alias: '', tail: 'WHERE id IN (SELECT id FROM b GROUP BY id)' });
  assert.ok(parseSingleTable("SELECT * FROM emp WHERE q = q'[it's]' AND model = 1"));
  for (const sql of [
    'SELECT * FROM a, b', 'SELECT * FROM a JOIN b ON a.id = b.id', 'SELECT * FROM a x LEFT JOIN b ON 1 = 1', 'SELECT * FROM a NATURAL JOIN b',
    'SELECT DISTINCT id FROM a', 'SELECT COUNT(*) FROM a', 'SELECT id FROM a GROUP BY id', 'SELECT * FROM a UNION ALL SELECT * FROM b',
    'SELECT * FROM a WHERE 1 = 1 MINUS SELECT * FROM b', 'SELECT * FROM (SELECT * FROM a)', 'SELECT * FROM a@db', 'SELECT * FROM a FOR UPDATE',
    'WITH x AS (SELECT 1 FROM dual) SELECT * FROM x', 'SELECT SYSDATE FROM DUAL', 'SELECT id FROM a ORDER BY 1', 'UPDATE a SET b = 1',
  ]) assert.equal(parseSingleTable(sql), null, sql);
});

test('猜測資料表名稱', () => {
  assert.equal(guessTable("SELECT ' FROM x', (SELECT 1 FROM y) FROM hr.emp e JOIN dept d ON 1 = 1"), 'hr.emp');
  assert.equal(guessTable('SELECT 1 FROM DUAL'), '');
});

test('編輯查詢：帶 ROWID；條件不能夾帶其他資料表或指令', () => {
  assert.equal(buildEditQuery({ table: 'emp', alias: 'e', tail: 'WHERE e.id = 1' }), 'SELECT e.*, e.ROWID AS TDX_ROWID\nFROM EMP e\nWHERE e.id = 1');
  assert.equal(buildEditQuery({ table: 'hr.emp' }), 'SELECT HR.EMP.*, HR.EMP.ROWID AS TDX_ROWID\nFROM HR.EMP');
  for (const tail of [', dept', 'id = 1', 'WHERE 1 = 1 UNION SELECT * FROM b', 'WHERE 1 = 1; DELETE FROM emp']) assert.throws(() => buildEditQuery({ table: 'emp', tail }), undefined, tail);
});

test('編輯的變更：刪除、更新以 ROWID 指定，順序為刪除 → 更新 → 新增', () => {
  const list = buildChanges('emp', columns, {
    inserts: [{ values: { ID: '3', NAME: "x'y" } }],
    updates: [{ rowid: 'AAAR3sAAEAAAACXAAB', values: { NAME: null, DATE: '2026-03-04' } }],
    deletes: ['AAAR3sAAEAAAACXAAA'],
  });
  assert.deepEqual(list.map((x) => x.sql), [
    "DELETE FROM EMP WHERE ROWID = 'AAAR3sAAEAAAACXAAA'",
    `UPDATE EMP SET NAME = NULL, "DATE" = TO_DATE('2026-03-04', 'YYYY-MM-DD') WHERE ROWID = 'AAAR3sAAEAAAACXAAB'`,
    "INSERT INTO EMP (ID, NAME) VALUES (3, 'x''y')",
  ]);
  const only = (c) => () => buildChanges('emp', columns, { deletes: [], updates: [], inserts: [], ...c });
  assert.throws(only({ deletes: ["A' OR '1'='1"] }), /ROWID/);
  assert.throws(only({ inserts: [{ values: { ID: 'abc' } }] }), /欄位 ID：不是有效的數字/);
  assert.throws(only({ inserts: [{ values: { NOPE: '1' } }] }), /沒有欄位 NOPE/);
  assert.throws(only({ inserts: [{ values: {} }] }), /沒有填寫/);
  assert.throws(only({}), /沒有要儲存/);
});
