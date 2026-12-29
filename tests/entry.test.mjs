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
process.env.ENTRY_LIST_EMAILS = "owner@example.com";
const OWN = sign({ e: "owner@example.com", x: now + 9e9 }), STAFF = sign({ e: "staff@example.com", x: now + 9e9 });
const base = { name: "山田 花子", kana: "ヤマダ ハナコ", grade: "高校2年", school: "テスト高校", pref: "東京都", email: "Hanako@Example.com", how: "学校", why: "楽しそうだから", photo: true, agree: true };
const files = (d) => { try { return fs.readdirSync(`${DIR}/${d}`); } catch { return []; } };

// 申込 → 入場券。返事に、メール・学校名・きっかけは入らない
const A = await call("apply", base); assert.equal(A.s, 200, JSON.stringify(A.j)); assert.match(A.j.t, /^[A-Z2-9]{16}$/); assert.equal(A.j.mailed, true);
assert.deepEqual(Object.keys(A.j.ticket).sort(), ["grade", "id", "kids", "name", "photo", "ref", "status"]);
const mail = fs.readFileSync(`${DIR}/mail/hanako@example.com.txt`, "utf8"); assert.ok(mail.includes("/entry#t=" + A.j.t));
// カレンダーの招待：予定番号は取り消しと同じ、入場券の番号やリンクは入れない、1行75バイトまで
const calOf = (m) => m.slice(m.indexOf("BEGIN:VCALENDAR")), C1 = calOf(mail), uid = (c) => c.match(/UID:(\S+)/)[1], seq = (c) => +c.match(/SEQUENCE:(\d+)/)[1];
assert.match(C1, /METHOD:REQUEST\r\n/); assert.match(C1, /DTSTART:20270326T013000Z/); assert.match(C1, /DTEND:20270326T100000Z/); assert.ok(C1.replace(/\r\n /g, "").includes("mailto:hanako@example.com"));
assert.ok(!C1.includes(A.j.ticket.id) && !C1.replace(/\r\n /g, "").includes(A.j.t)); assert.ok(C1.split("\r\n").every((l) => Buffer.byteLength(l) <= 75));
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
// メールなしの中学生（保護者の同意あり）
const B = await call("apply", { ...base, name: "中学 太郎", kana: "ちゅうがく たろう", grade: "中学2年", email: "", guard: true, share: true }); assert.equal(B.s, 200); assert.equal(B.j.mailed, false);
assert.equal((await call("apply", { ...base, name: "中学 太郎", kana: "ちゅうがく たろう", grade: "中学2年", email: "", guard: true })).j.dup, true);
// 友だちの分は3人まで。誰の紹介かが残る
for (let i = 0; i < 3; i++) assert.equal((await call("apply", { ...base, name: "友" + i, by: A.j.t })).s, 200);
assert.equal((await call("apply", { ...base, name: "友3", by: A.j.t })).s, 409);
// 取り消し・もどす・取り消したあとの申込しなおし
assert.equal((await call("cancel", { t: B.j.t })).j.ticket.status, "cancel"); assert.equal((await call("undo", { t: B.j.t })).j.ticket.status, "ok");
await call("cancel", { t: A.j.t }); { const c = calOf(fs.readFileSync(`${DIR}/mail/hanako@example.com.txt`, "utf8")); assert.match(c, /METHOD:CANCEL/); assert.match(c, /STATUS:CANCELLED/); assert.equal(uid(c), uid(C1)); assert.ok(seq(c) > seq(C1)); }
const A2 = await call("apply", base); assert.ok(A2.j.t && A2.j.t !== A.j.t);
// 名簿は管理者だけ
assert.equal((await list()).s, 403); assert.equal((await list(STAFF)).s, 403); assert.equal((await list(OWN + "x")).s, 403); assert.equal((await list(sign({ e: "owner@example.com", x: now - 1 }))).s, 403);
const L = await list(OWN); assert.equal(L.s, 200); assert.equal(L.j.rows.length, 6);
const kid = L.j.rows.find((r) => r.n === "中学 太郎"); assert.equal(kid.sh, true); assert.equal(kid.u, true);
assert.equal(L.j.rows.find((r) => r.n === "友0").r, A.j.ticket.ref); assert.ok(!JSON.stringify(L.j).includes(A.j.t));
fs.rmSync(`${DIR}/entry/index.json`); assert.equal((await list(OWN)).j.rows.length, 6);
// アプリのカードとつなぐ
const code = "ABCDEFGHJKLM", app = crypto.createHash("sha256").update("nexy27:" + code).digest("hex").slice(0, 24);
assert.equal((await call("link", { t: A2.j.t }, "nx=" + code)).s, 401);
fs.mkdirSync(DIR + "/db", { recursive: true }); fs.writeFileSync(DIR + "/db/people.json", JSON.stringify({ people: { [app]: {} } }));
assert.equal((await call("link", { t: A2.j.t }, "nx=" + code)).s, 200); assert.equal(JSON.parse(fs.readFileSync(`${DIR}/entry/p/${A2.j.ticket.id}.json`)).app, app);
// 申し込んだ人は、ログイン済みでアプリに入れる
{
  const sm = await import(new URL("../api/summit.js", import.meta.url).href);
  const start = async (b, ck = "") => { const r = await mod.POST({ url: "https://x/api/entry?a=start", method: "POST", headers: hd(ck), text: async () => JSON.stringify(b) }); return { s: r.status, ck: (r.headers.get("set-cookie") || "").split(";")[0] }; };
  const me = async (ck) => (await sm.GET({ url: "https://x/api/summit?a=me", method: "GET", headers: hd(ck) })).json(), ppl = async (ck) => (await sm.GET({ url: "https://x/api/summit?a=people", method: "GET", headers: hd(ck) })).json();
  const register = async (ck, name) => { const r = await sm.POST({ url: "https://x/api/summit?a=register", method: "POST", headers: hd(ck), text: async () => JSON.stringify({ profile: { name, title: "高校2年", doing: "企画", grade: "高校生" } }) }); return r.json(); };
  fs.writeFileSync(DIR + "/db/people.json", JSON.stringify({ people: {} })); now += 60000;
  const N = await call("apply", { ...base, name: "新規", email: "new@example.com" }), m = fs.readFileSync(`${DIR}/mail/new@example.com.txt`, "utf8").match(/&m=(\w+)/)[1];
  assert.ok(!JSON.stringify(N.j).includes(m)); // メールの印は、画面には返さない
  const s = await start({ t: N.j.t }); assert.equal(s.s, 200); const M = (await me(s.ck)).me; assert.equal(M.draft, true); assert.equal(M.name, "新規"); assert.equal(M.grade, "高校生");
  assert.equal((await ppl(s.ck)).locked, false); assert.equal((await ppl(s.ck)).people.length, 0); assert.equal((await ppl("")).locked, true); // 登録するまで一覧に出ない
  assert.equal((await start({ t: N.j.t })).ck, s.ck); // 別の端末から開いても同じカード
  assert.equal((await start({ t: N.j.t, m })).ck, s.ck); const g = await register(s.ck, "新規"); assert.equal(g.created, true); assert.equal(g.mail, true); assert.equal((await ppl(s.ck)).people.length, 1);
  // 同じメールの別の申込：控えメールから開いた本人だけが前のカードに戻れる。画面から（他人がアドレスを書いただけ）では入れない
  const X = await call("apply", { ...base, name: "別名", email: "new@example.com" }), x1 = await start({ t: X.j.t }); assert.notEqual(x1.ck, s.ck);
  const mx = fs.readFileSync(`${DIR}/mail/new@example.com.txt`, "utf8").match(/&m=(\w+)/)[1]; assert.equal((await start({ t: X.j.t, m: mx })).ck, s.ck); assert.notEqual((await start({ t: X.j.t, m: "x" + mx })).s, 500);
  // 友だちの分は、本人に届いたメールからだけ
  const F = await call("apply", { ...base, name: "友人", email: "f@example.com", by: N.j.t }); assert.equal((await start({ t: F.j.t })).s, 403);
  assert.equal((await start({ t: F.j.t, m: fs.readFileSync(`${DIR}/mail/f@example.com.txt`, "utf8").match(/&m=(\w+)/)[1] })).s, 200);
}
// 同時の申込でも取りこぼさない
const many = await Promise.all(Array.from({ length: 8 }, (_, i) => call("apply", { ...base, name: "同時" + i, email: "" })));
assert.ok(many.every((r) => r.s === 200), JSON.stringify(many.map((r) => r.j)));
assert.equal((await list(OWN)).j.rows.length, 17);
await call("cancel", { t: many[0].j.t }); assert.equal((await list(OWN)).j.rows.find((r) => r.n === "同時0").st, "cancel"); // 変わった分だけ読み直す
// 通信が切れて送り直した本人には同じ券を返す。目印が違えば返さない
const rid = "a1b2c3d4e5f6a7b8c9d0", R1 = await call("apply", { ...base, name: "再送", rid }); assert.equal((await call("apply", { ...base, name: "再送", rid })).j.t, R1.j.t); assert.ok(!(await call("apply", { ...base, name: "再送", rid: rid + "x" })).j.t);
// Discord：名前・学年・きっかけだけ。学校名・都道府県・目的・メール・紹介者は流さない。同じ人を2回流さない
{ const sent = [], of = globalThis.fetch; globalThis.fetch = async (u, o) => { sent.push(o.body); return new Response(""); }; process.env.DISCORD_ENTRY_WEBHOOK = "https://discord.com/api/webhooks/1/x";
  const go = () => mod.GET({ url: "https://x/api/entry?a=mailrest", method: "GET", headers: hd("") }); now += 120000; await go(); now += 120000; await go(); globalThis.fetch = of; delete process.env.DISCORD_ENTRY_WEBHOOK;
  assert.equal(sent.length, 1); assert.match(sent[0], /合計 \d+人/); assert.match(sent[0], /・新規／高校2年／学校/); assert.ok(!/テスト高校|example\.com|東京都|楽しそう/.test(sent[0])); assert.ok(JSON.parse(sent[0]).content.length < 2000); }
// 試し送りは管理者だけ。上限に達したお知らせは1日1回だけ
{ const sent = [], of = globalThis.fetch, h = async (who) => { const r = await mod.POST({ url: "https://x/api/entry?a=hook", method: "POST", headers: hd(who), text: async () => "{}" }); return r.status; };
  assert.equal(await h(""), 403); assert.equal(await h(OWN), 409); process.env.DISCORD_ENTRY_WEBHOOK = "https://example.com/api/webhooks/1/x"; assert.equal(await h(OWN), 409);
  globalThis.fetch = async (u, o) => { sent.push(JSON.parse(o.body).content); return new Response(null, { status: 204 }); }; process.env.DISCORD_ENTRY_WEBHOOK = "https://discord.com/api/webhooks/1/x"; assert.equal(await h(OWN), 200); assert.match(sent.pop(), /テスト/);
  const f = DIR + "/db/mailcount.json", keep = fs.readFileSync(f), d = JSON.parse(keep), go = () => mod.GET({ url: "https://x/api/entry?a=mailrest", method: "GET", headers: hd("") });
  for (const n of [70, 75, 100, 100]) { fs.writeFileSync(f, JSON.stringify({ ...d, n })); now += 120000; await go(); }
  globalThis.fetch = of; delete process.env.DISCORD_ENTRY_WEBHOOK; fs.writeFileSync(f, keep); assert.equal(sent.filter((x) => /今日70通/.test(x)).length, 1); assert.equal(sent.filter((x) => /上限（100通）に達しました/.test(x)).length, 1); assert.equal(sent.length, 2); }
// メールの上限を超えた分は未送信として残り、あとで1回だけ届く
const cnt = () => JSON.parse(fs.readFileSync(DIR + "/db/mailcount.json")); fs.writeFileSync(DIR + "/db/mailcount.json", JSON.stringify({ ...cnt(), n: 100 }));
const U = await call("apply", { ...base, name: "未送信", email: "late@example.com" }); assert.equal(U.j.mailed, false); const late = () => fs.existsSync(DIR + "/mail/late@example.com.txt"); assert.ok(!late());
const rest = async () => (await mod.GET({ url: "https://x/api/entry?a=mailrest", method: "GET", headers: hd("") })).json(); now += 180000;
fs.writeFileSync(DIR + "/db/mailcount.json", JSON.stringify({ day: "", n: 0 })); assert.equal((await rest()).n, 1); assert.ok(late()); now += 180000; assert.equal((await rest()).n, 0);
// 同じ場所からの大量送信・自動送信
let last; for (let i = 0; i < 1001; i++) last = await call("apply", {}, "", "1.2.3.4"); assert.equal(last.s, 429);
assert.equal((await call("apply", { ...base, name: "機械", web: "x" })).s, 400);
// 代表が画面から変える設定：代表だけ・開け閉め・選択肢・追加の質問・同意の説明・1つ前に戻す・試し
{ const c = (b, ck = OWN) => call("config", b, ck), G = async (q, ck = "") => (await mod.GET({ url: "https://x/api/entry?a=" + q, method: "GET", headers: hd(ck) })).json(), T = (await G("config", OWN)).text; now += 20000;
  assert.equal((await c({ open: false }, "")).s, 403); assert.equal((await c({ open: false }, STAFF)).s, 403); assert.ok((await G("config", STAFF)).error);
  fs.writeFileSync(DIR + "/db/staff.json", JSON.stringify({ staff: { "staff@example.com": { role: "staff" } } })); assert.equal((await c({ open: false }, STAFF)).s, 403); assert.ok((await G("config", STAFF)).error);
  // 運営は、当日か代表が開けたときだけ名前を見られる
  assert.equal((await call("find", { q: "やまだ" }, STAFF)).s, 403); assert.equal((await call("scan", { id: "NX27:" + A2.j.ticket.id }, STAFF)).s, 403); assert.equal((await G("role", STAFF)).desk, 0);
  await c({ desk: true }); assert.equal((await call("find", { q: "やまだ" }, STAFF)).s, 200); await c({ desk: false }); assert.equal((await call("find", { q: "やまだ" }, STAFF)).s, 403); assert.equal((await call("find", { q: "やまだ" }, OWN)).s, 200);
  assert.equal((await c({ open: false })).j.open, false); assert.equal((await call("apply", { ...base, name: "停止中" })).s, 403); assert.equal((await G("state")).open, false);
  // 閉じていても、代表は保存せずに試せる。ほかの人は試せない
  const n0 = files("entry/p").length; assert.equal((await call("apply", { ...base, name: "試し", try: 1 }, OWN)).j.tried, true); assert.equal((await call("apply", { ...base, name: "試し", try: 1 }, STAFF)).s, 403); assert.equal(files("entry/p").length, n0);
  assert.equal((await G("state&try=1", OWN)).tryOk, true); assert.ok(!("tryOk" in (await G("state&try=1", STAFF))));
  assert.equal((await c({ open: true })).j.open, true); assert.equal((await G("state&lite=1")).open, true); assert.ok(!(await G("state&lite=1")).text);
  const N = { ...T, hows: [...T.hows.filter((x) => x !== "学校"), "先生の紹介"], extras: [{ q: "話を聞きたい分野", opts: ["AI", "ものづくり"] }] }, w = await c({ v: T.v, text: N }); assert.equal(w.s, 200, JSON.stringify(w.j)); const id = w.j.text.extras[0].id;
  assert.equal((await c({ v: T.v, text: N })).s, 409); assert.equal((await c({ v: w.j.text.v, text: { ...N, priv: ["情報は大切にします"] } })).s, 400); assert.equal((await c({ v: w.j.text.v, text: { ...N, hows: ["1つ"] } })).s, 400);
  assert.equal((await call("apply", { ...base, name: "新しい選択肢", how: "先生の紹介", x: { [id]: "AI", zz: "x" } })).s, 200); assert.equal((await call("apply", { ...base, name: "入力の途中だった人", how: "学校", cv: T.v })).s, 200); assert.equal((await call("apply", { ...base, name: "知らない選択肢", how: "x" })).s, 400);
  now += 30000; const rs = (await list(OWN)).j.rows, a1 = rs.find((r) => r.n === "新しい選択肢"); assert.deepEqual(a1.x, [{ q: "話を聞きたい分野", a: "AI" }]); assert.equal(JSON.parse(fs.readFileSync(`${DIR}/entry/p/${a1.id}.json`)).cv, w.j.text.v); assert.ok(fs.existsSync(`${DIR}/entry/config-log/${w.j.text.v}.json`));
  // 紹介者の名前：知人からの人だけに聞く。前の画面を開いたままの人は通す
  assert.equal((await call("apply", { ...base, name: "紹介1", how: "友人・家族", intro: "" })).j.field, "intro"); assert.equal((await call("apply", { ...base, name: "紹介2", how: "友人・家族", intro: "鈴木 一郎" })).s, 200); assert.equal((await call("apply", { ...base, name: "紹介3", how: "友人・家族" })).s, 200); assert.equal((await call("apply", { ...base, name: "紹介4", how: "Instagram", intro: "鈴木 一郎" })).s, 200);
  { const q = (await list(OWN)).j.rows, g = (n) => q.find((r) => r.n === n).in; assert.equal(g("紹介2"), "鈴木 一郎"); assert.equal(g("紹介3"), ""); assert.equal(g("紹介4"), ""); }
  { const sent = [], of = globalThis.fetch; globalThis.fetch = async (u, o) => { sent.push(JSON.parse(o.body).content); return new Response(""); }; process.env.DISCORD_ENTRY_WEBHOOK = "https://discord.com/api/webhooks/1/x"; const go = () => mod.GET({ url: "https://x/api/entry?a=mailrest", method: "GET", headers: hd("") }); await c({ dn: false }); now += 120000; await go(); assert.ok(sent.length && !/紹介2|鈴木/.test(sent[0])); await c({ dn: true }); now += 1000; await call("apply", { ...base, name: "**悪い**名前" }); now += 120000; await go(); assert.ok(sent[1].includes("\\*\\*悪い\\*\\*名前／高校2年／学校")); globalThis.fetch = of; delete process.env.DISCORD_ENTRY_WEBHOOK; }
  const u = await c({ v: w.j.text.v, undo: true }); assert.deepEqual(u.j.text.hows, T.hows); assert.deepEqual(u.j.text.extras, []); fs.rmSync(DIR + "/entry/config.json"); fs.rmSync(DIR + "/db/staff.json"); now += 20000; }
// 受付前は閉じている／前日で締め切る
const dir = process.env.SUMMIT_FS_DIR; now = Date.parse("2027-03-26T12:00:00+09:00"); assert.equal((await call("apply", { ...base, name: "当日" })).s, 200);
const OWN2 = sign({ e: "owner@example.com", x: now + 9e9 }), ST = sign({ e: "staff@example.com", x: now + 9e9 }); assert.equal((await list(OWN2)).j.rows.find((r) => r.n === "当日").d, 1);
// 名簿は代表のアドレスだけ。ほかの管理者・緊急用パスワード・未ログインは見られない（受付は使える）
{ const rl = async (ck) => (await (await mod.GET({ url: "https://x/api/entry?a=role", method: "GET", headers: hd(ck) })).json()).role, keepO = process.env.OWNER_EMAILS, keepL = process.env.ENTRY_LIST_EMAILS;
  process.env.OWNER_EMAILS = keepO + ",other@example.com"; const other = sign({ e: "other@example.com", x: now + 9e9 }); assert.equal(await rl(other), "staff"); assert.equal((await list(other)).s, 403); assert.equal((await call("hook", {}, other)).s, 403);
  assert.equal((await list("")).s, 403); assert.equal(await rl(OWN2), "owner"); delete process.env.ENTRY_LIST_EMAILS; assert.equal((await list(OWN2)).s, 403);
  process.env.OWNER_EMAILS = keepO; process.env.ENTRY_LIST_EMAILS = keepL; }
// 協賛企業への共有は全員。15歳以下は保護者の同意がないと申し込めない。「どんな自分になりたいか」は任意で、代理申込では聞かない
{ const mine = await call("apply", { ...base, name: "大学生本人", grade: "大学2年", goal: "挑戦できる自分" }); assert.equal((await call("apply", { ...base, name: "中三本人", grade: "中学3年" })).j.field, "guard");
  await call("apply", { ...base, name: "中三本人", grade: "中学3年", guard: true, share: false }); await call("apply", { ...base, name: "大学生代理", grade: "大学2年", by: mine.j.t, goal: "x" });
  now += 120000; const R2 = (await list(OWN2)).j.rows, of = (n) => R2.find((r) => r.n === n); for (const n of ["大学生本人", "中三本人", "大学生代理"]) assert.equal(of(n).sh, true);
  assert.equal(of("大学生本人").gl, "挑戦できる自分"); assert.equal(of("中三本人").gl, ""); assert.equal(of("大学生代理").gl, ""); }
// 当日の読み取り：運営だけ。二度読みは1回に数え、退場・再入場も残る
fs.writeFileSync(DIR + "/db/staff.json", JSON.stringify({ staff: { "staff@example.com": { role: "staff" } } }));
const qid = "NX27:" + A2.j.ticket.id, scan = (b, ck = ST) => call("scan", { id: qid, ...b }, ck);
assert.equal((await scan({}, "")).s, 403); assert.equal((await call("scan", { id: "NX27:AAAAAAAAAAAA" }, ST)).s, 404); assert.equal((await list(ST)).s, 403);
const s1 = await scan({ dir: "in" }); assert.equal(s1.j.again, false); assert.equal(s1.j.p.name, "山田 花子"); assert.ok(!("email" in s1.j.p));
now += 600000; assert.equal((await scan({ dir: "in" })).j.again, true);
now += 3600000; assert.equal((await scan({ dir: "out", at: now - 600000 })).j.p.log.length, 2); now += 600000; await scan({ dir: "in" });
const vr = (await list(OWN2)).j.rows.find((r) => r.id === A2.j.ticket.id).v; assert.deepEqual(vr.map((x) => x.d), ["in", "out", "in"]); assert.equal(vr[1].at - vr[0].at, 3600000);
assert.equal((await call("find", { q: "やまだ" }, ST)).j.list.length >= 1, true); assert.equal((await call("find", { q: "やまだ" })).s, 403);
now = Date.parse("2027-03-26T17:00:00+09:00"); assert.equal((await call("apply", { ...base, name: "閉場後" })).s, 409); now = Date.parse("2027-01-12T12:00:00+09:00");
delete process.env.SUMMIT_FS_DIR; assert.equal((await call("apply", { ...base, name: "受付前" })).s, 403); process.env.ENTRY_OPEN = "1"; process.env.SUMMIT_FS_DIR = dir;
// リマインド：設定がオフなら送らない。オンなら決めた日時に1人1回だけ。取り消した人・申し込んだばかりの人には送らない
{ const has = (k, m) => fs.existsSync(`${DIR}/mail/${k}-${m}.txt`), at = (s) => { now = Date.parse(s + "+09:00"); }, cf = (b) => mod.POST({ url: "https://x/api/entry?a=config", method: "POST", headers: hd(OWN), text: async () => JSON.stringify(b) });
  at("2027-03-19T18:10:00"); await rest(); assert.ok(!has("week", "late@example.com"));
  assert.equal((await cf({ rem: true })).status, 200); at("2027-03-19T17:50:00"); assert.equal((await rest()).rn, undefined); at("2027-03-19T18:20:00"); assert.ok((await rest()).rn > 0); assert.ok(has("week", "late@example.com"));
  const w = fs.readFileSync(`${DIR}/mail/week-late@example.com.txt`, "utf8"); assert.match(w, /\/entry#t=[A-Z2-9]{16}&m=\w{8,}/); assert.ok(!w.includes("BEGIN:VCALENDAR")); now += 120000; assert.equal((await rest()).rn, undefined); assert.ok(!has("eve", "late@example.com"));
  const L = await call("apply", { ...base, name: "直前", email: "soon@example.com" }), Z = await call("apply", { ...base, name: "取消", email: "gone@example.com" }); await call("cancel", { t: Z.j.t });
  at("2027-03-20T18:20:00"); await rest(); assert.ok(!has("week", "soon@example.com")); at("2027-03-25T18:05:00"); await rest(); assert.ok(has("eve", "soon@example.com")); assert.ok(has("eve", "late@example.com")); assert.ok(!has("eve", "gone@example.com"));
  assert.equal((await mod.GET({ url: "https://x/api/entry?a=mails", method: "GET", headers: hd("") })).status, 403); assert.equal((await (await mod.GET({ url: "https://x/api/entry?a=mails", method: "GET", headers: hd(OWN) })).json()).mails.length, 3);
  await cf({ rem: false }); }
fs.rmSync(DIR, { recursive: true, force: true }); console.log("ok: 参加申込");
