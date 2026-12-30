// ShotLingua 動的OG Worker
//
// 目的: LINE/Instagram 等のリンクプレビューの「見出し」を、共有ごとに
//   交流ルーム名 / 投稿名(本文) に動的置換する(Claudeのシェアと同じ見え方)。
//   画像(og:image)はアプリアイコンのまま。
//
// 仕組み: shotlingua.app/share.html?id=... へのリクエストを Worker が受け、
//   GitHub Pages の静的 share.html を取得 → shares/{id} スナップショットを Firestore から読み
//   → HTMLRewriter で <title> / og:title / og:description を書き換えて返す。
//   ブラウザには従来通りの share.html(JSで会話描画) がそのまま届く。クローラは動的OGを読む。
//
// ⚠ ルート: shotlingua.app/share.html (要 Cloudflare プロキシON = オレンジクラウド)。

const FIREBASE_KEY = "AIzaSyAodG25aOXTOfwsn0X1RsgHliJ7u0TOhBo"; // web APIキー(公開情報)
const PROJECT = "shotlingua-12";
// ループ回避のため origin は GitHub Pages を直接叩く(shotlingua.app ではなく)。
const VIEW = "https://asia-northeast1-shotlingua-12.cloudfunctions.net/shareView";
const ORIGIN = "https://waytogo-ta.github.io/-shotlingua-site";

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname.startsWith("/i/")) return shortInvite(url);
    const id = (url.searchParams.get("id") || "").trim();

    // カードの絵(og:image)。作るのに 1〜3 秒かかるので、ここで 10 分ためておく(SNS は数秒しか待たない)。
    if (/^[A-Za-z0-9_-]{10,40}$/.test(id) && url.searchParams.get("card")) {
      const key = new Request(`https://shotlingua.app/share.html?id=${id}&card=1`);
      const hit = await caches.default.match(key);
      if (hit) return hit;
      const r = await fetch(`${VIEW}?id=${id}&kind=card`);
      const type = r.headers.get("content-type") || "";
      if (!r.ok || !type.startsWith("image/")) return Response.redirect("https://shotlingua.app/og-share-poyo.png", 302);
      const made = type === "image/png" && r.url.startsWith(VIEW); // 決まった絵に回された時はためない
      const res = new Response(r.body, { headers: { "Content-Type": type, "Cache-Control": made ? "public, max-age=600" : "no-store" } });
      if (made) ctx.waitUntil(caches.default.put(key, res.clone()));
      return res;
    }

    // 静的ページを origin から取得。
    const originResp = await fetch(ORIGIN + url.pathname + url.search, {
      cf: { cacheTtl: 60, cacheEverything: true },
    });
    const ct = originResp.headers.get("content-type") || "";
    // share.html 以外 / id 無し / 非HTML はそのまま返す。
    if (!id || !url.pathname.endsWith("/share.html") || !ct.includes("text/html")) {
      return originResp;
    }

    // スナップショットから見出し・説明・画像を作る。失敗時は既定文言＋静的バナー。
    let title = "ShotLingua で話題";
    let desc = "匿名で相談・交流できるアプリ ShotLingua。続きはアプリで読めます。";
    let card = false; // shareView のカード(1200x630 と決まっている)
    let image = ""; // 動的プレビュー画像(ルームのカバー / 投稿の写真)。空なら静的バナーのまま。
    try {
      const r = await fetch(
        `https://firestore.googleapis.com/v1/projects/${PROJECT}/databases/(default)/documents/shares/${encodeURIComponent(id)}?key=${FIREBASE_KEY}`
      );
      if (r.ok) {
        const f = (await r.json()).fields || {};
        const type = f.type && f.type.stringValue;
        if (type === "room_thread") {
          const room = (f.roomName && f.roomName.stringValue) || "相談";
          title = room; // 見出し = ルーム名(チャット名)
          const msgs = (f.messages && f.messages.arrayValue && f.messages.arrayValue.values) || [];
          const opText = msgs[0] && msgs[0].mapValue && msgs[0].mapValue.fields
            && msgs[0].mapValue.fields.text && msgs[0].mapValue.fields.text.stringValue;
          desc = opText ? clip(opText, 90) : desc;
          if (f.roomImageURL && f.roomImageURL.stringValue) image = f.roomImageURL.stringValue;
        } else if (type === "post") {
          const author = (f.authorLabel && f.authorLabel.stringValue) || "";
          const name = (f.authorName && f.authorName.stringValue) || author;
          let text = (f.text && f.text.stringValue) || "";
          // 【2026-12-28 うた】アプリの投稿と同じ見た目のカード(顔は 18 歳以上だけ・送った人の言葉に訳した文)。shareView が作る。
          //  4 秒で返らない・止めてある時は、今まで通り元の文と決まった絵。
          try {
            const v = await fetch(`${VIEW}?id=${encodeURIComponent(id)}&lang=auto`, { signal: AbortSignal.timeout(4000) });
            if (v.ok) { const j = await v.json(); if (j && j.ok) { text = j.text || text; image = `https://shotlingua.app/share.html?id=${encodeURIComponent(id)}&card=1`; card = true; } }
          } catch (_) {}
          title = text ? clip(text, 42) : (name ? name + " · ShotLingua" : "ShotLingua");
          desc = name ? name + " · ShotLingua" : desc;
          // 【2026-11-23 うた】投稿の写真はプレビュー(LINE 等)に出さない。静的バナーのまま。
        }
      }
    } catch (_) {}

    // <title>/og:title/og:description を動的化。画像(カバー/写真)があれば og:image も差し替え、
    // サイズヒント(1200x630の静的バナー用)は実寸不明なので削除する。無ければ静的バナーのまま。
    const transformed = new HTMLRewriter()
      .on('meta[property="og:title"]',        { element(e){ e.setAttribute("content", title); } })
      .on('meta[property="og:description"]',  { element(e){ e.setAttribute("content", desc); } })
      .on('meta[name="twitter:title"]',       { element(e){ e.setAttribute("content", title); } })
      .on('meta[name="twitter:description"]', { element(e){ e.setAttribute("content", desc); } })
      .on('meta[property="og:url"]',          { element(e){ e.setAttribute("content", "https://shotlingua.app/share.html?id=" + encodeURIComponent(id)); } })
      .on('meta[property="og:image"]',        { element(e){ if (image) e.setAttribute("content", image); } })
      .on('meta[name="twitter:image"]',       { element(e){ if (image) e.setAttribute("content", image); } })
      .on('meta[property="og:image:width"]',  { element(e){ if (image && !card) e.remove(); } })
      .on('meta[property="og:image:height"]', { element(e){ if (image && !card) e.remove(); } })
      .on('title', { element(e){ e.setInnerContent(title + " · ShotLingua"); } })
      .transform(originResp);
    // ⚠ id ごとに中身が変わる動的HTML。エッジにキャッシュさせない
    //   (放置すると最初に取得した1件のタイトルが全 id に配られてしまう)。
    const out = new Response(transformed.body, transformed);
    out.headers.set("Cache-Control", "no-store, no-cache, must-revalidate");
    out.headers.set("CDN-Cache-Control", "no-store");
    out.headers.delete("etag");
    return out;
  },
};

function clip(s, n) {
  s = String(s || "").replace(/\s+/g, " ").trim();
  return s.length > n ? s.slice(0, n) + "…" : s;
}

// 【うた 2026-12-30】短い招待リンク shotlingua.app/i/8 文字。URL は短いまま、中身は invite.html を返す。
//  だれの招待か(id・ID・名前)を Cloud Functions inviteLinkView から読み、window.__inv に入れる。読めない時も、名前なしの招待ページとして開く。
//  ここでは数えない(数えるのはページの中の inviteOpen だけ = リンクの見本を作る機械は数に入らない)。
const INVITE_VIEW = "https://asia-northeast1-shotlingua-12.cloudfunctions.net/inviteLinkView";
async function shortInvite(url) {
  const k = url.pathname.slice(3).replace(/\/$/, "");
  const page = await fetch(ORIGIN + "/invite.html", { cf: { cacheTtl: 60, cacheEverything: true } });
  if (!/^[A-HJ-NP-Za-km-z2-9]{8}$/.test(k) || !page.ok) return Response.redirect("https://shotlingua.app/", 302);
  let inv = { k };
  try {
    const r = await fetch(`${INVITE_VIEW}?k=${k}`, { signal: AbortSignal.timeout(4000) });
    if (r.ok) { const j = await r.json(); if (j && j.ok) inv = { k, id: String(j.id || ""), u: String(j.u || ""), n: String(j.n || "") }; }
  } catch (_) {}
  // 名前に </script> などが入っていても、ページの命令にならない形にする。
  const json = JSON.stringify(inv).replace(/[<>&\u2028\u2029]/g, (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));
  const out = new HTMLRewriter()
    .on("head", { element(e) { e.prepend(`<script>window.__inv=${json}</script>`, { html: true }); } })
    .transform(page);
  const res = new Response(out.body, { status: 200, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "Referrer-Policy": "strict-origin-when-cross-origin", "X-Robots-Tag": "noindex" } });
  return res;
}
