'use strict';
/**
 * 傾印不加 schema 名稱時，只能移除來源 schema：參照其他 schema 的外鍵要保留對方的名稱。
 * 另外需要第二個帳號（ORACLE_TEST_USER2 / ORACLE_TEST_PASSWORD2），沒有設定時略過。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const oracledb = require('oracledb');
const { start, skip, connectString } = require('./helpers/backend');

const { ORACLE_TEST_USER2: user2, ORACLE_TEST_PASSWORD2: password2 } = process.env;

test('傾印：跨 schema 的外鍵（Oracle）', { skip: skip || (!(user2 && password2) && '沒有設定 ORACLE_TEST_USER2 / ORACLE_TEST_PASSWORD2') }, async (t) => {
  const b = await start(t);
  const { T, owner, connect, exec } = b;
  const other = await oracledb.getConnection({ user: user2, password: password2, connectString });
  const owner2 = String(user2).toUpperCase();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oracle-sql-dump-'));
  const sid = await connect();
  try {
    await other.execute(`CREATE TABLE ${T}_R (id NUMBER PRIMARY KEY)`);
    await other.execute(`INSERT INTO ${T}_R VALUES (7)`);
    await other.commit();
    await other.execute(`GRANT REFERENCES, SELECT ON ${T}_R TO ${owner}`);
    // 自己的 schema 也有同名的資料表：名稱弄錯時匯入不會報錯，而是指到錯誤的對象
    await exec(sid, `CREATE TABLE ${T}_R (id NUMBER PRIMARY KEY);
CREATE TABLE ${T}_X (id NUMBER PRIMARY KEY, r NUMBER, own NUMBER, CONSTRAINT ${T}_FK FOREIGN KEY (r) REFERENCES ${owner2}.${T}_R (id), CONSTRAINT ${T}_FO FOREIGN KEY (own) REFERENCES ${T}_R (id));
CREATE OR REPLACE TRIGGER ${T}_TR BEFORE INSERT ON ${T}_X FOR EACH ROW
BEGIN
  NULL;
END;
/
ALTER TRIGGER ${T}_TR DISABLE;
INSERT INTO ${T}_R VALUES (1);
INSERT INTO ${T}_X VALUES (1, 7, 1);
COMMIT;`);
    b.box.savePath = path.join(dir, 'a.sql');
    await b.call('tools.dump', { sid, owner, tables: [`${T}_R`, `${T}_X`], structure: true, data: true, schemaPrefix: false });
    const sql = fs.readFileSync(b.box.savePath, 'utf8');
    assert.ok(!sql.includes(`"${owner}".`), sql);
    assert.match(sql, new RegExp(`REFERENCES "${owner2}"\\."${T}_R"`));
    await exec(sid, `DROP TABLE ${T}_X PURGE;\nDROP TABLE ${T}_R PURGE;`);
    await exec(sid, sql);
    const [fk, trg] = await exec(sid, `SELECT constraint_name, r_owner FROM user_constraints WHERE table_name = '${T}_X' AND constraint_type = 'R' ORDER BY 1;
SELECT status FROM user_triggers WHERE trigger_name = '${T}_TR';`);
    assert.deepEqual(fk.rows, [[`${T}_FK`, owner2], [`${T}_FO`, owner]]);
    assert.deepEqual(trg.rows, [['DISABLED']]);

    await b.call('tools.dump', { sid, owner, tables: [`${T}_X`], structure: true, data: false, schemaPrefix: true });
    assert.match(fs.readFileSync(b.box.savePath, 'utf8'), new RegExp(`CREATE TABLE "${owner}"\\."${T}_X"`));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    await exec(sid, `DROP TABLE ${T}_X PURGE;`).catch(() => {});
    await other.execute(`DROP TABLE ${T}_R CASCADE CONSTRAINTS PURGE`).catch(() => {});
    await other.close();
  }
});
