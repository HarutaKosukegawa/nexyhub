// NEXY SUMMIT 2027 当日ガイドのAPI（/api/summit?a=...）
// データはVercel Blob（private）に保存する。
//   db/people.json   参加者一覧（id → プロフィール。写真は別ファイル）
//   db/notices.json  お知らせ一覧
//   prefs/<id>.json  各参加者の予定・話したい人・既読
//   photos/<id>.jpg  顔写真
// 参加者の本人確認：登録時に発行する「引き継ぎコード」をCookie(nx)に保存。idはコードのハッシュ。
//   link/<hash>.json メールで戻るための対応表（メールのハッシュ → 暗号化した引き継ぎコード）。アドレスそのものは保存しない
//   db/came-<ev>.json / came/<id>.json  会場QRで参加を記録した人（一覧は同じ回に来た人だけに返す）
//   db/staff.json    運営メンバー（メールアドレス → 名前・役割）
//   auth/<hash>.json 運営ログイン用の6桁コード（10分で失効・5回まで）
// 運営：メールアドレスに届く6桁コードでログインし、署名付きCookie(nxa)を保存（30日）。
//   OWNER_EMAILS（カンマ区切り）に書いたアドレスは常に管理者。ほかの運営は管理画面から追加する。
//   メール送信は Resend（RESEND_API_KEY）。ADMIN_PASSWORD は緊急用のログイン手段として残す。
import crypto from "node:crypto";

const COOKIE_AGE = 400 * 24 * 3600; // Chromeの上限
const TAGS = ["起業・ビジネス", "国際・留学", "地域・まちづくり", "教育・学び", "AI・テック", "アート・発信", "社会課題・環境", "その他"];
const KINDS = ["info", "change", "important"];
const ALPH = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // 紛らわしい文字を除いた32文字

/* ---------------- storage ---------------- */
let store;
async function getStore() {
  if (store) return store;
  if (process.env.SUMMIT_FS_DIR) {
    // ローカル検証用：ファイルに保存する
    const fs = await import("node:fs/promises");
    const path = await import("node:path");
    const root = process.env.SUMMIT_FS_DIR;
    const p = (k) => path.join(root, k);
    const etagOf = (buf) => crypto.createHash("md5").update(buf).digest("hex");
    store = {
      async read(key) {
        try { const b = await fs.readFile(p(key)); return { body: b, etag: etagOf(b) }; } catch { return null; }
      },
      async write(key, body, { ifMatch, contentType } = {}) {
        if (ifMatch !== undefined) {
          const cur = await this.read(key);
          if ((cur ? cur.etag : "") !== ifMatch) { const e = new Error("precondition"); e.precondition = true; throw e; }
        }
        await fs.mkdir(path.dirname(p(key)), { recursive: true });
        await fs.writeFile(p(key), body);
      },
      async del(key) { try { await fs.unlink(p(key)); } catch {} },
      ready: true,
    };
    return store;
  }
  const blob = await import("@vercel/blob");
  const ready = !!(process.env.BLOB_READ_WRITE_TOKEN || process.env.BLOB_STORE_ID);
  // 読み込み回数（Blob の Simple Operations）を減らすしくみ
  // ・自分で書いた内容は手元に控え、すぐの読み直しは保存先に行かない
  // ・誰でも見られる情報（お知らせ・参加者一覧・写真）は、保存先のCDNキャッシュ（最大60秒）から読む。キャッシュから読んだ分は回数に数えられない
  // ・書き換えるときだけ、キャッシュを通さず最新を読む
  const mine = new Map();
  store = {
    ready,
    async read(key, { cdn = false } = {}) {
      const c = mine.get(key);
      if (c && Date.now() - c.at < 30000) return { body: c.body, etag: c.etag, contentType: c.contentType };
      const r = await blob.get(key, cdn ? { access: "private" } : { access: "private", useCache: false }).catch((e) => {
        if (e instanceof blob.BlobNotFoundError) return null;
        throw e;
      });
      if (!r || r.statusCode !== 200) return null;
      const buf = Buffer.from(await new Response(r.stream).arrayBuffer());
      return { body: buf, etag: r.blob.etag, contentType: r.blob.contentType };
    },
    async write(key, body, { ifMatch, contentType } = {}) {
      const opt = { access: "private", addRandomSuffix: false, allowOverwrite: true, contentType: contentType || "application/json", cacheControlMaxAge: 60 };
      if (ifMatch) opt.ifMatch = ifMatch;
      try {
        const r = await blob.put(key, body, opt);
        if (mine.size > 300) mine.clear();
        mine.set(key, { body: Buffer.isBuffer(body) ? body : Buffer.from(body), etag: r && r.etag, contentType: opt.contentType, at: Date.now() });
      } catch (e) {
        mine.delete(key);
        if (e instanceof blob.BlobPreconditionFailedError) { const x = new Error("precondition"); x.precondition = true; throw x; }
        throw e;
      }
    },
    async del(key) { mine.delete(key); try { await blob.del(key); } catch {} },
  };
  return store;
}

// JSONファイルを楽観ロックで更新する（同時に書き込まれても取りこぼさない）
async function updateJSON(key, fn, empty) {
  const s = await getStore();
  for (let i = 0; i < 8; i++) { // 申込の直後に登録が重なっても、上書きで人が消えないように長めにやり直す
    const cur = await s.read(key);
    const data = cur ? JSON.parse(cur.body.toString("utf8")) : structuredClone(empty);
    const out = fn(data);
    if (out === false) return data; // 変更なし
    const body = JSON.stringify(data);
    // 保存先で読んだETagは条件付き書き込みに合わないことがあるため、最後の1回は上書きで保存して止めない
    try {
      await s.write(key, body, { ifMatch: cur && i < 7 ? cur.etag : undefined });
      cache.set(key, { t: Date.now(), v: data });
      return data;
    } catch (e) {
      if (!e.precondition) throw e;
      console.warn("summit retry", key, i);
      await new Promise((r) => setTimeout(r, Math.min(1200, 60 * 2 ** i) * (0.5 + Math.random())));
    }
  }
  throw new Error("busy");
}

const cache = new Map(); // 同じ関数インスタンス内で数秒だけ使い回し、保存先への読み込み回数を減らす
async function readJSON(key, empty, ttl = 30000, cdn = true) { // 保存先の読み込み回数を減らすため30秒使い回す。ttl=0のときは最新を読む
  const c = cache.get(key);
  if (c && Date.now() - c.t < ttl) return c.v;
  const s = await getStore();
  const cur = await s.read(key, { cdn: cdn && ttl > 0 });
  const v = cur ? JSON.parse(cur.body.toString("utf8")) : structuredClone(empty);
  cache.set(key, { t: Date.now(), v });
  return v;
}

/* ---------------- helpers ---------------- */
const json = (data, status = 200, headers = {}) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers } });
const err = (msg, status = 400) => json({ error: msg }, status);

function cookies(req) {
  const out = {};
  (req.headers.get("cookie") || "").split(";").forEach((p) => {
    const i = p.indexOf("=");
    if (i > 0) out[p.slice(0, i).trim()] = decodeURIComponent(p.slice(i + 1).trim());
  });
  return out;
}
const setCookie = (name, val, age = COOKIE_AGE) => `${name}=${encodeURIComponent(val)}; Path=/; Max-Age=${age}; HttpOnly; Secure; SameSite=Lax`;
const normCode = (c) => String(c || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
const validCode = (c) => c.length === 12 && [...c].every((ch) => ALPH.includes(ch));
const idOf = (code) => crypto.createHash("sha256").update("nexy27:" + code).digest("hex").slice(0, 24);
function newCode() {
  const b = crypto.randomBytes(12);
  return [...b].map((x) => ALPH[x % 32]).join("");
}
const fmtCode = (c) => c.match(/.{1,4}/g).join("-");
/* ---- 運営ログイン ---- */
const STAFF_AGE = 30 * 24 * 3600;
const authKey = () => crypto.createHash("sha256").update("nx-auth:" + (process.env.AUTH_SECRET || process.env.BLOB_READ_WRITE_TOKEN || process.env.BLOB_STORE_ID || process.env.SUMMIT_FS_DIR || "")).digest();
const hmac = (t) => crypto.createHmac("sha256", authKey()).update(t).digest("base64url");
function sign(obj) { const t = Buffer.from(JSON.stringify(obj)).toString("base64url"); return t + "." + hmac(t); }
function verify(tok) {
  const [t, sig] = String(tok || "").split(".");
  if (!t || !sig) return null;
  const a = Buffer.from(sig), b = Buffer.from(hmac(t));
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try { const o = JSON.parse(Buffer.from(t, "base64url").toString("utf8")); return o.x > Date.now() ? o : null; } catch { return null; }
}
const normEmail = (e) => String(e || "").trim().toLowerCase();
const validEmail = (e) => e.length <= 254 && /^[^\s@,;<>]{1,64}@[^\s@,;<>]+\.[a-z]{2,}$/i.test(e);
const ownerEmails = () => (process.env.OWNER_EMAILS || "").split(",").map(normEmail).filter(validEmail);
const pwVer = () => process.env.ADMIN_PASSWORD ? hmac("pw:" + process.env.ADMIN_PASSWORD).slice(0, 16) : null;
const STAFF = "db/staff.json", EMPTY_STAFF = { staff: {} };
const ROLE_N = { owner: "管理者", staff: "運営" };
// ログイン中の運営を返す（いなければnull）。メンバーから外された人はその場で使えなくなる。
async function staffOf(req) {
  const o = verify(cookies(req).nxa);
  if (!o) return null;
  if (o.k === "pw") return o.v && o.v === pwVer() ? { email: "", name: "緊急用パスワード", role: "owner" } : null;
  const email = normEmail(o.e);
  const db = await readJSON(STAFF, EMPTY_STAFF, 60000);
  const m = db.staff[email];
  if (ownerEmails().includes(email)) return { email, name: (m && m.name) || "", role: "owner" };
  return m ? { email, name: m.name || "", role: m.role === "owner" ? "owner" : "staff" } : null;
}
async function canLogin(email) {
  if (ownerEmails().includes(email)) return true;
  const db = await readJSON(STAFF, EMPTY_STAFF, 0);
  return !!db.staff[email];
}
async function sendMail(to, subject, text) {
  if (process.env.SUMMIT_FS_DIR && !process.env.RESEND_API_KEY) {
    // ローカル検証用：送らずにファイルへ書く
    const s = await getStore();
    await s.write(`mail/${to}.txt`, subject + "\n" + text);
    return;
  }
  const r = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { authorization: "Bearer " + process.env.RESEND_API_KEY, "content-type": "application/json" },
    body: JSON.stringify({ from: process.env.MAIL_FROM || "NEXY SUMMIT <noreply@nexyhub.jp>", to: [to], subject, text }),
  });
  if (!r.ok) { console.error("mail", r.status, (await r.text()).slice(0, 300)); throw Object.assign(new Error("mail"), { mail: true }); }
}
const mailReady = () => !!(process.env.RESEND_API_KEY || process.env.SUMMIT_FS_DIR);
const authFile = (email) => "auth/" + crypto.createHash("sha256").update("nx-mail:" + email).digest("hex").slice(0, 32) + ".json";
const codeHash = (email, code) => hmac("code:" + email + ":" + code);
function codeOf(req) {
  const c = normCode(cookies(req).nx || req.headers.get("x-nx-code") || "");
  return validCode(c) ? c : null;
}

const str = (v, n) => String(v ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, n);
const handle = (v) => {
  v = String(v || "").trim().replace(/^https?:\/\/(www\.)?(instagram\.com|x\.com|twitter\.com|tiktok\.com)\/@?/i, "").replace(/^@/, "").replace(/[/?#].*$/, "");
  return /^[A-Za-z0-9._]{1,30}$/.test(v) ? v : "";
};
const GRADES = ["中学生", "高校生", "大学生", "大人"];
const TAG_OLD = { 起業: "起業・ビジネス", 国際: "国際・留学", 地域: "地域・まちづくり", 教育: "教育・学び", AI: "AI・テック" };
function cleanProfile(b) {
  const p = {
    name: str(b.name, 20), title: str(b.title, 30), doing: str(b.doing, 100), want: str(b.want, 40), can: str(b.can, 60), dream: str(b.dream, 60),
    tags: [...new Set((Array.isArray(b.tags) ? b.tags : []).map((t) => TAG_OLD[t] || t).filter((t) => TAGS.includes(t)))].slice(0, 3),
    ig: handle(b.ig), x: handle(b.x), tt: handle(b.tt), open: b.open !== false,
    grade: GRADES.includes(b.grade) ? b.grade : "",
  };
  if (!p.name || !p.title || !p.doing) return null;
  return p;
}
async function body(req, max = 400000) {
  const t = await req.text();
  if (t.length > max) throw Object.assign(new Error("too large"), { status: 413 });
  try { return JSON.parse(t || "{}"); } catch { return {}; }
}
// 「話した人」の記録（本人だけが見る）。id → { d: 日付, w: 会った場所, n: メモ }
const cleanMet = (m) => {
  const out = {};
  if (!m || typeof m !== "object" || Array.isArray(m)) return out;
  for (const k of Object.keys(m).slice(0, 500)) {
    const v = m[k];
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(k) || !v || typeof v !== "object") continue;
    const d = /^\d{4}-\d{2}-\d{2}$/.test(v.d) ? v.d : "";
    if (!d) continue;
    out[k] = { d, w: str(v.w, 30), n: str(v.n, 80) };
  }
  return out;
};
const publicPerson = (id, p) => ({ id, name: p.name, title: p.title, doing: p.doing, want: p.want, can: p.can || "", dream: p.dream || "", grade: p.grade || "", tags: p.tags, ig: p.ig, x: p.x, tt: p.tt, open: !!p.open, pv: p.pv || 0, updatedAt: p.updatedAt });

const PEOPLE = "db/people.json", NOTICES = "db/notices.json";
const EMPTY_PEOPLE = { people: {} }, EMPTY_NOTICES = { notices: [] };

// 会場QRのイベント。QRの合言葉はハッシュだけを置く（このリポジトリは公開のため、元の合言葉は書かない）
const EVS = {
  yoru0117: { day: "2027-01-17", h: "c2b0ecdaa9268afc42911fe3266b580c583d2f413e79c4d70e2f292980a3ec98" },
  yoru0221: { day: "2027-02-21", h: "4ee2ad676f2a0d0880b1da4c3c3f7822f69d5fd454e1e414f52f66892e8fbc20" },
  yoru0313: { day: "2027-03-13", h: "0d725fb59a52fd8fac2eb7c168cfabf9cdcc3c97f225b084999a2816a7060a2e" },
  summit27: { day: "2027-03-26", h: "45d17eff573090720ce3465e94f2a95340b030fefb6314faab340fb0b559f4fb" },
};
const isEv = (e) => Object.hasOwn(EVS, String(e));
const evKeyOk = (e, k) => { const a = Buffer.from(crypto.createHash("sha256").update("nexy-ev:" + e + ":" + String(k || "")).digest("hex")), b = Buffer.from(EVS[e].h); return a.length === b.length && crypto.timingSafeEqual(a, b); };
const jstDay = () => new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);
const cameKey = (e) => `db/came-${e}.json`, EMPTY_CAME = { ids: {} };
const cleanCame = (c) => { const o = {}; if (c && typeof c === "object") for (const e of Object.keys(EVS)) if (c[e]) o[e] = 1; return o; };
const cleanPrefs = (b) => ({ plan: (b.plan || []).map(String).slice(0, 60), talk: (b.talk || []).map(String).slice(0, 300), met: cleanMet(b.met), came: cleanCame(b.came), seen: +b.seen || 0 });

/* ---- メールで戻る ---- */
const mailHash = (email) => hmac("link:" + email).replace(/[^A-Za-z0-9]/g, "").slice(0, 32);
const linkFile = (h) => `link/${h}.json`;
const memberAuthFile = (h) => `auth/m-${h}.json`;
function seal(t) { const iv = crypto.randomBytes(12), c = crypto.createCipheriv("aes-256-gcm", authKey(), iv); const e = Buffer.concat([c.update(t, "utf8"), c.final()]); return Buffer.concat([iv, c.getAuthTag(), e]).toString("base64url"); }
function unseal(t) { try { const b = Buffer.from(String(t), "base64url"), d = crypto.createDecipheriv("aes-256-gcm", authKey(), b.subarray(0, 12)); d.setAuthTag(b.subarray(12, 28)); return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString("utf8"); } catch { return ""; } }
// このメールに結びついたカードの引き継ぎコード（カードが消えていれば null）
async function linkedCode(h) {
  const s = await getStore(), r = await s.read(linkFile(h));
  const c = r ? unseal(JSON.parse(r.body.toString("utf8")).c) : "";
  if (!validCode(c)) return null;
  const p = (await readJSON(PEOPLE, EMPTY_PEOPLE, 0)).people[idOf(c)];
  return p && p.mh === h ? c : null;
}
// 1日に送る通数の上限（送信サービスの無料プランの上限。参加申込の控えメールと合わせて数える）
const MAIL_DAY = () => +process.env.MEMBER_MAIL_DAILY || 100;
async function takeMailQuota() {
  const day = jstDay(); let ok = false;
  await updateJSON("db/mailcount.json", (d) => { if (d.day !== day) { d.day = day; d.n = 0; } ok = d.n < MAIL_DAY(); if (!ok) return false; d.n++; }, { day: "", n: 0 });
  return ok;
}
// カードを消すときに、結びついた記録も消す
async function wipePerson(pid) {
  const s = await getStore(); let mh = "";
  await updateJSON(PEOPLE, (d) => { if (!d.people[pid]) return false; mh = d.people[pid].mh || ""; delete d.people[pid]; }, EMPTY_PEOPLE);
  if (mh) await s.del(linkFile(mh));
  const c = await s.read(`came/${pid}.json`);
  if (c) { for (const e of Object.keys(JSON.parse(c.body.toString("utf8")))) if (isEv(e)) await updateJSON(cameKey(e), (d) => { if (!d.ids[pid]) return false; delete d.ids[pid]; }, EMPTY_CAME); await s.del(`came/${pid}.json`); }
  await s.del(`photos/${pid}.jpg`); await s.del(`prefs/${pid}.json`);
}

// 参加申込（/entry）からログイン済みでアプリに入った人の、書きかけのカード。本人が登録するまでメンバー一覧には出さない
const draftFile = (pid) => `draft/${pid}.json`;
async function draftOf(pid) { if (!pid) return null; const r = await (await getStore()).read(draftFile(pid)); return r ? JSON.parse(r.body.toString("utf8")) : null; }

/* ---------------- routes ---------------- */
async function route(req) {
  const url = new URL(req.url);
  const a = url.searchParams.get("a") || "";
  const s = await getStore();
  if (!s.ready) return err("保存先がまだ設定されていません", 503);
  const staff = await staffOf(req);
  const admin = !!staff;
  const code = codeOf(req);
  const id = code ? idOf(code) : null;

  if (req.method === "GET") {
    if (a === "me") {
      const db = id ? await readJSON(PEOPLE, EMPTY_PEOPLE, 10000, false) : await readJSON(PEOPLE, EMPTY_PEOPLE); // 登録済みの人は自分の登録がすぐ反映されるよう最新を、まだの人はCDNから
      const mine = id && db.people[id] ? publicPerson(id, db.people[id]) : null;
      if (id && !mine) { const d = await draftOf(id); if (d) return json({ me: { id, name: d.name, grade: d.grade, title: d.title, draft: true }, code: null, mail: false, prefs: null, role: admin ? "admin" : "member", staff, count: Object.keys(db.people).length }); }
      let prefs = null;
      if (mine) { const r = await s.read(`prefs/${id}.json`); prefs = r ? JSON.parse(r.body.toString("utf8")) : null; }
      return json({ me: mine, code: mine ? fmtCode(code) : null, mail: !!(mine && db.people[id].mh), prefs, role: admin ? "admin" : mine ? "member" : "guest", staff, count: Object.keys(db.people).length });
    }
    if (a === "people") {
      let db = await readJSON(PEOPLE, EMPTY_PEOPLE);
      if (id && !db.people[id] && url.searchParams.get("g") !== "1") db = await readJSON(PEOPLE, EMPTY_PEOPLE, 0); // 登録したばかりの人
      const member = admin || (id && (db.people[id] || (await draftOf(id))));
      const count = Object.keys(db.people).length;
      if (!member || url.searchParams.get("g") === "1") {
        const wants = Object.values(db.people).map((p) => p.want).filter((w) => w && w.length <= 14).slice(0, 16);
        // まだ登録していない人向け（g=1）は誰が見ても同じ内容なので、CDNに60秒置く
        return json({ locked: true, count, wants }, 200, url.searchParams.get("g") === "1" ? { "cache-control": "public, max-age=0, s-maxage=60, stale-while-revalidate=600" } : {});
      }
      const list = Object.entries(db.people).map(([k, p]) => publicPerson(k, p)).sort((x, y) => (y.updatedAt || 0) - (x.updatedAt || 0));
      return json({ locked: false, count, people: list });
    }
    if (a === "photo") {
      const pid = (url.searchParams.get("id") || "").replace(/[^a-f0-9]/g, "").slice(0, 24);
      let db = await readJSON(PEOPLE, EMPTY_PEOPLE);
      if (!admin && id && !db.people[id]) db = await readJSON(PEOPLE, EMPTY_PEOPLE, 0); // 登録したばかりの人
      if (!(admin || (id && (db.people[id] || (await draftOf(id)))))) return new Response("", { status: 403 });
      // 写真は変えると pv（時刻）が変わる。2分以内に変えた写真は最新を読み、それ以外は保存先のCDNから読む
      const pv = (db.people[pid] && db.people[pid].pv) || 0, recent = Date.now() - pv < 120000;
      const r = await s.read(`photos/${pid}.jpg`, { cdn: !recent });
      if (!r) return new Response("", { status: 404 });
      return new Response(r.body, { headers: { "content-type": "image/jpeg", "cache-control": recent ? "private, max-age=60" : "private, max-age=2592000, immutable", "x-content-type-options": "nosniff" } });
    }
    if (a === "notices") {
      const n = await readJSON(NOTICES, EMPTY_NOTICES, 60000);
      return json({ notices: n.notices }, 200, { "cache-control": "public, max-age=0, s-maxage=60, stale-while-revalidate=600" });
    }
    if (a === "staff") {
      if (!staff) return err("運営だけが使えます", 403);
      const db = await readJSON(STAFF, EMPTY_STAFF, 0);
      const owners = ownerEmails();
      const list = Object.entries(db.staff).map(([email, m]) => ({ email, name: m.name || "", role: owners.includes(email) ? "owner" : m.role, fixed: owners.includes(email), addedAt: m.addedAt || 0 }));
      owners.filter((e) => !db.staff[e]).forEach((email) => list.push({ email, name: "", role: "owner", fixed: true, addedAt: 0 }));
      list.sort((x, y) => (x.role === y.role ? (x.addedAt - y.addedAt) : x.role === "owner" ? -1 : 1));
      return json({ staff: list, me: staff, mail: mailReady() });
    }
    return err("not found", 404);
  }

  if (req.method !== "POST") return err("method", 405);
  const b = await body(req);

  if (a === "register") {
    const prof = cleanProfile(b.profile || {});
    if (!prof) return err("名前・肩書・何をしているかを入力してください");
    let useCode = code, created = false;
    const dbNow = await readJSON(PEOPLE, EMPTY_PEOPLE, 0);
    if (!useCode || !dbNow.people[idOf(useCode)]) { if (!useCode) { useCode = newCode(); created = true; } }
    const pid = idOf(useCode), dr = dbNow.people[pid] ? null : await draftOf(pid);
    if (dr) created = true;
    const newMh = dr && dr.mh && !(await linkedCode(dr.mh)) ? dr.mh : ""; // 控えメールから入った人は、確認済みのメールをカードにも登録する（コードをなくしても戻れる）
    let pv;
    if (typeof b.photo === "string") {
      if (b.photo === "") { await s.del(`photos/${pid}.jpg`); pv = 0; }
      else {
        const m = b.photo.match(/^data:image\/jpeg;base64,([A-Za-z0-9+/=]+)$/);
        if (!m) return err("写真の形式が読み取れませんでした");
        const buf = Buffer.from(m[1], "base64");
        if (buf.length > 250000) return err("写真が大きすぎます");
        await s.write(`photos/${pid}.jpg`, buf, { contentType: "image/jpeg" });
        pv = Date.now();
      }
    }
    const now = Date.now();
    const db = await updateJSON(PEOPLE, (d) => {
      const old = d.people[pid] || {};
      d.people[pid] = { ...prof, open: old.createdAt ? (b.profile.open === undefined ? old.open : prof.open) : true, pv: pv === undefined ? old.pv || 0 : pv, createdAt: old.createdAt || now, updatedAt: now, ...(old.mh || newMh ? { mh: old.mh || newMh } : {}) };
    }, EMPTY_PEOPLE);
    if (newMh) await s.write(linkFile(newMh), JSON.stringify({ c: seal(useCode) }));
    if (dr) await s.del(draftFile(pid));
    if (b.prefs && typeof b.prefs === "object") {
      await s.write(`prefs/${pid}.json`, JSON.stringify(cleanPrefs(b.prefs)));
    }
    return json({ me: publicPerson(pid, db.people[pid]), code: fmtCode(useCode), mail: !!db.people[pid].mh, created, role: admin ? "admin" : "member" }, 200, { "set-cookie": setCookie("nx", useCode) });
  }

  // カードに入る：コードで戻る・メールで戻る の共通
  const enter = async (c) => {
    const db = await readJSON(PEOPLE, EMPTY_PEOPLE, 0), pid = idOf(c);
    if (!db.people[pid]) return err("このコードの登録が見つかりません");
    const r = await s.read(`prefs/${pid}.json`);
    return json({ me: publicPerson(pid, db.people[pid]), code: fmtCode(c), mail: !!db.people[pid].mh, prefs: r ? JSON.parse(r.body.toString("utf8")) : null, role: admin ? "admin" : "member" }, 200, { "set-cookie": setCookie("nx", c) });
  };
  if (a === "restore") {
    const c = normCode(b.code);
    if (!validCode(c)) return err("コードは12文字です。もう一度確認してください");
    return enter(c);
  }

  // ---- メールで戻る（任意） ---- mode: link＝今のカードにメールを登録 / back＝メールでカードに戻る
  if (a === "mail_start") {
    const email = normEmail(b.email), link = b.mode === "link", t0 = Date.now();
    if (!validEmail(email)) return err("メールアドレスの形を確認してください");
    if (!mailReady()) return err("いまはメールを送れません。引き継ぎコードのスクリーンショットを残してください", 503);
    if (link && !(id && (await readJSON(PEOPLE, EMPTY_PEOPLE, 0)).people[id])) return err("先にメンバー登録をしてください", 401);
    const h = mailHash(email), f = memberAuthFile(h), day = jstDay();
    // 登録の有無は返さない（他人のアドレスで試して、登録しているかを調べられないように）
    const same = async () => { await new Promise((r) => setTimeout(r, Math.max(0, 1500 - (Date.now() - t0)))); return json({ ok: true }); };
    if (!link && !(await linkedCode(h))) return same();
    const cur = await s.read(f), old = cur ? JSON.parse(cur.body.toString("utf8")) : null;
    const n = old && old.day === day ? old.n : 0;
    if (old && Date.now() - old.sentAt < 60000) return link ? err("コードは送信済みです。届かないときは1分ほど待ってから送り直してください", 429) : same();
    if (n >= 5) return link ? err("このアドレスへの送信は、今日の上限になりました。明日もう一度お試しください", 429) : same();
    if (!(await takeMailQuota())) return link ? err("今日はメールの送信が上限になりました。引き継ぎコードのスクリーンショットを残してください", 429) : same();
    const c = String(crypto.randomInt(0, 1000000)).padStart(6, "0");
    await s.write(f, JSON.stringify({ h: hmac("mcode:" + h + ":" + c), exp: Date.now() + 10 * 60000, tries: 0, sentAt: Date.now(), day, n: n + 1 }));
    try {
      await sendMail(email, `NEXY HUB 確認コード ${c}`, `NEXY HUB（nexyhub.jp/app）の確認コードです。\n\n${c}\n\nアプリの入力欄に、この6桁を入れてください。10分間有効です。\nこのコードは、ほかの人に教えないでください。\n心当たりがない場合は、このメールは無視してください。\n\n学生団体NEXY`);
    } catch (e) {
      await s.del(f);
      return link ? err("メールを送れませんでした。少し待ってもう一度お試しください", 502) : same();
    }
    return link ? json({ ok: true }) : same();
  }
  const linkTo = async (h, c) => { // メール h を、コード c のカードに結びつける
    const pid = idOf(c); let prev = "";
    const db = await updateJSON(PEOPLE, (d) => {
      if (!d.people[pid]) return false;
      prev = d.people[pid].mh || "";
      for (const p of Object.values(d.people)) if (p.mh === h) delete p.mh;
      d.people[pid].mh = h;
    }, EMPTY_PEOPLE);
    if (!db.people[pid]) return false;
    await s.write(linkFile(h), JSON.stringify({ c: seal(c) }));
    if (prev && prev !== h) await s.del(linkFile(prev));
    return true;
  };
  if (a === "mail_verify") {
    const email = normEmail(b.email), c = String(b.code || "").replace(/\D/g, ""), link = b.mode === "link";
    if (!validEmail(email) || c.length !== 6) return err("6桁の数字を入れてください");
    const h = mailHash(email), f = memberAuthFile(h);
    // 先に回数を数えてから照合する（同時に何度も試されても5回で止まる）
    let rec = null;
    if (await s.read(f)) await updateJSON(f, (d) => { rec = null; if (!d.h || d.exp < Date.now() || d.tries >= 5) return false; d.tries++; rec = { ...d }; }, {});
    if (!rec) return err("コードの期限が切れているか、使えなくなっています。もう一度送ってください", 401);
    const x = Buffer.from(hmac("mcode:" + h + ":" + c)), y = Buffer.from(rec.h);
    if (x.length !== y.length || !crypto.timingSafeEqual(x, y)) { await new Promise((r) => setTimeout(r, 400)); return err(rec.tries >= 5 ? "5回まちがえたので、このコードは使えなくなりました。もう一度送ってください" : `コードが違います（あと${5 - rec.tries}回）`, 401); }
    await updateJSON(f, (d) => { d.h = ""; d.exp = 0; }, {}); // 使用済み（送信回数の記録は残す）
    const had = await linkedCode(h);
    if (!link) return had ? enter(had) : err("このメールの登録が見つかりません", 404);
    if (!code) return err("先にメンバー登録をしてください", 401);
    if (had && had !== code) return json({ other: true, tok: sign({ lk: h, x: Date.now() + 10 * 60000 }) }); // 前のカードがある：どちらを使うか本人が選ぶ
    return (await linkTo(h, code)) ? json({ ok: true, mail: true }) : err("先にメンバー登録をしてください", 401);
  }
  if (a === "mail_choose") {
    const o = verify(b.tok);
    if (!o || !o.lk) return err("時間が切れました。もう一度メールを送ってください", 401);
    if (b.use === "old") { const c = await linkedCode(o.lk); if (!c) return err("前のカードが見つかりません", 404); if (id && id !== idOf(c)) await wipePerson(id); return enter(c); } // 今の（重複した）カードは消す
    if (!code) return err("先にメンバー登録をしてください", 401);
    return (await linkTo(o.lk, code)) ? json({ ok: true, mail: true }) : err("先にメンバー登録をしてください", 401);
  }

  // ---- 会場QR ----
  if (a === "checkin" || a === "here") {
    const ev = String(b.ev || "");
    if (!isEv(ev)) return err("このQRは使えません", 404);
    if (!id || !(await readJSON(PEOPLE, EMPTY_PEOPLE, 0)).people[id]) return err("先にメンバー登録をしてください", 401);
    const put = () => updateJSON(cameKey(ev), (d) => { if (d.ids[id]) return false; d.ids[id] = Date.now(); }, EMPTY_CAME);
    if (a === "checkin") {
      if (!evKeyOk(ev, b.k)) return err("このQRは使えません。会場のQRをもう一度読み取ってください", 403);
      const [, m, d] = EVS[ev].day.split("-");
      if (jstDay() !== EVS[ev].day) return err(`このQRは、${+m}月${+d}日の当日だけ使えます`, 409);
      await updateJSON(`came/${id}.json`, (x) => { if (x[ev]) return false; x[ev] = Date.now(); }, {});
      return json({ ok: true, ids: Object.keys((await put()).ids) });
    }
    // 来た人の一覧は、同じ回に来た人にだけ返す
    let db = await readJSON(cameKey(ev), EMPTY_CAME, 10000, false);
    if (!db.ids[id]) {
      const own = await s.read(`came/${id}.json`);
      if (!own || !JSON.parse(own.body.toString("utf8"))[ev]) return err("会場でQRを読み取った人だけが見られます", 403);
      db = await put(); // 同時の書き込みで抜けていたら、入れ直す
    }
    return json({ ids: Object.keys(db.ids) });
  }

  if (a === "login_start") {
    const email = normEmail(b.email);
    if (!validEmail(email)) return err("メールアドレスの形を確認してください");
    if (!mailReady()) return err("メール送信の設定がまだ終わっていません。運営の代表に連絡してください", 503);
    if (!(await canLogin(email))) { await new Promise((r) => setTimeout(r, 600)); return err("ここは管理画面（お知らせ送信）用の入口です。運営メンバーのログインは、画面下の「運営」タブからしてください", 403); }
    const f = authFile(email);
    const cur = await s.read(f);
    const old = cur ? JSON.parse(cur.body.toString("utf8")) : null;
    if (old && Date.now() - old.sentAt < 60000) return err("コードは送信済みです。届かないときは1分ほど待ってから送り直してください", 429);
    const c = String(crypto.randomInt(0, 1000000)).padStart(6, "0");
    await s.write(f, JSON.stringify({ h: codeHash(email, c), exp: Date.now() + 10 * 60000, tries: 0, sentAt: Date.now() }));
    try {
      await sendMail(email, `NEXY SUMMIT 運営ログインコード ${c}`,
        `NEXY SUMMIT 2027 当日ガイドの運営ログインコードです。\n\n${c}\n\nアプリの入力欄にこの6桁を入れてください。10分間有効です。\n心当たりがない場合は、このメールは無視してください。\n\nNEXY SUMMIT 運営`);
    } catch (e) {
      await s.del(f);
      return err("メールを送れませんでした。少し待ってもう一度お試しください", 502);
    }
    return json({ ok: true });
  }
  if (a === "login_verify") {
    const email = normEmail(b.email), c = String(b.code || "").replace(/\D/g, "");
    const f = authFile(email);
    const cur = validEmail(email) ? await s.read(f) : null;
    const rec = cur ? JSON.parse(cur.body.toString("utf8")) : null;
    if (!rec || rec.exp < Date.now()) { if (rec) await s.del(f); return err("コードの期限が切れています。もう一度コードを送ってください", 401); }
    const x = Buffer.from(codeHash(email, c)), y = Buffer.from(rec.h);
    if (c.length !== 6 || x.length !== y.length || !crypto.timingSafeEqual(x, y)) {
      rec.tries = (rec.tries || 0) + 1;
      if (rec.tries >= 5) { await s.del(f); return err("5回まちがえたので、このコードは使えなくなりました。もう一度コードを送ってください", 401); }
      await s.write(f, JSON.stringify(rec));
      await new Promise((r) => setTimeout(r, 500));
      return err(`コードが違います（あと${5 - rec.tries}回）`, 401);
    }
    await s.write(f, JSON.stringify({ h: "", exp: 0, tries: 0, sentAt: rec.sentAt })); // 使用済み（再送の間隔制限は残す）
    if (!(await canLogin(email))) return err("運営メンバーから外れています", 403);
    const tok = sign({ e: email, x: Date.now() + STAFF_AGE * 1000 });
    const me = await staffOf(new Request(req.url, { headers: { cookie: "nxa=" + encodeURIComponent(tok) } }));
    return json({ role: "admin", staff: me }, 200, { "set-cookie": setCookie("nxa", tok, STAFF_AGE) });
  }
  if (a === "admin_login") {
    // 緊急用：メールが届かないときのためのパスワードログイン
    const pw = String(b.password || "");
    const real = process.env.ADMIN_PASSWORD || "";
    const ok = real && pw.length === real.length && crypto.timingSafeEqual(Buffer.from(pw), Buffer.from(real));
    if (!ok) { await new Promise((r) => setTimeout(r, 800)); return err("パスワードが違います", 401); }
    return json({ role: "admin", staff: { email: "", name: "緊急用パスワード", role: "owner" } }, 200, { "set-cookie": setCookie("nxa", sign({ k: "pw", v: pwVer(), x: Date.now() + STAFF_AGE * 1000 }), STAFF_AGE) });
  }
  if (a === "admin_logout") return json({ ok: true }, 200, { "set-cookie": setCookie("nxa", "", 0) });

  if (a === "prefs") {
    if (!id) return err("未登録です", 401);
    await s.write(`prefs/${id}.json`, JSON.stringify(cleanPrefs(b)));
    return json({ ok: true });
  }

  if (a === "patch") {
    if (!id) return err("未登録です", 401);
    const db = await updateJSON(PEOPLE, (d) => {
      if (!d.people[id]) return false;
      if (typeof b.open === "boolean") d.people[id].open = b.open;
      d.people[id].updatedAt = Date.now();
    }, EMPTY_PEOPLE);
    if (!db.people[id]) return err("未登録です", 404);
    return json({ me: publicPerson(id, db.people[id]) });
  }

  if (a === "delete_me") {
    if (!id) return err("未登録です", 401);
    await wipePerson(id);
    return json({ ok: true }, 200, { "set-cookie": setCookie("nx", "", 0) });
  }

  // ---- 運営だけ ----
  if (!admin) return err("運営だけが使えます。ログインし直してください", 403);
  if (a === "staff_add" || a === "staff_remove") {
    if (staff.role !== "owner") return err("運営メンバーの追加・削除は管理者だけができます", 403);
    const email = normEmail(b.email);
    if (!validEmail(email)) return err("メールアドレスの形を確認してください");
    if (a === "staff_add") {
      const role = b.role === "owner" ? "owner" : "staff", name = str(b.name, 20);
      await updateJSON(STAFF, (d) => { const o = d.staff[email] || {}; d.staff[email] = { name: name || o.name || "", role, addedAt: o.addedAt || Date.now(), addedBy: staff.email || "password" }; }, EMPTY_STAFF);
    } else {
      if (ownerEmails().includes(email)) return err("この管理者はVercelの設定（OWNER_EMAILS）で決まっているため、ここでは外せません");
      if (email === staff.email) return err("自分自身は外せません。ほかの管理者に頼んでください");
      await updateJSON(STAFF, (d) => { if (!d.staff[email]) return false; delete d.staff[email]; }, EMPTY_STAFF);
    }
    return json({ ok: true });
  }
  if (a === "notice_send") {
    const n = { id: "n" + Date.now().toString(36) + crypto.randomBytes(2).toString("hex"), title: str(b.title, 40), body: str(b.body, 300).replace(/ {2,}/g, " "), kind: KINDS.includes(b.kind) ? b.kind : "info", createdAt: Date.now() };
    if (!n.title) return err("タイトルを入力してください");
    const d = await updateJSON(NOTICES, (x) => { x.notices.unshift(n); x.notices = x.notices.slice(0, 100); }, EMPTY_NOTICES);
    return json({ notices: d.notices });
  }
  if (a === "notice_delete") {
    const d = await updateJSON(NOTICES, (x) => { const before = x.notices.length; x.notices = x.notices.filter((n) => n.id !== b.id); if (x.notices.length === before) return false; }, EMPTY_NOTICES);
    return json({ notices: d.notices });
  }
  if (a === "person_delete") {
    const pid = String(b.id || "").replace(/[^a-f0-9]/g, "").slice(0, 24);
    if (pid) await wipePerson(pid);
    return json({ ok: true });
  }
  return err("not found", 404);
}

async function safe(req) {
  try { return await route(req); } catch (e) {
    console.error("summit api", e && e.message);
    return err(e.status === 413 ? "データが大きすぎます" : "うまく処理できませんでした。少し待ってもう一度お試しください", e.status || 500);
  }
}
export const GET = safe;
export const POST = safe;
