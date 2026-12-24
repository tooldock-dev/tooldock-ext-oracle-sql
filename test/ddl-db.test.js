'use strict';
/**
 * 逆向工程往返測試：建立物件 → 產生 DDL → 刪除 → 執行產生的 DDL → 再產生一次，兩次結果必須相同。
 * 環境變數與 test/oracle.test.js 相同，沒有設定時略過。物件名稱以 TDX_D_ 開頭，結束時刪除。
 * 測試帳號需要 CREATE TABLE / VIEW / SEQUENCE / TRIGGER / PROCEDURE / TYPE / SYNONYM / MATERIALIZED VIEW 權限。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const oracledb = require('oracledb');
const ddl = require('../backend/ddl-export');
const { splitSql } = require('../backend/sql-split');

const { ORACLE_TEST_CONNECT: connectString, ORACLE_TEST_USER: user, ORACLE_TEST_PASSWORD: password } = process.env;
const skip = !(connectString && user && password) && '沒有設定 ORACLE_TEST_CONNECT / ORACLE_TEST_USER / ORACLE_TEST_PASSWORD';

test('產生 DDL 往返', { skip }, async (t) => {
  const conn = await oracledb.getConnection({ user, password, connectString });
  const query = async (sql, binds) => (await conn.execute(sql, binds, { outFormat: oracledb.OUT_FORMAT_OBJECT, maxRows: 0 })).rows;
  const owner = (await query("SELECT SYS_CONTEXT('USERENV','CURRENT_SCHEMA') AS S FROM DUAL", {}))[0].S;
  const P = `TDX_D_${Date.now().toString(36).toUpperCase()}`;
  const mine = async () => (await ddl.listDdlObjects(query, owner)).filter((o) => o.name.startsWith(P));
  const run = async (sql) => { for (const s of splitSql(sql)) await conn.execute(s.sql).catch((e) => { throw new Error(`${e.message}\n${s.sql}`); }); };
  const generate = async (options, objects) => ddl.generateDdl({ conn, query, owner, objects: objects || await mine(), options });
  const dropAll = async () => {
    for (const type of ['MATERIALIZED VIEW', 'VIEW', 'TABLE', 'SYNONYM', 'SEQUENCE', 'PACKAGE', 'FUNCTION', 'TYPE']) {
      for (const o of await mine()) {
        if (o.type === type) await conn.execute(`DROP ${type} "${o.name}"${type === 'TABLE' ? ' CASCADE CONSTRAINTS PURGE' : type === 'TYPE' ? ' FORCE' : ''}`);
      }
    }
  };
  try {
    await run(`
CREATE TYPE ${P}_TY AS OBJECT (x NUMBER, MEMBER FUNCTION f RETURN NUMBER);
/
CREATE TYPE BODY ${P}_TY AS MEMBER FUNCTION f RETURN NUMBER IS BEGIN RETURN 1; END; END;
/
CREATE SEQUENCE ${P}_SEQ;
CREATE TABLE ${P}_A (id NUMBER(10) GENERATED ALWAYS AS IDENTITY CONSTRAINT ${P}_A_PK PRIMARY KEY, b_id NUMBER, "Mixed" VARCHAR2(10 CHAR) DEFAULT 'a;''b' NOT NULL, c CLOB, CONSTRAINT ${P}_CK CHECK (b_id > 0));
CREATE TABLE ${P}_B (id NUMBER, a_id NUMBER REFERENCES ${P}_A (id) ON DELETE CASCADE, k NUMBER, o ${P}_TY);
CREATE INDEX ${P}_IXPK ON ${P}_B (id, k);
ALTER TABLE ${P}_B ADD CONSTRAINT ${P}_B_PK PRIMARY KEY (id) USING INDEX ${P}_IXPK;
ALTER TABLE ${P}_A ADD CONSTRAINT ${P}_FK FOREIGN KEY (b_id) REFERENCES ${P}_B (id);
CREATE INDEX ${P}_FX ON ${P}_B (NVL(k, 0) DESC);
CREATE VIEW ${P}_V2 AS SELECT id, "Mixed" FROM ${P}_A -- 結尾註解
;
CREATE VIEW ${P}_V1 AS SELECT * FROM ${P}_V2;
CREATE MATERIALIZED VIEW ${P}_MV AS SELECT id, b_id FROM ${P}_A;
CREATE SYNONYM ${P}_SY FOR SYS.DUAL;
CREATE PACKAGE ${P}_PK AS PROCEDURE z; END;
/
CREATE PACKAGE BODY ${P}_PK AS
  PROCEDURE z IS BEGIN NULL; END;
END;
/
CREATE TRIGGER ${P}_TR BEFORE INSERT ON ${P}_B FOR EACH ROW BEGIN :NEW.k := 1; END;
/
ALTER TRIGGER ${P}_TR DISABLE;
COMMENT ON TABLE ${P}_A IS '第一行;
it''s';
COMMENT ON COLUMN ${P}_V2.id IS '編號';
`);
    const objects = await mine();
    const first = await generate({ related: true });

    await t.test('列出的物件不含物化檢視表的內部資料表與自動產生的序號', () => {
      assert.deepEqual(objects.filter((o) => o.type === 'TABLE').map((o) => o.name), [`${P}_A`, `${P}_B`]);
      assert.deepEqual([...new Set(objects.map((o) => o.type))], ['TYPE', 'SEQUENCE', 'TABLE', 'SYNONYM', 'VIEW', 'MATERIALIZED VIEW', 'PACKAGE', 'TRIGGER']);
    });

    await t.test('內容：不含來源 schema，保留其他 schema；索引不重複', () => {
      assert.deepEqual(first.failed, []);
      assert.ok(!first.sql.includes(`"${owner}".`));
      assert.match(first.sql, /FOR "SYS"\."DUAL"/);
      assert.equal(first.sql.split(`INDEX "${P}_IXPK" ON`).length, 2);
      assert.equal(splitSql(first.sql).length, first.count);
      assert.doesNotMatch(first.sql, /TABLESPACE/);
    });

    await t.test('選項：schema 名稱與儲存參數；不含相關物件時仍有外鍵', async () => {
      const r = await generate({ schema: true, storage: true, related: false }, [{ type: 'TABLE', name: `${P}_B` }]);
      assert.match(r.sql, new RegExp(`CREATE TABLE "${owner}"\\."${P}_B"`));
      assert.match(r.sql, /TABLESPACE/);
      assert.match(r.sql, /FOREIGN KEY/);
      assert.doesNotMatch(r.sql, /TRIGGER|COMMENT ON|_FX"/);
    });

    await t.test('找不到的物件記在 failed，其他物件照常產生，未提交的交易不受影響', async () => {
      await conn.execute(`INSERT INTO ${P}_A (b_id) VALUES (NULL)`);
      const r = await generate({}, [{ type: 'TABLE', name: `${P}_NONE` }, { type: 'SEQUENCE', name: `${P}_SEQ` }]);
      assert.deepEqual(r.failed.map((f) => f.name), [`${P}_NONE`]);
      assert.match(r.sql, /CREATE SEQUENCE/);
      await conn.rollback();
      assert.equal((await query(`SELECT COUNT(*) AS N FROM ${P}_A`, {}))[0].N, 0);
    });

    await t.test('停止時中止', async () => {
      await assert.rejects(ddl.generateDdl({ conn, query, owner, objects, isCancelled: () => true }), /已停止/);
    });

    await t.test('刪除後執行產生的 DDL，再產生一次結果相同', async () => {
      await dropAll();
      assert.deepEqual(await mine(), []);
      await run(first.sql);
      const second = await generate({ related: true });
      assert.equal(second.sql, first.sql);
      const invalid = await query("SELECT object_name AS N, object_type AS T FROM user_objects WHERE status <> 'VALID' AND object_name LIKE :p || '%'", { p: P });
      // 觸發程序與套件可能要到第一次使用才重新編譯，但不能有編譯錯誤
      const errors = await query("SELECT name AS N, text AS T FROM user_errors WHERE name LIKE :p || '%'", { p: P });
      assert.deepEqual(errors, [], JSON.stringify(invalid));
    });
  } finally {
    await dropAll();
    await conn.close();
  }
});
