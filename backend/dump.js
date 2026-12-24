'use strict';
/**
 * 把指定的資料表匯出成 .sql 傾印檔（結構 + INSERT）。
 * 產生的檔案可以用本工具「執行全部」、SQL*Plus 或 SQLcl 匯入：
 * - 換行與 & 都寫成 CHR()，避免 SQL*Plus 把字串中的空白行、行尾分號、替換變數當成語法。
 * - 順序：資料表 → 資料 → 索引 → 外鍵 → 觸發程序，匯入時不會被外鍵擋下，也不會觸發觸發程序。
 */
const fs = require('fs');
const oracledb = require('oracledb');
const { ident, qualify, str } = require('./ddl');
const meta = require('./schema-meta');
const { fetchDdl, stripSchema, terminate } = require('./ddl-export');

const CHUNK = 1000; // 每段字串的字元數（中文 3 bytes，不超過 4000 bytes 的常值上限）
const RAW_CHUNK = 1000; // 每段二進位的 bytes 數
const INLINE_CHUNKS = 20; // 超過時改用 PL/SQL 區塊寫入 LOB

/** @param {string} s @param {number} n */
function chunks(s, n) {
  const out = [];
  for (let i = 0; i < s.length;) {
    let end = Math.min(s.length, i + n);
    const c = s.charCodeAt(end - 1);
    if (end < s.length && c >= 0xd800 && c <= 0xdbff) end--; // 不切開 surrogate pair
    out.push(s.slice(i, end));
    i = end;
  }
  return out;
}

/** 字串 → 單行的運算式（控制字元與 & 以 CHR() 表示） @param {string} s @param {string} [n] 'N' 表示國家字集 */
function textExpr(s, n = '') {
  // 特殊字元很多時（例如 HTML 的 &、多行文字）用 REPLACE 還原：逐一串接會產生過長的運算式，匯入時編譯很慢
  const special = s.match(/[\r\n&\0]/g) || [];
  if (special.length > 8) {
    const spare = [...'~^|`{}[]@#$%*+=<>'].filter((c) => !s.includes(c));
    const kinds = [...new Set(special)];
    if (spare.length >= kinds.length) {
      const text = s.replace(/[\r\n&\0]/g, (c) => spare[kinds.indexOf(c)]);
      return kinds.reduce((e, c, i) => `REPLACE(${e}, '${spare[i]}', CHR(${c.charCodeAt(0)}))`, `${n}${str(text)}`);
    }
  }
  const parts = s.split(/([\r\n&\0])/).filter((x) => x !== '')
    .map((x) => (/^[\r\n&\0]$/.test(x) ? `CHR(${x.charCodeAt(0)})` : `${n}${str(x)}`));
  return parts.join('||') || `${n}''`;
}

/** @param {string} s @param {boolean} national */
function clobExpr(s, national) {
  const fn = national ? 'TO_NCLOB' : 'TO_CLOB';
  return chunks(s, CHUNK).map((c) => `${fn}(${textExpr(c, national ? 'N' : '')})`).join('\n    ||');
}

/** 欄位的查詢運算式與值的寫法；無法用 SQL 表示的型別回傳 null @param {any} c */
function codec(c) {
  const col = ident(c.name);
  const t = c.rawType;
  /** @param {string} mask @param {string} fn */
  const viaChar = (mask, fn) => ({ select: `TO_CHAR(${col}, '${mask}')`, lit: (/** @type {any} */ v) => `${fn}('${String(v).trim()}', '${mask}')` });
  if (t === 'NUMBER' || t === 'FLOAT') return { select: col, lit: String };
  if (t === 'BINARY_DOUBLE' || t === 'BINARY_FLOAT') {
    const suffix = t === 'BINARY_DOUBLE' ? 'd' : 'f';
    return {
      select: col,
      lit: (/** @type {number} */ v) => (Number.isNaN(v) ? `${t}_NAN` : Number.isFinite(v) ? `${v}${suffix}` : `${v < 0 ? '-' : ''}${t}_INFINITY`),
    };
  }
  if (t === 'DATE') return viaChar('SYYYY-MM-DD HH24:MI:SS', 'TO_DATE');
  if (/^TIMESTAMP\(\d\) WITH/.test(t)) return viaChar('SYYYY-MM-DD HH24:MI:SS.FF9 TZH:TZM', 'TO_TIMESTAMP_TZ');
  if (/^TIMESTAMP/.test(t)) return viaChar('SYYYY-MM-DD HH24:MI:SS.FF9', 'TO_TIMESTAMP');
  if (/^INTERVAL DAY/.test(t)) return { select: `TO_CHAR(${col})`, lit: (/** @type {string} */ v) => `TO_DSINTERVAL('${v}')` };
  if (/^INTERVAL YEAR/.test(t)) return { select: `TO_CHAR(${col})`, lit: (/** @type {string} */ v) => `TO_YMINTERVAL('${v}')` };
  if (t === 'RAW') return { select: `RAWTOHEX(${col})`, lit: (/** @type {string} */ v) => `HEXTORAW('${v}')` };
  if (t === 'ROWID' || t === 'UROWID') return { select: `ROWIDTOCHAR(${col})`, lit: (/** @type {string} */ v) => `CHARTOROWID('${v}')` };
  if (t === 'BOOLEAN') return { select: col, lit: (/** @type {boolean} */ v) => (v ? 'TRUE' : 'FALSE') };
  if (t === 'CLOB' || t === 'NCLOB') return { select: col, lob: t, empty: 'EMPTY_CLOB()' };
  if (t === 'BLOB') return { select: col, lob: t, empty: 'EMPTY_BLOB()' };
  if (t === 'XMLTYPE') return { select: `XMLSERIALIZE(CONTENT ${col} AS CLOB)`, lit: (/** @type {string} */ v) => `XMLTYPE(${clobExpr(v, false)})` };
  if (t === 'JSON') return { select: `JSON_SERIALIZE(${col} RETURNING CLOB)`, lit: (/** @type {string} */ v) => `JSON(${clobExpr(v, false)})` };
  if (t === 'VECTOR') return { select: `FROM_VECTOR(${col} RETURNING CLOB)`, lit: (/** @type {string} */ v) => `TO_VECTOR(${clobExpr(v, false)})` };
  if (/^N?(VAR)?CHAR2?$/.test(t) || t === 'LONG') {
    const national = t.startsWith('N');
    // 超過 4000 bytes 時（LONG 或 32K 字串）VARCHAR2 串接會失敗，改用 CLOB 串接
    return { select: col, lit: (/** @type {string} */ v) => (Buffer.byteLength(v) > 4000 ? clobExpr(v, national) : chunks(v, CHUNK).map((x) => textExpr(x, national ? 'N' : '')).join('\n    ||')) };
  }
  return null;
}

/** 一列 → INSERT；LOB 太大時改用 PL/SQL 區塊 @param {string} head @param {any[]} codecs @param {any[]} row */
function insertSql(head, codecs, row) {
  /** @type {string[]} */ const decl = [];
  /** @type {string[]} */ const fill = [];
  const values = row.map((v, i) => {
    const c = codecs[i];
    if (v === null || v === undefined) return 'NULL';
    if (!c.lob) return c.lit(v);
    if (!v.length) return c.empty;
    const blob = c.lob === 'BLOB';
    const size = blob ? RAW_CHUNK : CHUNK;
    if (blob ? v.length <= size : v.length <= size * INLINE_CHUNKS) return blob ? `TO_BLOB(HEXTORAW('${v.toString('hex')}'))` : clobExpr(v, c.lob === 'NCLOB');
    const n = `l${i}`;
    decl.push(`  ${n} ${c.lob};`);
    fill.push(`  DBMS_LOB.CREATETEMPORARY(${n}, TRUE);`);
    if (blob) for (let p = 0; p < v.length; p += size) { const part = v.subarray(p, p + size); fill.push(`  DBMS_LOB.WRITEAPPEND(${n}, ${part.length}, HEXTORAW('${part.toString('hex')}'));`); }
    else for (const part of chunks(v, size)) fill.push(`  DBMS_LOB.APPEND(${n}, ${clobExpr(part, c.lob === 'NCLOB')});`);
    return n;
  });
  // 每行不要太長（SQL*Plus 的單行上限）
  let line = '';
  const lines = [];
  for (const [i, v] of values.entries()) {
    const s = v + (i < values.length - 1 ? ', ' : '');
    if (line && line.length + s.length > 1500) { lines.push(line.trimEnd()); line = ''; }
    line += s;
  }
  lines.push(line);
  const sql = `${head} VALUES (${lines.join('\n  ')});`;
  return decl.length ? `DECLARE\n${decl.join('\n')}\nBEGIN\n${fill.join('\n')}\n  ${sql}\nEND;\n/` : sql;
}

/** 依外鍵排序：被參照的資料表在前（只有匯出資料時也能照順序匯入） @param {string[]} names @param {{ child: string, parent: string }[]} deps */
function sortByDeps(names, deps) {
  /** @type {string[]} */ const out = [];
  const state = new Map();
  let cyclic = false;
  const visit = (/** @type {string} */ n) => {
    if (state.get(n) === 2) return;
    if (state.get(n) === 1) { cyclic = true; return; }
    state.set(n, 1);
    for (const d of deps) if (d.child === n && d.parent !== n && names.includes(d.parent)) visit(d.parent);
    state.set(n, 2);
    out.push(n);
  };
  names.forEach(visit);
  return { names: out, cyclic };
}

/**
 * 開始唯讀交易，讓所有資料表是同一個時間點的內容。
 * 資料表剛建立或修改過（數秒內）時，唯讀交易讀取它會得到 ORA-01466：等一下再重新開始。
 * @param {import('oracledb').Connection} conn @param {string[]} tables @param {() => void} check 已取消時丟出錯誤
 */
async function beginSnapshot(conn, tables, check) {
  for (let left = 15; ; left--) {
    check();
    await conn.commit();
    await conn.execute('SET TRANSACTION READ ONLY');
    try {
      for (const t of tables) await conn.execute(`SELECT 1 FROM ${t} WHERE ROWNUM = 1`);
      return;
    } catch (err) {
      if (/** @type {any} */ (err).errorNum !== 1466) throw err;
      if (!left) throw new Error(`資料表的結構剛剛有變更，請稍後再匯出\n${/** @type {Error} */ (err).message}`);
      await new Promise((r) => { setTimeout(r, 1000); });
    }
  }
}

/**
 * @param {import('oracledb').Connection} conn 專用連線：會設定唯讀交易，讓所有資料表是同一個時間點的內容
 * @param {string} file
 * @param {{ owner: string, tables: string[], structure: boolean, data: boolean, schemaPrefix: boolean }} opt
 * @param {{ cancelled: () => boolean, progress: (p: { stage: 'structure' | 'data', table: string, index: number, total: number, rows: number }) => void }} hooks
 */
async function dump(conn, file, opt, hooks) {
  const warnings = [];
  const owner = opt.owner;
  const check = () => { if (hooks.cancelled()) throw new Error('已取消匯出'); };
  const cons = await meta.rows(conn, "SELECT table_name AS tab, constraint_name AS name, constraint_type AS type, r_owner AS ro, r_constraint_name AS rn, index_name AS idx FROM all_constraints WHERE owner = :owner AND constraint_type IN ('P', 'U', 'R') ORDER BY constraint_name", { owner });
  const tableOf = new Map(cons.map((r) => [r.NAME, r.TAB]));
  const sorted = sortByDeps(opt.tables, cons.filter((r) => r.TYPE === 'R' && r.RO === owner && tableOf.has(r.RN)).map((r) => ({ child: r.TAB, parent: /** @type {string} */ (tableOf.get(r.RN)) })));
  const names = sorted.names;
  if (sorted.cyclic && !opt.structure) warnings.push('資料表之間有循環的外鍵，匯入前請先停用外鍵');
  const colMap = await meta.columns(conn, owner, names);

  /** @type {Map<string, { table: string, after: string[], fk: string[], triggers: string[] }>} */
  const ddl = new Map();
  if (opt.structure) {
    /** 一個物件可能有多個指令（例如 CREATE TRIGGER 與 ALTER TRIGGER … DISABLE），逐一加上結尾符號 @param {string} type @param {string} name */
    const get = async (type, name) => {
      const list = await fetchDdl(conn, type, owner, name, false, false);
      if (!list.length) throw new Error(`無法讀取 ${type} ${name} 的定義，可能沒有權限（其他 schema 的物件需要 SELECT_CATALOG_ROLE）`);
      return list.map((x) => terminate(opt.schemaPrefix ? x : stripSchema(x, owner))).join('\n');
    };
    for (const [index, n] of names.entries()) {
      check();
      hooks.progress({ stage: 'structure', table: n, index, total: names.length, rows: 0 });
      const comments = await meta.rows(conn, 'SELECT comments AS c FROM all_tab_comments WHERE owner = :owner AND table_name = :n AND comments IS NOT NULL', { owner, n });
      const q = qualify(opt.schemaPrefix && owner, n);
      const table = [await get('TABLE', n),
        ...comments.map((r) => `COMMENT ON TABLE ${q} IS ${textLiteral(r.C)};`),
        ...(colMap.get(n) || []).filter((c) => c.comment).map((c) => `COMMENT ON COLUMN ${q}.${ident(c.name)} IS ${textLiteral(c.comment)};`)].join('\n');
      const backing = new Set(cons.filter((r) => r.TAB === n && r.IDX).map((r) => r.IDX)); // 主鍵與唯一鍵的索引會隨條件約束建立
      const idx = (await meta.rows(conn, `SELECT index_name AS name FROM all_indexes WHERE table_owner = :owner AND owner = :owner AND table_name = :n
        AND index_type NOT IN ('LOB', 'IOT - TOP') ORDER BY 1`, { owner, n })).filter((r) => !backing.has(r.NAME));
      const trg = await meta.rows(conn, 'SELECT trigger_name AS name FROM all_triggers WHERE table_owner = :owner AND owner = :owner AND table_name = :n ORDER BY 1', { owner, n });
      const refs = cons.filter((r) => r.TAB === n && r.TYPE === 'R');
      const after = []; const fk = []; const triggers = [];
      for (const r of idx) after.push(await get('INDEX', r.NAME));
      for (const r of refs) fk.push(await get('REF_CONSTRAINT', r.NAME));
      for (const r of trg) triggers.push(await get('TRIGGER', r.NAME));
      ddl.set(n, { table, after, fk, triggers });
    }
  }

  const part = `${file}.part`;
  const out = await fs.promises.open(part, 'w');
  let buf = '';
  const write = async (/** @type {string} */ s) => { buf += s; if (buf.length > 1 << 20) { const b = buf; buf = ''; await out.write(b); } };
  const counts = [];
  try {
    await write(`-- Oracle SQL 工具匯出：${new Date().toISOString()}\n-- Schema：${owner}，資料表：${names.length} 個（${opt.structure ? '結構' : ''}${opt.structure && opt.data ? '與' : ''}${opt.data ? '資料' : ''}）\n\n`);
    for (const d of ddl.values()) await write(`${d.table}\n\n`);
    if (opt.data) {
      await beginSnapshot(conn, names.map((n) => qualify(owner, n)), check);
      for (const [index, n] of names.entries()) {
        check();
        const all = (colMap.get(n) || []).filter((c) => !c.virtual);
        const cols = all.map((c) => ({ c, codec: c.typeOwner && c.rawType !== 'XMLTYPE' ? null : codec(c) }));
        const usable = cols.filter((x) => x.codec);
        const lost = cols.filter((x) => !x.codec).map((x) => `${x.c.name}（${x.c.rawType}）`);
        const q = qualify(opt.schemaPrefix && owner, n);
        await write(`-- ${n} 的資料\n`);
        if (lost.length) {
          warnings.push(`${n}：不支援的型別，資料未匯出：${lost.join('、')}`);
          await write(`-- 未匯出的欄位（不支援的型別）：${lost.join('、')}\n`);
        }
        let count = 0;
        const identity = all.find((c) => c.identity);
        if (identity) await write(`ALTER TABLE ${q} MODIFY (${ident(identity.name)} GENERATED BY DEFAULT AS IDENTITY);\n`);
        if (usable.length) {
          const head = `INSERT INTO ${q} (${usable.map((x) => ident(x.c.name)).join(', ')})`;
          const codecs = usable.map((x) => x.codec);
          // 驅動程式把空的 LOB 讀成 null，另外查詢長度是否為 0 來區分
          const lobs = codecs.map((c, i) => (/** @type {any} */ (c).lob ? i : -1)).filter((i) => i >= 0);
          const select = [...codecs.map((c) => /** @type {any} */ (c).select), ...lobs.map((i) => `CASE WHEN DBMS_LOB.GETLENGTH(${/** @type {any} */ (codecs[i]).select}) = 0 THEN 1 END`)];
          const r = /** @type {any} */ (await conn.execute(`SELECT ${select.join(', ')} FROM ${qualify(owner, n)}`, [], {
            resultSet: true,
            fetchArraySize: 200,
            outFormat: oracledb.OUT_FORMAT_ARRAY,
            fetchTypeHandler: (/** @type {any} */ m) => {
              if (m.dbType === oracledb.DB_TYPE_NUMBER || m.dbType === oracledb.DB_TYPE_CLOB || m.dbType === oracledb.DB_TYPE_NCLOB) return { type: oracledb.STRING };
              if (m.dbType === oracledb.DB_TYPE_BLOB) return { type: oracledb.BUFFER };
              return undefined;
            },
          }));
          try {
            for (;;) {
              check();
              const list = await r.resultSet.getRows(200);
              if (!list.length) break;
              for (const full of list) {
                const row = full.slice(0, codecs.length);
                lobs.forEach((i, k) => { if (full[codecs.length + k] != null) row[i] = ''; });
                await write(`${insertSql(head, codecs, row)}\n`);
              }
              count += list.length;
              hooks.progress({ stage: 'data', table: n, index, total: names.length, rows: count });
            }
          } finally { await r.resultSet.close().catch(() => {}); }
        }
        await write('COMMIT;\n');
        // 自動編號接續到最大值之後，並還原成原本的 ALWAYS / BY DEFAULT
        if (identity) {
          const g = await meta.rows(conn, 'SELECT generation_type AS g FROM all_tab_identity_cols WHERE owner = :owner AND table_name = :n', { owner, n });
          await write(`ALTER TABLE ${q} MODIFY (${ident(identity.name)} GENERATED ${g[0] && g[0].G === 'ALWAYS' ? 'ALWAYS' : 'BY DEFAULT'} AS IDENTITY (START WITH LIMIT VALUE));\n`);
        }
        await write('\n');
        counts.push({ table: n, rows: count });
      }
    }
    for (const key of /** @type {const} */ (['after', 'fk', 'triggers'])) {
      for (const d of ddl.values()) for (const s of d[key]) await write(`${s}\n\n`);
    }
    await out.write(buf);
    await out.close();
    await fs.promises.rename(part, file); // 完成後才換成正式檔名，中途失敗不會留下不完整的檔案
  } catch (err) {
    await out.close().catch(() => {});
    await fs.promises.rm(part, { force: true });
    throw err;
  }
  return { file, tables: names.length, counts, warnings };
}

/** 註解的常值（COMMENT ON 不接受運算式）：換行改為空白 @param {string} s */
const textLiteral = (s) => str(String(s).replace(/\s*[\r\n]+\s*/g, ' ').replace(/&/g, '＆'));

module.exports = { dump, insertSql, codec, textExpr, sortByDeps };
