'use strict';
/** 精靈產生的 SQL 與 DBML（需要資料庫） */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const { start, skip, sleep, user } = require('./helpers/backend');

test('精靈、DBML（Oracle）', { skip }, async (t) => {
  const b = await start(t);
  const { T, owner, connect, exec, call } = b;
  await t.test('精靈 → 執行 → DBML', async () => {
      const sid = await connect();
      const col = (name, type, x = {}) => ({ name, type, nullable: true, default: '', comment: '', ...x });
      const make = async (kind, spec) => exec(sid, (await call('tools.build', { kind, spec })).sql);
      await make('createTable', { name: `${T}_P`, comment: '主檔', columns: [col('id', 'NUMBER', { pk: true, identity: true }), col('old', 'VARCHAR2(10)'), col('gone', 'DATE')] });
      const info = await b.call('tools.table', { sid, owner, name: `${T}_P` });
      const edit = info.columns.map((c) => ({ ...c, orig: c.name }));
      edit[1] = { ...edit[1], name: 'name', type: 'VARCHAR2(100 CHAR)', default: "'無'", comment: '名稱' };
      edit[2].drop = true;
      edit.push(col('updated', 'DATE'));
      await make('alterTable', { table: `${T}_P`, comment: '主檔', original: info, columns: edit });
      const after = await b.call('tools.table', { sid, owner, name: `${T}_P` });
      assert.deepEqual(after.columns.map((c) => [c.name, c.type, c.default]), [['ID', 'NUMBER', ''], ['NAME', 'VARCHAR2(100 CHAR)', "'無'"], ['UPDATED', 'DATE', '']]);
      assert.equal((await call('tools.build', { kind: 'alterTable', spec: { table: `${T}_P`, comment: '主檔', original: after, columns: after.columns.map((c) => ({ ...c, orig: c.name })) } })).sql, '');
      await make('createIndex', { table: `${T}_P`, columns: [{ name: 'NAME' }] });
      const trg = await make('createTrigger', { name: `${T}_TR`, table: `${T}_P`, timing: 'BEFORE', events: ['INSERT'], row: true, body: ':NEW.updated := NVL(:NEW.updated, SYSDATE);' });
      assert.deepEqual(trg[0].compileErrors, []);
      await make('createView', { name: `${T}_V`, query: `SELECT id, name FROM ${T}_P;`, option: 'readonly', comment: '檢視' });
      assert.deepEqual(await b.call('tools.viewText', { sid, owner, name: `${T}_V` }), { query: `SELECT id, name FROM ${T}_P`, option: 'readonly', comment: '檢視' });
      assert.equal((await b.call('tools.testQuery', { sid, query: `SELECT * FROM ${T}_V` })).columns.length, 2);

      await exec(sid, `CREATE TABLE ${T}_C (id NUMBER PRIMARY KEY, pid NUMBER REFERENCES ${T}_P);`);
      const tables = [`${T}_C`, `${T}_P`];
      const { dbml } = await b.call('tools.dbml', { sid, owner, tables });
      assert.match(dbml, new RegExp(`"${T}_C"\\."PID" > "${T}_P"\\."ID"`));
      assert.match(dbml, /"ID" NUMBER \[pk, increment, not null\]/);
      if (process.env.DBML_OUT) fs.writeFileSync(process.env.DBML_OUT, dbml);

      await b.call('disconnect', sid);
    });
});
