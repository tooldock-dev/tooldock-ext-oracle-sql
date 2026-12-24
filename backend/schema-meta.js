'use strict';
/** 讀取資料字典：欄位、鍵、索引、外鍵、程式的參數（精靈、DBML、傾印、PL/SQL 執行共用） */
const oracledb = require('oracledb');
const { dataType } = require('./ddl');

/** 不限筆數，避免大型 schema 被無聲截斷 @param {any} conn @param {string} sql @param {Record<string, any>} [binds] @returns {Promise<any[]>} */
async function rows(conn, sql, binds = {}) {
  return (await conn.execute(sql, binds, { outFormat: oracledb.OUT_FORMAT_OBJECT, maxRows: 0, fetchArraySize: 1000 })).rows;
}

/** 依資料表名稱分組，每 500 個名稱查一次 @param {any} conn @param {string} owner @param {string[]} names @param {(inList: string) => string} sql */
async function byTables(conn, owner, names, sql) {
  const out = [];
  for (let i = 0; i < names.length; i += 500) {
    /** @type {Record<string, any>} */
    const binds = { owner };
    const part = names.slice(i, i + 500);
    part.forEach((n, k) => { binds[`t${k}`] = n; });
    out.push(...await rows(conn, sql(part.map((_, k) => `:t${k}`).join(',')), binds));
  }
  return out;
}

/** 欄位明細 @param {any} conn @param {string} owner @param {string[]} names @returns {Promise<Map<string, any[]>>} */
async function columns(conn, owner, names) {
  const query = (/** @type {string} */ identity) => byTables(conn, owner, names, (list) => `
    SELECT c.table_name AS tab, c.column_name AS name, c.data_type AS type, c.data_length AS len, c.char_length AS char_len, c.char_used AS char_used,
           c.data_precision AS prec, c.data_scale AS scale, c.nullable AS nullable, c.data_default AS dflt, c.virtual_column AS virt,
           c.data_type_owner AS type_owner, ${identity} AS ident, cc.comments AS comments
    FROM all_tab_cols c
    LEFT JOIN all_col_comments cc ON cc.owner = c.owner AND cc.table_name = c.table_name AND cc.column_name = c.column_name
    WHERE c.owner = :owner AND c.hidden_column = 'NO' AND c.table_name IN (${list})
    ORDER BY c.table_name, c.column_id`);
  let list;
  try { list = await query('c.identity_column'); } catch (e) {
    if (/** @type {any} */ (e).errorNum !== 904) throw e; // 11g 沒有 IDENTITY_COLUMN
    list = await query("'NO'");
  }
  const map = new Map(names.map((n) => [n, /** @type {any[]} */ ([])]));
  for (const r of list) {
    const identity = r.IDENT === 'YES';
    const virtual = r.VIRT === 'YES';
    map.get(r.TAB)?.push({
      name: r.NAME, type: dataType(r), rawType: r.TYPE, typeOwner: r.TYPE_OWNER || null, nullable: r.NULLABLE === 'Y',
      default: identity ? '' : String(r.DFLT || '').trim(), comment: r.COMMENTS || '', identity, virtual,
      locked: identity || virtual, // 自動編號與虛擬欄位的型別 / 預設值不在精靈中修改
    });
  }
  return map;
}

/** 完整的資料表模型（DBML 使用） @param {any} conn @param {string} owner @param {string[]} names */
async function tableModel(conn, owner, names) {
  const cols = await columns(conn, owner, names);
  const comments = await byTables(conn, owner, names, (l) => `SELECT table_name AS tab, comments AS c FROM all_tab_comments WHERE owner = :owner AND table_name IN (${l})`);
  // 分開查詢再合併：ALL_CONSTRAINTS 自我連結很慢
  const cons = await byTables(conn, owner, names, (l) => `
    SELECT table_name AS tab, constraint_name AS name, constraint_type AS type, delete_rule AS del, index_name AS idx, r_owner AS rowner, r_constraint_name AS rname
    FROM all_constraints WHERE owner = :owner AND constraint_type IN ('P', 'U', 'R') AND table_name IN (${l}) ORDER BY table_name, constraint_name`);
  const consCols = await byTables(conn, owner, names, (l) => `
    SELECT table_name AS tab, constraint_name AS name, column_name AS col FROM all_cons_columns
    WHERE owner = :owner AND position IS NOT NULL AND table_name IN (${l}) ORDER BY constraint_name, position`);
  /** @type {Map<string, { table: string, columns: string[] }>} 被參照的鍵 */
  const refs = new Map();
  for (const o of new Set(cons.filter((r) => r.RNAME).map((r) => r.ROWNER))) {
    const keys = [...new Set(cons.filter((r) => r.ROWNER === o).map((r) => r.RNAME))];
    for (const r of await byTables(conn, o, keys, (l) => `SELECT table_name AS tab, constraint_name AS name, column_name AS col FROM all_cons_columns
      WHERE owner = :owner AND constraint_name IN (${l}) ORDER BY constraint_name, position`)) {
      const k = `${o}.${r.NAME}`;
      if (!refs.has(k)) refs.set(k, { table: r.TAB, columns: [] });
      refs.get(k)?.columns.push(r.COL);
    }
  }
  const idx = await byTables(conn, owner, names, (l) => `
    SELECT i.table_name AS tab, i.index_name AS name, i.uniqueness AS uniq, i.index_type AS type, k.column_name AS col
    FROM all_indexes i JOIN all_ind_columns k ON k.index_owner = i.owner AND k.index_name = i.index_name
    WHERE i.table_owner = :owner AND i.table_name IN (${l})
    ORDER BY i.table_name, i.index_name, k.column_position`);
  return names.map((n) => {
    /** @type {Map<string, any>} */ const c = new Map();
    for (const r of cons) {
      if (r.TAB !== n) continue;
      const ref = refs.get(`${r.ROWNER}.${r.RNAME}`);
      c.set(r.NAME, { name: r.NAME, type: r.TYPE, idx: r.IDX, columns: [], refOwner: r.ROWNER, refTable: ref && ref.table, refColumns: ref ? ref.columns : [], deleteRule: r.DEL });
    }
    for (const r of consCols) if (r.TAB === n && c.has(r.NAME)) c.get(r.NAME).columns.push(r.COL);
    /** @type {Map<string, any>} */ const ix = new Map();
    const known = new Set((cols.get(n) || []).map((x) => x.name));
    for (const r of idx) {
      if (r.TAB !== n) continue;
      if (!ix.has(r.NAME)) ix.set(r.NAME, { name: r.NAME, unique: r.UNIQ === 'UNIQUE', columns: [] });
      ix.get(r.NAME).columns.push(r.COL);
    }
    const all = [...c.values()];
    const backing = new Set(all.map((x) => x.idx).filter(Boolean));
    return {
      owner, name: n,
      comment: (comments.find((r) => r.TAB === n) || {}).C || '',
      columns: cols.get(n) || [],
      pk: (all.find((x) => x.type === 'P') || { columns: [] }).columns,
      uniques: all.filter((x) => x.type === 'U'),
      fks: all.filter((x) => x.type === 'R' && x.refTable),
      // 函式索引的欄位是系統產生的隱藏欄位，DBML 無法表示
      indexes: [...ix.values()].filter((i) => !backing.has(i.name) && i.columns.every((/** @type {string} */ k) => known.has(k))),
    };
  });
}

module.exports = { rows, columns, tableModel };
