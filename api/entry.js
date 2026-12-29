// NEXY SUMMIT 2027 参加申込のAPI（/api/entry?a=...）
// 申込の内容（名前・学年・学校名・メールなど）は Vercel Blob（private）だけに保存する。公開リポジトリなので、参加者の情報はコードに書かない。
//   entry/p/<id>.json   1人1件の申込（正本）
//   entry/k/<hash>.json 二重申込を見つけるための目印（名前とメールのハッシュ）
//   entry/index.json    名簿を早く開くための控え（申込のときは書かない。名簿を開くときに、変わった分だけ正本から読み直す）
//   → 申込どうしが同じファイルを取り合わないので、何百人が同時に申し込んでも待たせず、取りこぼさない。
// 入場券：申込のたびに作る「券の合言葉」t（16文字）を持つ人だけが開ける。QRには t ではなく、そこから作った番号 id だけを入れる。
//   → 受付でQRを撮られても、名前を見たり取り消したりはできない。
// Vercelの確認用環境（preview）では保存先を preview/ に分け、本番の申込と混ざらないようにする。
import crypto from "node:crypto";

const PRE = process.env.VERCEL_ENV === "preview" ? "preview/" : "";
const SITE = () => (process.env.VERCEL_ENV === "preview" && process.env.VERCEL_URL ? "https://" + process.env.VERCEL_URL : "https://www.nexyhub.jp");
const CLOSE_AT = Date.parse("2027-03-26T00:00:00+09:00"); // 事前申込は前日まで
// 受付の開け閉め：本番は環境変数 ENTRY_OPEN=1 を入れるまで申込を受けない。確認用環境（preview）とテストでは開いている
const OPEN = () => process.env.ENTRY_OPEN === "1" || process.env.VERCEL_ENV === "preview" || !!process.env.SUMMIT_FS_DIR;
const CAP = 10000; // いたずらで保存先があふれないための上限
const GRADES = ["小学生", "中学1年", "中学2年", "中学3年", "高校1年", "高校2年", "高校3年", "専門学校・高専", "大学1年", "大学2年", "大学3年", "大学4年以上", "大学院", "社会人", "保護者", "教員", "その他"];
const HOWS = ["友人・家族", "NEXYの運営メンバー", "登壇者・出展企業", "学校", "NEXYの過去のイベント", "チラシ・ポスター", "Instagram", "X・TikTok", "Web検索", "その他"];
const WHYS = ["同世代の挑戦している人と出会う", "大人・経営者と話す", "やりたいことを見つける", "仲間を探す・活動を広げる", "興味のあるテーマを学ぶ", "楽しそうだから", "付き添い・見学"];
const PREFS = "北海道,青森県,岩手県,宮城県,秋田県,山形県,福島県,茨城県,栃木県,群馬県,埼玉県,千葉県,東京都,神奈川県,新潟県,富山県,石川県,福井県,山梨県,長野県,岐阜県,静岡県,愛知県,三重県,滋賀県,京都府,大阪府,兵庫県,奈良県,和歌山県,鳥取県,島根県,岡山県,広島県,山口県,徳島県,香川県,愛媛県,高知県,福岡県,佐賀県,長崎県,熊本県,大分県,宮崎県,鹿児島県,沖縄県,海外".split(",");
const UNDER16 = ["小学生", "中学1年", "中学2年", "中学3年"];
const ADULTISH = ["高校3年", "専門学校・高専", "大学1年", "大学2年", "大学3年", "大学4年以上", "大学院"]; // 協賛企業への提供を聞く学年（18歳以上と本人が確認した場合だけ）
const ALPH = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

/* ---------------- 保存先（summit.js と同じ仕組み） ---------------- */
let store;
async function getStore() {
  if (store) return store;
  if (process.env.SUMMIT_FS_DIR) {
    const fs = await import("node:fs/promises"), path = await import("node:path");
    const p = (k) => path.join(process.env.SUMMIT_FS_DIR, k), tag = (b) => crypto.createHash("md5").update(b).digest("hex");
    return (store = {
      ready: true,
      async read(k) { try { const b = await fs.readFile(p(k)); return { body: b, etag: tag(b) }; } catch { return null; } },
      async write(k, body, { ifMatch } = {}) {
        if (ifMatch !== undefined) { const c = await this.read(k); if ((c ? c.etag : "") !== ifMatch) throw Object.assign(new Error("precondition"), { precondition: true }); }
        await fs.mkdir(path.dirname(p(k)), { recursive: true }); await fs.writeFile(p(k), body);
      },
      async del(k) { try { await fs.unlink(p(k)); } catch {} },
      async list(pre) { try { return await Promise.all((await fs.readdir(p(pre))).map(async (f) => ({ k: pre + f, v: tag(await fs.readFile(p(pre + f))) }))); } catch { return []; } },
    });
  }
  const blob = await import("@vercel/blob");
  // 保存先が混み合ったとき（1秒あたりの上限）は、少しずつ間をあけてやり直す
  const again = async (fn) => { for (let i = 0; ; i++) try { return await fn(); } catch (e) { if (i >= 7 || e instanceof blob.BlobPreconditionFailedError || e instanceof blob.BlobAccessError) throw e; await new Promise((r) => setTimeout(r, Math.min(8000, 300 * 2 ** i) * (0.4 + Math.random() * 1.2))); } };
  return (store = {
    ready: !!(process.env.BLOB_READ_WRITE_TOKEN || process.env.BLOB_STORE_ID),
    async read(k) {
      const r = await again(() => blob.get(k, { access: "private", useCache: false }).catch((e) => { if (e instanceof blob.BlobNotFoundError) return null; throw e; }));
      if (!r || r.statusCode !== 200) return null;
      return { body: Buffer.from(await new Response(r.stream).arrayBuffer()), etag: r.blob.etag };
    },
    async write(k, body, { ifMatch } = {}) {
      const o = { access: "private", addRandomSuffix: false, allowOverwrite: true, contentType: "application/json", cacheControlMaxAge: 60 };
      if (ifMatch) o.ifMatch = ifMatch;
      try { await again(() => blob.put(k, body, o)); } catch (e) { if (e instanceof blob.BlobPreconditionFailedError) throw Object.assign(new Error("precondition"), { precondition: true }); throw e; }
    },
    async del(k) { try { await blob.del(k); } catch {} },
    async list(pre) { const out = []; let cursor; do { const r = await again(() => blob.list({ prefix: pre, cursor, limit: 1000 })); out.push(...r.blobs.map((b) => ({ k: b.pathname, v: b.etag || String(+new Date(b.uploadedAt)) }))); cursor = r.hasMore ? r.cursor : null; } while (cursor); return out; },
  });
}
const readJ = async (k) => { const r = await (await getStore()).read(k); return r ? JSON.parse(r.body.toString("utf8")) : null; };
const writeJ = async (k, v) => (await getStore()).write(k, JSON.stringify(v));
async function updateJ(k, fn, empty) {
  const s = await getStore();
  for (let i = 0; i < 6; i++) {
    const cur = await s.read(k), d = cur ? JSON.parse(cur.body.toString("utf8")) : structuredClone(empty);
    if (fn(d) === false) return d;
    try { await s.write(k, JSON.stringify(d), { ifMatch: cur && i < 5 ? cur.etag : undefined }); return d; } catch (e) {
      if (!e.precondition) throw e;
      await new Promise((r) => setTimeout(r, 50 * 2 ** i + Math.random() * 90));
    }
  }
  throw new Error("busy");
}

/* ---------------- 小さな道具 ---------------- */
const json = (d, status = 200, h = {}) => new Response(JSON.stringify(d), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...h } });
const err = (m, status = 400, field) => json({ error: m, ...(field ? { field } : {}) }, status);
const authKey = () => crypto.createHash("sha256").update("nx-auth:" + (process.env.AUTH_SECRET || process.env.BLOB_READ_WRITE_TOKEN || process.env.BLOB_STORE_ID || process.env.SUMMIT_FS_DIR || "")).digest();
const hmac = (t) => crypto.createHmac("sha256", authKey()).update(t).digest("base64url");
const str = (v, n) => String(v ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, n);
const normEmail = (e) => String(e || "").normalize("NFKC").trim().toLowerCase();
const validEmail = (e) => e.length <= 254 && /^[^\s@,;<>]{1,64}@[^\s@,;<>]+\.[a-z]{2,}$/i.test(e);
const kata2hira = (s) => s.normalize("NFKC").replace(/[\u30a1-\u30f6]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0x60));
const cookie = (req, n) => { for (const p of (req.headers.get("cookie") || "").split(";")) { const i = p.indexOf("="); if (i > 0 && p.slice(0, i).trim() === n) return decodeURIComponent(p.slice(i + 1).trim()); } return ""; };
const code32 = (buf, n) => [...buf.subarray(0, n)].map((x) => ALPH[x % 32]).join("");
const newT = () => code32(crypto.randomBytes(16), 16);
const validT = (t) => typeof t === "string" && t.length === 16 && [...t].every((c) => ALPH.includes(c));
const idOf = (t) => code32(crypto.createHash("sha256").update("nexy27-entry:" + t).digest(), 12);
const refOf = (id) => code32(crypto.createHash("sha256").update("nexy27-ref:" + id).digest(), 7); // 友だちを誘うリンクの番号
const seal = (t) => { const iv = crypto.randomBytes(12), c = crypto.createCipheriv("aes-256-gcm", authKey(), iv), e = Buffer.concat([c.update(t, "utf8"), c.final()]); return Buffer.concat([iv, c.getAuthTag(), e]).toString("base64url"); };
const unseal = (v) => { try { const b = Buffer.from(String(v), "base64url"), d = crypto.createDecipheriv("aes-256-gcm", authKey(), b.subarray(0, 12)); d.setAuthTag(b.subarray(12, 28)); return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString("utf8"); } catch { return ""; } };
const pf = (id) => `${PRE}entry/p/${id}.json`, INDEX = `${PRE}entry/index.json`, EMPTY = { rows: {} };
const keyFile = (e) => `${PRE}entry/k/${hmac("dup:" + e.name.replace(/\s/g, "") + "|" + (e.email || e.kana.replace(/\s/g, "") + "|" + e.school + "|" + e.grade)).replace(/[^A-Za-z0-9]/g, "").slice(0, 32)}.json`;
const view = (e) => ({ id: e.id, name: e.name, grade: e.grade, photo: e.photo, status: e.status, ref: refOf(e.id), kids: e.kids || 0 });

// 同じ場所からの大量送信を止める（学校の回線や携帯の回線では何百人も同じIPになるので、10分に1,000件までは通す）
const hits = new Map();
function tooMany(req) {
  const ip = (req.headers.get("x-forwarded-for") || "").split(",")[0].trim(); if (!ip) return false;
  const now = Date.now(), h = (hits.get(ip) || []).filter((t) => now - t < 600000); h.push(now);
  if (hits.size > 2000) hits.clear(); hits.set(ip, h); return h.length > 1000;
}

let lastRest = 0;

/* ---------------- 管理者の確認（アプリの運営ログインと同じCookie） ---------------- */
async function owner(req) {
  const [t, sig] = cookie(req, "nxa").split("."); if (!t || !sig) return false;
  const a = Buffer.from(sig), b = Buffer.from(hmac(t)); if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return false;
  let o; try { o = JSON.parse(Buffer.from(t, "base64url").toString("utf8")); } catch { return false; }
  if (!(o.x > Date.now())) return false;
  if (o.k === "pw") return !!process.env.ADMIN_PASSWORD && o.v === hmac("pw:" + process.env.ADMIN_PASSWORD).slice(0, 16);
  const em = normEmail(o.e); if (!em) return false;
  if ((process.env.OWNER_EMAILS || "").split(",").map(normEmail).includes(em)) return true;
  const m = ((await readJ("db/staff.json")) || { staff: {} }).staff[em]; return !!m && m.role === "owner";
}

/* ---------------- 控えメール ---------------- */
const jstDay = () => new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);
async function sendTicket(e, t) {
  if (!e.email || !(process.env.RESEND_API_KEY || process.env.SUMMIT_FS_DIR)) return false;
  // 有料プランにしたら ENTRY_MAIL_PAID=1 を入れる（数を数えずに送る）。入れるまでは、アプリの「メールで戻る」と合わせて1日70通まで（無料枠を使い切ると、運営のログインメールが止まるため）
  if (!process.env.ENTRY_MAIL_PAID) {
    const day = jstDay(), max = +process.env.MEMBER_MAIL_DAILY || 70; let ok = false;
    await updateJ("db/mailcount.json", (d) => { if (d.day !== day) { d.day = day; d.n = 0; } ok = d.n < max; if (!ok) return false; d.n++; }, { day: "", n: 0 });
    if (!ok) return false;
  }
  const subject = "NEXY SUMMIT 2027 お申し込みの控え（入場券）";
  const text = `${e.name} さん\n\nNEXY SUMMIT 2027 へのお申し込みを受け付けました。\n当日は、下のページに出るQRコードを受付で見せてください。\n\n入場券：${SITE()}/entry#t=${t}\n\n日時：2027年3月26日（金）10:30開場（予定）\n会場：大田区産業プラザPiO 大展示ホール\n参加費：無料\n\n・画面のQRコードは、画像で保存しておくと電波がなくても使えます\n・スマートフォンがなくても、受付で名前を伝えれば入場できます\n・来られなくなったときは、入場券のページから取り消せます\n・このメールのリンクは、ほかの人に送らないでください\n\n心当たりがない場合は、info@nexyhub.jp までお知らせください。\n\n学生団体NEXY`;
  if (process.env.SUMMIT_FS_DIR && !process.env.RESEND_API_KEY) { await (await getStore()).write(`mail/${e.email}.txt`, subject + "\n" + text); return true; }
  const send = () => fetch("https://api.resend.com/emails", { method: "POST", headers: { authorization: "Bearer " + process.env.RESEND_API_KEY, "content-type": "application/json", "idempotency-key": "entry-" + e.id + "-" + (e.mailN || 0) }, body: JSON.stringify({ from: process.env.MAIL_FROM || "NEXY SUMMIT <noreply@nexyhub.jp>", to: [e.email], reply_to: "info@nexyhub.jp", subject, text }) });
  // 送信サービスは1秒10通まで。混んでいたら1回だけ待って送り直し、だめなら定期の送り直し（a=mailrest）に任せる
  for (let i = 0; i < 2; i++) {
    const r = await send(); if (r.ok) return true;
    if (r.status !== 429 || i === 1) { console.error("entry mail", r.status); return false; }
    await new Promise((x) => setTimeout(x, 800 + Math.random() * 1400));
  }
}
const trySend = (e, t) => sendTicket(e, t).catch((x) => { console.error("entry mail", x && x.message); return false; });

/* ---------------- 入力の確認 ---------------- */
function clean(b) {
  const e = {
    name: str(b.name, 40), kana: kata2hira(str(b.kana, 60)), grade: b.grade, school: str(b.school, 60), pref: b.pref, email: normEmail(b.email),
    how: b.how, why: b.why, photo: b.photo === true ? true : b.photo === false ? false : null, care: str(b.care, 200),
  };
  if (!e.name) return ["名前を入れてください", "name"];
  if (!/^[ぁ-ゖー゛゜・\s]+$/.test(e.kana) && !(e.kana && /^[A-Za-z .'-]+$/.test(e.kana))) return ["ふりがなは、ひらがなで入れてください", "kana"];
  if (!GRADES.includes(e.grade)) return ["学年・区分を選んでください", "grade"];
  if (!PREFS.includes(e.pref)) return ["お住まいの都道府県を選んでください", "pref"];
  if (e.email && !validEmail(e.email)) return ["メールアドレスの形を確認してください", "email"];
  if (!HOWS.includes(e.how)) return ["知ったきっかけを1つ選んでください", "how"];
  if (!WHYS.includes(e.why)) return ["一番の目的を1つ選んでください", "why"];
  if (e.photo === null) return ["写真・動画への写り込みについて選んでください", "photo"];
  if (e.grade === "高校1年" && typeof b.u16 !== "boolean") return ["いま15歳かどうかを選んでください", "u16"];
  e.u16 = UNDER16.includes(e.grade) || (e.grade === "高校1年" && b.u16);
  if (e.u16 && b.guard !== true) return ["15歳以下の方は、保護者と一緒に確認してください", "guard"];
  if (b.agree !== true) return ["個人情報の扱いを確認して、チェックを入れてください", "agree"];
  e.share = ADULTISH.includes(e.grade) && b.share === true;
  return e;
}
const row = (e) => ({ n: e.name, k: e.kana, g: e.grade, s: e.school, p: e.pref, m: e.email, h: e.how, w: e.why, un: e.email && !e.mailAt && e.status === "ok" ? 1 : 0, ph: e.photo, sh: !!e.share, u: !!e.u16, c: e.care, r: e.ref || "", by: e.by || "", st: e.status, at: e.at, me: refOf(e.id) });

// 名簿：1件ずつの申込（正本）のうち、前回から変わった分だけを読んで控えを更新する
async function roster() {
  const s = await getStore(), files = await s.list(`${PRE}entry/p/`), old = (await readJ(INDEX)) || EMPTY, rows = {}, todo = [];
  for (const f of files) { const id = f.k.slice(f.k.lastIndexOf("/") + 1, -5), o = old.rows[id]; if (o && o._v === f.v) rows[id] = o; else todo.push([id, f]); }
  for (let i = 0; i < todo.length; i += 20) {
    const t0 = Date.now(); await Promise.all(todo.slice(i, i + 20).map(async ([id, f]) => { const e = await readJ(f.k); if (e && e.id) rows[id] = { ...row(e), id, _v: f.v }; }));
    if (i + 20 < todo.length && !process.env.SUMMIT_FS_DIR) await new Promise((r) => setTimeout(r, Math.max(0, 200 - (Date.now() - t0)))); // 読み取りの上限（1秒120回）を超えない
  }
  if (todo.length || Object.keys(old.rows).length !== files.length) await writeJ(INDEX, { rows });
  return Object.values(rows);
}
let count = { n: 0, at: 0 }; // 申込の総数（1分ごとに数え直す）
async function full() { if (Date.now() - count.at > 60000) { count.at = Date.now(); count.n = (await (await getStore()).list(`${PRE}entry/p/`)).length; } return count.n >= CAP; }

/* ---------------- 受け口 ---------------- */
async function route(req) {
  const a = new URL(req.url).searchParams.get("a") || "";
  const s = await getStore();
  if (!s.ready) return err("保存先がまだ設定されていません", 503);

  if (req.method === "GET") {
    if (a === "state") return json({ open: OPEN() && Date.now() < CLOSE_AT, closed: Date.now() >= CLOSE_AT, test: process.env.VERCEL_ENV === "preview" });
    if (a === "mailrest") { // 定期実行（vercel.json の crons）：届けられなかった控えメールを送り直す。本人のアドレスに未送信の分を1通送るだけなので、だれが呼んでも害はない
      if (!OPEN() || Date.now() - lastRest < 60000) return json({ ok: true });
      lastRest = Date.now(); const rest = (await roster()).filter((x) => x.un && Date.now() - x.at > 120000).slice(0, 700), end = Date.now() + 200000; let n = 0;
      for (const x of rest) {
        if (Date.now() > end) break;
        let mine = false; const e = await updateJ(pf(x.id), (d) => { mine = d.status === "ok" && !d.mailAt; if (!mine) return false; d.mailAt = Date.now(); d.mailN = (d.mailN || 0) + 1; }, {});
        const t = mine && unseal(e.t); if (!mine || !validT(t)) continue;
        if (await trySend(e, t)) n++; else { await updateJ(pf(x.id), (d) => { d.mailAt = 0; }, e); break; } // 上限に達したら、次の回に続ける
        await new Promise((r) => setTimeout(r, process.env.SUMMIT_FS_DIR ? 0 : 150));
      }
      return json({ ok: true, n, left: rest.length - n });
    }
    if (a !== "list") return err("not found", 404);
    if (!(await owner(req))) return err("管理者だけが見られます。アプリの管理画面でログインしてください", 403);
    return json({ rows: (await roster()).map(({ _v, id, ...x }) => x) });
  }
  if (req.method !== "POST") return err("method", 405);
  if (!/^application\/json/.test(req.headers.get("content-type") || "")) return err("method", 415); // 他サイトのフォームからの送信を受けない
  const raw = await req.text(); if (raw.length > 10000) return err("データが大きすぎます", 413);
  let b; try { b = JSON.parse(raw || "{}"); } catch { return err("送信内容を読み取れませんでした"); }
  if (!b || typeof b !== "object") return err("送信内容を読み取れませんでした");

  if (a === "apply") {
    if (!OPEN()) return err("参加申込はまだ始まっていません。開始は Instagram（@nexy.hub）でお知らせします", 403);
    if (Date.now() >= CLOSE_AT) return err("事前申込の受付は終了しました。当日参加もできますので、会場の受付にお越しください", 409);
    if (b.web) return err("送信できませんでした", 400); // 人には見えない欄（自動送信よけ）
    if (tooMany(req)) return err("申込が集中しています。少し待ってもう一度お試しください", 429);
    const e = clean(b); if (Array.isArray(e)) return err(e[0], 400, e[1]);
    const rid = /^[A-Za-z0-9]{16,40}$/.test(b.rid || "") ? hmac("rid:" + b.rid) : ""; // 同じ画面からの送り直しの目印
    const kf = keyFile(e), dup = await readJ(kf);
    if (dup) {
      const old = await readJ(pf(dup.id));
      if (old && old.status === "ok" && rid && old.rid === rid) { const t = unseal(old.t); if (validT(t)) return json({ ok: true, t, ticket: view(old), mailed: !!old.email && !!old.mailAt }); } // 通信が切れて送り直した本人には、同じ券を返す
      if (old && old.status === "ok") { // 券は画面に出さない（他人の名前とアドレスで試して、券を取られないように）
        const last = old.mailAt || 0; let mailed = false;
        if (old.email && Date.now() - last > 600000) { const t = unseal(old.t); mailed = validT(t) && (await trySend({ ...old, mailN: (old.mailN || 0) + 1 }, t)); if (mailed) await updateJ(pf(old.id), (d) => { d.mailAt = Date.now(); d.mailN = (d.mailN || 0) + 1; }, old); }
        return json({ dup: true, mailed: mailed || (!!old.email && last > 0) });
      }
    }
    if (await full()) return err("申込の受付数が上限に達しました。info@nexyhub.jp までお問い合わせください", 409);
    const t = newT(); e.rid = rid; e.id = idOf(t); e.t = seal(t); e.status = "ok"; e.at = Date.now(); e.ref = /^[A-Za-z0-9_-]{1,24}$/.test(b.ref || "") ? b.ref : "";
    // 友だちの分：最初に申し込んだ人の券とつなぐ（本人を含めて4人まで）
    if (validT(b.by)) {
      const pid = idOf(b.by); let full = false;
      if (await s.read(pf(pid))) { await updateJ(pf(pid), (d) => { full = (d.kids || 0) >= 3; if (full) return false; d.kids = (d.kids || 0) + 1; }, {}); if (full) return err("一度に申し込めるのは、本人を含めて4人までです。続きは申込ページを開き直してください", 409); e.by = refOf(pid); if (!e.ref) e.ref = e.by; }
    }
    e.mailAt = e.email ? Date.now() : 0; // 先に「送った」と書いておき、送れなかったときだけ書き直す（書き込みの回数を減らす）
    await writeJ(kf, { id: e.id }); await writeJ(pf(e.id), e); // 目印→正本の順（正本が書けたら必ず受付完了にする。途中で止まっても、送り直しで二重にならない）
    const mailed = await trySend(e, t); if (!mailed && e.email) await updateJ(pf(e.id), (d) => { d.mailAt = 0; }, e).catch((x) => console.error("entry mark", x && x.message));
    return json({ ok: true, t, ticket: view(e), mailed });
  }

  // ---- ここから下は入場券を持っている人だけ ----
  if (["ticket", "cancel", "undo", "link"].includes(a)) {
    if (!validT(b.t)) return err("入場券が見つかりません", 404);
    const f = pf(idOf(b.t)); let e = await readJ(f);
    if (!e) return err("入場券が見つかりません", 404);
    if (a === "cancel" || a === "undo") {
      const st = a === "cancel" ? "cancel" : "ok";
      if (st === "ok" && Date.now() >= CLOSE_AT) return err("事前申込の受付は終了しました。当日参加として受付にお越しください", 409);
      e = await updateJ(f, (d) => { if (d.status === st) return false; d.status = st; d.changedAt = Date.now(); }, e);
    }
    if (a === "link") { // アプリのカードと申込をつなぐ（入場したときに、アプリの参加記録へ自動で反映するため）
      const c = cookie(req, "nx").toUpperCase().replace(/[^A-Z0-9]/g, "");
      if (c.length !== 12) return err("アプリの登録が見つかりません", 401);
      const app = crypto.createHash("sha256").update("nexy27:" + c).digest("hex").slice(0, 24);
      const ppl = await readJ("db/people.json"); if (!ppl || !ppl.people[app]) return err("アプリの登録が見つかりません", 401);
      await updateJ(f, (d) => { if (d.app === app) return false; d.app = app; }, e);
    }
    return json({ ticket: view(e) });
  }

  return err("not found", 404);
}
async function safe(req) { try { return await route(req); } catch (e) { console.error("entry api", e && e.message); return err("うまく処理できませんでした。少し待ってもう一度お試しください", 500); } }
export const GET = safe;
export const POST = safe;
