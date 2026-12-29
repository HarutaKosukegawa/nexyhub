// 参加申込API（api/entry.js）のテスト：node tests/entry.test.mjs
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
const DIR = (process.env.SUMMIT_FS_DIR = "/tmp/entrytest" + Date.now()); process.env.AUTH_SECRET = "test-secret"; process.env.OWNER_EMAILS = "owner@example.com";
delete process.env.RESEND_API_KEY; delete process.env.ENTRY_OPEN; delete process.env.VERCEL_ENV;
const mod = await import(new URL("../api/entry.js", import.meta.url).href);
let now = Date.parse("2027-01-12T12:00:00+09:00"); Date.now = () => now;
const hd = (ck, ip) => ({ get: (n) => ({ cookie: ck, "content-type": "application/json", "x-forwarded-for": ip })[n] ?? null });
const call = async (a, body, ck = "", ip = "") => { const r = await mod.POST({ url: "https://x/api/entry?a=" + a, method: "POST", headers: hd(ck, ip), text: async () => JSON.stringify(body || {}) }); return { s: r.status, j: await r.json() }; };
const list = async (ck = "") => { const r = await mod.GET({ url: "https://x/api/entry?a=list", method: "GET", headers: hd(ck) }); return { s: r.status, j: await r.json() }; };
const key = crypto.createHash("sha256").update("nx-auth:test-secret").digest();
const sign = (o) => { const t = Buffer.from(JSON.stringify(o)).toString("base64url"); return "nxa=" + t + "." + crypto.createHmac("sha256", key).update(t).digest("base64url"); };
const OWN = sign({ e: "owner@example.com", x: now + 9e9 }), STAFF = sign({ e: "staff@example.com", x: now + 9e9 });
const base = { name: "山田 花子", kana: "ヤマダ ハナコ", grade: "高校2年", school: "テスト高校", pref: "東京都", email: "Hanako@Example.com", how: "学校", why: "楽しそうだから", photo: true, agree: true };
const files = (d) => { try { return fs.readdirSync(`${DIR}/${d}`); } catch { return []; } };

// 申込 → 入場券。返事に、メール・学校名・きっかけは入らない
const A = await call("apply", base); assert.equal(A.s, 200, JSON.stringify(A.j)); assert.match(A.j.t, /^[A-Z2-9]{16}$/); assert.equal(A.j.mailed, true);
assert.deepEqual(Object.keys(A.j.ticket).sort(), ["grade", "id", "kids", "name", "photo", "ref", "status"]);
const mail = fs.readFileSync(`${DIR}/mail/hanako@example.com.txt`, "utf8"); assert.ok(mail.includes("/entry#t=" + A.j.t));
// 券の合言葉は、保存したファイルにそのまま残らない。QRの番号では券を開けない
for (const f of files("entry/p")) assert.ok(!fs.readFileSync(`${DIR}/entry/p/${f}`, "utf8").includes(A.j.t));
assert.equal((await call("ticket", { t: A.j.ticket.id })).s, 404); assert.equal((await call("ticket", { t: A.j.t })).j.ticket.name, "山田 花子");
assert.equal((await call("ticket", { t: "../../db/people" })).s, 404); assert.equal((await call("ticket", {})).s, 404);
// 同じ人の二重申込は1件のまま。ほかの人が試しても券は返らない
const d = await call("apply", { ...base, name: "山田花子" }); assert.equal(d.j.dup, true); assert.ok(!d.j.t && !d.j.ticket); assert.equal(files("entry/p").length, 1);
// 入力の間違い
for (const [ch, f] of [[{ name: " " }, "name"], [{ kana: "山田" }, "kana"], [{ grade: "x" }, "grade"], [{ pref: "" }, "pref"], [{ email: "a@b" }, "email"], [{ how: "" }, "how"], [{ why: "x" }, "why"], [{ photo: "true" }, "photo"], [{ agree: false }, "agree"], [{ grade: "高校1年" }, "u16"], [{ grade: "高校1年", u16: true }, "guard"], [{ grade: "中学2年" }, "guard"]]) {
  const r = await call("apply", { ...base, name: "別の人", ...ch }); assert.equal(r.s, 400); assert.equal(r.j.field, f);
}
// メールなしの中学生（保護者の了解あり）。協賛への提供は、未成年の学年では記録しない
const B = await call("apply", { ...base, name: "中学 太郎", kana: "ちゅうがく たろう", grade: "中学2年", email: "", guard: true, share: true }); assert.equal(B.s, 200); assert.equal(B.j.mailed, false);
assert.equal((await call("apply", { ...base, name: "中学 太郎", kana: "ちゅうがく たろう", grade: "中学2年", email: "", guard: true })).j.dup, true);
// 友だちの分は3人まで。誰の紹介かが残る
for (let i = 0; i < 3; i++) assert.equal((await call("apply", { ...base, name: "友" + i, by: A.j.t })).s, 200);
assert.equal((await call("apply", { ...base, name: "友3", by: A.j.t })).s, 409);
// 取り消し・もどす・取り消したあとの申込しなおし
assert.equal((await call("cancel", { t: B.j.t })).j.ticket.status, "cancel"); assert.equal((await call("undo", { t: B.j.t })).j.ticket.status, "ok");
await call("cancel", { t: A.j.t }); const A2 = await call("apply", base); assert.ok(A2.j.t && A2.j.t !== A.j.t);
// 名簿は管理者だけ
assert.equal((await list()).s, 403); assert.equal((await list(STAFF)).s, 403); assert.equal((await list(OWN + "x")).s, 403); assert.equal((await list(sign({ e: "owner@example.com", x: now - 1 }))).s, 403);
const L = await list(OWN); assert.equal(L.s, 200); assert.equal(L.j.rows.length, 6);
const kid = L.j.rows.find((r) => r.n === "中学 太郎"); assert.equal(kid.sh, false); assert.equal(kid.u, true);
assert.equal(L.j.rows.find((r) => r.n === "友0").r, A.j.ticket.ref); assert.ok(!JSON.stringify(L.j).includes(A.j.t));
fs.rmSync(`${DIR}/entry/index.json`); assert.equal((await list(OWN)).j.rows.length, 6);
// アプリのカードとつなぐ
const code = "ABCDEFGHJKLM", app = crypto.createHash("sha256").update("nexy27:" + code).digest("hex").slice(0, 24);
assert.equal((await call("link", { t: A2.j.t }, "nx=" + code)).s, 401);
fs.mkdirSync(DIR + "/db", { recursive: true }); fs.writeFileSync(DIR + "/db/people.json", JSON.stringify({ people: { [app]: {} } }));
assert.equal((await call("link", { t: A2.j.t }, "nx=" + code)).s, 200); assert.equal(JSON.parse(fs.readFileSync(`${DIR}/entry/p/${A2.j.ticket.id}.json`)).app, app);
// 同時の申込でも取りこぼさない
const many = await Promise.all(Array.from({ length: 8 }, (_, i) => call("apply", { ...base, name: "同時" + i, email: "" })));
assert.ok(many.every((r) => r.s === 200), JSON.stringify(many.map((r) => r.j)));
assert.equal((await list(OWN)).j.rows.length, 14);
await call("cancel", { t: many[0].j.t }); assert.equal((await list(OWN)).j.rows.find((r) => r.n === "同時0").st, "cancel"); // 変わった分だけ読み直す
// 通信が切れて送り直した本人には同じ券を返す。目印が違えば返さない
const rid = "a1b2c3d4e5f6a7b8c9d0", R1 = await call("apply", { ...base, name: "再送", rid }); assert.equal((await call("apply", { ...base, name: "再送", rid })).j.t, R1.j.t); assert.ok(!(await call("apply", { ...base, name: "再送", rid: rid + "x" })).j.t);
// メールの上限を超えた分は未送信として残り、あとで1回だけ届く
const cnt = () => JSON.parse(fs.readFileSync(DIR + "/db/mailcount.json")); fs.writeFileSync(DIR + "/db/mailcount.json", JSON.stringify({ ...cnt(), n: 70 }));
const U = await call("apply", { ...base, name: "未送信", email: "late@example.com" }); assert.equal(U.j.mailed, false); const late = () => fs.existsSync(DIR + "/mail/late@example.com.txt"); assert.ok(!late());
const rest = async () => (await mod.GET({ url: "https://x/api/entry?a=mailrest", method: "GET", headers: hd("") })).json(); now += 180000;
fs.writeFileSync(DIR + "/db/mailcount.json", JSON.stringify({ day: "", n: 0 })); assert.equal((await rest()).n, 1); assert.ok(late()); now += 180000; assert.equal((await rest()).n, 0);
// 同じ場所からの大量送信・自動送信
let last; for (let i = 0; i < 1001; i++) last = await call("apply", {}, "", "1.2.3.4"); assert.equal(last.s, 429);
assert.equal((await call("apply", { ...base, name: "機械", web: "x" })).s, 400);
// 受付前は閉じている／前日で締め切る
const dir = process.env.SUMMIT_FS_DIR; now = Date.parse("2027-03-26T00:00:00+09:00"); assert.equal((await call("apply", { ...base, name: "当日" })).s, 409); now = Date.parse("2027-01-12T12:00:00+09:00");
delete process.env.SUMMIT_FS_DIR; assert.equal((await call("apply", { ...base, name: "受付前" })).s, 403); process.env.ENTRY_OPEN = "1"; process.env.SUMMIT_FS_DIR = dir;
fs.rmSync(DIR, { recursive: true, force: true }); console.log("ok: 参加申込");
