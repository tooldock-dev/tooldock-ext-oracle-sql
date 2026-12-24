'use strict';
/** PL/SQL 程序 / 函式的參數、呼叫區塊與結果，以及偵錯時要顯示的變數（純函式 + 讀取參數） */
const oracledb = require('oracledb');
const { ident, qualify } = require('./ddl');
const meta = require('./schema-meta');

/** @typedef {{ name: string, type: string, dir: 'IN' | 'OUT' | 'IN/OUT', defaulted: boolean, kind: string | null, position: number }} Arg */

/** 資料字典型別 → 畫面輸入的種類；null 表示不能直接輸入（紀錄、集合等） @param {string} t @param {string} dir */
function kindOf(t, dir) {
  if (/^(N?VARCHAR2|VARCHAR|N?CHAR|LONG|ROWID|UROWID)$/.test(t)) return 'string';
  if (/^(NUMBER|FLOAT|INTEGER|BINARY_INTEGER|PLS_INTEGER|BINARY_DOUBLE|BINARY_FLOAT)$/.test(t)) return 'number';
  if (t === 'DATE') return 'date';
  if (/^TIMESTAMP/.test(t)) return 'timestamp';
  if (/^(PL\/SQL )?BOOLEAN$/.test(t)) return 'boolean';
  if (/^N?CLOB$/.test(t)) return 'clob';
  if (t === 'RAW') return 'raw';
  if (t === 'REF CURSOR') return dir === 'OUT' ? 'cursor' : null;
  return null;
}

/**
 * 程式清單與參數。套件回傳所有公開的子程式（同名多載以 overload 區分）。
 * @param {any} conn @param {string} owner @param {string} object @param {string} type PROCEDURE / FUNCTION / PACKAGE
 */
async function programs(conn, owner, object, type) {
  const pkg = /^PACKAGE/.test(type);
  const list = pkg
    ? await meta.rows(conn, `SELECT procedure_name AS name, overload AS ovl, subprogram_id AS sid FROM all_procedures
        WHERE owner = :owner AND object_name = :object AND object_type = 'PACKAGE' AND procedure_name IS NOT NULL ORDER BY subprogram_id`, { owner, object })
    : [{ NAME: object, OVL: null }];
  const args = await meta.rows(conn, `SELECT object_name AS name, overload AS ovl, position AS pos, argument_name AS arg, data_type AS type, in_out AS dir, defaulted AS dflt
    FROM all_arguments WHERE owner = :owner AND data_level = 0 AND ${pkg ? 'package_name = :object' : 'package_name IS NULL AND object_name = :object'}
    ORDER BY object_name, overload, position`, { owner, object });
  return list.map((p) => {
    const own = args.filter((a) => a.NAME === p.NAME && (a.OVL || null) === (p.OVL || null) && a.TYPE);
    /** @returns {Arg} */
    const conv = (/** @type {any} */ a) => ({ name: a.ARG, type: a.TYPE, dir: a.DIR, defaulted: a.DFLT === 'Y', kind: kindOf(a.TYPE, a.DIR), position: a.POS });
    const ret = own.find((a) => a.POS === 0);
    return { owner, pkg: pkg ? object : null, name: p.NAME, overload: p.OVL || null, args: own.filter((a) => a.POS > 0).map(conv), returns: ret ? conv(ret) : null };
  });
}

const TYPES = {
  string: oracledb.STRING, number: oracledb.NUMBER, date: oracledb.DB_TYPE_DATE, timestamp: oracledb.DB_TYPE_TIMESTAMP,
  boolean: oracledb.DB_TYPE_BOOLEAN, clob: oracledb.DB_TYPE_CLOB, raw: oracledb.DB_TYPE_RAW, cursor: oracledb.CURSOR,
};

/** 畫面輸入 → JS 值 @param {string} name @param {string} kind @param {any} raw */
function parseValue(name, kind, raw) {
  const s = String(raw ?? '');
  if (kind === 'string' || kind === 'clob') return s;
  if (kind === 'number') {
    const t = s.replace(/,/g, '').trim();
    if (!t || Number.isNaN(Number(t))) throw new Error(`參數 ${name} 不是有效的數字：「${s}」`);
    return Number(t);
  }
  if (kind === 'boolean') return /^(true|1|y|yes)$/i.test(s.trim());
  if (kind === 'raw') {
    const h = s.trim().replace(/^0x/i, '');
    if (!/^([0-9a-f]{2})*$/i.test(h)) throw new Error(`參數 ${name} 應為十六進位，例如 0A1B`);
    return Buffer.from(h, 'hex');
  }
  const m = s.trim().match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?)?$/);
  const d = m && new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4] || 0), Number(m[5] || 0), Number(m[6] || 0), Number((m[7] || '0').padEnd(3, '0')));
  if (!m || !d || d.getMonth() !== Number(m[2]) - 1 || d.getDate() !== Number(m[3])) throw new Error(`參數 ${name} 的日期格式應為 YYYY-MM-DD 或 YYYY-MM-DD HH:MM[:SS]：「${s}」`);
  return d;
}

/**
 * 呼叫程式的匿名區塊與綁定參數
 * @param {{ owner: string, pkg: string | null, name: string, args: Arg[], returns: Arg | null }} prog
 * @param {Record<string, { mode: 'value' | 'null' | 'default', value?: any }>} values 以參數名稱為 key
 */
function buildCall(prog, values) {
  const target = prog.pkg ? `${qualify(prog.owner, prog.pkg)}.${ident(prog.name)}` : qualify(prog.owner, prog.name);
  /** @type {Record<string, any>} */ const binds = {};
  /** @type {{ bind: string, name: string, kind: string }[]} */ const outs = [];
  const pass = [];
  prog.args.forEach((a, i) => {
    const v = values[a.name] || { mode: 'null' };
    if (v.mode === 'default') {
      if (!a.defaulted) throw new Error(`參數 ${a.name} 沒有預設值`);
      return;
    }
    if (!a.kind) throw new Error(`參數 ${a.name} 的型別 ${a.type} 無法直接輸入，請用「產生呼叫區塊」後在編輯器中自行填寫`);
    const bind = `b${i}`;
    /** @type {any} */
    const b = { type: TYPES[/** @type {keyof typeof TYPES} */ (a.kind)] };
    if (a.dir === 'OUT') b.dir = oracledb.BIND_OUT;
    else {
      b.dir = a.dir === 'IN' ? oracledb.BIND_IN : oracledb.BIND_INOUT;
      b.val = v.mode === 'null' ? null : parseValue(a.name, a.kind, v.value);
    }
    if (a.dir !== 'IN') {
      if (a.kind === 'string' || a.kind === 'raw') b.maxSize = 32767;
      outs.push({ bind, name: a.name, kind: a.kind });
    }
    binds[bind] = b;
    pass.push(`${ident(a.name)} => :${bind}`);
  });
  let assign = '';
  if (prog.returns) {
    const k = prog.returns.kind;
    if (!k) throw new Error(`回傳型別 ${prog.returns.type} 無法直接顯示，請用「產生呼叫區塊」後在編輯器中處理`);
    binds.ret = { dir: oracledb.BIND_OUT, type: TYPES[/** @type {keyof typeof TYPES} */ (k)], ...(k === 'string' || k === 'raw' ? { maxSize: 32767 } : {}) };
    outs.unshift({ bind: 'ret', name: 'RETURN', kind: k });
    assign = ':ret := ';
  }
  return { block: `BEGIN\n  ${assign}${target}${pass.length ? `(${pass.join(', ')})` : ''};\nEND;`, binds, outs };
}

/** 可在編輯器修改的呼叫範本：以區域變數接 OUT 參數，並用 DBMS_OUTPUT 顯示 @param {Parameters<typeof buildCall>[0]} prog */
function callTemplate(prog) {
  const target = prog.pkg ? `${qualify(prog.owner, prog.pkg)}.${ident(prog.name)}` : qualify(prog.owner, prog.name);
  const decl = []; const show = [];
  const plType = (/** @type {Arg} */ a) => {
    if (a.kind === 'string') return 'VARCHAR2(32767)';
    if (a.kind === 'raw') return 'RAW(32767)';
    if (a.kind === 'cursor' || a.type === 'REF CURSOR') return 'SYS_REFCURSOR';
    return a.kind ? a.type.replace(/^PL\/SQL /, '') : `/* TODO：${a.type} 的實際型別 */`;
  };
  const print = (/** @type {Arg} */ a, /** @type {string} */ v, /** @type {string} */ label) => {
    if (a.kind === 'boolean') show.push(`  DBMS_OUTPUT.PUT_LINE('${label} = ' || CASE WHEN ${v} THEN 'TRUE' WHEN NOT ${v} THEN 'FALSE' ELSE 'NULL' END);`);
    else if (a.kind && a.kind !== 'cursor') show.push(`  DBMS_OUTPUT.PUT_LINE('${label} = ' || ${a.kind === 'clob' ? `DBMS_LOB.SUBSTR(${v}, 4000)` : v});`);
  };
  if (prog.returns) { decl.push(`  v_return ${plType(prog.returns)};`); print(prog.returns, 'v_return', 'RETURN'); }
  const lines = prog.args.map((a, i) => {
    const v = `v_${i + 1}`;
    decl.push(`  ${v} ${plType(a)}${a.dir === 'OUT' ? '' : ' := NULL'}; -- ${a.name} ${a.dir}${a.defaulted ? '（有預設值，可省略）' : ''}`);
    if (a.dir !== 'IN') print(a, v, a.name);
    return `    ${ident(a.name)} => ${v}`;
  });
  return `${decl.length ? `DECLARE\n${decl.join('\n')}\n` : ''}BEGIN\n  ${prog.returns ? 'v_return := ' : ''}${target}${lines.length ? `(\n${lines.join(',\n')}\n  )` : ''};\n${show.join('\n')}${show.length ? '\n' : ''}END;\n/`;
}

/**
 * 找出目前行可能看得到的變數：所在子程式的參數、區域變數與 FOR 迴圈變數，再加上套件層級的宣告。
 * 只是輔助顯示；實際能不能讀取由 DBMS_DEBUG 判斷，讀不到的不顯示。
 * @param {string[]} source @param {number} line 1 起算
 */
function visibleNames(source, line) {
  // 去掉註解與字串，保留行數
  const code = source.join('\n').replace(/\/\*[\s\S]*?\*\/|--[^\n]*|'(?:[^']|'')*'/g, (m) => m.replace(/[^\n]/g, ' ')).split('\n');
  const header = /^\s*(?:CREATE\s+(?:OR\s+REPLACE\s+)?)?(PROCEDURE|FUNCTION|TRIGGER|PACKAGE|TYPE)\b/i;
  let start = 0;
  for (let i = Math.min(line, code.length) - 1; i >= 0; i--) if (header.test(code[i])) { start = i; break; }
  /** @type {string[]} */ const names = [];
  const add = (/** @type {string} */ n) => { const u = n.toUpperCase(); if (!SKIP.has(u) && !names.includes(u)) names.push(u); };
  const scan = (/** @type {string} */ text) => {
    const re = /(?:^|[(,;]|\b(?:IS|AS|DECLARE)\b)\s*([A-Za-z][\w$#]*)\s+(?:CONSTANT\s+)?(?:(?:IN\s+OUT|IN|OUT)\s+)?(?:NOCOPY\s+)?[A-Za-z][\w$#.]*(?:%(?:ROW)?TYPE)?\s*(?:\([^)]*\))?\s*(?:NOT\s+NULL\s*)?(?=:=|;|,|\)|DEFAULT\b)/gi;
    for (let m = re.exec(text); m; m = re.exec(text)) { add(m[1]); re.lastIndex = m.index + m[0].length; }
    for (const m of text.matchAll(/\bFOR\s+([A-Za-z][\w$#]*)\s+IN\b/gi)) add(m[1]);
  };
  scan(code.slice(start, line).join('\n'));
  if (start > 0) { // 套件層級：第一個子程式之前的宣告
    const first = code.findIndex((l, i) => i > 0 && /^\s*(PROCEDURE|FUNCTION)\b/i.test(l));
    scan(code.slice(0, first < 0 ? 0 : first).join('\n'));
  }
  return names.slice(0, 60);
}
const SKIP = new Set(('BEGIN END IF THEN ELSE ELSIF LOOP WHILE FOR IN OUT RETURN IS AS DECLARE EXCEPTION WHEN TYPE SUBTYPE CURSOR PRAGMA PROCEDURE FUNCTION '
  + 'PACKAGE BODY TRIGGER SELECT INSERT UPDATE DELETE MERGE FROM WHERE INTO VALUES AND OR NOT NULL OPEN FETCH CLOSE COMMIT ROLLBACK RAISE EXIT CASE GOTO EXECUTE ON EACH ROW BEFORE AFTER INSTEAD OF').split(' '));

module.exports = { programs, buildCall, callTemplate, visibleNames, kindOf };
