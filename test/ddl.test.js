'use strict';
/** 產生 DDL 的文字處理與排序（不需要資料庫） */
const test = require('node:test');
const assert = require('node:assert/strict');
const { stripSchema, terminate, indexName, sortObjects } = require('../backend/ddl-export');
const { splitSql } = require('../backend/sql-split');

test('只移除來源 schema，其他 schema、字串與註解保留', () => {
  assert.equal(stripSchema('ALTER TABLE "HR"."A" ADD FOREIGN KEY ("X") REFERENCES "OTHER"."B" ("X")', 'HR'),
    'ALTER TABLE "A" ADD FOREIGN KEY ("X") REFERENCES "OTHER"."B" ("X")');
  assert.equal(stripSchema(`COMMENT ON TABLE "HR"."A" IS '"HR"."B" it''s "HR".'`, 'HR'), `COMMENT ON TABLE "A" IS '"HR"."B" it''s "HR".'`);
  assert.equal(stripSchema('CREATE TABLE "A" ("HR" NUMBER)', 'HR'), 'CREATE TABLE "A" ("HR" NUMBER)');
});

test('檢視表與 PL/SQL 只改名稱，內文保持原樣', () => {
  assert.equal(stripSchema('CREATE OR REPLACE FORCE EDITIONABLE VIEW "HR"."V" ("A") AS select a from "HR"."T"', 'HR'),
    'CREATE OR REPLACE FORCE EDITIONABLE VIEW "V" ("A") AS select a from "HR"."T"');
  assert.equal(stripSchema('CREATE OR REPLACE EDITIONABLE TRIGGER "HR"."G" before insert on "HR"."T"', 'HR'),
    'CREATE OR REPLACE EDITIONABLE TRIGGER "G" before insert on "HR"."T"');
});

test('結尾符號：PL/SQL 用 /，結尾是註解時 ; 另起一行，切割後與原本的指令相同', () => {
  const list = ['CREATE OR REPLACE EDITIONABLE PACKAGE "P" as\n procedure z;\nend;\n', 'CREATE VIEW "V" AS select 1 a from dual -- tail', 'CREATE TABLE "T" ("A" NUMBER) \n  '];
  const out = list.map(terminate);
  assert.ok(out[0].endsWith('end;\n/'));
  assert.ok(out[1].endsWith('-- tail\n;'));
  assert.ok(out[2].endsWith('NUMBER);'));
  assert.deepEqual(splitSql(out.join('\n\n')).map((s) => s.sql.trim()), list.map((s) => s.trim()));
});

test('索引名稱', () => {
  assert.equal(indexName('CREATE UNIQUE INDEX "HR"."IX" ON "HR"."T" ("A")'), 'IX');
  assert.equal(indexName('CREATE BITMAP INDEX "IX" ON "T" ("A")'), 'IX');
  assert.equal(indexName('ALTER TABLE "T"'), null);
});

test('依相依關係排序，循環相依時不會卡住', () => {
  const o = (type, name) => ({ type, name });
  const names = (list, deps) => sortObjects(list, deps.map(([from, to]) => ({ from, to }))).map((x) => x.name);
  assert.deepEqual(names([o('VIEW', 'A'), o('VIEW', 'B'), o('TABLE', 'T'), o('SEQUENCE', 'S')], [['VIEW:A', 'VIEW:B'], ['VIEW:B', 'TABLE:T']]), ['S', 'T', 'B', 'A']);
  assert.deepEqual(names([o('TABLE', 'T'), o('FUNCTION', 'F')], [['TABLE:T', 'FUNCTION:F']]), ['F', 'T']);
  assert.deepEqual(names([o('VIEW', 'A'), o('VIEW', 'B')], [['VIEW:A', 'VIEW:B'], ['VIEW:B', 'VIEW:A'], ['VIEW:A', 'VIEW:不在選取範圍']]).sort(), ['A', 'B']);
});
