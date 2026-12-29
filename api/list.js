// 共有リストのAPI（/api/list）
// リンクの # の後ろにある合言葉（x-list-key ヘッダーで届く）を知っている人だけが、ログインなしで読み書きできる。
// コードに置くのは合言葉のハッシュだけ。題名・名前・中身はすべて Vercel Blob（private）の lists/<hash>.json に保存する。
import crypto from "node:crypto";

const LISTS = new Set(["5032e76f236a11f1e8eceb3f2c33fc0bb96484581ecf952c7e8f54c7615e1168"]);
if (process.env.SUMMIT_FS_DIR && process.env.LIST_TEST_KEY) LISTS.add(crypto.createHash("sha256").update(process.env.LIST_TEST_KEY).digest("hex")); // ローカル検証用
const MAX_ITEMS = 1000;
const MAX_BODY = 200 * 1024;

const json = (d, status = 200) => new Response(JSON.stringify(d), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-robots-tag": "noindex" } });
const err = (msg, status = 400) => json({ error: msg }, status);
const precondition = () => Object.assign(new Error("precondition"), { precondition: true });

/* ---------------- storage ---------------- */
let store;
async function getStore() {
  if (store) return store;
  if (process.env.SUMMIT_FS_DIR) {
    // ローカル検証用：ファイルに保存する
    const fs = await import("node:fs");
    const path = await import("node:path");
    const p = (k) => path.join(process.env.SUMMIT_FS_DIR, k);
    const etag = (b) => crypto.createHash("md5").update(b).digest("hex");
    store = {
      async read(k) { try { const b = fs.readFileSync(p(k)); return { body: b.toString("utf8"), etag: etag(b) }; } catch { return null; } },
      async write(k, body, ifMatch) {
        let cur = null;
        try { cur = etag(fs.readFileSync(p(k))); } catch {}
        if (cur !== ifMatch) throw precondition();
        fs.mkdirSync(path.dirname(p(k)), { recursive: true });
        fs.writeFileSync(p(k), body);
      },
    };
    return store;
  }
  const blob = await import("@vercel/blob");
  store = {
    // cdn: 定期的な読み直しは保存先のCDNキャッシュ（最大60秒）から読み、読み込み回数を抑える
    async read(k, cdn) {
      const r = await blob.get(k, cdn ? { access: "private" } : { access: "private", useCache: false }).catch((e) => { if (e instanceof blob.BlobNotFoundError) return null; throw e; });
      if (!r || r.statusCode !== 200) return null;
      return { body: await new Response(r.stream).text(), etag: r.blob.etag };
    },
    async write(k, body, ifMatch) {
      const opt = { access: "private", addRandomSuffix: false, contentType: "application/json", cacheControlMaxAge: 60, allowOverwrite: !!ifMatch };
      if (ifMatch) opt.ifMatch = ifMatch;
      try { await blob.put(k, body, opt); } catch (e) {
        if (e instanceof blob.BlobPreconditionFailedError) throw precondition();
        throw e;
      }
    },
  };
  return store;
}

/* ---------------- items ---------------- */
const str = (v, n) => String(v ?? "").trim().slice(0, n);
const num = (v) => (Number.isFinite(v) ? v : null);
// 送られてきた項目のうち、決まった欄だけを決まった形で受け取る
function clean(x) {
  const o = {};
  if ("text" in x) o.text = str(x.text, 200);
  if ("memo" in x) o.memo = str(x.memo, 1000);
  if ("who" in x) o.who = ["a", "b", "both"].includes(x.who) ? x.who : "both";
  if ("done" in x) o.done = !!x.done;
  if ("doneAt" in x) o.doneAt = num(x.doneAt);
  if ("at" in x) o.at = num(x.at);
  return o;
}

// 楽観ロックで更新する（2人が同時に書いても取りこぼさない）
async function update(key, fn) {
  const s = await getStore();
  for (let i = 0; i < 6; i++) {
    const cur = await s.read(key);
    const d = cur ? JSON.parse(cur.body) : null;
    const r = fn(d);
    if (r instanceof Response) return r;
    r.rev = (d ? d.rev : 0) + 1;
    try { await s.write(key, JSON.stringify(r), cur ? cur.etag : null); return json(r); } catch (e) {
      if (!e.precondition) throw e;
      await new Promise((t) => setTimeout(t, 40 + Math.random() * 120 * (i + 1)));
    }
  }
  return err("混み合っています。もう一度お試しください", 409);
}

async function route(req) {
  const k = req.headers.get("x-list-key") || "";
  const hash = crypto.createHash("sha256").update(k).digest("hex");
  if (!LISTS.has(hash)) return err("このリンクではリストを開けません", 404);
  const key = `lists/${hash}.json`;

  if (req.method === "GET") {
    const cdn = new URL(req.url, "http://x").searchParams.get("poll") === "1";
    const cur = await (await getStore()).read(key, cdn);
    return cur ? json(JSON.parse(cur.body)) : err("リストはまだありません", 404);
  }

  const raw = await req.text();
  if (raw.length > MAX_BODY) return err("データが大きすぎます", 413);
  let b;
  try { b = JSON.parse(raw); } catch { return err("形式が正しくありません"); }
  if (!b || typeof b !== "object") return err("形式が正しくありません");

  if (b.op === "init") {
    return update(key, (d) => {
      if (d) return err("リストはすでにあります", 409);
      const items = {};
      for (const [id, x] of Object.entries(b.items || {})) if (/^[a-z0-9]{8,40}$/.test(id)) items[id] = clean(x);
      return { title: str(b.title, 60), names: { a: str(b.names?.a, 20), b: str(b.names?.b, 20) }, items };
    });
  }

  const id = String(b.id || "");
  if (!/^[a-z0-9]{8,40}$/.test(id)) return err("形式が正しくありません");
  if (b.op === "delete") {
    return update(key, (d) => {
      if (!d) return err("リストはまだありません", 404);
      delete d.items[id];
      return d;
    });
  }
  if (b.op === "put") {
    const x = clean(b.item || {});
    if ("text" in x && !x.text) return err("したいことを入力してください");
    return update(key, (d) => {
      if (!d) return err("リストはまだありません", 404);
      const cur = Object.hasOwn(d.items, id) ? d.items[id] : null;
      // もう1人が削除した項目を、チェックだけの更新で復活させない
      if (!cur && !b.create) return json(d);
      if (!cur && !x.text) return err("したいことを入力してください");
      if (!cur && Object.keys(d.items).length >= MAX_ITEMS) return err("リストがいっぱいです。使わない項目を削除してください", 409);
      d.items[id] = { ...cur, ...x };
      return d;
    });
  }
  return err("not found", 404);
}

async function safe(req) {
  try { return await route(req); } catch (e) {
    console.error("list api", e && e.message);
    return err("うまく処理できませんでした。少し待ってもう一度お試しください", 500);
  }
}
export const GET = safe;
export const POST = safe;
