// NEXY 運営メンバー紹介ページのAPI（/api/staff?a=...）
// データはVercel Blob（private）に保存する。公開リポジトリなので、メンバーの情報はコードに書かない。
//   staff/roster.json      運営メンバー名簿（確定・保留）。代表だけが書き換える
//   staff/pages/<id>.json  一人ひとりの紹介ページ（最初から運営メンバーに公開。本人がいつでも書き換え・非公開にできる）
//   staff/photos/<id>.jpg  顔写真（必須。運営メンバーだけが見られる）
//   staff/auth/<hash>.json ログイン用の確認コード・失敗回数
//   staff/settings.json    証明書の発行を始めたか（代表が切り替える）
// ログイン：応募フォームに書いたメールアドレス＋自分で作るパスワード。
//   初回とパスワードを忘れたときは、そのアドレスに届く6桁のコードで本人確認してからパスワードを作る。
//   メールアドレスは名簿に「ハッシュ」でしか保存しない。代表も含めて、誰も画面やAPIでアドレスを見られない。
//   パスワードは scrypt でハッシュ化して保存。Cookie(nxs)にはメンバーIDとパスワードの版だけを入れて署名する。
// 権限は3つ：代表（rep）／管理職＝統括・サブ統括（mgr）／メンバー（mem）。見せる範囲の判定はすべてサーバーで行う。
// 環境変数：AUTH_SECRET（必須・一度決めたら変えない。メールのハッシュにも使う）、OWNER_EMAILS（代表のアドレス）、
//   RESEND_API_KEY・MAIL_FROM（コードのメール送信）、ANTHROPIC_API_KEY・ANTHROPIC_MODEL（1on1の下書き。任意）
import crypto from "node:crypto";

/* ---------------- 保存先（summit.js と同じ仕組み） ---------------- */
let store;
async function getStore() {
  if (store) return store;
  if (process.env.SUMMIT_FS_DIR) {
    const fs = await import("node:fs/promises");
    const path = await import("node:path");
    const p = (k) => path.join(process.env.SUMMIT_FS_DIR, k);
    const etagOf = (b) => crypto.createHash("md5").update(b).digest("hex");
    store = {
      ready: true, local: true,
      async read(k) { try { const b = await fs.readFile(p(k)); return { body: b, etag: etagOf(b) }; } catch { return null; } },
      async write(k, body, { ifMatch } = {}) {
        if (ifMatch !== undefined) { const c = await this.read(k); if ((c ? c.etag : "") !== ifMatch) throw Object.assign(new Error("precondition"), { precondition: true }); }
        await fs.mkdir(path.dirname(p(k)), { recursive: true }); await fs.writeFile(p(k), body);
      },
      async del(k) { try { await fs.unlink(p(k)); } catch {} },
    };
    return store;
  }
  const blob = await import("@vercel/blob");
  const mem = new Map();
  store = {
    ready: !!(process.env.BLOB_READ_WRITE_TOKEN || process.env.BLOB_STORE_ID),
    // 同じ処理の中で書いた直後に読むと、保存先の反映待ちで古い内容が返ることがある。
    // 直前に自分で書いた内容は手元の控えを使う（10秒だけ）
    // 保存先の読み込み回数を減らすため、読んだ内容と書いた内容は20秒だけ手元で使い回す（写真も同じ）
    async read(k, { cdn = false } = {}) {
      const c = mem.get(k);
      if (c && Date.now() - c.at < 20000) return c.body === null ? null : { body: c.body, etag: c.etag };
      // 写真のように書き換えるとURLの版が変わるものは、保存先のCDNキャッシュから読む（回数に数えられない）
      const r = await blob.get(k, cdn ? { access: "private" } : { access: "private", useCache: false }).catch((e) => { if (e instanceof blob.BlobNotFoundError) return null; throw e; });
      if (!r || r.statusCode !== 200) { mem.set(k, { body: null, at: Date.now() }); return null; }
      const out = { body: Buffer.from(await new Response(r.stream).arrayBuffer()), etag: r.blob.etag };
      if (mem.size > 400) mem.clear();
      mem.set(k, { ...out, at: Date.now() });
      return out;
    },
    async write(k, body, { ifMatch } = {}) {
      const opt = { access: "private", addRandomSuffix: false, allowOverwrite: true, contentType: k.endsWith(".jpg") ? "image/jpeg" : "application/json", cacheControlMaxAge: 60 };
      if (ifMatch) opt.ifMatch = ifMatch;
      try {
        const r = await blob.put(k, body, opt);
        mem.set(k, { body: Buffer.isBuffer(body) ? body : Buffer.from(body), etag: r && r.etag, at: Date.now() });
      } catch (e) { mem.delete(k); if (e instanceof blob.BlobPreconditionFailedError) throw Object.assign(new Error("precondition"), { precondition: true }); throw e; }
    },
    async del(k) { mem.delete(k); try { await blob.del(k); } catch {} },
  };
  return store;
}
async function readJSON(key, empty) {
  const cur = await (await getStore()).read(key);
  return cur ? JSON.parse(cur.body.toString("utf8")) : structuredClone(empty);
}
async function updateJSON(key, fn, empty) {
  const s = await getStore();
  // ほかの人と同時に書いたときは読み直してやり直す。何度も合わないときは、最後は上書きで保存する（止まらないことを優先）
  for (let i = 0; i < 5; i++) {
    const cur = await s.read(key);
    const data = cur ? JSON.parse(cur.body.toString("utf8")) : structuredClone(empty);
    const out = fn(data);
    if (out === false) return data;
    const last = i === 4;
    // 保存先のETagは書き込みの条件に使えなかったため、上書きで保存する（同時に書く人はほぼいない）
    try { await s.write(key, JSON.stringify(data), { ifMatch: s.local && cur && !last ? cur.etag : undefined }); return data; }
    catch (e) { if (!e.precondition) throw e; console.warn("staff retry", key, i); await new Promise((r) => setTimeout(r, 60 * 2 ** i + Math.random() * 80)); }
  }
  throw new Error("busy");
}

/* ---------------- 決まりごと ---------------- */
const TEAMS = ["a", "b", "perm", "media", "rec", "guide", "hq"]; // hq＝代表
const ROLES = ["統括", "サブ統括", "メンバー", "代表"];
const STATUS = ["confirmed", "pending"]; // 確定／保留。保留の人はログインできず、ページも代表にしか見えない
const SCOPES = ["all", "team", "lead"];   // 全員／チーム内／管理職まで
// key → 公開範囲の初期設定
// 見られる範囲は項目ごとに固定（本人も代表も変えられない）
const FIELDS = { dream: "all", reason: "all", gain: "all", future: "all", strength: "all", weak: "lead", challenge: "lead", history: "all",
  please: "all", ng: "all", before: "all", after: "all" };
const SKILLS = ["企画", "段取り", "デザイン", "写真・動画", "SNS発信", "文章", "人前で話す", "話を聞く", "数字・お金", "IT・ツール"];
const ROSTER = "staff/roster.json", EMPTY_ROSTER = { members: {} };
const SETTINGS = "staff/settings.json", EMPTY_SETTINGS = { certOpen: false };
const pageKey = (id) => `staff/pages/${id}.json`;
const EMPTY_PAGE = { status: "pub", cert: { duty: "", items: [], result: "", comment: "", by: null }, consent: "unknown", f: {}, x: { skills: {} }, kw: [], gkw: [], thanks: [], excluded: [], updated: 0 };
const isMgr = (r) => r === "統括" || r === "サブ統括";
const str = (v, n) => String(v ?? "").replace(/[\u0000-\u001f\u007f]/g, (c) => (c === "\n" ? c : "")).trim().slice(0, n);
// Instagram のID：@やURLで貼られても、IDだけにする
const cleanIg = (v) => String(v || "").trim().replace(/^@/, "").replace(/^(https?:\/\/)?(www\.)?instagram\.com\//i, "").replace(/^@/, "").replace(/[/?#].*$/, "").replace(/[^A-Za-z0-9._]/g, "").slice(0, 30);
// 誕生日：月日だけを "MM-DD" で持つ。「5/3」「5月3日」「05-03」も受け付ける。空は ""、読めないときは null
function normBd(v) {
  const t = String(v ?? "").trim().replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0));
  if (!t) return "";
  const mm = /^(\d{1,2})\s*[\/\-月.]\s*(\d{1,2})\s*日?$/.exec(t);
  if (!mm) return null;
  const mo = +mm[1], d = +mm[2], days = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (mo < 1 || mo > 12 || d < 1 || d > days[mo - 1]) return null;
  return String(mo).padStart(2, "0") + "-" + String(d).padStart(2, "0");
}
const newId = () => crypto.randomBytes(6).toString("base64url");

/* ---------------- HTTP ---------------- */
const json = (data, status = 200, headers = {}) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers } });
const err = (msg, status = 400) => json({ error: msg }, status);
function cookies(req) {
  const out = {};
  (req.headers.get("cookie") || "").split(";").forEach((p) => { const i = p.indexOf("="); if (i > 0) out[p.slice(0, i).trim()] = decodeURIComponent(p.slice(i + 1).trim()); });
  return out;
}
const AGE = 30 * 24 * 3600;
const setCookie = (v, age = AGE) => `nxs=${encodeURIComponent(v)}; Path=/; Max-Age=${age}; HttpOnly; Secure; SameSite=Lax`;
async function body(req, max = 200000) {
  const t = await req.text();
  if (t.length > max) throw Object.assign(new Error("too large"), { status: 413 });
  try { return JSON.parse(t || "{}"); } catch { return {}; }
}

/* ---------------- ログイン ---------------- */
// 参加者カードの引き継ぎコードは、運営アカウントにだけ暗号化して保存する（その人がほかの端末でも同じカードを使えるように）
function sealPc(code) {
  const iv = crypto.randomBytes(12), k = crypto.createHash("sha256").update("pc:").update(key()).digest();
  const c = crypto.createCipheriv("aes-256-gcm", k, iv), ct = Buffer.concat([c.update(code, "utf8"), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), ct]).toString("base64url");
}
function openPc(t) {
  try { const b = Buffer.from(t, "base64url"), k = crypto.createHash("sha256").update("pc:").update(key()).digest();
    const d = crypto.createDecipheriv("aes-256-gcm", k, b.subarray(0, 12)); d.setAuthTag(b.subarray(12, 28));
    return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString("utf8"); } catch { return null; }
}
const key = () => crypto.createHash("sha256").update("nx-staff:" + (process.env.AUTH_SECRET || process.env.BLOB_READ_WRITE_TOKEN || process.env.SUMMIT_FS_DIR || "")).digest();
const hmac = (t) => crypto.createHmac("sha256", key()).update(t).digest("base64url");
const sign = (o) => { const t = Buffer.from(JSON.stringify(o)).toString("base64url"); return t + "." + hmac(t); };
function verifyCookie(tok) {
  const [t, sig] = String(tok || "").split(".");
  if (!t || !sig) return null;
  const a = Buffer.from(sig), b = Buffer.from(hmac(t));
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try { const o = JSON.parse(Buffer.from(t, "base64url").toString("utf8")); return o.x > Date.now() ? o : null; } catch { return null; }
}
const normEmail = (e) => String(e || "").trim().toLowerCase();
const owners = () => (process.env.OWNER_EMAILS || "").split(",").map(normEmail).filter(Boolean);

// メールアドレスは保存しない。秘密の鍵でハッシュにしたものだけを名簿に持つ
const emailHash = (email) => hmac("email:" + normEmail(email));
const validEmail = (e) => e.length <= 254 && /^[^\s@,;<>]{1,64}@[^\s@,;<>]+\.[a-z]{2,}$/i.test(e);
// パスワード（scrypt）
const PW_MIN = 8;
function hashPw(pw) { const salt = crypto.randomBytes(16); return salt.toString("base64") + "." + crypto.scryptSync(pw, salt, 32, { N: 16384, r: 8, p: 1 }).toString("base64"); }
function checkPw(pw, stored) {
  const [salt, h] = String(stored || "").split(".");
  if (!salt || !h) return false;
  const a = crypto.scryptSync(String(pw), Buffer.from(salt, "base64"), 32, { N: 16384, r: 8, p: 1 }), b = Buffer.from(h, "base64");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
function pwProblem(pw) {
  pw = String(pw || "");
  if (pw.length < PW_MIN) return `パスワードは${PW_MIN}文字以上にしてください`;
  if (pw.length > 200) return "パスワードが長すぎます";
  if (/^(.)\1+$/.test(pw) || /^(0123|1234|abcd|pass)/i.test(pw)) return "推測されやすいパスワードです。別のものにしてください";
  return "";
}
// メール送信（summit.js と同じ Resend）。ローカル検証ではファイルに書く
async function sendMail(to, subject, text) {
  if (process.env.SUMMIT_FS_DIR && !process.env.RESEND_API_KEY) { await (await getStore()).write(`mail/${emailHash(to)}.txt`, subject + "\n" + text); return; }
  const r = await fetch("https://api.resend.com/emails", {
    method: "POST", headers: { authorization: "Bearer " + process.env.RESEND_API_KEY, "content-type": "application/json" },
    body: JSON.stringify({ from: process.env.MAIL_FROM || "NEXY <noreply@nexyhub.jp>", to: [to], subject, text }),
  });
  if (!r.ok) throw Object.assign(new Error("mail"), { status: 502, msg: "メールを送れませんでした。少し待ってもう一度お試しください" });
}
const mailReady = () => !!(process.env.RESEND_API_KEY || process.env.SUMMIT_FS_DIR);
const authKey = (eh) => `staff/auth/${eh.slice(0, 40)}.json`;
const LOCK = { max: 8, ms: 15 * 60000 };

// 名簿からメールアドレスの人を探す。代表（OWNER_EMAILS）は名簿にいなければここで作る
async function findByEmail(email) {
  const eh = emailHash(email);
  let roster = await readJSON(ROSTER, EMPTY_ROSTER);
  let m = Object.values(roster.members).find((x) => x.eh === eh);
  if (!m && owners().includes(normEmail(email))) {
    roster = await updateJSON(ROSTER, (d) => {
      if (Object.values(d.members).some((x) => x.eh === eh)) return false;
      const rep = Object.values(d.members).find((x) => x.role === "代表" && !x.eh);
      if (rep) { rep.eh = eh; return; }
      const id = newId();
      d.members[id] = { id, name: "代表", team: "hq", role: "代表", status: "confirmed", eh, updated: Date.now() };
    }, EMPTY_ROSTER);
    m = Object.values(roster.members).find((x) => x.eh === eh);
  }
  return { m, eh };
}
const cookieFor = (m) => setCookie(sign({ i: m.id, pv: m.pwv || 0, x: Date.now() + AGE * 1000 }));
// ログイン中の人。名簿から毎回引き直す（保留に戻された・外された・パスワードを変えた場合は、その場で無効）
async function viewerOf(req, roster) {
  const o = verifyCookie(cookies(req).nxs);
  if (!o) return null;
  const m = roster.members[o.i];
  if (!m || m.status !== "confirmed" || (m.pwv || 0) !== o.pv) return null;
  return { k: m.role === "代表" ? "rep" : isMgr(m.role) ? "mgr" : "mem", id: m.id, team: m.team, name: m.name };
}
const NOPE = "このメールアドレスでは入れません。応募フォームに書いたメールアドレスか確かめてください。わからないときは代表に連絡してください";

/* ---------------- 見せる範囲（サーバーで判定） ---------------- */
const own = (v, m) => v.k === "rep" || v.id === m.id;
function canSee(v, m, page, scope) {
  if (own(v, m)) return true;
  if (m.status !== "confirmed" || page.status !== "pub") return false;
  if (scope === "all") return true;
  const same = v.team === m.team && m.teamSet !== false; // チーム未定の人は、どのチームにも入っていない扱い
  if (scope === "team") return same;
  if (scope === "lead") return v.k === "mgr" && same;
  return false;
}
const scopeOf = (page, k) => (page.f[k] && page.f[k].s) || FIELDS[k];
// その人に見せてよい形に削る。ownでない人には、元の発言・出どころ・同意・除外メモを渡さない
function viewPage(v, m, page) {
  const me = own(v, m);
  const open = me || (m.status === "confirmed" && page.status === "pub");
  const out = { id: m.id, status: page.status, updated: page.updated, open };
  if (!open) return out;
  const see = (k) => canSee(v, m, page, scopeOf(page, k));
  // 1on1で更新できる人（代表・同じチームの統括とサブ統括）
  const drafter = m.status === "confirmed" && (v.k === "rep" || (v.k === "mgr" && v.team === m.team && m.teamSet !== false && v.id !== m.id));
  out.f = {};
  for (const [k, x] of Object.entries(page.f || {})) {
    if (!x || !x.v || !see(k)) continue;
    out.f[k] = me ? { v: x.v, s: x.s, q: x.q, src: x.src, chk: !!x.chk } : { v: x.v, s: x.s, ...(drafter ? { src: x.src } : {}) };
  }
  if (me || drafter) out.last1on1 = page.last1on1 || null;
  out.x = { skills: see("strength") ? (page.x && page.x.skills) || {} : {} };
  out.kw = see("strength") ? page.kw || [] : [];
  out.gkw = see("gain") ? page.gkw || [] : [];
  out.thanks = (page.thanks || []).filter((t) => me || t.pub).map((t) => ({ t: t.t, from: t.from, pub: !!t.pub }));
  if (me || (v.k === "mgr" && v.team === m.team && m.teamSet !== false)) out.consent = page.consent;
  if (v.k === "rep") out.excluded = page.excluded || [];
  const c = page.cert || {};
  if (me) out.cert = { duty: c.duty || "", items: c.items || [], result: c.result || "", comment: c.comment || "", by: c.by || null };
  // 証明書の所見を書く人（代表・同じチームの管理職）には、本人が書いた活動内容と所見を見せる
  else if (m.status === "confirmed" && (v.k === "rep" || (v.k === "mgr" && v.team === m.team && m.teamSet !== false))) out.cert = { duty: c.duty || "", items: c.items || [], result: c.result || "", comment: c.comment || "", by: c.by || null };
  return out;
}
// 名簿の見せ方：保留の人とGmailは代表だけ
function viewRoster(v, roster) {
  return Object.values(roster.members)
    .filter((m) => v.k === "rep" || m.status === "confirmed")
    .map((m) => ({ id: m.id, name: m.name, kana: m.kana || "", kanaOk: !!m.kanaOk, nick: m.nick || "", ig: m.ig || "", bd: m.bd || "", pv: m.pv || 0, team: m.team, teamSet: m.teamSet !== false, role: m.role, ret: !!m.ret, status: m.status,
      // ログインできているか：代表は全員分、統括・サブ統括は自分のチームの人の分だけ
      ...(v.k === "rep" || (v.k === "mgr" && m.team === v.team && m.teamSet !== false) ? { hasEmail: !!m.eh, hasPassword: !!m.pw } : {}) }));
}
// ログインの進み具合（人数だけ。代表と統括・サブ統括に見せる）
function progressOf(roster) {
  const ms = Object.values(roster.members).filter((m) => m.status === "confirmed" && m.role !== "代表");
  const c = (f) => ms.filter(f).length;
  return { total: ms.length, login: c((m) => m.pw), photo: c((m) => m.pv), team: c((m) => m.teamSet !== false), email: c((m) => m.eh) };
}

/* ---------------- 入力のチェック ---------------- */
function cleanField(k, x, prev) {
  const v = str(x && x.v, 300);
  const s = (prev && prev.s) || FIELDS[k]; // 見られる範囲は変えさせない
  const out = { v, s };
  if (prev && prev.v === v) { if (prev.q) out.q = prev.q; if (prev.src) out.src = prev.src; if (prev.chk) out.chk = prev.chk; }
  return out;
}
function cleanX(x) {
  const out = { skills: {} };
  if (x && typeof x.skills === "object") for (const [k, val] of Object.entries(x.skills)) if (SKILLS.includes(k) && (val === "good" || val === "try")) out.skills[k] = val;
  return out;
}
const strList = (a, n, len) => (Array.isArray(a) ? a.map((t) => str(t, len)).filter(Boolean).slice(0, n) : []);

/* ---------------- 1on1の文字起こし → 下書き（AI） ---------------- */
const AI_KEYS = Object.keys(FIELDS).filter((k) => k !== "before" && k !== "after");
async function aiDraft(name, transcript, cur) {
  if (!process.env.ANTHROPIC_API_KEY) throw Object.assign(new Error("ai off"), { status: 503, msg: "AIの設定（ANTHROPIC_API_KEY）がまだです" });
  const now = AI_KEYS.filter((k) => cur.f[k] && cur.f[k].v).map((k) => `${k}: ${cur.f[k].v}`).join("\n") || "（まだ何も書かれていません）";
  const prompt = `あなたは学生団体NEXYの運営メンバー「紹介ページ」を、1on1の内容で更新する係です。今の紹介ページを土台にして、下の1on1の文字起こしで本人（${name}さん）が自分について話したことを足したり、より具体的にしたりした「更新案」を作ってください。
ルール：話者の名前は当てにならないので、質問している側か答えている側かを文脈で判断する（自信がない項目は check を true）。質問している側の自己開示は使わない。本人の言い回しを残す。quote には根拠の元の発言を1文入れる。
今の内容は消さずに生かす。1on1で新しく分かったことを足して、1つの文章にまとめる（300字以内）。今の内容と食い違うときは1on1の発言を優先し、check を true にする。1on1で話していない項目は出さない。推測で埋めない。人を評価する言葉（できる・できない、優秀など）は使わない。
外すもの：恋愛や交友、その場にいない人の名前と噂、家庭のこと、体調や健康、学校名、外見、他のメンバーについての話、受験の志望校や合否。外したものは excluded に何を外したかだけ短く書く。
kw は強みを表す短いことば（1つ12字以内）、gkw は得たいことを表す短いことば。今あるものに1on1で分かったものを足した完成形を、それぞれ8個まで。1on1で分からなければ出さない。
「運営チーム内に載せて大丈夫？」への答えを consent（yes/no/unknown）に入れる。
項目：${AI_KEYS.join(", ")}
出力はJSONだけ：{"fields":{"key":{"text":"...","quote":"...","check":false}},"kw":["..."],"gkw":["..."],"excluded":["..."],"consent":"unknown","note":"..."}

【今の紹介ページ】
${now}
今の強みのことば：${(cur.kw || []).join("、") || "なし"}
今の得たいことのことば：${(cur.gkw || []).join("、") || "なし"}

【1on1の文字起こし】
${transcript}`;
  const r = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": process.env.ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01" },
    body: JSON.stringify({ model: process.env.ANTHROPIC_MODEL || "claude-sonnet-5-5", max_tokens: 4000, messages: [{ role: "user", content: prompt }] }),
  });
  if (!r.ok) throw Object.assign(new Error("ai"), { status: 502, msg: "AIの呼び出しに失敗しました" });
  const text = ((await r.json()).content || []).map((c) => c.text || "").join("");
  const o = JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1));
  const fields = {};
  for (const [k, v] of Object.entries(o.fields || {})) if (AI_KEYS.includes(k) && v && str(v.text, 300)) fields[k] = { text: str(v.text, 300), quote: str(v.quote, 200), check: !!v.check };
  const kw = Array.isArray(o.kw) ? strList(o.kw, 8, 30) : null, gkw = Array.isArray(o.gkw) ? strList(o.gkw, 8, 30) : null;
  return { fields, kw, gkw, excluded: strList(o.excluded, 10, 80), consent: ["yes", "no"].includes(o.consent) ? o.consent : "unknown", note: str(o.note, 200) };
}

// 同じ人が別の名前で2件になっているとき（フォームのニックネームと本名など）に1件にまとめる。
// x.aka に別名を書くと、x.name の人に寄せる。ログインできている方・メールがある方・役職が上の方を残す
const RANK = { "代表": 3, "統括": 2, "サブ統括": 1, "メンバー": 0 };
async function mergeAliases(s, list) {
  let merged = 0;
  for (const x of list) {
    const canon = str(x.name, 20).replace(/\s+/g, "");
    const akas = strList(x.aka, 5, 20).map((n) => n.replace(/\s+/g, "")).filter((n) => n && n !== canon);
    if (!canon || !akas.length) continue;
    const roster = await readJSON(ROSTER, EMPTY_ROSTER);
    const group = Object.values(roster.members).filter((m) => m.role !== "代表" && (m.name === canon || akas.includes(m.name)));
    if (group.length < 2) {
      if (group.length === 1 && group[0].name !== canon) await updateJSON(ROSTER, (d) => { const m = d.members[group[0].id]; m.nick = m.nick || m.name; m.name = canon; }, EMPTY_ROSTER);
      continue;
    }
    const score = (m) => (m.pw ? 8 : 0) + (m.eh ? 4 : 0) + (RANK[m.role] || 0);
    group.sort((a, b) => score(b) - score(a) || (a.updated || 0) - (b.updated || 0));
    const keep = group[0], drop = group.slice(1);
    const pages = {};
    for (const m of group) { const f = await s.read(pageKey(m.id)); pages[m.id] = f ? JSON.parse(f.body.toString("utf8")) : structuredClone(EMPTY_PAGE); }
    const kp = pages[keep.id];
    for (const m of drop) {
      const op = pages[m.id];
      for (const [k, fx] of Object.entries(op.f || {})) if (fx && fx.v && !(kp.f[k] && kp.f[k].v)) kp.f[k] = fx;
      if (!Object.keys((kp.x && kp.x.skills) || {}).length && op.x) kp.x = op.x;
      for (const k of ["kw", "gkw", "thanks", "excluded"]) if (!(kp[k] || []).length && (op[k] || []).length) kp[k] = op[k];
      if (op.cert && !((kp.cert || {}).items || []).length && !(kp.cert || {}).duty) kp.cert = op.cert;
      if (!keep.pv && m.pv) { const ph = await s.read(`staff/photos/${m.id}.jpg`); if (ph) { await s.write(`staff/photos/${keep.id}.jpg`, ph.body); keep.pv = m.pv; } }
    }
    kp.updated = Date.now();
    await s.write(pageKey(keep.id), JSON.stringify(kp));
    await updateJSON(ROSTER, (d) => {
      const k = d.members[keep.id];
      const best = group.reduce((a, b) => ((RANK[b.role] || 0) > (RANK[a.role] || 0) ? b : a));
      k.name = canon; k.nick = k.nick || akas[0];
      if ((RANK[best.role] || 0) > (RANK[k.role] || 0)) { k.role = best.role; k.team = best.team; k.teamSet = true; }
      if (group.some((m) => m.status === "confirmed")) k.status = "confirmed";
      if (!k.eh) { const e = drop.find((m) => m.eh); if (e) k.eh = e.eh; }
      if (!k.kana) { const e = drop.find((m) => m.kana); if (e) { k.kana = e.kana; k.kanaOk = e.kanaOk; } }
      if (keep.pv) k.pv = keep.pv;
      k.ret = group.some((m) => m.ret);
      k.updated = Date.now();
      for (const m of drop) delete d.members[m.id];
    }, EMPTY_ROSTER);
    for (const m of drop) { await s.del(pageKey(m.id)); await s.del(`staff/photos/${m.id}.jpg`); }
    merged += drop.length;
  }
  return merged;
}

/* ---------------- 名簿の取り込み（ファイル・フォーム連携の共通） ---------------- */
// ・同じ人（メールアドレス、なければ名前で照合）は重複させない。メールがつながっていなければ付け直す
// ・紹介ページは、本人がまだ書いていない項目だけを埋める。本人が書いた文章は上書きしない
// ・formOnly（フォームからの自動連携）のときは、チーム・役職は変えない。確定/保留は「保留→確定」にだけ動かす（確定の人を自動で保留に戻さない）
async function mergeMembers(s, list, formOnly) {
    list = Array.isArray(list) ? list.slice(0, 300) : [];
    const merged = await mergeAliases(s, list);
    const ids = {}, made = new Set();
    let added = 0, updated = 0;
    await updateJSON(ROSTER, (d) => {
      const all = Object.values(d.members);
      for (const x of list) {
        const name = str(x.name, 20).replace(/\s+/g, "");
        if (!name || !TEAMS.includes(x.team)) continue;
        const key = x.ref || name;
        const email = normEmail(x.email), eh = validEmail(email) ? emailHash(email) : "";
        let m = x.role === "代表" ? all.find((q) => q.role === "代表") : null;
        if (!m && eh) m = all.find((q) => q.eh === eh);
        // メールで見つからないときは名前で照合する（前回の取り込みでメールがつながらなかった人も、ここで付け直せる）
        if (!m) m = all.find((q) => q.name === name && q.role !== "代表");
        if (m) {
          if (x.role !== "代表" && !formOnly) Object.assign(m, { team: m.teamSet && m.role === "メンバー" && (x.role || "メンバー") === "メンバー" ? m.team : x.team, role: ROLES.includes(x.role) && x.role !== "代表" ? x.role : "メンバー", status: STATUS.includes(x.status) ? x.status : m.status });
          if (str(x.kana, 30)) Object.assign(m, { kana: str(x.kana, 30), kanaOk: !!x.kanaOk });
          if (str(x.nick, 20) && !m.nick) m.nick = str(x.nick, 20);
          // すでにパスワードを作ってログインできている人のメールは変えない（代表が直したメールを戻さないため）
          if (eh && m.eh !== eh && !m.pw && !all.some((q) => q !== m && q.eh === eh)) m.eh = eh;
          if (!formOnly) { m.ret = !!x.ret; m.name = name; }
          else if (m.role !== "代表") {
            if (x.status === "confirmed" && m.status === "pending") m.status = "confirmed";
            if (x.ret === true) m.ret = true; // 2026から続けて参加（付けるだけ。外すのはメンバー管理で）
            // 前の連携で「常設」に仮で入ったままの人（ふりがなもない＝ファイル取り込みではない人）は、チーム未定に戻す
            if (m.teamSet === undefined && m.role === "メンバー" && !m.kana) m.teamSet = false;
            // 統括・サブ統括は、連携スクリプトに書いた人だけに最初から付ける（チームもそのチームに固定）
            if (x.role === "統括" || x.role === "サブ統括") { m.role = x.role; m.team = x.team; m.teamSet = true; m.status = "confirmed"; }
          }
          m.updated = Date.now();
          ids[key] = m.id; updated++;
          continue;
        }
        if (eh && all.some((q) => q.eh === eh)) continue;
        const id = newId(); ids[key] = id; made.add(id); added++;
        m = { id, name, kana: str(x.kana, 30), kanaOk: !!x.kanaOk, nick: str(x.nick, 20), team: x.team, role: ROLES.includes(x.role) && x.role !== "代表" ? x.role : "メンバー", status: STATUS.includes(x.status) ? x.status : "pending", ...(eh ? { eh } : {}), ret: !!x.ret, updated: Date.now() };
        if (formOnly && m.role === "メンバー") m.teamSet = false;
        d.members[id] = m; all.push(m);
      }
    }, EMPTY_ROSTER);
    for (const x of list) {
      const id = ids[x.ref || str(x.name, 20).replace(/\s+/g, "")];
      if (!id || !x.page) continue;
      const fresh = made.has(id);
      await updateJSON(pageKey(id), (p) => {
        for (const [k, fx] of Object.entries(x.page.f || {})) {
          if (!(k in FIELDS) || !str(fx && fx.v, 300) || (p.f[k] && p.f[k].v)) continue;
          p.f[k] = { v: str(fx.v, 300), s: FIELDS[k], src: fx.src === "1on1" ? "1on1" : "form" };
        }
        if (fresh || !Object.keys((p.x && p.x.skills) || {}).length) p.x = cleanX(x.page.x || {});
        if (!(p.kw || []).length) p.kw = strList(x.page.kw, 8, 30);
        if (!(p.gkw || []).length) p.gkw = strList(x.page.gkw, 8, 30);
        if (!(p.thanks || []).length) p.thanks = (Array.isArray(x.page.thanks) ? x.page.thanks : []).slice(0, 12).map((t) => ({ t: str(t.t || t, 400), from: "2026 運営の仲間より", pub: true })).filter((t) => t.t);
        if (!(p.excluded || []).length) p.excluded = strList(x.page.excluded, 10, 80);
        p.updated = Date.now();
      }, EMPTY_PAGE);
    }
  return { added, updated, merged };
}

/* ---------------- チャットからの名簿更新（代表専用） ---------------- */
// 1) admin_roster で今の名簿（変えられる項目だけ）と版（base）を見る
// 2) admin_patch を apply なしで送る → 変更前→変更後の一覧だけ返す（何も保存しない）
// 3) 代表が一覧を確かめたら、同じ内容を apply:true と base をつけて送る。間に名簿が変わっていたら止める
// 変えられるのは Instagram・誕生日・チーム・役職・確定/保留だけ。メール・パスワード・削除・紹介ページの文章はこの入口では触れない
const ADMIN_FIELDS = ["ig", "bd", "team", "role", "status"];
const AUDIT = "staff/audit.json";
async function adminOk(req) {
  const tok = process.env.STAFF_ADMIN_TOKEN || "";
  const got = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
  const A = Buffer.from(hmac("admin:" + got)), B = Buffer.from(hmac("admin:" + tok));
  if (tok.length >= 24 && crypto.timingSafeEqual(A, B)) return true;
  await new Promise((r) => setTimeout(r, 400));
  return false;
}
const adminRow = (m) => ({ id: m.id, name: m.name, nick: m.nick || "", team: m.teamSet === false ? "none" : m.team, role: m.role, status: m.status, ig: m.ig || "", bd: m.bd || "" });
const baseOf = (roster) => crypto.createHash("sha256").update(JSON.stringify(Object.values(roster.members).map(adminRow).sort((a, b) => (a.id < b.id ? -1 : 1)))).digest("hex").slice(0, 16);
const adminView = (roster) => ({ base: baseOf(roster), members: Object.values(roster.members).map(adminRow) });
// 名前（空白は無視）かニックネームで1人に決まるときだけ、その人にする
function findMember(roster, x) {
  if (x.id) return roster.members[x.id] ? [roster.members[x.id]] : [];
  const n = str(x.name, 20).replace(/\s+/g, "");
  if (!n) return [];
  const all = Object.values(roster.members);
  const byName = all.filter((m) => m.name === n);
  return byName.length ? byName : all.filter((m) => (m.nick || "").replace(/\s+/g, "") === n);
}
function planChanges(roster, list) {
  const diff = [], problems = [];
  for (const x of (Array.isArray(list) ? list : []).slice(0, 200)) {
    const who = x.id || str(x.name, 20);
    const hit = findMember(roster, x);
    if (hit.length !== 1) { problems.push({ who, why: hit.length ? "同じ名前の人が複数います。idで指定してください" : "名簿に見つかりません" }); continue; }
    const m = hit[0], cur = adminRow(m);
    for (const k of Object.keys(x)) if (!["id", "name", ...ADMIN_FIELDS].includes(k)) problems.push({ who, why: `「${k}」はこの入口では変えられません` });
    for (const k of ADMIN_FIELDS) {
      if (x[k] === undefined) continue;
      let v = x[k];
      if (k === "ig") v = cleanIg(v);
      if (k === "bd") { v = normBd(v); if (v === null) { problems.push({ who, why: "誕生日は月日（例：5/3）で入れてください" }); continue; } }
      if (m.role === "代表" && (k === "team" || k === "role" || k === "status")) { problems.push({ who, why: "代表のチーム・役職・確定は変えられません" }); continue; }
      if (k === "team" && !(v === "none" || (TEAMS.includes(v) && v !== "hq"))) { problems.push({ who, why: "チームの指定が正しくありません" }); continue; }
      if (k === "team" && v === "none" && (x.role ?? m.role) !== "メンバー") { problems.push({ who, why: "統括・サブ統括は「チーム未定」にできません" }); continue; }
      if (k === "role" && !(ROLES.includes(v) && v !== "代表")) { problems.push({ who, why: "役職の指定が正しくありません" }); continue; }
      if (k === "status" && !STATUS.includes(v)) { problems.push({ who, why: "確定/保留の指定が正しくありません" }); continue; }
      if (cur[k] !== v) diff.push({ id: m.id, name: m.name, field: k, before: cur[k], after: v });
    }
  }
  return { diff, problems };
}
async function adminPatch(s, b) {
  const roster = await readJSON(ROSTER, EMPTY_ROSTER);
  const base = baseOf(roster);
  const { diff, problems } = planChanges(roster, b.changes);
  if (!b.apply) return json({ applied: false, base, diff, problems });
  if (problems.length) return json({ error: "直せない指定があります", base, diff, problems }, 400);
  if (b.base !== base) return json({ error: "確認したあとに名簿が変わりました。もう一度確認してください", base, diff }, 409);
  if (!diff.length) return json({ applied: true, base, diff });
  const out = await updateJSON(ROSTER, (d) => {
    if (baseOf(d) !== base) throw Object.assign(new Error("moved"), { status: 409, msg: "確認したあとに名簿が変わりました。もう一度確認してください" });
    for (const c of diff) {
      const m = d.members[c.id]; if (!m) continue;
      if (c.field === "team") { if (c.after === "none") m.teamSet = false; else { m.team = c.after; m.teamSet = true; } }
      else m[c.field] = c.after;
      m.updated = Date.now();
    }
  }, EMPTY_ROSTER);
  // 記録には「誰の・どの項目を」だけ残す（中身は残さない）
  await updateJSON(AUDIT, (d) => { d.log = [{ at: Date.now(), by: "chat", changes: diff.map((c) => ({ id: c.id, field: c.field })) }, ...(d.log || [])].slice(0, 200); }, { log: [] });
  return json({ applied: true, base: baseOf(out), diff });
}

/* ---------------- routes ---------------- */
async function route(req) {
  const url = new URL(req.url);
  const a = url.searchParams.get("a") || "";
  const s = await getStore();
  if (!s.ready) return err("保存先がまだ設定されていません", 503);

  // 応募フォーム（Googleスプレッドシート）からの自動連携。Apps Script が合言葉つきで送ってくる
  if (req.method === "POST" && a === "sync") {
    const tok = process.env.STAFF_SYNC_TOKEN || "";
    const got = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
    const A = Buffer.from(hmac("sync:" + got)), B = Buffer.from(hmac("sync:" + tok));
    if (tok.length < 24 || !crypto.timingSafeEqual(A, B)) { await new Promise((r) => setTimeout(r, 400)); return err("not allowed", 401); }
    const b = await body(req, 2_000_000);
    const r = await mergeMembers(s, b.members, true);
    await updateJSON(SETTINGS, (d) => { d.lastSync = Date.now(); d.lastSyncCount = Array.isArray(b.members) ? b.members.length : 0; }, EMPTY_SETTINGS);
    return json({ ok: true, ...r });
  }

  // 代表がチャット（Claude）から名簿を直すための入口。合言葉（STAFF_ADMIN_TOKEN）を知っている時だけ動く
  if (a === "admin_roster" || a === "admin_patch") {
    if (!(await adminOk(req))) return err("not allowed", 401);
    if (a === "admin_roster") return json(adminView(await readJSON(ROSTER, EMPTY_ROSTER)));
    if (req.method !== "POST") return err("not found", 404);
    return adminPatch(s, await body(req, 200000));
  }

  if (req.method === "POST" && a === "dev_login") {
    // ローカル検証専用。本番（Blob保存）では使えない
    if (!process.env.SUMMIT_FS_DIR || process.env.STAFF_DEV_LOGIN !== "1") return err("not found", 404);
    const { m } = await findByEmail((await body(req, 10000)).email);
    if (!m || m.status !== "confirmed") return err(NOPE, 403);
    return json({ ok: true }, 200, { "set-cookie": cookieFor(m) });
  }
  // ① メールアドレスを入れる → パスワードがあれば「パスワード」、まだなら「確認コード」へ
  if (req.method === "POST" && (a === "login_start" || a === "reset_start")) {
    const email = normEmail((await body(req, 10000)).email);
    if (!validEmail(email)) return err("メールアドレスの形を確かめてください");
    const { m, eh } = await findByEmail(email);
    if (!m || m.status !== "confirmed") { await new Promise((r) => setTimeout(r, 500)); return err(NOPE, 403); }
    if (a === "login_start" && m.pw) return json({ next: "password" });
    if (!mailReady()) return err("メール送信の設定がまだです。代表に連絡してください", 503);
    const cur = await s.read(authKey(eh));
    const old = cur ? JSON.parse(cur.body.toString("utf8")) : {};
    if (old.sentAt && Date.now() - old.sentAt < 60000) return json({ next: "code", resent: false });
    const c = String(crypto.randomInt(0, 1000000)).padStart(6, "0");
    await s.write(authKey(eh), JSON.stringify({ ...old, h: hmac("code:" + eh + ":" + c), exp: Date.now() + 10 * 60000, tries: 0, sentAt: Date.now() }));
    await sendMail(email, `NEXY 運営ログインの確認コード ${c}`,
      `NEXY 運営メンバーの確認コードです。\n\n${c}\n\n画面にこの6桁を入れて、パスワードを作ってください。10分間有効です。\n心当たりがない場合は、このメールは無視してください。\n\n学生団体NEXY`);
    return json({ next: "code" });
  }
  // ② 確認コード → パスワードを作るための15分だけ有効な札を返す
  if (req.method === "POST" && a === "code_verify") {
    const b = await body(req, 10000);
    const email = normEmail(b.email), c = String(b.code || "").replace(/\D/g, "");
    const { m, eh } = await findByEmail(email);
    if (!m || m.status !== "confirmed") return err(NOPE, 403);
    const cur = await s.read(authKey(eh));
    const st = cur ? JSON.parse(cur.body.toString("utf8")) : null;
    if (!st || !st.h || st.exp < Date.now()) return err("コードの期限が切れました。もう一度送ってください", 400);
    if (st.tries >= 5) return err("間違いが多すぎます。コードを送り直してください", 429);
    const ok = st.h === hmac("code:" + eh + ":" + c);
    await s.write(authKey(eh), JSON.stringify(ok ? { ...st, h: null } : { ...st, tries: st.tries + 1 }));
    if (!ok) return err("コードが違います", 400);
    return json({ setup: sign({ k: "setup", i: m.id, x: Date.now() + 15 * 60000 }) });
  }
  // ③ パスワードを作る（初回・忘れたとき）→ ログイン
  if (req.method === "POST" && a === "password_set") {
    const b = await body(req, 10000);
    const t = verifyCookie(b.setup);
    if (!t || t.k !== "setup") return err("時間が経ちすぎました。最初からやり直してください", 400);
    const bad = pwProblem(b.password);
    if (bad) return err(bad);
    const h = hashPw(String(b.password));
    const r = await updateJSON(ROSTER, (d) => { const m = d.members[t.i]; if (!m || m.status !== "confirmed") return false; m.pw = h; m.pwv = (m.pwv || 0) + 1; }, EMPTY_ROSTER);
    const m = r.members[t.i];
    if (!m || m.pw !== h) return err(NOPE, 403);
    if (m.eh) await s.del(authKey(m.eh));
    return json({ ok: true }, 200, { "set-cookie": cookieFor(m) });
  }
  // ④ 2回目からはメールアドレス＋パスワード。8回続けて間違えたら15分止める
  if (req.method === "POST" && a === "login_password") {
    const b = await body(req, 10000);
    const { m, eh } = await findByEmail(b.email);
    if (!m || m.status !== "confirmed" || !m.pw) { await new Promise((r) => setTimeout(r, 500)); return err("メールアドレスかパスワードが違います", 401); }
    const cur = await s.read(authKey(eh));
    const st = cur ? JSON.parse(cur.body.toString("utf8")) : {};
    if (st.lockUntil && st.lockUntil > Date.now()) return err("間違いが続いたため、15分ほど入れません。パスワードを忘れたときは「パスワードを忘れた」から作り直してください", 429);
    if (!checkPw(b.password, m.pw)) {
      const fails = (st.fails || 0) + 1;
      await s.write(authKey(eh), JSON.stringify({ ...st, fails: fails >= LOCK.max ? 0 : fails, lockUntil: fails >= LOCK.max ? Date.now() + LOCK.ms : 0 }));
      return err("メールアドレスかパスワードが違います", 401);
    }
    if (st.fails || st.lockUntil) await s.write(authKey(eh), JSON.stringify({ ...st, fails: 0, lockUntil: 0 }));
    return json({ ok: true }, 200, { "set-cookie": cookieFor(m) });
  }
  if (a === "logout") return json({ ok: true }, 200, { "set-cookie": setCookie("", 0) });

  const roster = await readJSON(ROSTER, EMPTY_ROSTER);
  const v = await viewerOf(req, roster);
  if (!v) return err("ログインしてください", 401);

  if (req.method === "GET") {
    if (a === "me") return json({ viewer: v, needsPhoto: !(roster.members[v.id] || {}).pv });
    if (a === "pcard") { const m = roster.members[v.id] || {}; return json({ code: m.pc ? openPc(m.pc) : null }); }
    if (a === "all") {
      // 名簿と、見てよい範囲に削った全員分のページ
      const list = viewRoster(v, roster);
      const pages = {};
      await Promise.all(list.map(async (m) => { pages[m.id] = viewPage(v, roster.members[m.id], await readJSON(pageKey(m.id), EMPTY_PAGE)); }));
      return json({ viewer: v, roster: list, pages, ...(v.k !== "mem" ? { progress: progressOf(roster) } : {}) });
    }
    if (a === "photo") {
      const m = roster.members[url.searchParams.get("id") || ""];
      if (!m || (m.status !== "confirmed" && v.k !== "rep")) return err("見つかりません", 404);
      // 2分以内に変えた写真は最新を読む（CDNに古い写真が残っている間）。それ以外はCDNから
      const recent = !!m.photoAt && Date.now() - m.photoAt < 120000;
      const f = await s.read(`staff/photos/${m.id}.jpg`, { cdn: !recent });
      if (!f) return err("見つかりません", 404);
      return new Response(f.body, { headers: { "content-type": "image/jpeg", "cache-control": recent ? "private, max-age=60" : "private, max-age=2592000, immutable" } });
    }
    if (a === "settings") return json({ ...(await readJSON(SETTINGS, EMPTY_SETTINGS)), aiReady: !!process.env.ANTHROPIC_API_KEY });
    if (a === "page") {
      const m = roster.members[url.searchParams.get("id") || ""];
      if (!m || (m.status !== "confirmed" && v.k !== "rep")) return err("見つかりません", 404);
      return json(viewPage(v, m, await readJSON(pageKey(m.id), EMPTY_PAGE)));
    }
    return err("not found", 404);
  }

  const b = await body(req);

  // 本人：自分のページを直す・公開する・非公開にする
  if (a === "page_save") {
    const m = roster.members[b.id];
    if (!m || v.id !== m.id) return err("編集できるのは本人だけです", 403);
    const page = await updateJSON(pageKey(m.id), (p) => {
      const f = {};
      for (const k of Object.keys(FIELDS)) {
        const prev = p.f[k];
        if (b.f && k in b.f) { const c = cleanField(k, b.f[k], prev); if (c.v) f[k] = c; }
        else if (prev) f[k] = prev;
      }
      p.f = f;
      if (b.x) p.x = cleanX(b.x);
      if (Array.isArray(b.thanksPub)) p.thanks.forEach((t, i) => { t.pub = !!b.thanksPub[i]; });
      if (b.cert) p.cert = { ...(p.cert || {}), duty: str(b.cert.duty, 160), items: strList(b.cert.items, 5, 60), result: str(b.cert.result, 120) };
      if (b.publish) {
        p.status = "pub";
        Object.values(p.f).forEach((x) => { delete x.chk; delete x.src; });
      }
      if (b.unpublish) p.status = "draft";
      p.updated = Date.now();
    }, EMPTY_PAGE);
    return json(viewPage(v, m, page));
  }

  // 代表・管理職（自分のチームのほかの人）：1on1の文字起こしから下書きを作る。文字起こしは保存しない
  const canDraft = (m) => m && m.status === "confirmed" && (v.k === "rep" || (v.k === "mgr" && v.team === m.team && m.teamSet !== false && v.id !== m.id));
  if (a === "draft_ai") {
    const m = roster.members[b.id];
    if (!canDraft(m)) return err("この人の下書きは作れません", 403);
    const t = str(b.transcript, 60000);
    if (!t) return err("文字起こしを貼り付けてください");
    const cur = await readJSON(pageKey(m.id), EMPTY_PAGE);
    return json(await aiDraft(m.name, t, cur));
  }
  if (a === "draft_save") {
    const m = roster.members[b.id];
    if (!canDraft(m)) return err("この人の下書きは作れません", 403);
    const w = roster.members[v.id] || {};
    const page = await updateJSON(pageKey(m.id), (p) => {
      for (const [k, x] of Object.entries(b.fields || {})) {
        if (!(k in FIELDS) || !str(x && x.text, 300)) continue;
        p.f[k] = { v: str(x.text, 300), s: FIELDS[k], q: str(x.quote, 200), src: "1on1", chk: !!x.check, by: str(w.name, 20), at: Date.now() };
      }
      if (Array.isArray(b.kw)) p.kw = strList(b.kw, 8, 30);
      if (Array.isArray(b.gkw)) p.gkw = strList(b.gkw, 8, 30);
      if (["yes", "no", "unknown"].includes(b.consent)) p.consent = b.consent;
      if (Array.isArray(b.excluded)) p.excluded = strList(b.excluded, 10, 80);
      p.last1on1 = { by: str(w.name, 20), role: w.role || "", at: Date.now() };
      // 公開の状態は変えない。本人がいつでも書き換えられる
      p.updated = Date.now();
    }, EMPTY_PAGE);
    return json(viewPage(v, m, page));
  }

  // 本人：名前・ふりがな・呼び名・顔写真
  // 参加者アプリのマイページのカードを、自分の運営アカウントにつなぐ
  if (a === "pcard_link") {
    const code = String(b.code || "").toUpperCase().replace(/[^A-Z0-9-]/g, "").slice(0, 24);
    if (code.replace(/-/g, "").length < 10) return err("カードのコードが読み取れませんでした");
    await updateJSON(ROSTER, (d) => { const m = d.members[v.id]; if (!m) return false; m.pc = sealPc(code); }, EMPTY_ROSTER);
    return json({ ok: true });
  }
  if (a === "profile_save") {
    const name = str(b.name, 20);
    if (!name) return err("名前を入れてください");
    if (b.bd !== undefined && normBd(b.bd) === null) return err("誕生日は「5月3日」や「5/3」の形で入れてください");
    let photo = null;
    if (b.photo === null) photo = "";
    else if (typeof b.photo === "string") {
      const mm = /^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/=]+)$/.exec(b.photo);
      if (!mm) return err("この画像は使えません");
      photo = Buffer.from(mm[2], "base64");
      if (photo.length > 300000) return err("画像が大きすぎます");
    }
    if (photo && photo.length) await s.write(`staff/photos/${v.id}.jpg`, photo);
    if (photo === "") await s.del(`staff/photos/${v.id}.jpg`);
    const r = await updateJSON(ROSTER, (d) => {
      const m = d.members[v.id]; if (!m) return false;
      m.name = name; m.kana = str(b.kana, 30); m.kanaOk = !!m.kana; m.nick = str(b.nick, 20);
      // Instagram のID（運営メンバーだけに見える）。@やURLで貼られても、IDだけにする
      if (b.ig !== undefined) m.ig = cleanIg(b.ig);
      // 誕生日は月日だけ（年は持たない）。運営メンバー全員に見える。空にすると消える
      if (b.bd !== undefined) { const bd = normBd(b.bd); if (bd !== null) m.bd = bd; }
      // チームは本人が選ぶ（メンバーだけ）。統括・サブ統括・代表のチームは代表が決める
      if (b.team !== undefined && m.role === "メンバー" && TEAMS.includes(b.team) && b.team !== "hq") { m.team = b.team; m.teamSet = true; }
      if (photo !== null) { m.pv = photo.length ? (m.pv || 0) + 1 : 0; m.photoAt = Date.now(); }
      m.updated = Date.now();
    }, EMPTY_ROSTER);
    return json({ ok: true, member: r.members[v.id] ? viewRoster(v, { members: { [v.id]: r.members[v.id] } })[0] : null });
  }
  // 本人：運営参加証明書の中身（発行は代表が始めたあとだけ）
  // 証明書の所見：代表か、同じチームの統括・サブ統括が書く（本人は書けない）
  if (a === "cert_comment") {
    const m = roster.members[b.id];
    if (!canDraft(m)) return err("この人の所見は書けません", 403);
    const w = roster.members[v.id];
    await updateJSON(pageKey(m.id), (p) => {
      const t = str(b.comment, 300);
      p.cert = { ...(p.cert || {}), comment: t, by: t ? { name: w ? w.name : "", role: w ? w.role : "", team: w ? w.team : "" } : null };
    }, EMPTY_PAGE);
    return json({ ok: true });
  }

  if (a === "certificate") {
    const m = roster.members[v.id];
    if (!m || v.k === "rep") return err("証明書は運営メンバー本人が発行します", 403);
    const st = await readJSON(SETTINGS, EMPTY_SETTINGS);
    const page = await readJSON(pageKey(m.id), EMPTY_PAGE);
    const no = "NEXY27-" + String(parseInt(crypto.createHash("sha256").update("cert:" + m.id).digest("hex").slice(0, 8), 16) % 100000).padStart(5, "0");
    const c = page.cert || {};
    const good = Object.entries((page.x && page.x.skills) || {}).filter(([, l]) => l === "good").map(([k]) => k);
    return json({ sample: !st.certOpen, no, name: m.name, kana: m.kana || "", team: m.team, role: m.role, ret: !!m.ret,
      duty: c.duty || "", items: c.items || [], result: c.result || "", comment: c.comment || "", by: c.by || null,
      skills: good, kw: page.kw || [], strength: (page.f && page.f.strength && page.f.strength.v) || "", issuedAt: Date.now() });
  }

  // ここから下は代表だけ
  if (v.k !== "rep") return err("代表だけが使えます", 403);

  if (a === "settings") {
    const st = await updateJSON(SETTINGS, (d) => { if (typeof b.certOpen === "boolean") d.certOpen = b.certOpen; }, EMPTY_SETTINGS);
    return json(st);
  }

  // 名簿の追加・変更（確定⇄保留、チーム・役職・Gmail）
  if (a === "roster_upsert") {
    const id = b.id && roster.members[b.id] ? b.id : newId();
    const name = str(b.name, 20);
    if (!name) return err("名前を入れてください");
    const unset = b.team === "none"; // 「チーム未定」：本人がマイページで選ぶ
    if (!unset && !TEAMS.includes(b.team)) return err("チームを選んでください");
    const role = ROLES.includes(b.role) ? b.role : "メンバー";
    const status = STATUS.includes(b.status) ? b.status : "pending";
    const email = normEmail(b.email); // 入れたときだけ更新。保存するのはハッシュだけ
    if (email && !validEmail(email)) return err("メールアドレスの形が正しくありません");
    const eh = email ? emailHash(email) : null;
    // 誕生日（月日だけ）。送られたときだけ更新し、空なら消す
    const bd = b.bd !== undefined ? normBd(b.bd) : undefined;
    if (bd === null) return err("誕生日は「5月3日」や「5/3」の形で入れてください");
    let warn = "";
    const r = await updateJSON(ROSTER, (d) => {
      if (eh && Object.values(d.members).some((x) => x.id !== id && x.eh === eh)) throw Object.assign(new Error("dup"), { status: 409, msg: "このメールアドレスは、もう別の人に登録されています" });
      if (status === "confirmed" && isMgr(role) && Object.values(d.members).some((x) => x.id !== id && x.status === "confirmed" && x.team === b.team && x.role === role && !unset)) warn = `${role}がすでにいます。2人にする場合はこのままで大丈夫です`;
      const prev = d.members[id] || {};
      const team = unset ? (prev.team && prev.team !== "hq" ? prev.team : "perm") : b.team;
      d.members[id] = { ...prev, id, name, kana: b.kana !== undefined ? str(b.kana, 30) : prev.kana || "", team, teamSet: !(unset && role === "メンバー"), role, status, ret: !!b.ret, updated: Date.now() };
      if (bd !== undefined) d.members[id].bd = bd;
      if (b.ig !== undefined) d.members[id].ig = cleanIg(b.ig);
      delete d.members[id].email;
      if (eh) { if (d.members[id].eh !== eh) { delete d.members[id].pw; d.members[id].pwv = (prev.pwv || 0) + 1; } d.members[id].eh = eh; }
    }, EMPTY_ROSTER);
    return json({ ok: true, member: viewRoster(v, { members: { [id]: r.members[id] } })[0], warn });
  }
  // 名簿から外す（運営を抜けた）：ページも消す
  if (a === "roster_remove") {
    if (!roster.members[b.id]) return err("見つかりません", 404);
    await updateJSON(ROSTER, (d) => { delete d.members[b.id]; }, EMPTY_ROSTER);
    await s.del(pageKey(b.id));
    return json({ ok: true });
  }
  // 取り込み：応募フォームとチーム編成から作ったファイルを入れる。何度でも使える（週1などで追加分を入れる）。
  // ・同じ人（メールアドレス、なければ名前で照合）は名簿の項目（チーム・役職・確定/保留）だけ更新し、重複させない
  // ・紹介ページは、本人がまだ書いていない項目だけを埋める。本人が書いた文章は上書きしない
  if (a === "bootstrap") {
    const r = await mergeMembers(s, b.members, false);
    return json({ ok: true, count: r.added + r.updated, ...r });
  }
  return err("not found", 404);
}

async function safe(req) {
  try { return await route(req); } catch (e) {
    if (e.msg) return err(e.msg, e.status || 400);
    console.error("staff api", e && e.message);
    return err(e.status === 413 ? "データが大きすぎます" : "うまく処理できませんでした。少し待ってもう一度お試しください", e.status || 500);
  }
}
export const GET = safe;
export const POST = safe;
