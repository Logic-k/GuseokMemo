// store.json 스키마 마이그레이션 fixture 테스트 (node --test) — 구버전 store.json이
// 현재 스키마(v3, 휴지통)로 손실 없이 읽히는지, 휴지통 기한 정리 규칙을 단언한다.
// store.js는 Tauri 창 안에서 도는 모듈이라, 가져오기 전에 최소한의 window만 흉내 낸다
// (모듈 최상단이 창 라벨과 pagehide 리스너만 건드린다 — invoke는 호출하지 않는다).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

globalThis.window = {
  __TAURI_INTERNALS__: { metadata: { currentWindow: { label: "node-test" } } },
  addEventListener() {},
};
const { migrate, normalizeTrash, SCHEMA_VERSION, state, trashIndex, restoreFromTrash } = await import("../src/store.js");
const { currentLimits } = await import("../src/entitlements.js");

const fixture = (name) =>
  JSON.parse(readFileSync(new URL(`../plan_setup/fixtures/${name}`, import.meta.url), "utf8"));

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse("2026-11-30T12:00:00.000Z");

// 원본의 모든 키·값이 결과에 그대로 있다(추가는 허용, 변경·누락은 실패).
function assertKept(actual, expected, where) {
  for (const [k, v] of Object.entries(expected)) {
    assert.deepStrictEqual(actual[k], v, `${where}.${k}`);
  }
}

function assertLossless(raw, out) {
  assert.equal(out.version, SCHEMA_VERSION);
  assert.equal(out.indexes.length, raw.indexes.length);
  raw.indexes.forEach((idx, i) => assertKept(out.indexes[i], idx, `indexes[${i}]`));
  assertKept(out.common, raw.common, "common");
  for (const [k, v] of Object.entries(raw)) {
    if (["version", "common", "indexes"].includes(k)) continue;
    assert.deepStrictEqual(out[k], v, k);
  }
  assert.deepStrictEqual(out.trash, []);
}

test("schema version is 3", () => {
  assert.equal(SCHEMA_VERSION, 3);
});

test("v1 store.json (v0.2.x) loads into v3 without loss", () => {
  const raw = fixture("store-v1.json");
  const out = migrate(structuredClone(raw), { now: NOW, trashDays: 30 });
  assertLossless(raw, out);
  // v1에 없던 필드는 기본값으로 채워진다
  assert.equal(out.common.darkMode, "system");
  assert.equal(out.common.searchKey, "ctrl_shift_f");
  assert.ok(out.indexes.every((i) => i.hidden === false && Array.isArray(i.reminders)));
  assert.equal(out.templates.length, 3);
});

test("v2 store.json (v0.3.x) loads into v3 without loss", () => {
  const raw = fixture("store-v2.json");
  const out = migrate(structuredClone(raw), { now: NOW, trashDays: 30 });
  assertLossless(raw, out);
  assert.deepStrictEqual(out.indexes[1].reminders, raw.indexes[1].reminders);
  assert.equal(out.indexes[2].hidden, true);
  assert.deepStrictEqual(out.futureKey, { keep: [1, 2, 3] });
});

test("migrating a v3 store again changes nothing", () => {
  const once = migrate(fixture("store-v2.json"), { now: NOW, trashDays: 30 });
  const twice = migrate(structuredClone(once), { now: NOW, trashDays: 30 });
  assert.equal(JSON.stringify(twice), JSON.stringify(once));
});

test("trash keeps entries within the retention days and purges older ones", () => {
  const index = fixture("store-v2.json").indexes[1];
  const iso = (msAgo) => new Date(NOW - msAgo).toISOString();
  const raw = {
    version: 3,
    indexes: [{ id: "a", title: "a" }],
    trash: [
      { id: "x-old", deletedAt: iso(31 * DAY), index: { id: "old", title: "old" } },
      { id: "x-edge", deletedAt: iso(30 * DAY - 1000), index: { id: "edge" } },
      { id: "x-new", deletedAt: iso(DAY), index },
      { id: "x-nodate", index: { id: "nodate" } },
      { id: "x-new", deletedAt: iso(2 * DAY), index: { id: "dup" } },
      { id: "x-noindex", deletedAt: iso(DAY) },
      "junk",
    ],
  };
  const out = migrate(raw, { now: NOW, trashDays: 30 });
  assert.deepStrictEqual(
    out.trash.map((e) => e.index.id),
    ["edge", index.id, "nodate", "dup"]
  );
  // 삭제한 인덱스의 데이터(본문·이미지·리마인더)는 그대로 보관된다
  assert.deepStrictEqual(out.trash[1].index, index);
  // 날짜를 모르는 항목은 지금부터 기한을 센다, 중복 id는 새 id로
  assert.equal(out.trash[2].deletedAt, new Date(NOW).toISOString());
  assert.equal(new Set(out.trash.map((e) => e.id)).size, 4);
});

test("without a retention policy nothing is purged", () => {
  const list = [{ id: "x1", deletedAt: new Date(NOW - 400 * DAY).toISOString(), index: { id: "i" } }];
  assert.equal(normalizeTrash(list, { now: NOW, trashDays: undefined }).length, 1);
  assert.equal(normalizeTrash(list, { now: NOW, trashDays: 30 }).length, 0);
});

// --- 휴지통 코어(trashIndex·restoreFromTrash) — 모듈 state를 직접 채워 엣지를 본다 ---
function seed(indexes, lastIndexId) {
  state.indexes = indexes.map((i) => ({ title: i.id, content: "", images: [], hidden: false, ...i }));
  state.trash = [];
  state.common.lastIndexId = lastIndexId || state.indexes[0].id;
}

test("trashing keeps the last index and refuses unknown ids", () => {
  seed([{ id: "only" }]);
  assert.equal(trashIndex("only"), null);
  assert.equal(state.indexes.length, 1);
  seed([{ id: "a" }, { id: "b" }]);
  assert.equal(trashIndex("nope"), null);
  assert.equal(state.trash.length, 0);
});

test("trashing the last visible index shows another and moves lastIndexId", () => {
  seed([{ id: "h1", hidden: true }, { id: "v1" }, { id: "h2", hidden: true }], "v1");
  const entry = trashIndex("v1", NOW);
  assert.ok(entry);
  assert.equal(entry.deletedAt, new Date(NOW).toISOString());
  assert.equal(entry.index.id, "v1");
  assert.ok(state.indexes.some((i) => i.hidden !== true), "one index must stay visible");
  assert.equal(state.indexes[0].hidden, false);
  assert.equal(state.common.lastIndexId, "h1");
});

test("restore appends, keeps data, and renames an id that is already taken", () => {
  seed([{ id: "a" }, { id: "b", content: "<p>B</p>", images: [{ src: "x" }] }]);
  const entry = trashIndex("b", NOW);
  state.indexes.push({ id: "b", title: "same id came back", content: "", images: [], hidden: false });
  const r = restoreFromTrash(entry.id);
  assert.equal(r.ok, true);
  assert.notEqual(r.index.id, "b");
  assert.equal(r.index.content, "<p>B</p>");
  assert.deepStrictEqual(r.index.images, [{ src: "x" }]);
  assert.equal(state.indexes[state.indexes.length - 1], r.index);
  assert.equal(state.trash.length, 0);
  assert.deepStrictEqual(restoreFromTrash(entry.id), { ok: false, reason: "missing" });
});

test("restore is refused at the index limit and the entry stays", () => {
  const max = currentLimits().maxIndexes;
  seed(Array.from({ length: max }, (_, i) => ({ id: "f" + i })));
  const entry = trashIndex("f0", NOW);
  state.indexes.push({ id: "refill", title: "r", content: "", images: [], hidden: false });
  assert.equal(state.indexes.length, max);
  assert.deepStrictEqual(restoreFromTrash(entry.id), { ok: false, reason: "full" });
  assert.equal(state.trash.length, 1);
});
