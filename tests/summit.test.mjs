// 参加者アプリAPI（api/summit.js）のテスト：node tests/summit.test.mjs
// メールで戻る・会場QR。会場QRの合言葉はここに書かない（公開リポジトリのため）。環境変数 EV_KEYS（JSON）があるときだけ、本物のQRも確かめる
import assert from "node:assert/strict";
import fs from "node:fs";
const DIR = (process.env.SUMMIT_FS_DIR = "/tmp/summittest" + Date.now()); process.env.AUTH_SECRET = "test-secret";
delete process.env.RESEND_API_KEY;
const mod = await import(new URL("../api/summit.js", import.meta.url).href);
let now = Date.parse("2026-12-30T12:00:00+09:00"); Date.now = () => now; // 時計を固定して進める
const call = async (a, body, ck = "") => {
  const r = await mod.POST({ url: "https://x/api/summit?a=" + a, method: "POST", headers: { get: (n) => (n === "cookie" ? ck : null) }, text: async () => JSON.stringify(body || {}) });
  return { s: r.status, j: await r.json().catch(() => ({})), c: (r.headers.get("set-cookie") || "").split(";")[0] };
};
const me = async (ck) => (await mod.GET({ url: "https://x/api/summit?a=me", method: "GET", headers: { get: (n) => (n === "cookie" ? ck : null) } })).json();
const reg = async (name) => { const r = await call("register", { profile: { name, title: "高校生", doing: "企画", grade: "高校生" }, prefs: { met: {}, came: { yoru0117: 1, bad: 1 } } }); assert.equal(r.s, 200); return { ck: r.c, id: r.j.me.id, code: r.j.code }; };
const mail = (e) => { try { return fs.readFileSync(`${DIR}/mail/${e}.txt`, "utf8").match(/\b(\d{6})\b/)[1]; } catch { return null; } };
const clearMail = () => fs.rmSync(DIR + "/mail", { recursive: true, force: true });
const min = (n) => { now += n * 60000; };
const link = async (u, email) => { const r = await call("mail_start", { email, mode: "link" }, u.ck); assert.equal(r.s, 200, JSON.stringify(r.j)); return call("mail_verify", { email, code: mail(email), mode: "link" }, u.ck); };

const A = await reg("A"), B = await reg("B");
assert.equal((await me(A.ck)).mail, false); assert.deepEqual((await me(A.ck)).prefs.came, { yoru0117: 1 });
assert.equal((await call("mail_start", { email: "a@example.com", mode: "link" })).s, 401); // カードがない人は登録できない
assert.equal((await link(A, "A@Example.com ".trim().toLowerCase())).j.mail, true);
assert.equal((await me(A.ck)).mail, true);
// アドレスもコードも、そのままの形ではどこにも残らない／ほかの人にも見えない
clearMail();
const dump = fs.readdirSync(DIR, { recursive: true }).filter((f) => fs.statSync(`${DIR}/${f}`).isFile()).map((f) => f + fs.readFileSync(`${DIR}/${f}`, "utf8")).join("\n");
assert.ok(!/example\.com/.test(dump) && !dump.includes(A.code) && !dump.includes(A.code.replace(/-/g, "")));
const list = await (await mod.GET({ url: "https://x/api/summit?a=people", headers: { get: (n) => (n === "cookie" ? B.ck : null) }, method: "GET" })).json();
assert.ok(list.people.length === 2 && list.people.every((p) => !("mh" in p) && !("mail" in p)));
// 使い終わったコードは使えない。登録のないアドレスでも返事は同じで、メールは飛ばない
min(2);
let r1 = await call("mail_start", { email: "nobody@example.com", mode: "back" }), r2 = await call("mail_start", { email: "a@example.com", mode: "back" });
assert.deepEqual([r1.s, r1.j], [r2.s, r2.j]); assert.equal(mail("nobody@example.com"), null);
// まちがい5回で止まる（同時に試しても超えない）
const real = mail("a@example.com"), bad = real === "000000" ? "111111" : "000000";
const tries = await Promise.all(Array.from({ length: 12 }, () => call("mail_verify", { email: "a@example.com", code: bad, mode: "back" })));
assert.ok(tries.every((t) => t.s !== 200));
for (let i = 0; i < 5; i++) await call("mail_verify", { email: "a@example.com", code: bad, mode: "back" });
assert.equal((await call("mail_verify", { email: "a@example.com", code: real, mode: "back" })).s, 401);
// メールで戻れる
min(2); await call("mail_start", { email: "a@example.com", mode: "back" });
let r = await call("mail_verify", { email: "a@example.com", code: mail("a@example.com"), mode: "back" });
assert.equal(r.s, 200); assert.equal(r.j.me.id, A.id); assert.equal(r.j.code, A.code); assert.equal(r.c, A.ck);
assert.equal((await call("mail_verify", { email: "a@example.com", code: mail("a@example.com"), mode: "back" })).s, 401);
// 期限切れ
min(2); await call("mail_start", { email: "a@example.com", mode: "back" }); min(11);
assert.equal((await call("mail_verify", { email: "a@example.com", code: mail("a@example.com"), mode: "back" })).s, 401);
// カードを編集してもメールの登録は残る
await call("register", { profile: { name: "A2", title: "高校生", doing: "企画" } }, A.ck); assert.equal((await me(A.ck)).mail, true);
// 1アドレス1日5通まで
clearMail(); for (let i = 0; i < 6; i++) { min(2); await call("mail_start", { email: "a@example.com", mode: "back" }); }
min(2); clearMail(); await call("mail_start", { email: "a@example.com", mode: "back" }); assert.equal(mail("a@example.com"), null);
// 登録し直した人が同じメールを使うと、どちらのカードを使うか選べる
now += 24 * 3600e3; const C = await reg("C");
r = await link(C, "a@example.com"); assert.equal(r.j.other, true); assert.equal((await me(C.ck)).mail, false);
assert.equal((await call("mail_choose", { tok: r.j.tok + "x", use: "old" }, C.ck)).s, 401);
let ch = await call("mail_choose", { tok: r.j.tok, use: "old" }, C.ck);
assert.equal(ch.j.me.id, A.id); assert.equal((await me(C.ck)).me, null); // 重複したカードは消える
min(2); r = await link(B, "a@example.com"); assert.equal(r.j.other, true);
assert.equal((await call("mail_choose", { tok: r.j.tok, use: "new" }, B.ck)).j.mail, true);
assert.equal((await me(A.ck)).mail, false); assert.equal((await me(A.ck)).me.id, A.id); assert.equal((await me(B.ck)).mail, true);
// 確認用の印（tok）は運営ログインには使えない
assert.equal((await me("nxa=" + encodeURIComponent(r.j.tok))).role, "guest");
// 1日の全体の上限
process.env.MEMBER_MAIL_DAILY = "1"; now += 24 * 3600e3;
assert.equal((await call("mail_start", { email: "x1@example.com", mode: "link" }, A.ck)).s, 200);
assert.equal((await call("mail_start", { email: "x2@example.com", mode: "link" }, A.ck)).s, 429);
delete process.env.MEMBER_MAIL_DAILY;
// カードを消すと、メールの対応表も消える
await call("delete_me", {}, B.ck); assert.equal(fs.readdirSync(DIR + "/link").length, 0);

// 会場QR
assert.equal((await call("checkin", { ev: "yoru0117", k: "WRONG" }, A.ck)).s, 403);
assert.equal((await call("checkin", { ev: "constructor", k: "x" }, A.ck)).s, 404);
assert.equal((await call("here", { ev: "yoru0117" }, A.ck)).s, 403); // 読んでいない人は一覧を見られない（自己申告の came は効かない）
if (process.env.EV_KEYS) {
  const K = JSON.parse(process.env.EV_KEYS), D = await reg("D"), E = await reg("E"), days = { yoru0117: "2027-01-17", yoru0221: "2027-02-21", yoru0313: "2027-03-13", summit27: "2027-03-26" };
  for (const [ev, k] of Object.entries(K)) {
    now = Date.parse(days[ev] + "T00:00:00+09:00") - 60000; assert.equal((await call("checkin", { ev, k }, D.ck)).s, 409);
    now += 17 * 3600e3; assert.equal((await call("checkin", { ev, k })).s, 401);
    assert.deepEqual((await call("checkin", { ev, k }, D.ck)).j.ids, [D.id]);
    assert.equal((await call("here", { ev }, E.ck)).s, 403);
    await call("checkin", { ev, k }, E.ck); await call("checkin", { ev, k }, E.ck); min(1);
    assert.deepEqual((await call("here", { ev }, D.ck)).j.ids.sort(), [D.id, E.id].sort());
    fs.writeFileSync(`${DIR}/db/came-${ev}.json`, JSON.stringify({ ids: { [E.id]: 1 } })); min(1); // 抜けていても入れ直す
    assert.ok((await call("here", { ev }, D.ck)).j.ids.includes(D.id));
    now += 24 * 3600e3; assert.equal((await call("checkin", { ev, k }, A.ck)).s, 409); assert.equal((await call("here", { ev }, D.ck)).s, 200);
  }
  await call("delete_me", {}, D.ck); min(1);
  for (const ev of Object.keys(K)) assert.ok(!fs.readFileSync(`${DIR}/db/came-${ev}.json`, "utf8").includes(D.id));
}
fs.rmSync(DIR, { recursive: true, force: true });
console.log("all tests passed");
