// 共有リストAPIのテスト：node --test tests/list.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.SUMMIT_FS_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "list-"));
process.env.LIST_TEST_KEY = "test-key";
const { GET, POST } = await import("../api/list.js");
const url = "http://x/api/list";
const get = async (k = "test-key") => { const r = await GET(new Request(url, { headers: { "x-list-key": k } })); return [r.status, await r.json()]; };
const post = async (b, k = "test-key") => { const r = await POST(new Request(url, { method: "POST", headers: { "x-list-key": k }, body: JSON.stringify(b) })); return [r.status, await r.json()]; };
const id = (n) => "item" + String(n).padStart(6, "0");

test("合言葉がないと読み書きできない", async () => {
  assert.equal((await get("wrong"))[0], 404);
  assert.equal((await post({ op: "init", title: "x" }, ""))[0], 404);
});
test("作成は1回だけ", async () => {
  assert.equal((await post({ op: "init", title: "題名", names: { a: "A", b: "B" }, items: { [id(0)]: { text: "はじめ", who: "both" } } }))[0], 200);
  assert.equal((await post({ op: "init", title: "上書き" }))[0], 409);
  assert.equal((await get())[1].title, "題名");
});
test("同時に追加しても取りこぼさない", async () => {
  const r = await Promise.all([1, 2, 3, 4].map((n) => post({ op: "put", create: true, id: id(n), item: { text: "t" + n, who: "a" } })));
  assert.ok(r.every(([s]) => s === 200));
  assert.equal(Object.keys((await get())[1].items).length, 5);
});
test("一部の更新は他の欄を消さず、削除済みの項目を復活させない", async () => {
  await post({ op: "put", id: id(1), item: { done: true, doneAt: 5 } });
  assert.deepEqual((await get())[1].items[id(1)], { text: "t1", who: "a", done: true, doneAt: 5 });
  await post({ op: "delete", id: id(1) });
  await post({ op: "put", id: id(1), item: { done: false } });
  assert.equal((await get())[1].items[id(1)], undefined);
});
test("不正な入力を断る", async () => {
  assert.equal((await post({ op: "put", create: true, id: "__proto__", item: { text: "x" } }))[0], 400);
  assert.equal((await post({ op: "put", create: true, id: id(9), item: { text: "  " } }))[0], 400);
});
