'use strict';
/**
 * 產生可直接執行的 SQL 指令（純函式，不連資料庫）：
 * - generateSql：查詢結果 → SELECT / INSERT / DELETE
 * - buildChanges：資料編輯的變更 → INSERT / UPDATE / DELETE（更新與刪除以 ROWID 指定）
 * - parseSingleTable / buildEditQuery：判斷查詢是否只來自單一資料表，並改寫成帶 ROWID 的查詢
 *
 * 欄位值是畫面上的格式（backend/index.js 的 cell()），或使用者在編輯畫面輸入的文字。
 */

/** Oracle 的保留字（V$RESERVED_WORDS 中 RESERVED = 'Y'）與不能直接當欄位名稱的字，當成名稱時要加引號 */
const RESERVED = new Set(`ACCESS ADD ALL ALTER AND ANY AS ASC AUDIT BETWEEN BY CHAR CHECK CLUSTER COLUMN COLUMN_VALUE COMMENT COMPRESS CONNECT CREATE
CURRENT DATE DECIMAL DEFAULT DELETE DESC DISTINCT DROP ELSE EXCLUSIVE EXISTS FILE FLOAT FOR FROM GRANT GROUP HAVING IDENTIFIED IMMEDIATE IN
INCREMENT INDEX INITIAL INSERT INTEGER INTERSECT INTO IS LEVEL LIKE LOCK LONG MAXEXTENTS MINUS MLSLABEL MODE MODIFY NESTED_TABLE_ID NOAUDIT NOCOMPRESS NOT
NOWAIT NULL NUMBER OF OFFLINE ON ONLINE OPTION OR ORDER PCTFREE PRIOR PUBLIC RAW RENAME RESOURCE REVOKE ROW ROWID ROWNUM ROWS SELECT
SESSION SET SHARE SIZE SMALLINT START SUCCESSFUL SYNONYM SYSDATE TABLE THEN TO TRIGGER UID UNION UNIQUE UPDATE USER VALIDATE VALUES
VARCHAR VARCHAR2 VIEW WHENEVER WHERE WITH`.split(/\s+/));

const IDENT = '(?:"[^"]+"|[\\p{L}][\\p{L}\\p{N}_$#]*)';

/** 資料字典中的名稱 → SQL 裡的寫法（必要時加上雙引號） @param {string} name */
function quoteIdent(name) {
  const s = String(name);
  return /^[A-Z][A-Z0-9_$#]*$/.test(s) && !RESERVED.has(s) ? s : `"${s.replace(/"/g, '')}"`;
}

/**
 * 解析使用者輸入或 SQL 中的資料表名稱
 * @param {string} text @returns {{ owner: string | null, name: string, sql: string }}
 */
function parseTableName(text) {
  const m = new RegExp(`^\\s*(?:(${IDENT})\\s*\\.\\s*)?(${IDENT})\\s*$`, 'u').exec(String(text || ''));
  if (!m) throw new Error(`資料表名稱不正確：「${String(text || '')}」`);
  const norm = (/** @type {string} */ s) => (s.startsWith('"') ? s.slice(1, -1) : s.toUpperCase());
  const owner = m[1] ? norm(m[1]) : null;
  const name = norm(m[2]);
  return { owner, name, sql: `${owner ? `${quoteIdent(owner)}.` : ''}${quoteIdent(name)}` };
}

/* ───────────────────────── 型別與字面值 ───────────────────────── */

/** 去掉長度與精度：TIMESTAMP(6) WITH TIME ZONE → TIMESTAMP WITH TIME ZONE @param {string} type */
const baseType = (type) => String(type || '').toUpperCase().replace(/\(.*?\)/g, '').replace(/\s+/g, ' ').trim();

const TEXT = new Set(['VARCHAR2', 'VARCHAR', 'CHAR', 'NVARCHAR2', 'NCHAR', 'CLOB', 'NCLOB', 'LONG', 'XMLTYPE', 'JSON']);
const NATIONAL = new Set(['NVARCHAR2', 'NCHAR', 'NCLOB']);
const TIMESTAMPS = new Set(['TIMESTAMP', 'TIMESTAMP WITH TIME ZONE', 'TIMESTAMP WITH LOCAL TIME ZONE']);
const OTHER = new Set(['NUMBER', 'FLOAT', 'BINARY_FLOAT', 'BINARY_DOUBLE', 'DATE', 'RAW', 'BOOLEAN']);
/** 不能用在 WHERE 的 = 比較 */
const NOT_COMPARABLE = new Set(['CLOB', 'NCLOB', 'BLOB', 'BFILE', 'LONG', 'LONG RAW', 'XMLTYPE', 'JSON', 'OBJECT', 'CURSOR', 'VECTOR']);

/** 可以在編輯畫面輸入，並組成字面值的型別 @param {string} type */
const isEditable = (type) => { const t = baseType(type); return TEXT.has(t) || TIMESTAMPS.has(t) || OTHER.has(t); };
/** 可以放在 WHERE 條件的型別 @param {string} type */
const isComparable = (type) => { const t = baseType(type); return !NOT_COMPARABLE.has(t) && (isEditable(t) || t === 'ROWID' || t === 'UROWID' || !t); };

/** 每段最多的字元數：UTF-8 一個字最多 3～4 bytes，1000 字不會超過 4000 bytes 的字面值上限 */
const CHUNK = 1000;

/** @param {string} s @param {string} type */
function textLiteral(s, type) {
  const n = NATIONAL.has(type) ? 'N' : '';
  /** @type {string[]} */
  const parts = [];
  // 換行以 CHR() 表示：每個指令維持一行，字串裡的空白行與行尾的 ; 也不會影響 SQL*Plus 之類的工具
  for (const seg of s.split(/([\r\n]+)/)) {
    if (!seg) continue;
    if (/^[\r\n]/.test(seg)) { for (const c of seg) parts.push(`CHR(${c.charCodeAt(0)})`); continue; }
    const chars = Array.from(seg);
    for (let i = 0; i < chars.length; i += CHUNK) parts.push(`${n}'${chars.slice(i, i + CHUNK).join('').replace(/'/g, "''")}'`);
  }
  if (Buffer.byteLength(s, 'utf8') <= 4000 && s.length <= 2000) return parts.join(' || ');
  // 超過 4000 bytes：以 CLOB 串接
  const fn = n ? 'TO_NCLOB' : 'TO_CLOB';
  return parts.map((p) => `${fn}(${p})`).join(' || ');
}

const DATETIME = /^(\d{1,4})-(\d{1,2})-(\d{1,2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?)?\s*(Z|[+-]\d{2}:?\d{2})?$/i;
const p2 = (/** @type {any} */ n) => String(n).padStart(2, '0');

/** @param {string} raw @param {string} type */
function datetimeLiteral(raw, type) {
  const m = DATETIME.exec(raw.trim());
  const [y, mo, d, h, mi, s] = m ? [m[1], m[2], m[3], m[4] || 0, m[5] || 0, m[6] || 0].map(Number) : [];
  const check = m && new Date(2000, 0, 1);
  if (check) check.setFullYear(y, mo - 1, d);
  if (!m || !check || check.getMonth() !== mo - 1 || check.getDate() !== d || y < 1 || h > 23 || mi > 59 || s > 59) {
    throw new Error(`日期格式應為 YYYY-MM-DD 或 YYYY-MM-DD HH:MM[:SS]：「${raw}」`);
  }
  const date = `${String(y).padStart(4, '0')}-${p2(mo)}-${p2(d)}`;
  const time = `${p2(h)}:${p2(mi)}:${p2(s)}`;
  if (type === 'DATE') {
    if (m[7] || m[8]) throw new Error(`DATE 欄位不能有小數秒或時區：「${raw}」`);
    return h || mi || s ? `TO_DATE('${date} ${time}', 'YYYY-MM-DD HH24:MI:SS')` : `TO_DATE('${date}', 'YYYY-MM-DD')`;
  }
  const text = `${date} ${time}${m[7] ? `.${m[7]}` : ''}`;
  const fmt = `YYYY-MM-DD HH24:MI:SS${m[7] ? '.FF' : ''}`;
  if (type === 'TIMESTAMP') {
    if (m[8]) throw new Error(`這個欄位的型別不含時區：「${raw}」`);
    return `TO_TIMESTAMP('${text}', '${fmt}')`;
  }
  // 含時區的型別：畫面上是本機時間，沒有寫時區時補上當時的本機時區
  let zone = m[8];
  if (!zone) {
    const local = new Date(2000, 0, 1);
    local.setFullYear(y, mo - 1, d);
    local.setHours(h, mi, s);
    const off = -local.getTimezoneOffset();
    zone = `${off < 0 ? '-' : '+'}${p2(Math.trunc(Math.abs(off) / 60))}:${p2(Math.trunc(Math.abs(off) % 60))}`;
  } else if (/^z$/i.test(zone)) zone = '+00:00';
  else if (!zone.includes(':')) zone = `${zone.slice(0, 3)}:${zone.slice(3)}`;
  return `TO_TIMESTAMP_TZ('${text} ${zone}', '${fmt} TZH:TZM')`;
}

/**
 * 值 → SQL 字面值；型別不支援或格式不正確時丟出錯誤
 * @param {any} v @param {string} type Oracle 型別名稱
 */
function literal(v, type) {
  if (v === null || v === undefined || v === '') return 'NULL'; // Oracle 的空字串就是 NULL
  const t = baseType(type);
  const raw = String(v);
  if (TEXT.has(t)) return textLiteral(raw, t);
  if (t === 'DATE' || TIMESTAMPS.has(t)) return datetimeLiteral(raw, t);
  switch (t) {
    case 'NUMBER':
    case 'FLOAT':
    case 'BINARY_FLOAT':
    case 'BINARY_DOUBLE': {
      const suffix = t === 'BINARY_FLOAT' ? 'f' : t === 'BINARY_DOUBLE' ? 'd' : '';
      const s = raw.trim();
      if (suffix) {
        const inf = /^([+-]?)(Infinity|NaN)$/i.exec(s);
        if (inf) return `${inf[1] === '-' ? '-' : ''}${t}_${/^n/i.test(inf[2]) ? 'NAN' : 'INFINITY'}`;
      }
      if (!/^[+-]?(\d+(\.\d*)?|\.\d+)(e[+-]?\d+)?$/i.test(s)) throw new Error(`不是有效的數字：「${raw}」`);
      return `${s.replace(/^\+/, '')}${suffix}`;
    }
    case 'RAW': {
      const hex = raw.trim().replace(/^0x/i, '');
      if (!/^([0-9a-f]{2})+$/i.test(hex)) throw new Error(`RAW 欄位請輸入十六進位：「${raw}」`);
      if (hex.length > 4000) throw new Error('RAW 超過 2000 bytes，無法組成字面值');
      return `HEXTORAW('${hex.toUpperCase()}')`;
    }
    case 'BLOB':
      if (/^0x([0-9a-f]{2})+$/i.test(raw)) return `HEXTORAW('${raw.slice(2)}')`;
      break;
    case 'BOOLEAN':
      if (/^(true|1)$/i.test(raw.trim())) return 'TRUE';
      if (/^(false|0)$/i.test(raw.trim())) return 'FALSE';
      throw new Error(`BOOLEAN 請輸入 TRUE 或 FALSE：「${raw}」`);
    case 'ROWID':
    case 'UROWID':
      return `'${raw.replace(/'/g, "''")}'`;
    case '':
      return typeof v === 'number' ? raw : textLiteral(raw, t);
    default:
  }
  throw new Error(`不支援 ${type} 型別`);
}

/* ───────────────────────── 查詢結果 → SQL ───────────────────────── */

/** @typedef {{ name: string, type: string }} Column */

/** Oracle 的 IN 清單上限 */
const IN_LIMIT = 1000;

/**
 * @param {{ kind: 'select' | 'insert' | 'delete', table: string, columns: Column[], rows: any[][],
 *   use: number[], keys: number[] }} opt
 *   use：INSERT 要包含的欄位（索引）；keys：SELECT / DELETE 組成 WHERE 條件的欄位（索引）
 * @returns {{ sql: string, count: number, warnings: string[] }} count：指令數
 */
function generateSql({ kind, table, columns, rows, use, keys }) {
  const target = parseTableName(table).sql;
  if (!rows.length) throw new Error('查詢結果沒有資料');
  /** @type {Set<string>} */
  const warnings = new Set();
  // ROWID 是虛擬欄位，不加引號
  const colName = (/** @type {number} */ i) => (columns[i].name === 'ROWID' ? 'ROWID' : quoteIdent(columns[i].name));

  if (kind === 'insert') {
    const list = use.filter((i) => columns[i] && !['ROWID', 'UROWID'].includes(baseType(columns[i].type)));
    if (!list.length) throw new Error('請至少選擇一個欄位');
    const head = `INSERT INTO ${target} (${list.map(colName).join(', ')})`;
    const out = rows.map((row) => `${head} VALUES (${list.map((i) => {
      try { return literal(row[i], columns[i].type); } catch {
        warnings.add(`欄位 ${columns[i].name}（${columns[i].type}）有無法組成指令的值，已改為 NULL`);
        return 'NULL';
      }
    }).join(', ')});`);
    if (list.some((i) => TIMESTAMPS.has(baseType(columns[i].type)))) warnings.add('TIMESTAMP 欄位只保留到毫秒');
    return { sql: `${out.join('\n')}\n`, count: out.length, warnings: [...warnings] };
  }

  const list = keys.filter((i) => columns[i]);
  if (!list.length) throw new Error('請至少選擇一個條件欄位');
  const bad = list.find((i) => !isComparable(columns[i].type));
  if (bad !== undefined) throw new Error(`欄位 ${columns[bad].name}（${columns[bad].type}）不能當成條件`);
  if (list.some((i) => TIMESTAMPS.has(baseType(columns[i].type)))) warnings.add('TIMESTAMP 欄位只保留到毫秒，當成條件時可能比對不到資料');
  // 條件不能有轉換失敗的值，否則會選到（或刪到）別的資料，所以直接讓錯誤往外丟
  const lits = rows.map((row) => list.map((i) => literal(row[i], columns[i].type)));
  const cond = (/** @type {string[]} */ vals) => vals.map((v, k) => `${colName(list[k])} ${v === 'NULL' ? 'IS NULL' : `= ${v}`}`).join(' AND ');

  if (kind === 'delete') {
    const out = [...new Set(lits.map((v) => `DELETE FROM ${target} WHERE ${cond(v)};`))];
    return { sql: `${out.join('\n')}\n`, count: out.length, warnings: [...warnings] };
  }
  if (kind !== 'select') throw new Error(`不支援的指令：${kind}`);

  /** @type {string[]} */
  const ors = [];
  if (list.length === 1) {
    const name = colName(list[0]);
    const values = [...new Set(lits.map((v) => v[0]))];
    const nonNull = values.filter((v) => v !== 'NULL');
    if (nonNull.length === 1) ors.push(`${name} = ${nonNull[0]}`);
    else for (let i = 0; i < nonNull.length; i += IN_LIMIT) ors.push(`${name} IN (${nonNull.slice(i, i + IN_LIMIT).join(', ')})`);
    if (nonNull.length < values.length) ors.push(`${name} IS NULL`);
  } else {
    const all = [...new Set(lits.map(cond))];
    ors.push(...(all.length === 1 ? all : all.map((c) => `(${c})`)));
  }
  return { sql: `SELECT *\nFROM ${target}\nWHERE ${ors.join('\n   OR ')};\n`, count: 1, warnings: [...warnings] };
}

/* ───────────────────────── 單一資料表的查詢 ───────────────────────── */

/**
 * 遮掉字串、註解、括號內容，長度不變，用來安全地比對最外層的關鍵字。
 * 註解 → 空白；字串 → '…'；雙引號名稱 → Q；括號內 → ~
 * @param {string} sql
 */
function mask(sql) {
  let out = '';
  let depth = 0;
  const put = (/** @type {string} */ s) => { out += depth ? '~'.repeat(s.length) : s; };
  for (let i = 0; i < sql.length;) {
    const rest = sql.slice(i, i + 3);
    let end = -1;
    let fill = '';
    if (rest.startsWith('--')) { end = sql.indexOf('\n', i); fill = ' '; if (end < 0) end = sql.length; } else if (rest.startsWith('/*')) {
      end = sql.indexOf('*/', i + 2); end = end < 0 ? sql.length : end + 2; fill = ' ';
    } else if (/^q'/i.test(rest) && !/[\w$#]/.test(sql[i - 1] || '')) {
      const open = sql[i + 2] || '';
      const close = /** @type {Record<string, string>} */ ({ '[': ']', '(': ')', '{': '}', '<': '>' })[open] || open;
      end = sql.indexOf(`${close}'`, i + 3); end = end < 0 ? sql.length : end + 2; fill = "'";
    } else if (rest[0] === "'") {
      end = i + 1;
      while (end < sql.length && (sql[end] !== "'" || sql[end + 1] === "'")) end += sql[end] === "'" ? 2 : 1;
      end = Math.min(end + 1, sql.length); fill = "'";
    } else if (rest[0] === '"') { end = sql.indexOf('"', i + 1); end = end < 0 ? sql.length : end + 1; fill = 'Q'; }
    if (end >= 0) { put(fill.repeat(end - i)); i = end; continue; }
    const c = sql[i];
    if (c === ')' && depth) depth--;
    put(c);
    if (c === '(') depth++;
    i++;
  }
  return out;
}

const WORD = '[\\p{L}_][\\p{L}\\p{N}_$#]*';
const SINGLE = new RegExp(`^(\\s*SELECT\\s+)(\\S.*?)(\\s+FROM\\s+)(${WORD}(?:\\s*\\.\\s*${WORD})?)(?:(\\s+)(?!(?:WHERE|ORDER|FETCH|OFFSET)\\b)(${WORD}))?(?=\\s|$)`, 'isu');
const ITEM = new RegExp(`^(?:${WORD}\\s*\\.\\s*)*(?:\\*|${WORD})(?:\\s+(?:AS\\s+)?${WORD})?$`, 'iu');

/**
 * 查詢只讀取單一資料表（沒有 JOIN、彙總、DISTINCT、集合運算）時回傳其組成，否則回傳 null。
 * tail 為資料表之後的部分（WHERE … ORDER BY … FETCH …）。
 * @param {string} sql @returns {{ table: string, alias: string, tail: string } | null}
 */
function parseSingleTable(sql) {
  const text = String(sql).trim().replace(/;\s*$/, '');
  const m = mask(text);
  const hit = SINGLE.exec(m);
  if (!hit) return null;
  const items = hit[2].split(',').map((s) => s.trim());
  if (/^(DISTINCT|UNIQUE|ALL)\b/i.test(items[0]) || !items.every((s) => ITEM.test(s))) return null;
  const tableAt = hit[1].length + hit[2].length + hit[3].length;
  const table = text.slice(tableAt, tableAt + hit[4].length);
  const aliasAt = tableAt + hit[4].length + (hit[5] || '').length;
  const alias = hit[6] ? text.slice(aliasAt, aliasAt + hit[6].length) : '';
  const tailAt = hit[0].length + (/^\s*/.exec(m.slice(hit[0].length)) || [''])[0].length; // 遮罩中註解是空白，一併略過
  const tailMask = m.slice(tailAt).trim();
  if (tailMask && !/^(WHERE|ORDER|FETCH|OFFSET)\b/i.test(tailMask)) return null;
  if (/\b(SELECT|GROUP|HAVING|UNION|INTERSECT|MINUS|CONNECT|START|FOR)\b|;/i.test(tailMask)) return null;
  // ORDER BY 2 指的是原本的欄位順序，改寫成所有欄位後意思會不同
  if (!/^(\S+\.)?\*$/.test(hit[2].trim()) && /\bORDER\s+BY\s+(?:.*,\s*)?\d/is.test(tailMask)) return null;
  try { if (parseTableName(table).name === 'DUAL') return null; } catch { return null; }
  return { table, alias, tail: text.slice(tailAt).trim() };
}

/** 查詢中第一個資料表的名稱（當成產生 SQL 時的預設目標）；找不到時回傳空字串 @param {string} sql */
function guessTable(sql) {
  const m = mask(String(sql));
  const hit = new RegExp(`\\bFROM\\s+(${WORD}(?:\\s*\\.\\s*${WORD})?)`, 'iu').exec(m);
  if (!hit) return '';
  const at = hit.index + hit[0].length - hit[1].length;
  const table = String(sql).slice(at, at + hit[1].length);
  try { return parseTableName(table).name === 'DUAL' ? '' : table; } catch { return ''; }
}

const ROWID_ALIAS = 'TDX_ROWID';

/**
 * 編輯畫面使用的查詢：所有欄位，最後一欄是 ROWID
 * @param {{ table: string, alias?: string, tail?: string }} q
 */
function buildEditQuery({ table, alias, tail }) {
  const from = `${parseTableName(table).sql}${alias ? ` ${alias}` : ''}`;
  const rest = String(tail || '').trim().replace(/;\s*$/, '');
  // 條件由使用者輸入：重新解析一次，確定仍然是單一資料表的查詢
  if (!parseSingleTable(`SELECT * FROM ${from}${rest ? `\n${rest}` : ''}`)) {
    throw new Error('條件只能是 WHERE、ORDER BY、FETCH FIRST，而且只能查詢單一資料表');
  }
  const ref = alias || parseTableName(table).sql;
  return `SELECT ${ref}.*, ${ref}.ROWID AS ${ROWID_ALIAS}\nFROM ${from}${rest ? `\n${rest}` : ''}`;
}

/* ───────────────────────── 編輯的變更 → SQL ───────────────────────── */

/**
 * @typedef {{ deletes: string[], updates: { rowid: string, values: Record<string, string | null> }[],
 *   inserts: { values: Record<string, string | null> }[] }} Changes
 * values：欄位名稱 → 輸入的文字；null 或空字串 = NULL
 */

/**
 * 依序為刪除、更新、新增（先刪除，新增同一個鍵值時才不會重複）
 * @param {string} table @param {Column[]} columns @param {Changes} changes
 * @returns {{ kind: 'delete' | 'update' | 'insert', sql: string }[]}
 */
function buildChanges(table, columns, changes) {
  const target = parseTableName(table).sql;
  const types = new Map(columns.map((c) => [c.name, c.type]));
  const rowid = (/** @type {any} */ id) => {
    if (!/^[A-Za-z0-9+/*=]+$/.test(String(id || ''))) throw new Error(`ROWID 不正確：「${id}」`);
    return `'${id}'`;
  };
  const value = (/** @type {string} */ name, /** @type {any} */ v) => {
    const type = types.get(name);
    if (type === undefined) throw new Error(`資料表沒有欄位 ${name}`);
    try { return literal(v, type); } catch (err) { throw new Error(`欄位 ${name}：${/** @type {Error} */ (err).message}`); }
  };
  /** @type {{ kind: 'delete' | 'update' | 'insert', sql: string }[]} */
  const out = [];
  for (const id of changes.deletes || []) out.push({ kind: 'delete', sql: `DELETE FROM ${target} WHERE ROWID = ${rowid(id)}` });
  for (const u of changes.updates || []) {
    const set = Object.entries(u.values).map(([n, v]) => `${quoteIdent(n)} = ${value(n, v)}`);
    if (set.length) out.push({ kind: 'update', sql: `UPDATE ${target} SET ${set.join(', ')} WHERE ROWID = ${rowid(u.rowid)}` });
  }
  for (const r of changes.inserts || []) {
    const names = Object.keys(r.values);
    if (!names.length) throw new Error('新增的資料列沒有填寫任何欄位');
    out.push({ kind: 'insert', sql: `INSERT INTO ${target} (${names.map(quoteIdent).join(', ')}) VALUES (${names.map((n) => value(n, r.values[n])).join(', ')})` });
  }
  if (!out.length) throw new Error('沒有要儲存的變更');
  return out;
}

module.exports = { quoteIdent, parseTableName, baseType, isEditable, isComparable, literal, generateSql, mask, parseSingleTable, guessTable, buildEditQuery, buildChanges, ROWID_ALIAS };
