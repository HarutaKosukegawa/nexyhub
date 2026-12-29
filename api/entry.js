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
import { TEXT } from "./_entry-text.js";
import { ticketMail, REMIND, remindNow } from "./_entry-mail.js";

const PRE = process.env.VERCEL_ENV === "preview" ? "preview/" : "";
const SITE = () => (process.env.VERCEL_ENV === "preview" && process.env.VERCEL_URL ? "https://" + process.env.VERCEL_URL : "https://www.nexyhub.jp");
const DAY = "2027-03-26", CLOSE_AT = Date.parse(DAY + "T17:00:00+09:00"); // 当日参加の人も同じ画面から申し込める
// 受付の開け閉め：代表が「受付・名簿」の「設定」で切り替える（entry/config.json の open）。一度も切り替えていない間は、本番では閉じている
const OPEN0 = () => process.env.ENTRY_OPEN === "1" || process.env.VERCEL_ENV === "preview" || !!process.env.SUMMIT_FS_DIR;
const CAP = 10000; // いたずらで保存先があふれないための上限
const GRADES = ["小学生", "中学1年", "中学2年", "中学3年", "高校1年", "高校2年", "高校3年", "専門学校・高専", "大学1年", "大学2年", "大学3年", "大学4年以上", "大学院", "社会人", "保護者", "教員", "その他"];
const PREFS = "北海道,青森県,岩手県,宮城県,秋田県,山形県,福島県,茨城県,栃木県,群馬県,埼玉県,千葉県,東京都,神奈川県,新潟県,富山県,石川県,福井県,山梨県,長野県,岐阜県,静岡県,愛知県,三重県,滋賀県,京都府,大阪府,兵庫県,奈良県,和歌山県,鳥取県,島根県,岡山県,広島県,山口県,徳島県,香川県,愛媛県,高知県,福岡県,佐賀県,長崎県,熊本県,大分県,宮崎県,鹿児島県,沖縄県,海外".split(",");
const UNDER16 = ["小学生", "中学1年", "中学2年", "中学3年"];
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

/* ---------------- 代表が画面から変える設定 ---------------- */
// open＝受付の開け閉め、desk＝当日より前でも受付の運営が名前を見られるようにする、text＝画面の言葉、prev＝1つ前の言葉、past＝前に使っていた選択肢（入力の途中で変わっても申し込めるように）
// 変えるたびに entry/config-log/ に残す。申込には、そのとき見えていた版の番号（cv）を残し、何に同意したかを後から確かめられるようにする
const CF = `${PRE}entry/config.json`;
let cfgC = { at: 0, d: null };
async function cfg(fresh) {
  if (!fresh && cfgC.d && Date.now() - cfgC.at < 10000) return cfgC.d;
  try { cfgC = { at: Date.now(), d: (await readJ(CF)) || { v: 0 } }; } catch (e) { if (fresh || !cfgC.d) throw e; }
  return cfgC.d;
}
const textOf = (c) => ({ ...TEXT, ...(c.text || {}), v: c.v || 0 });
const isOpen = (c) => c.open ?? OPEN0();
const uniq = (a) => [...new Set(a)];
function cleanText(b) {
  const one = (v, n) => str(v, n), many = (v, n, len) => uniq((Array.isArray(v) ? v : []).map((x) => str(x, len)).filter(Boolean)).slice(0, n);
  const t = { note: String(b.note ?? "").replace(/\r/g, "").trim().slice(0, 200), howQ: one(b.howQ, 40), hows: many(b.hows, 15, 30), refs: many(b.refs, 15, 30), whyQ: one(b.whyQ, 40), whys: many(b.whys, 15, 30), goalOn: b.goalOn === true, goalQ: one(b.goalQ, 40), goalEx: one(b.goalEx, 40), priv: many(b.priv, 30, 400), rules: many(b.rules, 40, 400),
    extras: (Array.isArray(b.extras) ? b.extras : []).slice(0, 3).map((x) => ({ id: /^[a-z0-9]{4,12}$/.test(x && x.id) ? x.id : crypto.randomBytes(4).toString("hex"), q: one(x && x.q, 40), opts: many(x && x.opts, 20, 30) })).filter((x) => x.q) };
  if (!t.howQ || !t.whyQ || (t.goalOn && !t.goalQ)) return "質問の見出しが空です";
  t.refs = t.refs.filter((x) => t.hows.includes(x)); // 選択肢から消えたものは外す
  if (t.hows.length < 2 || t.whys.length < 2) return "選択肢は2つ以上入れてください";
  if (!t.rules.length) return "当日の注意事項が空です";
  if (!t.priv.some((x) => /協賛企業/.test(x) && /共有/.test(x) && /メールアドレス/.test(x))) return "個人情報の扱いには、名前やメールアドレスを協賛企業に共有することを書いてください。この説明がないと、共有の同意になりません";
  return t;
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
const mailKey = (id) => hmac("entry-mail:" + id).replace(/[^A-Za-z0-9]/g, "").slice(0, 16); // 控えメールのリンクだけに付ける印＝メールを受け取った本人の確認
const seal = (t) => { const iv = crypto.randomBytes(12), c = crypto.createCipheriv("aes-256-gcm", authKey(), iv), e = Buffer.concat([c.update(t, "utf8"), c.final()]); return Buffer.concat([iv, c.getAuthTag(), e]).toString("base64url"); };
const unseal = (v) => { try { const b = Buffer.from(String(v), "base64url"), d = crypto.createDecipheriv("aes-256-gcm", authKey(), b.subarray(0, 12)); d.setAuthTag(b.subarray(12, 28)); return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString("utf8"); } catch { return ""; } };
const inf = (id, day = jstDay()) => `${PRE}entry/in/${day}/${id}.json`; // 入場・退場の記録（日ごと。練習の日の記録は本番に混ざらない）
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

/* ---------------- 運営の確認（アプリの運営ログインと同じCookie） ---------------- */
// owner＝代表（名簿をすべて見られる）／staff＝受付（読み取りと名前での検索だけ）
// 名簿（全員分の一覧・CSV）は、アプリの管理者のうち代表のアドレスだけ。公開リポジトリなので、アドレスではなく照合用の値を置く。変えるときは環境変数 ENTRY_LIST_EMAILS（カンマ区切り）
const LIST_OK = "3285b266c38a87a81671ea574763788253d4c38ec75492b2ecb42660d38092d3";
const canList = (em) => { const env = (process.env.ENTRY_LIST_EMAILS || "").split(",").map(normEmail).filter(Boolean); return env.length ? env.includes(em) : crypto.createHash("sha256").update("nexy-list:" + em).digest("hex") === LIST_OK; };
async function role(req) {
  const [t, sig] = cookie(req, "nxa").split("."); if (!t || !sig) return "";
  const a = Buffer.from(sig), b = Buffer.from(hmac(t)); if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return "";
  let o; try { o = JSON.parse(Buffer.from(t, "base64url").toString("utf8")); } catch { return ""; }
  if (!(o.x > Date.now())) return "";
  if (o.k === "pw") return process.env.ADMIN_PASSWORD && o.v === hmac("pw:" + process.env.ADMIN_PASSWORD).slice(0, 16) ? "staff" : ""; // 緊急用パスワードは誰が使ったかわからないので、受付だけ
  const em = normEmail(o.e); if (!em) return "";
  if ((process.env.OWNER_EMAILS || "").split(",").map(normEmail).includes(em)) return canList(em) ? "owner" : "staff";
  const m = ((await readJ("db/staff.json")) || { staff: {} }).staff[em]; return !m ? "" : m.role === "owner" && canList(em) ? "owner" : "staff";
}

/* ---------------- 控えメール ---------------- */
const jstDay = () => new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);
// カレンダーの予定（.ics）。招待の形で送ると、Googleカレンダーなどに予定が入る。取り消しは同じ予定番号で送り、予定も消す
// 予定はほかの人と共有されることがあるので、入場券のリンクや番号は入れない（予定番号も、入場券の番号からは分からない値にする）
const icsText = (x) => String(x).replace(/\\/g, "\\\\").replace(/[\r\n]+/g, "\\n").replace(/([,;])/g, "\\$1");
const fold = (l) => { let out = "", n = 0; for (const c of l) { const w = Buffer.byteLength(c); if (n + w > 73) { out += "\r\n "; n = 1; } out += c; n += w; } return out; }; // 1行75バイトまで
function ics(e, off) {
  const ts = (d) => new Date(d).toISOString().replace(/[-:]|\.\d+/g, "");
  return ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//NEXY//SUMMIT 2027//JA", "CALSCALE:GREGORIAN", "METHOD:" + (off ? "CANCEL" : "REQUEST"), "BEGIN:VEVENT",
    "UID:summit2027-" + hmac("ics:" + e.id).replace(/[^A-Za-z0-9]/g, "").slice(0, 24) + "@nexyhub.jp", "SEQUENCE:" + (e.mailN || 0), "DTSTAMP:" + ts(Date.now()), "DTSTART:20270326T013000Z", "DTEND:20270326T100000Z",
    "SUMMARY:NEXY SUMMIT 2027", "LOCATION:" + icsText("大田区産業プラザPiO 大展示ホール（東京都大田区南蒲田1-20-20）"), "DESCRIPTION:" + icsText("10:30開場・19:00終了（予定）。参加無料。\n入場券は、お申し込みの控えメールから開けます。\nhttps://www.nexyhub.jp/entry"),
    "ORGANIZER;CN=NEXY SUMMIT:mailto:info@nexyhub.jp", "ATTENDEE;CUTYPE=INDIVIDUAL;ROLE=REQ-PARTICIPANT;PARTSTAT=ACCEPTED;RSVP=FALSE:mailto:" + e.email,
    "STATUS:" + (off ? "CANCELLED" : "CONFIRMED"), "TRANSP:OPAQUE", ...(off ? [] : ["BEGIN:VALARM", "ACTION:DISPLAY", "DESCRIPTION:NEXY SUMMIT 2027", "TRIGGER:-P1D", "END:VALARM"]), "END:VEVENT", "END:VCALENDAR", ""].map(fold).join("\r\n");
}
const ticketURL = (e, t) => `${SITE()}/entry#t=${t}&m=${mailKey(e.id)}`;
// rem＝リマインド（_entry-mail.js の REMIND の1つ）。無料プランの間は、申込の控えの分を1日30通残しておく
async function sendTicket(e, t, off, rem) {
  if (!e.email || !(process.env.RESEND_API_KEY || process.env.SUMMIT_FS_DIR)) return false;
  // 有料プランにしたら ENTRY_MAIL_PAID=1 を入れる（数を数えずに送る）。入れるまでは、アプリの「メールで戻る」と合わせて1日100通まで（無料プランの上限。本人の指示で、運営のログイン用には分けない）
  if (!process.env.ENTRY_MAIL_PAID) {
    const day = jstDay(), max = MAIL_MAX() - (rem ? 30 : 0); let ok = false;
    await updateJ("db/mailcount.json", (d) => { if (d.day !== day) { d.day = day; d.n = 0; } ok = d.n < max; if (!ok) return false; d.n++; }, { day: "", n: 0 });
    if (!ok) return false;
  }
  const cal = rem ? "" : ics(e, off), { subject, text } = off ? { subject: "NEXY SUMMIT 2027 参加の取り消し", text: `${e.name} さん\n\nNEXY SUMMIT 2027 への参加の取り消しを受け付けました。\nカレンダーに入った予定は、自動で消えることがあります。残っているときは、手動で消してください。\n\nもう一度参加するときは、入場券のページの「もう一度参加する」を押してください。\n${SITE()}/entry\n\n学生団体NEXY` } : (rem ? rem.mail : ticketMail)(e.name, ticketURL(e, t), SITE());
  if (process.env.SUMMIT_FS_DIR && !process.env.RESEND_API_KEY) { await (await getStore()).write(`mail/${rem ? rem.k + "-" : ""}${e.email}.txt`, subject + "\n" + text + "\n" + cal); return true; }
  const send = () => fetch("https://api.resend.com/emails", { method: "POST", headers: { authorization: "Bearer " + process.env.RESEND_API_KEY, "content-type": "application/json", "idempotency-key": "entry-" + e.id + "-" + (rem ? rem.k : e.mailN || 0) }, body: JSON.stringify({ from: process.env.MAIL_FROM || "NEXY SUMMIT <noreply@nexyhub.jp>", to: [e.email], reply_to: "info@nexyhub.jp", subject, text, ...(rem ? {} : { attachments: [{ filename: "nexy-summit-2027.ics", content: Buffer.from(cal).toString("base64"), content_type: `text/calendar; charset=utf-8; method=${off ? "CANCEL" : "REQUEST"}` }] }) }) });
  // 送信サービスは1秒10通まで。混んでいたら1回だけ待って送り直し、だめなら定期の送り直し（a=mailrest）に任せる
  for (let i = 0; i < 2; i++) {
    const r = await send(); if (r.ok) return true;
    if (r.status !== 429 || i === 1) { console.error("entry mail", r.status); await noteErr(r.status); return false; }
    await new Promise((x) => setTimeout(x, 800 + Math.random() * 1400));
  }
}
const trySend = (e, t, off, rem) => sendTicket(e, t, off, rem).catch((x) => { console.error("entry mail", x && x.message); return false; });

/* ---------------- 入力の確認 ---------------- */
function clean(b, c) {
  const T = textOf(c), past = c.past || {}, ok = (k, x) => typeof x === "string" && (T[k].includes(x) || (past[k] || []).includes(x));
  const e = {
    name: str(b.name, 40), kana: kata2hira(str(b.kana, 60)), grade: b.grade, school: str(b.school, 60), pref: b.pref, email: normEmail(b.email),
    how: b.how, why: b.why, photo: b.photo === true ? true : b.photo === false ? false : null, care: str(b.care, 200), goal: b.by || !T.goalOn ? "" : str(b.goal, 60), cv: Number.isInteger(b.cv) && b.cv >= 0 && b.cv <= T.v ? b.cv : T.v,
    intro: str(b.intro, 40),
    x: T.extras.map((q) => ({ q: q.q, a: str(b.x && b.x[q.id], 100) })).filter((q) => q.a),
  };
  if (!e.name) return ["名前を入れてください", "name"];
  if (!/^[ぁ-ゖー゛゜・\s]+$/.test(e.kana) && !(e.kana && /^[A-Za-z .'-]+$/.test(e.kana))) return ["ふりがなは、ひらがなで入れてください", "kana"];
  if (!GRADES.includes(e.grade)) return ["学年・区分を選んでください", "grade"];
  if (!PREFS.includes(e.pref)) return ["お住まいの都道府県を選んでください", "pref"];
  if (e.email && !validEmail(e.email)) return ["メールアドレスの形を確認してください", "email"];
  if (!ok("hows", e.how)) return ["知ったきっかけを1つ選んでください", "how"];
  if (!T.refs.includes(e.how)) e.intro = "";
  else if ("intro" in b && !e.intro) return ["紹介してくれた方のお名前を入れてください", "intro"]; // 欄がなかった頃の画面を開いたままの人は、名前なしで受け付ける
  if (!ok("whys", e.why)) return ["一番の目的を1つ選んでください", "why"];
  if (e.photo === null) return ["写真・動画への写り込みについて選んでください", "photo"];
  if (e.grade === "高校1年" && typeof b.u16 !== "boolean") return ["いま15歳かどうかを選んでください", "u16"];
  e.u16 = UNDER16.includes(e.grade) || (e.grade === "高校1年" && b.u16);
  if (e.u16 && b.guard !== true) return ["15歳以下の方は、保護者と一緒に確認してください", "guard"];
  if (b.agree !== true) return ["個人情報の扱いを確認して、チェックを入れてください", "agree"];
  e.share = true; // 協賛企業への共有は全員（申込画面に明記し、同意したうえで申し込む。15歳以下は保護者の同意も必須）
  return e;
}
const row = (e) => ({ n: e.name, k: e.kana, g: e.grade, s: e.school, p: e.pref, m: e.email, h: e.how, w: e.why, un: e.email && !e.mailAt && e.status === "ok" ? 1 : 0, ph: e.photo, sh: !!e.share, u: !!e.u16, c: e.care, gl: e.goal || "", x: e.x || [], in: e.intro || "", r: e.ref || "", by: e.by || "", ap: e.app ? 1 : 0, d: e.day ? 1 : 0, st: e.status, at: e.at, rm: e.rm || {}, me: refOf(e.id) });

// 名簿：1件ずつの申込（正本）のうち、前回から変わった分だけを読んで控えを更新する
async function gather(prefix, index, map) {
  const s = await getStore(), files = await s.list(prefix), old = (await readJ(index)) || EMPTY, rows = {}, todo = [];
  for (const f of files) { const id = f.k.slice(f.k.lastIndexOf("/") + 1, -5), o = old.rows[id]; if (o && o._v === f.v) rows[id] = o; else todo.push([id, f]); }
  for (let i = 0; i < todo.length; i += 20) {
    const t0 = Date.now(); await Promise.all(todo.slice(i, i + 20).map(async ([id, f]) => { const e = await readJ(f.k); if (e) rows[id] = { ...map(e), id, _v: f.v }; }));
    if (i + 20 < todo.length && !process.env.SUMMIT_FS_DIR) await new Promise((r) => setTimeout(r, Math.max(0, 200 - (Date.now() - t0)))); // 読み取りの上限（1秒120回）を超えない
  }
  if (todo.length || Object.keys(old.rows).length !== files.length) await writeJ(index, { rows });
  return Object.values(rows);
}
const roster = () => gather(`${PRE}entry/p/`, INDEX, row);
const visits = (day) => gather(`${PRE}entry/in/${day}/`, `${PRE}entry/in-${day}.json`, (v) => ({ l: v.l }));
let quick = { at: 0, rows: null }; // 受付の名前検索用（20秒使い回す）
async function rosterQuick() { if (!quick.rows || Date.now() - quick.at > 20000) quick = { at: Date.now(), rows: await roster() }; return quick.rows; }

/* ---------------- Discordへのお知らせ（環境変数 DISCORD_ENTRY_WEBHOOK を入れると動く） ---------------- */
// 流すのは名前・学年・きっかけだけ（本人の指示）。学校名・メール・紹介者の名前は流さない。名前は設定でいつでも外せる。まとめて送るので、申込が集中してもDiscordの制限にかからない
const hookURL = () => { const h = (process.env.DISCORD_ENTRY_WEBHOOK || "").trim(); return /^https:\/\/((ptb|canary)\.)?(discord|discordapp)\.com\/api\/(v\d+\/)?webhooks\/\d+\//.test(h) ? h : ""; };
const hookSend = (content) => fetch(hookURL(), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ content, allowed_mentions: { parse: [] } }) }).catch(() => ({ ok: false, status: 0 }));
// 控えメールが1日の上限に近づいた・達した・送信エラーが出たときに、それぞれ1日1回だけ知らせる（無料プランで続けるため、有料にする時機がわかるように）
const MAIL_MAX = () => +process.env.MEMBER_MAIL_DAILY || 100, errF = `${PRE}entry/mailerr.json`;
let lastErr = 0;
async function noteErr(status) { if (Date.now() - lastErr < 60000) return; lastErr = Date.now(); await updateJ(errF, (d) => { d.day = jstDay(); d.status = status; }, { day: "", status: 0 }).catch(() => {}); }
async function mailAlert(rows) {
  if (!hookURL() || process.env.VERCEL_ENV === "preview") return;
  const day = jstDay(), max = MAIL_MAX(), c = process.env.ENTRY_MAIL_PAID ? null : await readJ("db/mailcount.json"), er = await readJ(errF), n = c && c.day === day ? c.n : 0, wait = rows.filter((x) => x.un).length, f = `${PRE}entry/mailalert.json`, up = "続くようなら、Resendを有料プランにする時機です。";
  const say = [];
  if (n >= max) say.push(["full", `**控えメールが今日の上限（${max}通）に達しました。** 未送信は${wait}人です。入場券は申込の画面に出ています。メールは、送れる日に自動で送り直します。${up}`]);
  else if (n >= max * 0.7) say.push(["near", `控えメールが今日${n}通になりました（1日の上限は${max}通）。`]);
  if (er && er.day === day) say.push(["err", `**控えメールの送信でエラーが出ました（番号 ${er.status}）。** 自動で送り直します。未送信は${wait}人です。${up}`]);
  if (!say.length) return;
  const old = (await readJ(f)) || {}, done = old.day === day ? old.k || [] : [];
  for (const [k, t] of say) if (!done.includes(k) && (await hookSend(t)).ok) { done.push(k); await updateJ(f, (d) => { d.day = day; d.k = done; }, {}); }
}
async function discord(rows) {
  if (!hookURL() || process.env.VERCEL_ENV === "preview") return 0;
  const f = `${PRE}entry/discord.json`, to = Date.now(); let from = 0;
  await updateJ(f, (d) => { from = d.at; d.at = to; }, { at: 0 });
  const live = rows.filter((x) => x.st === "ok"), fresh = live.filter((x) => x.at > from && x.at <= to).sort((x, y) => x.at - y.at); if (!fresh.length) return 0;
  const c = await cfg(), md = (v) => String(v).replace(/([\\*_~`|>#\[\]()<:@])/g, "\\$1"), line = (x) => `・${c.dn === false ? "" : md(x.n) + "／"}${x.g}／${md(x.h)}`;
  const content = `**NEXY SUMMIT 2027 の申込 ＋${fresh.length}人（合計 ${live.length}人）**\n${fresh.slice(0, 20).map(line).join("\n")}${fresh.length > 20 ? `\nほか ${fresh.length - 20}人` : ""}`;
  const r = await hookSend(content);
  if (!r.ok) { console.error("entry discord", r.status); await updateJ(f, (d) => { d.at = from; }, { at: 0 }); return 0; } // 送れなかった分は次の回に
  return fresh.length;
}
let count = { n: 0, at: 0 }; // 申込の総数（1分ごとに数え直す）
async function full() { if (Date.now() - count.at > 60000) { count.at = Date.now(); count.n = (await (await getStore()).list(`${PRE}entry/p/`)).length; } return count.n >= CAP; }

/* ---------------- 申し込んだ人を、ログイン済みでアプリに入れる ---------------- */
// アプリの「カード」は12文字のコード（Cookie nx）で開く。申込のときの名前と学年で書きかけのカードを作り、そのコードをCookieに入れる。
// 書きかけのカードは、本人がアプリで登録するまでメンバー一覧に出ない（未成年が多いので、申し込んだだけで公開しない）。
const appId = (c) => crypto.createHash("sha256").update("nexy27:" + c).digest("hex").slice(0, 24);
const appGrade = (g) => /^中学/.test(g) ? "中学生" : /^高校/.test(g) ? "高校生" : /^(大学|専門)/.test(g) ? "大学生" : g === "小学生" ? "" : "大人";
const okCode = (c) => c.length === 12 && [...c].every((x) => ALPH.includes(x));
async function start(req, b, e, f) {
  if (e.status !== "ok") return err("この申込は取り消されています", 409);
  const s = await getStore(), byMail = !!e.email && b.m === mailKey(e.id);
  // 友だちが代わりに申し込んだ券は、申し込んだ人の画面にも残る。本人に届いた控えメールからだけ入れる
  if (e.by && !byMail) return err("友だちの分は、本人に届いたメールのリンクから入れます", 403);
  const people = ((await readJ("db/people.json")) || { people: {} }).people;
  const alive = async (c) => okCode(c) && (people[appId(c)] ? "card" : (await s.read(`draft/${appId(c)}.json`)) ? "draft" : "");
  const enter = async (c, made) => {
    await updateJ(f, (d) => { if (d.app === appId(c) && !made) return false; d.app = appId(c); if (made) d.code = seal(c); }, e);
    return json({ ok: true }, 200, { "set-cookie": `nx=${c}; Path=/; Max-Age=${400 * 24 * 3600}; HttpOnly; Secure; SameSite=Lax` });
  };
  const now = cookie(req, "nx").toUpperCase().replace(/[^A-Z0-9]/g, ""), nowIs = await alive(now);
  if (nowIs === "card") return enter(now);
  const mh = byMail ? hmac("link:" + e.email).replace(/[^A-Za-z0-9]/g, "").slice(0, 32) : ""; // summit.js の mailHash と同じ
  if (mh) { // 同じメールで前に登録したカードがあれば、そこに戻る
    const l = await readJ(`link/${mh}.json`), c = l ? unseal(l.c) : "";
    if (okCode(c) && people[appId(c)] && people[appId(c)].mh === mh) return enter(c);
  }
  const mine = e.code ? unseal(e.code) : "", mineIs = await alive(mine);
  if (mineIs === "card") return enter(mine);
  const c = mineIs ? mine : nowIs ? now : code32(crypto.randomBytes(12), 12), df = `draft/${appId(c)}.json`, had = await readJ(df);
  if (!had || (mh && !had.mh)) await writeJ(df, { name: e.name.slice(0, 20), grade: appGrade(e.grade), title: e.grade, at: Date.now(), ...(had || {}), ...(mh ? { mh } : {}) });
  return enter(c, true);
}

const cfgView = (c) => ({ open: isOpen(c), openedAt: c.openedAt || 0, desk: !!c.desk, dn: c.dn !== false, rem: !!c.rem, undo: !!c.prev, at: c.at || 0, text: textOf(c) });
// 参加者には未成年が多いので、代表以外の運営が受付の画面で名前を見られるのは、当日か、代表が練習用に開けたときだけ
const deskOK = async () => jstDay() === DAY || !!(await cfg()).desk;

/* ---------------- 受け口 ---------------- */
async function route(req) {
  const a = new URL(req.url).searchParams.get("a") || "";
  const s = await getStore();
  if (!s.ready) return err("保存先がまだ設定されていません", 503);

  if (req.method === "GET") {
    if (a === "state") {
      const q = new URL(req.url).searchParams, c = await cfg(), st = { open: isOpen(c) && Date.now() < CLOSE_AT, closed: Date.now() >= CLOSE_AT, paused: !isOpen(c) && !!c.openedAt, test: process.env.VERCEL_ENV === "preview" };
      if (q.get("lite")) return json(st, 200, { "cache-control": "public, max-age=0, s-maxage=15" }); // 公式サイトとアプリの申込ボタン用
      return json({ ...st, text: textOf(c), ...(q.get("try") && (await role(req)) === "owner" ? { tryOk: true } : {}) });
    }
    if (a === "mailrest") { // 定期実行（vercel.json の crons）：届けられなかった控えメールを送り直す。本人のアドレスに未送信の分を1通送るだけなので、だれが呼んでも害はない
      if (Date.now() - lastRest < 60000) return json({ ok: true });
      lastRest = Date.now(); const all = await roster(); await discord(all).catch((x) => console.error("entry discord", x && x.message)); const rest = all.filter((x) => x.un && Date.now() - x.at > 120000).slice(0, 700), end = Date.now() + 200000; let n = 0;
      for (const x of rest) {
        if (Date.now() > end) break;
        let mine = false; const e = await updateJ(pf(x.id), (d) => { mine = d.status === "ok" && !d.mailAt; if (!mine) return false; d.mailAt = Date.now(); d.mailN = (d.mailN || 0) + 1; }, {});
        const t = mine && unseal(e.t); if (!mine || !validT(t)) continue;
        if (await trySend(e, t)) n++; else { await updateJ(pf(x.id), (d) => { d.mailAt = 0; }, e); break; } // 上限に達したら、次の回に続ける
        await new Promise((r) => setTimeout(r, process.env.SUMMIT_FS_DIR ? 0 : 150));
      }
      // リマインド：代表が設定でオンにしたときだけ、決めた日時に1人1通ずつ送る
      const rem = remindNow(Date.now()); let rn = 0;
      if (rem && (await cfg(true)).rem) for (const x of all.filter((x) => x.st === "ok" && x.m && !x.un && x.at < rem.skip && !(x.rm || {})[rem.k])) {
        if (Date.now() > end) break;
        let mine = false; const e = await updateJ(pf(x.id), (d) => { mine = d.status === "ok" && !(d.rm || {})[rem.k]; if (!mine) return false; d.rm = { ...(d.rm || {}), [rem.k]: Date.now() }; }, {});
        const t = mine && unseal(e.t); if (!mine || !validT(t)) continue;
        if (await trySend(e, t, false, rem)) rn++; else { await updateJ(pf(x.id), (d) => { delete d.rm[rem.k]; }, e); break; }
        await new Promise((r) => setTimeout(r, process.env.SUMMIT_FS_DIR ? 0 : 150));
      }
      await mailAlert(await roster()).catch((x) => console.error("entry alert", x && x.message));
      return json({ ok: true, n, left: rest.length - n, ...(rn ? { rn } : {}) });
    }
    if (!["list", "role", "config", "mails"].includes(a)) return err("not found", 404);
    const who = await role(req);
    if (a === "role") return json({ role: who, desk: who === "owner" || (who && (await deskOK())) ? 1 : 0 });
    if (who !== "owner") return err("管理者だけが見られます", 403);
    if (a === "config") { const c = await cfg(true); return json(cfgView(c)); }
    if (a === "mails") { const u = `${SITE()}/entry#…`, of = (label, when, f) => ({ label, when, ...f("（名前）", u, SITE()) }); return json({ mails: [of("申込の控え", "申込の直後", ticketMail), ...REMIND.map((r) => of(r.label, r.when, r.mail))] }); }
    const day = /^\d{4}-\d{2}-\d{2}$/.test(new URL(req.url).searchParams.get("day") || "") ? new URL(req.url).searchParams.get("day") : jstDay() < DAY ? jstDay() : DAY; // 当日までは今日の分（練習で使えるように）
    const [rows, vs] = await Promise.all([roster(), visits(day)]), by = Object.fromEntries(vs.map((v) => [v.id, v.l]));
    return json({ day, rows: rows.map(({ _v, id, ...x }) => ({ ...x, id, v: by[id] || [] })) });
  }
  if (req.method !== "POST") return err("method", 405);
  if (!/^application\/json/.test(req.headers.get("content-type") || "")) return err("method", 415); // 他サイトのフォームからの送信を受けない
  const raw = await req.text(); if (raw.length > (a === "config" ? 60000 : 10000)) return err("データが大きすぎます", 413);
  let b; try { b = JSON.parse(raw || "{}"); } catch { return err("送信内容を読み取れませんでした"); }
  if (!b || typeof b !== "object") return err("送信内容を読み取れませんでした");

  if (a === "apply") {
    const c = await cfg(); let op = isOpen(c); if (!op) op = isOpen(await cfg(true)); // 開けた直後の取りこぼしを防ぐ
    if (b.try) { // 代表が保存せずに試す
      if ((await role(req)) !== "owner") return err("管理者だけが試せます。ログインしてください", 403);
      const e = clean(b, c); return Array.isArray(e) ? err(e[0], 400, e[1]) : json({ tried: true });
    }
    if (!op) return err(c.openedAt ? "いまは申込の受付を止めています。再開は Instagram（@nexy.hub）でお知らせします" : "参加申込はまだ始まっていません。開始は Instagram（@nexy.hub）でお知らせします", 403);
    if (Date.now() >= CLOSE_AT) return err("申込の受付は終了しました", 409);
    if (b.web) return err("送信できませんでした", 400); // 人には見えない欄（自動送信よけ）
    if (tooMany(req)) return err("申込が集中しています。少し待ってもう一度お試しください", 429);
    const e = clean(b, c); if (!Array.isArray(e) && jstDay() === DAY) e.day = 1; if (Array.isArray(e)) return err(e[0], 400, e[1]);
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
  if (["ticket", "cancel", "undo", "link", "start"].includes(a)) {
    if (!validT(b.t)) return err("入場券が見つかりません", 404);
    const f = pf(idOf(b.t)); let e = await readJ(f);
    if (!e) return err("入場券が見つかりません", 404);
    if (a === "cancel" || a === "undo") {
      const st = a === "cancel" ? "cancel" : "ok";
      if (st === "ok" && Date.now() >= CLOSE_AT) return err("申込の受付は終了しました", 409);
      let sw = false;
      e = await updateJ(f, (d) => { sw = d.status !== st; if (!sw) return false; d.status = st; d.changedAt = Date.now(); d.mailN = (d.mailN || 0) + 1; }, e);
      if (sw && e.email && e.mailN <= 8) await trySend(e, b.t, st === "cancel"); // カレンダーの予定も合わせて消す・入れ直す（切り替えの繰り返しでメールが増え続けないよう上限あり）
    }
    if (a === "link") { // アプリのカードと申込をつなぐ（入場したときに、アプリの参加記録へ自動で反映するため）
      const c = cookie(req, "nx").toUpperCase().replace(/[^A-Z0-9]/g, "");
      if (c.length !== 12) return err("アプリの登録が見つかりません", 401);
      const app = crypto.createHash("sha256").update("nexy27:" + c).digest("hex").slice(0, 24);
      const ppl = await readJ("db/people.json"); if (!ppl || !ppl.people[app]) return err("アプリの登録が見つかりません", 401);
      await updateJ(f, (d) => { if (d.app === app) return false; d.app = app; }, e);
    }
    if (a === "start") return start(req, b, e, f);
    return json({ ticket: view(e) });
  }

  // ---- ここから下は受付の運営だけ ----
  const who = await role(req);
  if (!who) return err("運営だけが使えます。ログインしてください", 403);
  if (a === "config") { // 設定の保存（代表だけ）
    if (who !== "owner") return err("管理者だけが変えられます", 403);
    let bad = "", t = null;
    if (b.text) { t = cleanText(b.text); if (typeof t === "string") return err(t); }
    const c = await updateJ(CF, (d) => {
      bad = "";
      const swap = t || (b.undo && d.prev);
      if (b.undo && !d.prev) { bad = "戻せる版がありません"; return false; }
      if (swap) {
        if (b.v !== (d.v || 0)) { bad = "ほかの画面で先に変更されています。開き直してから、もう一度変えてください"; return false; }
        const cur = textOf(d); delete cur.v; const p = d.past || {};
        d.past = { hows: uniq([...(p.hows || []), ...cur.hows]).slice(-60), whys: uniq([...(p.whys || []), ...cur.whys]).slice(-60) };
        d.prev = cur; d.text = swap; d.v = (d.v || 0) + 1;
      }
      if (typeof b.open === "boolean") { d.open = b.open; if (b.open && !d.openedAt) d.openedAt = Date.now(); }
      if (typeof b.desk === "boolean") d.desk = b.desk;
      if (typeof b.dn === "boolean") d.dn = b.dn;
      if (typeof b.rem === "boolean") d.rem = b.rem;
      d.at = Date.now();
    }, { v: 0 });
    if (bad) return err(bad, 409);
    cfgC = { at: Date.now(), d: c };
    if (t || b.undo) await writeJ(`${PRE}entry/config-log/${c.v}.json`, { at: c.at, text: c.text }); else console.log("entry config", JSON.stringify({ open: c.open, desk: c.desk }));
    return json(cfgView(c));
  }
  if (who !== "owner" && !(await deskOK())) return err("受付の画面は、当日（3月26日）に使えるようになります", 403);
  const card = (id, e, l) => ({ id, name: e.name ?? e.n, kana: e.kana ?? e.k, grade: e.grade ?? e.g, photo: e.photo ?? e.ph, care: e.care ?? e.c ?? "", status: e.status ?? e.st, log: l || [] });
  if (a === "scan") {
    const id = String(b.id || "").toUpperCase().replace(/^NX27:/, "").replace(/[^A-Z0-9]/g, ""), dir = b.dir === "out" ? "out" : "in";
    const e = id.length === 12 ? await readJ(pf(id)) : null; if (!e) return err("この入場券は見つかりません", 404);
    const at = +b.at > Date.now() - 12 * 3600e3 && +b.at <= Date.now() ? +b.at : Date.now(); // 電波がなくて後から届いた読み取りは、読み取った時刻で記録する
    const day = new Date(at + 9 * 3600e3).toISOString().slice(0, 10); let again = false;
    const v = await updateJ(inf(id, day), (d) => { again = d.l.some((x) => x.d === dir && Math.abs(x.at - at) < 180000) || (dir === "in" && d.l.length > 0 && d.l[d.l.length - 1].d === "in"); if (again) return false; d.l.push({ d: dir, at }); d.l.sort((x, y) => x.at - y.at); }, { l: [] });
    return json({ again, dir, p: card(id, e, v.l) });
  }
  if (a === "hook") { // Discordへの試し送り（管理者だけ）
    if (who !== "owner") return err("管理者だけが使えます", 403);
    if (!process.env.DISCORD_ENTRY_WEBHOOK) return err("ウェブフックの設定がまだ入っていません。Vercelの環境変数 DISCORD_ENTRY_WEBHOOK を確認してください", 409);
    if (!hookURL()) return err("ウェブフックのURLの形が違います。Discordで「ウェブフックURLをコピー」を押し直して、貼り直してください", 409);
    const r = await hookSend("NEXY SUMMIT 2027 の申込通知のテストです。この投稿が見えていれば、設定は完了しています。");
    return r.ok ? json({ ok: true }) : err(`Discordに送れませんでした（番号 ${r.status}）。ウェブフックが消されていないか確認してください`, 502);
  }
  if (a === "find") { // スマートフォンがない人・電池が切れた人
    const q = kata2hira(str(b.q, 40)).replace(/\s/g, ""); if (q.length < 2) return json({ list: [] });
    const hit = (await rosterQuick()).filter((x) => x.st === "ok" && (x.n + "|" + x.k).normalize("NFKC").replace(/\s/g, "").includes(q)).slice(0, 20);
    return json({ list: hit.map((x) => card(x.id, x)) });
  }
  return err("not found", 404);
}
async function safe(req) { try { return await route(req); } catch (e) { console.error("entry api", e && e.message); return err("うまく処理できませんでした。少し待ってもう一度お試しください", 500); } }
export const GET = safe;
export const POST = safe;
