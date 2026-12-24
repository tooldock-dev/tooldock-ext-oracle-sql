// @ts-check
'use strict';
/**
 * 逆向工程：由資料庫現有的物件產生 CREATE 指令（DDL），使用 Oracle 內建的 DBMS_METADATA。
 *
 * - 以 OPEN / ADD_TRANSFORM 的 handle 設定輸出格式，不改 SESSION_TRANSFORM，
 *   所以不影響使用者自己在同一條連線上執行的 DBMS_METADATA.GET_DDL。
 * - 只讀取資料字典，不會提交或回復使用者的交易。
 * - 外鍵、索引、觸發程序等與資料表分開輸出，排在全部物件之後，互相參照的資料表也能依序建立。
 */
const oracledb = require('oracledb');

/** @typedef {{ type: string, name: string }} DdlObject */
/** @typedef {{ schema?: boolean, storage?: boolean, related?: boolean, grants?: boolean }} DdlOptions */
/** @typedef {(sql: string, binds: Record<string, any>) => Promise<any[]>} Query */

/** 可以產生的物件類型（ALL_OBJECTS.OBJECT_TYPE），依輸出順序排列 */
const TYPES = ['TYPE', 'SEQUENCE', 'TABLE', 'SYNONYM', 'FUNCTION', 'VIEW', 'MATERIALIZED VIEW', 'PACKAGE', 'PROCEDURE', 'TRIGGER'];

/* ───────────────────────── 文字處理（純函式） ───────────────────────── */

const TOKEN = /'(?:[^']|'')*'|--[^\n]*|\/\*[\s\S]*?\*\/|"[^"]*"(?:\s*\.)?/g;
const PLSQL = /^CREATE\s+(OR\s+REPLACE\s+)?((NON)?EDITIONABLE\s+)?(FUNCTION|PROCEDURE|PACKAGE|TRIGGER|TYPE)\b/i;
/** 名稱後面接著使用者自己寫的程式碼或查詢：只改名稱本身，內文保持原樣 */
const HAS_BODY = /^CREATE\s+(OR\s+REPLACE\s+)?(FORCE\s+|NO\s+FORCE\s+)?((NON)?EDITIONABLE\s+)?(FUNCTION|PROCEDURE|PACKAGE|TRIGGER|TYPE|VIEW|MATERIALIZED\s+VIEW)\b|^ALTER\s+TRIGGER\b/i;

/**
 * 移除來源 schema 的名稱，其他 schema 的保留。
 * 不用 DBMS_METADATA 的 EMIT_SCHEMA = FALSE：它連其他 schema 也會移除，同義詞與外鍵會指到錯誤的物件。
 * @param {string} sql @param {string} owner
 */
function stripSchema(sql, owner) {
  const prefix = `"${owner}"`;
  let left = HAS_BODY.test(sql) ? 1 : Infinity;
  return sql.replace(TOKEN, (m) => {
    if (left <= 0 || !m.endsWith('.') || m.slice(0, -1).trimEnd() !== prefix) return m;
    left--;
    return '';
  });
}

/** 加上結尾符號：PL/SQL 用單獨一行的 /，其他用 ; @param {string} sql */
function terminate(sql) {
  const s = sql.trim();
  if (PLSQL.test(s)) return `${s}\n/`;
  // 最後一行有註解（檢視表的原始查詢）時，; 接在後面會變成註解的一部分
  return /--[^\n]*$/.test(s) ? `${s}\n;` : `${s};`;
}

/** CREATE INDEX 指令的索引名稱 @param {string} sql */
function indexName(sql) {
  const m = /^CREATE\s+[^"]*?INDEX\s+(?:"[^"]+"\s*\.\s*)?"([^"]+)"/i.exec(sql.trim());
  return m ? m[1] : null;
}

/** @param {DdlObject} o */
const keyOf = (o) => `${o.type}:${o.name}`;

/**
 * 被參照的物件排在前面；沒有相依關係時依類型、名稱排序。循環相依時維持原順序。
 * @param {DdlObject[]} objects @param {{ from: string, to: string }[]} deps from 需要 to（`類型:名稱`）
 * @returns {DdlObject[]}
 */
function sortObjects(objects, deps) {
  const list = [...objects].sort((a, b) => TYPES.indexOf(a.type) - TYPES.indexOf(b.type) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const byKey = new Map(list.map((o) => [keyOf(o), o]));
  /** @type {Map<string, string[]>} */
  const needs = new Map();
  for (const d of deps) if (d.from !== d.to && byKey.has(d.from) && byKey.has(d.to)) needs.set(d.from, [...(needs.get(d.from) || []), d.to]);
  /** @type {DdlObject[]} */
  const out = [];
  const seen = new Set();
  for (const root of byKey.keys()) {
    // 用堆疊而不是遞迴：相依鏈很長時不會溢位
    const stack = [{ key: root, i: 0 }];
    if (seen.has(root)) continue;
    seen.add(root);
    while (stack.length) {
      const top = stack[stack.length - 1];
      const next = (needs.get(top.key) || [])[top.i++];
      if (next === undefined) { out.push(/** @type {DdlObject} */ (byKey.get(top.key))); stack.pop(); } else if (!seen.has(next)) { seen.add(next); stack.push({ key: next, i: 0 }); }
    }
  }
  return out;
}

/* ───────────────────────── 資料庫 ───────────────────────── */

/** 列出 schema 中可以產生 DDL 的物件；略過系統自動產生的 @param {Query} query @param {string} owner @returns {Promise<DdlObject[]>} */
async function listDdlObjects(query, owner) {
  const rows = await query(`
    SELECT o.object_type AS type, o.object_name AS name
    FROM all_objects o
    WHERE o.owner = :owner AND o.object_type IN (${TYPES.map((t) => `'${t}'`).join(', ')})
      AND o.generated = 'N' AND o.secondary = 'N' AND o.object_name NOT LIKE 'BIN$%'
      AND NOT (o.object_type = 'TABLE' AND (
        EXISTS (SELECT 1 FROM all_tables t WHERE t.owner = o.owner AND t.table_name = o.object_name AND (t.nested = 'YES' OR t.iot_type IN ('IOT_OVERFLOW', 'IOT_MAPPING')))
        OR EXISTS (SELECT 1 FROM all_mviews m WHERE m.owner = o.owner AND m.container_name = o.object_name AND m.build_mode <> 'PREBUILT')))
    ORDER BY o.object_name`, { owner });
  return rows
    .map((r) => ({ type: r.TYPE, name: r.NAME }))
    .filter((o) => !(o.type === 'TABLE' && /^(MLOG|RUPD)\$_/.test(o.name)) && !(o.type === 'TYPE' && /^SYS(TP|_PLSQL_)/.test(o.name)))
    .sort((a, b) => TYPES.indexOf(a.type) - TYPES.indexOf(b.type));
}

/** 一個物件可能有多個指令（例如 PACKAGE 與 PACKAGE BODY），以這一行分隔 */
const SEPARATOR = '\u0001';
const FETCH = `
DECLARE
  h NUMBER; t NUMBER; d SYS.KU$_DDLS; r CLOB;
  PROCEDURE param(n VARCHAR2, v BOOLEAN) IS
    e_unknown EXCEPTION; PRAGMA EXCEPTION_INIT(e_unknown, -31600);
  BEGIN
    DBMS_METADATA.SET_TRANSFORM_PARAM(t, n, v);
  EXCEPTION WHEN e_unknown THEN NULL; -- 這種物件或這個版本的資料庫沒有這個參數
  END;
BEGIN
  h := DBMS_METADATA.OPEN(:kind);
  BEGIN
    IF :dependent = 1 THEN
      DBMS_METADATA.SET_FILTER(h, 'BASE_OBJECT_SCHEMA', :owner);
      DBMS_METADATA.SET_FILTER(h, 'BASE_OBJECT_NAME', :name);
    ELSE
      DBMS_METADATA.SET_FILTER(h, 'SCHEMA', :owner);
      DBMS_METADATA.SET_FILTER(h, 'NAME', :name);
    END IF;
    t := DBMS_METADATA.ADD_TRANSFORM(h, 'DDL');
    param('SEGMENT_ATTRIBUTES', :storage = 1);
    param('STORAGE', :storage = 1);
    param('TABLESPACE', :storage = 1);
    IF :kind = 'TABLE' THEN param('REF_CONSTRAINTS', FALSE); END IF;
    DBMS_LOB.CREATETEMPORARY(r, TRUE);
    LOOP
      d := DBMS_METADATA.FETCH_DDL(h);
      EXIT WHEN d IS NULL;
      FOR i IN 1 .. d.COUNT LOOP
        IF DBMS_LOB.GETLENGTH(d(i).ddltext) > 0 THEN
          DBMS_LOB.APPEND(r, d(i).ddltext);
          DBMS_LOB.APPEND(r, TO_CLOB(CHR(1)));
        END IF;
      END LOOP;
    END LOOP;
    DBMS_METADATA.CLOSE(h);
  EXCEPTION WHEN OTHERS THEN
    BEGIN DBMS_METADATA.CLOSE(h); EXCEPTION WHEN OTHERS THEN NULL; END;
    RAISE;
  END;
  :result := r;
END;`;

/**
 * @param {import('oracledb').Connection} conn @param {string} kind DBMS_METADATA 的物件類型
 * @param {string} owner @param {string} name @param {boolean} dependent name 是所屬的資料表 @param {boolean} storage
 * @returns {Promise<string[]>}
 */
async function fetchDdl(conn, kind, owner, name, dependent, storage) {
  const r = /** @type {any} */ (await conn.execute(FETCH, {
    kind, owner, name, dependent: dependent ? 1 : 0, storage: storage ? 1 : 0,
    result: { dir: oracledb.BIND_OUT, type: oracledb.CLOB },
  }));
  const lob = r.outBinds.result;
  if (!lob) return [];
  try {
    return String(await lob.getData() || '').split(SEPARATOR).map((s) => s.trim()).filter(Boolean);
  } finally { lob.destroy(); }
}

/**
 * 產生 DDL。個別物件失敗（例如沒有權限）時記在 failed，繼續處理其他物件；使用者停止、逾時或斷線時整個中止。
 * @param {{ conn: import('oracledb').Connection, query: Query, owner: string, objects: DdlObject[], options?: DdlOptions,
 *   onProgress?: (done: number, total: number) => void, isCancelled?: () => boolean }} arg
 * @returns {Promise<{ sql: string, count: number, failed: { type: string, name: string, error: string }[] }>}
 */
async function generateDdl({ conn, query, owner, objects, options = {}, onProgress = () => {}, isCancelled = () => false }) {
  if (!objects.length) throw new Error('請選擇要產生的物件');
  const bad = objects.find((o) => !TYPES.includes(o.type));
  if (bad) throw new Error(`不支援的物件類型：${bad.type}`);
  const { schema = false, storage = false, related = true, grants = false } = options;
  const own = { owner };

  const deps = (await query(`
    SELECT type AS type, name AS name, referenced_type AS rtype, referenced_name AS rname FROM all_dependencies
    WHERE owner = :owner AND referenced_owner = :owner AND type NOT IN ('PACKAGE BODY', 'TYPE BODY')`, own))
    .map((r) => ({ from: `${r.TYPE}:${r.NAME}`, to: `${r.RTYPE}:${r.RNAME}` }));
  // 觸發程序最後才輸出，其餘依相依關係排序
  const main = sortObjects(objects.filter((o) => o.type !== 'TRIGGER'), deps);

  // 先查哪些物件有附屬項目，沒有的就不必逐一向 DBMS_METADATA 查詢
  const names = async (/** @type {string} */ sql) => new Set((await query(sql, own)).map((r) => r.NAME));
  const tables = main.filter((o) => ['TABLE', 'MATERIALIZED VIEW'].includes(o.type));
  const commentable = main.filter((o) => ['TABLE', 'VIEW', 'MATERIALIZED VIEW'].includes(o.type));
  const none = new Set();
  const useTables = related && tables.length > 0;
  const withLog = useTables ? await names('SELECT master AS name FROM all_mview_logs WHERE log_owner = :owner') : none;
  const withFk = tables.length ? await names("SELECT DISTINCT table_name AS name FROM all_constraints WHERE owner = :owner AND constraint_type = 'R'") : none;
  // 主鍵與唯一約束的索引已經包含在 CREATE TABLE 裡；LOB 索引由系統自動建立
  const skipIndex = useTables ? await names(`
    SELECT index_name AS name FROM all_constraints WHERE owner = :owner AND constraint_type IN ('P', 'U') AND index_name IS NOT NULL
    UNION SELECT index_name FROM all_indexes WHERE owner = :owner AND index_type IN ('LOB', 'IOT - TOP')`) : none;
  const indexes = useTables ? await query('SELECT table_name AS t, index_name AS name FROM all_indexes WHERE table_owner = :owner', own) : [];
  const autoIndex = (/** @type {string} */ n) => skipIndex.has(n) || /^(SYS_C_SNAP\$_|I_SNAP\$_)/.test(n);
  const withIndex = new Set(indexes.filter((r) => !autoIndex(r.NAME)).map((r) => r.T));
  const withComment = related && commentable.length ? await names(`
    SELECT table_name AS name FROM all_tab_comments WHERE owner = :owner AND comments IS NOT NULL
    UNION SELECT table_name FROM all_col_comments WHERE owner = :owner AND comments IS NOT NULL
    UNION SELECT mview_name FROM all_mview_comments WHERE owner = :owner AND comments IS NOT NULL`) : none;
  const withGrant = grants ? await names('SELECT DISTINCT table_name AS name FROM all_tab_privs WHERE table_schema = :owner') : none;

  const picked = new Set(objects.map(keyOf));
  const triggerNames = new Set(objects.filter((o) => o.type === 'TRIGGER').map((o) => o.name));
  if (related) {
    const rows = await query("SELECT trigger_name AS name, table_name AS t, base_object_type AS b FROM all_triggers WHERE owner = :owner AND table_owner = :owner", own);
    for (const r of rows) if (picked.has(`${String(r.B).trim()}:${r.T}`)) triggerNames.add(r.NAME);
  }

  /** @typedef {{ kind: string, type: string, name: string, dependent: boolean, keep?: (sql: string) => boolean }} Step */
  const step = (/** @type {string} */ kind, /** @type {DdlObject} */ o, dependent = true) => ({ kind, type: o.type, name: o.name, dependent });
  /** @type {{ title: string, steps: Step[] }[]} */
  const sections = [
    { title: '物件', steps: main.flatMap((o) => [step(o.type.replace(' ', '_'), o, false), ...(o.type === 'TABLE' && withLog.has(o.name) ? [step('MATERIALIZED_VIEW_LOG', o)] : [])]) },
    { title: '索引', steps: tables.filter((o) => withIndex.has(o.name)).map((o) => ({ ...step('INDEX', o), keep: (sql) => !autoIndex(indexName(sql) || '') })) },
    { title: '外鍵', steps: tables.filter((o) => o.type === 'TABLE' && withFk.has(o.name)).map((o) => step('REF_CONSTRAINT', o)) },
    { title: '觸發程序', steps: [...triggerNames].sort().map((name) => step('TRIGGER', { type: 'TRIGGER', name }, false)) },
    { title: '註解', steps: commentable.filter((o) => withComment.has(o.name)).map((o) => step('COMMENT', o)) },
    { title: '授權', steps: main.filter((o) => withGrant.has(o.name)).map((o) => step('OBJECT_GRANT', o)) },
  ];

  const total = sections.reduce((n, s) => n + s.steps.length, 0);
  /** @type {{ type: string, name: string, error: string }[]} */
  const failed = [];
  /** @type {string[]} */
  const parts = [];
  let done = 0;
  let count = 0;
  for (const sec of sections) {
    /** @type {string[]} */
    const list = [];
    for (const st of sec.steps) {
      if (isCancelled()) throw new Error('已停止產生');
      try {
        const sqls = (await fetchDdl(conn, st.kind, owner, st.name, st.dependent, storage)).filter((s) => !st.keep || st.keep(s));
        if (!sqls.length && !st.keep) throw new Error('資料庫沒有傳回定義，可能沒有權限');
        for (const s of sqls) list.push(terminate(schema ? s : stripSchema(s, owner)));
        count += sqls.length;
      } catch (e) {
        const err = /** @type {any} */ (e);
        if (isCancelled()) throw new Error('已停止產生');
        // 只有資料庫針對這個物件回報的錯誤可以略過；逾時與斷線（NJS-／DPI-）直接中止
        if (/^(NJS|DPI)-/.test(err.message) || !conn.isHealthy()) throw err;
        const error = err.errorNum === 31603 ? '沒有權限讀取定義（其他 schema 的物件需要 SELECT_CATALOG_ROLE），或物件已不存在' : String(err.message).split('\n')[0];
        failed.push({ type: st.type, name: st.name, error: st.dependent ? `${sec.title}：${error}` : error });
        list.push(`-- 無法產生 ${st.type} ${st.name.replace(/\s/g, ' ')}：${error}`);
      }
      onProgress(++done, total);
    }
    if (list.length) parts.push(`-- ===== ${sec.title} =====\n\n${list.join('\n\n')}`);
  }
  return { sql: `${parts.join('\n\n')}\n`, count, failed };
}

module.exports = { TYPES, stripSchema, terminate, indexName, sortObjects, listDdlObjects, fetchDdl, generateDdl };
