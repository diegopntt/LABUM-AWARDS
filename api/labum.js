// LABUM Awards — API (Vercel Serverless Function, Node.js)
// Banco: Upstash Redis pelo Marketplace da Vercel (variáveis KV_REST_API_URL / KV_REST_API_TOKEN
// ou UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN, injetadas automaticamente).
// Login do criador: variáveis ADMIN_USER e ADMIN_PASSWORD definidas no painel da Vercel.
const crypto = require("crypto");

const EDITION = "labum-2025";                   // mesmo valor de EDITION_ID no index.html
const SESSION_TTL = 60 * 60 * 12;                // 12 horas
const MAX_CONFIG = 400 * 1024;                   // configuração do formulário (sem fotos)
const MAX_IMG = 900 * 1024;                      // foto enviada pelo editor (data URL)
const K = s => `${EDITION}:${s}`;
// repositório de conteúdos (só criador e admins): arquivos em pedaços de até ~700 KB (base64)
const RK = s => `labum-repo:${s}`;               // independente da edição do formulário
const MAX_FILE = 25 * 1024 * 1024;               // 25 MB por arquivo
const CHUNK = 720 * 1024;                        // caracteres base64 por pedaço
const REPO_TIPOS = ["imagem", "video", "audio", "texto", "arquivo"];
const REPO_STATUS = ["novo", "aprovado", "usado", "descartado"];
const REPO_TOTAL = 150 * 1024 * 1024;            // teto do repositório inteiro: protege o espaço dos votos no banco
const INV = K("invites");                        // convites pessoais: nome do membro → { tok, t }
const INVTOK = K("invtok");                      // código do convite (embaralhado) → nome do membro
const LIVE = K("live");                          // tela da cerimônia ao vivo (só o que já foi revelado)
const ARCH = "labum-archive", ARCH_HIDDEN = "labum-archive-oculto";
const clip = (v, n) => String(v == null ? "" : v).trim().slice(0, n);

function env(names) {
  for (const n of names) if (process.env[n]) return process.env[n];
  const k = Object.keys(process.env).find(k => names.some(n => k.endsWith(n)));
  return k ? process.env[k] : "";
}
const R_URL = () => env(["KV_REST_API_URL", "UPSTASH_REDIS_REST_URL"]).replace(/\/$/, "");
const R_TOKEN = () => env(["KV_REST_API_TOKEN", "UPSTASH_REDIS_REST_TOKEN"]);

async function redis(...cmd) {
  const r = await fetch(R_URL(), { method: "POST", headers: { Authorization: `Bearer ${R_TOKEN()}`, "Content-Type": "application/json" }, body: JSON.stringify(cmd) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.error) throw new Error("redis: " + (j.error || r.status));
  return j.result;
}

const sha = s => crypto.createHash("sha256").update(String(s)).digest("hex");
const safeEq = (a, b) => { const x = Buffer.from(sha(a)), y = Buffer.from(sha(b)); return crypto.timingSafeEqual(x, y); };
const norm = s => String(s || "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/\s+/g, " ").trim();
const hashPass = (pass, salt) => crypto.pbkdf2Sync(String(pass), salt, 120000, 32, "sha256").toString("hex");
function randomPass() {
  const A = "ABCDEFGHJKMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789";
  return [...crypto.randomBytes(10)].map(b => A[b % A.length]).join("");
}
function inviteCode() {
  const A = "abcdefghjkmnpqrstuvwxyz23456789";
  return [...crypto.randomBytes(12)].map(b => A[b % A.length]).join("");
}
const slug = name => norm(name).replace(/[^a-z0-9]+/g, "").slice(0, 14) || "admin";
const parse = s => { try { return JSON.parse(s); } catch { return null; } };

function cleanVote(v, src) {
  if (!v || typeof v !== "object" || v.e !== EDITION) return null;
  const n = typeof v.n === "string" ? v.n.trim().slice(0, 40) : "";
  if (!n || typeof v.a !== "object" || !v.a || Array.isArray(v.a)) return null;
  const a = {};
  for (const [k, val] of Object.entries(v.a).slice(0, 120)) {
    if (!/^[a-z0-9-]{1,40}$/.test(k)) continue;
    if (typeof val === "string") a[k] = val.slice(0, 2000);
    else if (Number.isInteger(val) && val >= 1 && val <= 10) a[k] = val;
    else if (Array.isArray(val)) a[k] = val.filter(x => typeof x === "string").slice(0, 20).map(x => x.slice(0, 200));
  }
  return { e: EDITION, n, t: Number(v.t) || Date.now(), a, src };
}

// "Melhor X" × "Pior X" com opções em comum (membros, jogos, palavras…): a mesma escolha não pode estar nos dois
const DEFAULT_PAIRS = [["melhor-ff", "pior-ff"], ["melhor-lol", "pior-lol"], ["melhor-cr", "pior-cr"]];
const optIdent = o => norm(o.ref || o.l);
function melhorPiorPairs(cfg) {
  if (!cfg || !Array.isArray(cfg.secoes)) return DEFAULT_PAIRS;
  const qs = cfg.secoes.flatMap(x => x.perguntas || []).map(q => ({ ...q, o: (q.o || []).map(x => typeof x === "string" ? { l: x } : x) }));
  const isOpt = q => (q.tipo || "single") === "single" && q.o.length >= 2;
  const key = (q, w) => { const m = new RegExp("^" + w + "\\s+(.+)$").exec(norm(q.t)); return m ? m[1] : null; };
  const out = [];
  qs.filter(isOpt).forEach(a => {
    const k = key(a, "melhor"); if (!k) return;
    const ids = new Set(a.o.map(optIdent));
    const b = qs.find(x => x !== a && isOpt(x) && key(x, "pior") === k && x.o.some(o => ids.has(optIdent(o))));
    if (b) out.push([a.id, b.id, a, b]);
  });
  return out;
}
function pairClash(v, cfg) {
  const ident = (q, val) => { if (!q) return norm(val); const o = q.o.find(x => x.l === val); return o ? optIdent(o) : norm(val); };
  return melhorPiorPairs(cfg).some(([x, y, qa, qb]) => typeof v.a[x] === "string" && typeof v.a[y] === "string" && ident(qa, v.a[x]) === ident(qb, v.a[y]));
}

// opção renomeada no editor: o voto antigo vale para o nome novo
function aliasOf(q, x) {
  if (typeof x !== "string" || !q.alias || q.o.some(o => o.l === x)) return x;
  let y = x, g = 0; while (q.alias[y] && g++ < 20) y = q.alias[y];
  return y;
}
const cfgQuestions = cfg => (cfg && Array.isArray(cfg.secoes) ? cfg.secoes : []).flatMap(s => s.perguntas || [])
  .map(q => ({ ...q, tipo: q.tipo || "single", o: (q.o || []).map(x => typeof x === "string" ? { l: x } : x) }));
// dados do mata-mata de cada votante (vice e vitórias por opção): servem de critério de desempate
// mata-mata: o aparelho manda a chave sorteada (ord) e as escolhas de cada duelo (picks);
// o servidor refaz a chave inteira e tira dela o vice e as vitórias — nada disso é aceito pronto do aparelho
function mmReplay(ord, picks) {
  const n = ord.length; let S = 1; while (S < n) S *= 2;
  const M = S / 2, k = n - M;
  const real = new Set(Array.from({ length: k }, (_, j) => Math.floor(j * M / k)));
  let p = 0, round = [];
  for (let i = 0; i < M; i++) round.push(real.has(i) ? [ord[p++], ord[p++]] : [ord[p++]]);
  const w = {}; let pi = 0, last = null;
  for (;;) {
    const win = [];
    for (const g of round) {
      if (g.length === 1) { win.push(g[0]); continue; }
      const x = picks[pi++]; if (!g.includes(x)) return null;
      w[x] = (w[x] || 0) + 1; win.push(x); last = g;
    }
    if (win.length === 1) { if (pi !== picks.length) return null; return { champ: win[0], vice: last ? (last[0] === win[0] ? last[1] : last[0]) : null, w }; }
    round = []; for (let i = 0; i < win.length; i += 2) round.push(win.slice(i, i + 2));
  }
}
function cleanMM(raw, cfg, a) {
  const out = {}; if (!raw || typeof raw !== "object") return out;
  for (const q of cfgQuestions(cfg)) {
    const x = raw[q.id]; if (!q.mm || q.tipo !== "single" || !x || typeof x !== "object" || typeof a[q.id] !== "string") continue;
    if (!Array.isArray(x.ord) || !Array.isArray(x.picks) || x.ord.length > 64 || x.picks.length > 64) continue;
    const has = l => q.o.some(o => o.l === l);
    const ord = x.ord.map(l => aliasOf(q, l)), picks = x.picks.map(l => aliasOf(q, l));
    // a chave tem todas as opções (ou todas menos a já escolhida na dupla Melhor × Pior), sem repetir
    if (!ord.every(l => typeof l === "string" && has(l)) || new Set(ord).size !== ord.length || ord.length < Math.max(2, q.o.length - 1)) continue;
    const R = mmReplay(ord, picks);
    if (!R || R.champ !== a[q.id]) continue;
    out[q.id] = { ...(R.vice ? { v: R.vice } : {}), w: R.w };
  }
  return out;
}
// confere a cédula contra o formulário salvo: categoria existe, opção existe, quantidade certa, obrigatórias respondidas
function checkBallot(raw, cfg) {
  const a = {}, bad = [];
  for (const q of cfgQuestions(cfg)) {
    let v = raw[q.id];
    const empty = v == null || v === "" || (Array.isArray(v) && !v.length) || (typeof v === "string" && !v.trim());
    if (empty) { if (!q.opcional) bad.push(q.id); continue; }
    if (q.tipo === "single") {
      v = aliasOf(q, v);
      if (typeof v === "string" && q.o.some(o => o.l === v)) a[q.id] = v; else bad.push(q.id);
    } else if (q.tipo === "pick") {
      const n = Math.max(1, Math.min(+q.n || 1, q.o.length || 1));
      const arr = Array.isArray(v) ? [...new Set(v.map(x => aliasOf(q, x)))] : [];
      if (arr.length === n && arr.every(x => q.o.some(o => o.l === x))) a[q.id] = arr; else bad.push(q.id);
    } else if (q.tipo === "scale") {
      if (Number.isInteger(v) && v >= 1 && v <= 10) a[q.id] = v; else bad.push(q.id);
    } else {
      if (typeof v === "string") a[q.id] = v.trim().slice(0, q.tipo === "text" ? 300 : 2000); else bad.push(q.id);
    }
  }
  return { a, bad };
}
const ipOf = req => String(req.headers["x-forwarded-for"] || "").split(",")[0].trim() || "x";
// limite de tentativas por IP (convite errado, login)
async function tooMany(key, max, sec) {
  const n = await redis("INCR", key);
  if (n === 1) await redis("EXPIRE", key, sec);
  return n > max;
}
async function inviteName(code) {
  const c = String(code || "").trim().toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 40);
  if (c.length < 8) return null;
  return await redis("HGET", INVTOK, sha(c)) || null;
}
async function voteList() {
  const all = await redis("HGETALL", K("votes")) || []; const out = [];
  for (let i = 0; i < all.length; i += 2) { const v = parse(all[i + 1]); if (v) out.push({ key: all[i], ...v }); }
  return out;
}

// ---------- busca de imagens para o editor (só o criador) ----------
// A API oficial do Google Imagens não aceita mais cadastros novos, então a busca tenta, em ordem:
// DuckDuckGo Imagens, Bing Imagens e Wikimedia Commons (as duas primeiras sem chave, pelo mesmo caminho do navegador).
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36";
const tfetch = (u, o = {}, ms = 6000) => fetch(u, { ...o, signal: AbortSignal.timeout(ms) });
const htmlDec = t => t.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
async function ddgImages(q) {
  const h = await tfetch("https://duckduckgo.com/?" + new URLSearchParams({ q, iax: "images", ia: "images" }), { headers: { "user-agent": UA, "accept-language": "pt-BR,pt;q=0.9" } }).then(r => r.text());
  const m = /vqd[=:]\s*["']?([\d-]{8,})/.exec(h); if (!m) throw new Error("vqd");
  const r = await tfetch("https://duckduckgo.com/i.js?" + new URLSearchParams({ l: "br-pt", o: "json", q, vqd: m[1], f: ",,,,,", p: "1" }), { headers: { "user-agent": UA, referer: "https://duckduckgo.com/", accept: "application/json" } });
  const j = await r.json();
  return (j.results || []).map(x => ({ img: x.image, th: x.thumbnail, t: x.title, w: x.width, h: x.height, src: x.url }));
}
async function bingImages(q) {
  const h = await tfetch("https://www.bing.com/images/async?" + new URLSearchParams({ q, first: "0", count: "40", mmasync: "1", setlang: "pt-BR" }), { headers: { "user-agent": UA, "accept-language": "pt-BR,pt;q=0.9" } }).then(r => r.text());
  const out = [];
  for (const mm of h.matchAll(/\sm="(\{[^"]+\})"/g)) { try { const j = JSON.parse(htmlDec(mm[1])); if (j.murl) out.push({ img: j.murl, th: j.turl || j.murl, t: j.t || "", src: j.purl || "" }); } catch {} }
  return out;
}
async function commonsImages(q) {
  const u = "https://commons.wikimedia.org/w/api.php?" + new URLSearchParams({ action: "query", generator: "search", gsrsearch: q, gsrnamespace: "6", gsrlimit: "30", prop: "imageinfo", iiprop: "url|size", iiurlwidth: "400", format: "json", origin: "*" });
  const j = await tfetch(u, { headers: { "user-agent": "LabumAwards/1.0 (site de premiacao entre amigos)" } }).then(r => r.json());
  return Object.values((j.query && j.query.pages) || {}).map(p => { const ii = (p.imageinfo || [])[0] || {}; return { img: ii.url, th: ii.thumburl || ii.url, t: String(p.title || "").replace(/^File:/, ""), w: ii.width, h: ii.height, src: ii.descriptionurl }; }).filter(x => x.img && /\.(jpe?g|png|webp|gif)$/i.test(x.img));
}
// só endereços públicos (evita usar o servidor para acessar rede interna)
function publicUrl(raw) {
  let u; try { u = new URL(String(raw || "")); } catch { return null; }
  if (!/^https?:$/.test(u.protocol)) return null;
  const h = u.hostname.toLowerCase();
  if (h === "localhost" || h.endsWith(".local") || h.endsWith(".internal") || /^\[/.test(h) || /^(0|10|127)\./.test(h) || /^169\.254\./.test(h) || /^192\.168\./.test(h) || /^172\.(1[6-9]|2\d|3[01])\./.test(h) || /^\d+$/.test(h)) return null;
  return u;
}

async function session(req) {
  const h = req.headers.authorization || "";
  const tok = h.startsWith("Bearer ") ? h.slice(7) : "";
  if (!tok || tok.length < 20) return null;
  const s = parse(await redis("GET", K("sess:" + sha(tok))));
  if (!s) return null;
  if (s.role === "co" && !(await redis("HEXISTS", K("admins"), s.user))) return null; // admin removido
  return s;
}
// configuração da votação: started (o criador liberou), closed (encerrada à mão), opensAt/closesAt (datas),
// autoOpen (abre sozinha na data de início), hidePrizes. O estado que vale é calculado na hora por stateOf().
async function settings() { return { closed: false, started: false, opensAt: null, closesAt: null, autoOpen: false, hidePrizes: false, ...(parse(await redis("GET", K("settings"))) || {}) }; }
function stateOf(st, now = Date.now()) {
  const opens = st.opensAt ? Date.parse(st.opensAt) : NaN, closes = st.closesAt ? Date.parse(st.closesAt) : NaN;
  const started = !!st.started || (!!st.autoOpen && opens <= now);
  const timeUp = closes <= now;                     // passou da data de encerramento
  const closed = !!st.closed || (started && timeUp);
  const closedAt = st.closed ? (st.closedAt || null) : closed ? new Date(closes).toISOString() : null;
  return { started, closed, timeUp, closedAt };
}
const RP_ALIAS = { "Alpha": ["alpha", "presida", "gayriok"], "Ueslei": ["ueslei", "uesley", "baiano", "wizzard"], "Micael": ["micael", "mica", "mvt", "mvbosta"], "Diego": ["diego", "diegop"],
  "Enzo": ["enzo", "enzola"], "Agrião": ["agriao", "agriola"], "Martins": ["martins", "martinhola"], "M1": ["m1"] };
function optOwnersSrv(o, l, cfg) {
  const rs = [o && o.ref, o && o.ref2].filter(Boolean); if (rs.length) return rs;
  const membros = ((cfg && cfg.membros) || []).map(m => m.n);
  if (membros.includes(l)) return [l];
  const t = " " + norm(l || "").replace(/[^a-z0-9]+/g, " ") + " "; let best = null, at = Infinity;
  membros.forEach(m => (RP_ALIAS[m] || [norm(m).replace(/[^a-z0-9]+/g, " ")]).forEach(a => { const i = t.indexOf(" " + a + " "); if (i >= 0 && i < at) { at = i; best = m; } }));
  return best ? [best] : [];
}
// página ao vivo: só passa o formato que o telão manda, com textos e números conferidos
// (categoria e opções precisam existir no formulário salvo: ninguém publica texto inventado lá)
function cleanLive(lv, cfg) {
  const str = (v, n = 200) => typeof v === "string" ? v.slice(0, n) : undefined;
  const int = (v, max = 100000) => Number.isInteger(v) && v >= 0 && v <= max ? v : undefined;
  const k = ["intro", "sec", "cat", "rank", "end"].includes(lv.k) ? lv.k : null; if (!k) return null;
  const out = { k, ano: str(String(lv.ano || ""), 12), edicao: str(lv.edicao, 60) };
  const membros = new Set(((cfg && cfg.membros) || []).map(m => m.n));
  if (k === "sec") out.titulo = str(lv.titulo, 120);
  if (k === "cat") {
    const q = cfgQuestions(cfg).find(x => x.t === lv.cat); if (!q) return null;
    const byL = new Map((q.o || []).map(o => [o.l, o]));
    const opt = x => { const o = x && byL.get(x.l); return o ? { l: o.l, ref: membros.has(x.ref) ? x.ref : undefined, img: x.img && x.img === o.img ? o.img : undefined, n: int(x.n) } : null; };
    Object.assign(out, { cat: q.t, emoji: str(lv.emoji, 16), pos: int(lv.pos, 999), of: int(lv.of, 999), secNome: str(lv.secNome, 80), premio: str(lv.premio, 120),
      noms: (Array.isArray(lv.noms) ? lv.noms : []).slice(0, 30).map(opt).filter(Boolean), suspense: !!lv.suspense });
    if (Array.isArray(lv.win)) Object.assign(out, { win: lv.win.slice(0, 12).map(opt).filter(Boolean), tie: !!lv.tie, pick: !!lv.pick, total: int(lv.total) });
  }
  if (k === "rank") out.pod = (Array.isArray(lv.pod) ? lv.pod : []).slice(0, 3).map(x => ({ pos: int(x.pos, 3), nome: membros.has(x.nome) ? x.nome : undefined, premios: int(x.premios, 999) })).filter(x => x.nome && x.pos);
  return out;
}
const GRACE_MS = 30 * 60e3;                          // tolerância para quem estava no meio do voto quando deu o horário
async function graceOf(name, S) {
  if (!S.closed || !S.closedAt) return { ok: false };
  const end = Date.parse(S.closedAt), b = +(await redis("HGET", K("began"), norm(name))) || 0;
  if (!b || b >= end || Date.now() > end + GRACE_MS) return { ok: false };
  if (await redis("HEXISTS", K("votes"), norm(name))) return { ok: false };
  if (await redis("EXISTS", K("results"))) return { ok: false };
  return { ok: true, until: end + GRACE_MS };
}
// quem começou antes do fim e ainda não enviou (só enquanto dura a tolerância)
async function pendingVoters(S) {
  if (!S.closed || !S.closedAt) return [];
  const end = Date.parse(S.closedAt); if (Date.now() > end + GRACE_MS) return [];
  const all = await redis("HGETALL", K("began")) || [], out = [];
  for (let i = 0; i < all.length; i += 2) if (+all[i + 1] < end && !(await redis("HEXISTS", K("votes"), all[i]))) out.push(all[i]);
  return out.length ? [{ keys: out, until: new Date(end + GRACE_MS).toISOString() }] : [];
}
const pubSettings = st => { const S = stateOf(st); return { closed: S.closed, started: S.started, closedAt: S.closedAt, startedAt: st.started ? st.startedAt || null : null, round: st.round || null, opensAt: st.opensAt || null, closesAt: st.closesAt || null, autoOpen: !!st.autoOpen, hidePrizes: !!st.hidePrizes, now: Date.now() }; };
const cleanDate = v => { if (v == null || v === "") return null; const d = new Date(String(v)); return isNaN(d) ? undefined : d.toISOString(); };

// espaço ocupado pelo repositório (todos os anos), pelo tamanho declarado de cada arquivo
async function repoUsage() {
  const ys = await redis("HKEYS", RK("years")) || []; let tot = 0;
  for (const y of ys) { const all = await redis("HGETALL", RK("items:" + y)) || []; for (let i = 1; i < all.length; i += 2) { const m = parse(all[i]); if (m && m.tipo !== "texto") tot += +m.size || 0; } }
  return tot;
}

module.exports = async (req, res) => {
  const a = (req.query && req.query.a) || "";
  const send = (code, obj) => { res.setHeader("Cache-Control", "no-store"); res.status(code).json(obj); };
  const body = (req.body && typeof req.body === "object") ? req.body : (parse(req.body) || {});

  if (!R_URL() || !R_TOKEN()) return send(a === "status" ? 200 : 503, { ok: false, configured: false, error: "banco_nao_configurado" });

  try {
    // ---------- público ----------
    if (a === "status") {
      const [st, keys, cfg, pub, live, baseAt] = await Promise.all([settings(), redis("HKEYS", K("votes")), redis("GET", K("config")), redis("EXISTS", K("results")), redis("GET", LIVE), redis("GET", K("config-base-at"))]);
      // quem já votou, como código (o site compara com os nomes dos membros para colorir as fotos)
      const voted = (keys || []).map(k => sha(EDITION + ":" + k).slice(0, 12));
      const lv = parse(live);
      return send(200, { ok: true, configured: true, ...pubSettings(st), ownerReady: !!(process.env.ADMIN_USER && process.env.ADMIN_PASSWORD), count: voted.length, voted, published: !!pub, live: lv ? lv.t : null, config: parse(cfg), cfgBaseAt: baseAt ? +baseAt : null });
    }
    if (a === "img") {
      const id = String(req.query.id || "").replace(/[^a-z0-9]/g, "").slice(0, 40);
      const data = id && await redis("GET", K("img:" + id));
      const m = data && /^data:(image\/(?:jpeg|png|webp));base64,(.+)$/.exec(data);
      if (!m) { res.status(404); return res.end(); }
      res.setHeader("Content-Type", m[1]);
      res.setHeader("Cache-Control", "public, max-age=31536000, immutable"); // id novo a cada envio
      res.status(200); return res.end(Buffer.from(m[2], "base64"));
    }
    // mídia do repositório usada como opção do formulário (só itens liberados pelo criador)
    if (a === "pubmedia") {
      const ano = String(req.query.ano || "").replace(/[^0-9a-z-]/gi, "").slice(0, 12);
      const id = String(req.query.id || "").replace(/[^a-f0-9]/g, "").slice(0, 32), i = Number(req.query.i) || 0;
      const m = ano && id && parse(await redis("HGET", RK("items:" + ano), id));
      if (!m || !m.publico || !(i >= 0 && i < m.chunks)) return send(404, { error: "nao_existe" });
      const data = await redis("GET", RK(`file:${id}:${i}`));
      if (!data) return send(404, { error: "sem_arquivo" });
      res.setHeader("Cache-Control", "public, max-age=86400");
      return res.status(200).json({ ok: true, data, mime: m.mime, chunks: m.chunks });
    }
    // resultados de todas as edições já publicadas (painel por ano e Hall da Fama)
    if (a === "archives") {
      const all = await redis("HGETALL", ARCH) || [];
      const out = {}; for (let i = 0; i < all.length; i += 2) { const p = parse(all[i + 1]); if (p) out[all[i]] = p; }
      return send(200, { ok: true, archives: out });
    }
    // cerimônia ao vivo: o que o telão já revelou (nunca o vencedor antes da revelação)
    if (a === "live") {
      const lv = parse(await redis("GET", LIVE));
      return send(200, { ok: true, live: lv, now: Date.now() });
    }
    // convite pessoal: descobre de quem é o link (sem revelar nada além do nome)
    if (a === "whoami" && req.method === "POST") {
      const lk = K("invtry:" + sha(ipOf(req)));
      const name = await inviteName(body.invite);
      if (!name) { if (await tooMany(lk, 30, 600)) return send(429, { error: "muitas_tentativas" }); return send(404, { error: "convite_invalido" }); }
      return send(200, { ok: true, name });
    }
    if (a === "results") {
      const r = parse(await redis("GET", K("results")));
      return r ? send(200, { ok: true, results: r }) : send(404, { error: "nao_publicado" });
    }
    // quem abriu o formulário com a votação aberta fica marcado: se o horário acabar no meio, ainda pode terminar
    if (a === "begin" && req.method === "POST") {
      const S = stateOf(await settings());
      const lk = K("invtry:" + sha(ipOf(req)));
      const name = await inviteName(body.invite);
      if (!name) { if (await tooMany(lk, 30, 600)) return send(429, { error: "muitas_tentativas" }); return send(404, { error: "convite_invalido" }); }
      if (S.started && !S.closed) await redis("HSETNX", K("began"), norm(name), String(Date.now()));
      const b = +(await redis("HGET", K("began"), norm(name))) || null;
      return send(200, { ok: true, name, began: b });
    }
    if (a === "vote" && req.method === "POST") {
      const S = stateOf(await settings());
      if (!S.started) return send(403, { error: "nao_iniciada" });
      if (JSON.stringify(body).length > 60000) return send(413, { error: "grande_demais" });
      // quem vota é quem tem o convite: o nome vem do servidor, nunca do aparelho
      const lk = K("invtry:" + sha(ipOf(req)));
      const name = await inviteName(body.invite);
      if (!name) { if (await tooMany(lk, 30, 600)) return send(429, { error: "muitas_tentativas" }); return send(403, { error: "convite_invalido" }); }
      if (S.closed) {
        // depois do fim só entra quem começou antes, ainda não tinha votado e está dentro da tolerância
        const g = await graceOf(name, S);
        if (!g.ok) return send(403, { error: "encerrada" });
      }
      const v = cleanVote({ ...(body.vote || {}), n: name }, "site");
      if (!v) return send(400, { error: "voto_invalido" });
      const cfg = parse(await redis("GET", K("config")));
      if (cfg && Array.isArray(cfg.secoes)) {
        if (Array.isArray(cfg.membros) && !cfg.membros.some(m => norm(m.n) === norm(name))) return send(403, { error: "convite_invalido" });
        const chk = checkBallot(v.a, cfg);
        if (chk.bad.length) return send(400, { error: "respostas_invalidas", qids: chk.bad.slice(0, 60) });
        v.a = chk.a;
        const mm = cleanMM(body.vote && body.vote.mm, cfg, v.a); if (Object.keys(mm).length) v.mm = mm;
      }
      if (pairClash(v, cfg)) return send(400, { error: "melhor_pior_igual" });
      const devTok = String(body.device || "");
      v.t = Date.now(); if (devTok.length >= 20) v.dev = sha(devTok);
      await redis("HSET", K("votes"), norm(name), JSON.stringify(v));
      return send(200, { ok: true, t: v.t, name });
    }

    // ---------- login ----------
    if (a === "login" && req.method === "POST") {
      const lk = K("try:" + sha(ipOf(req)));
      const tries = await redis("INCR", lk);
      if (tries === 1) await redis("EXPIRE", lk, 600);
      if (tries > 10) return send(429, { error: "muitas_tentativas" });
      const user = String(body.user || "").trim().toLowerCase().slice(0, 40), pass = String(body.pass || "");
      let s = null;
      if (process.env.ADMIN_USER && process.env.ADMIN_PASSWORD && safeEq(user, process.env.ADMIN_USER.trim().toLowerCase()) && safeEq(pass, process.env.ADMIN_PASSWORD)) {
        s = { role: "owner", user, name: process.env.ADMIN_USER };
      } else {
        const ad = parse(await redis("HGET", K("admins"), user));
        if (ad && safeEq(hashPass(pass, ad.salt), ad.hash)) s = { role: "co", user, name: ad.name };
      }
      if (!s) return send(401, { error: "login_invalido" });
      await redis("DEL", lk);
      const tok = crypto.randomBytes(24).toString("hex");
      await redis("SET", K("sess:" + sha(tok)), JSON.stringify(s), "EX", SESSION_TTL);
      return send(200, { token: tok, role: s.role, name: s.name, user: s.user });
    }

    const s = await session(req);
    if (!s) return send(401, { error: "sessao" });

    if (a === "logout" && req.method === "POST") {
      await redis("DEL", K("sess:" + sha((req.headers.authorization || "").slice(7))));
      return send(200, { ok: true });
    }

    // ---------- dados (criador: com nomes; admin: anônimos) ----------
    if (a === "data") {
      const [votes, st] = await Promise.all([voteList(), settings()]);
      const pend = (await pendingVoters(stateOf(st)))[0] || null;
      const pending = pend ? { until: pend.until, n: pend.keys.length, ...(s.role === "owner" ? { keys: pend.keys } : {}) } : null;
      if (s.role === "owner") {
        const adm = await redis("HGETALL", K("admins")); const admins = [];
        for (let i = 0; i < (adm || []).length; i += 2) { const x = parse(adm[i + 1]); if (x) admins.push({ user: adm[i], name: x.name, t: x.t }); }
        return send(200, { role: s.role, name: s.name, ...pubSettings(st), admins, pending, votes: votes.map(({ dev, ...v }) => v) });
      }
      // admin convidado: a apuração só é liberada depois que a votação encerra (a surpresa fica para a cerimônia)
      if (!stateOf(st).closed) return send(200, { role: s.role, name: s.name, ...pubSettings(st), locked: true, count: votes.length, votes: [] });
      const anon = votes.map(v => [sha(EDITION + v.key), v.a, v.mm]).sort((x, y) => x[0] < y[0] ? -1 : 1).map(x => ({ a: x[1], ...(x[2] ? { mm: x[2] } : {}) }));
      return send(200, { role: s.role, name: s.name, ...pubSettings(st), pending, votes: anon });
    }

    // desempate pelo "voto dos neutros": recontagem sem os votos dos empatados (só devolve contagens)
    // O servidor confere que é um empate de verdade no 1º lugar e só tira os votos dos próprios empatados:
    // não dá para usar isto para "excluir" uma pessoa qualquer e descobrir o voto dela.
    if (a === "neutros" && req.method === "POST") {
      if (s.role !== "owner" && !stateOf(await settings()).closed) return send(403, { error: "votacao_aberta" });
      const itens = Array.isArray(body.itens) ? body.itens.slice(0, 60) : [];
      const [votes, cfg] = await Promise.all([voteList(), redis("GET", K("config")).then(parse)]);
      const Q = new Map(cfgQuestions(cfg).map(q => [q.id, q]));
      const res = {};
      itens.forEach(it => {
        const qid = String(it.qid || "").slice(0, 60), q = Q.get(qid);
        if (!q || q.tipo !== "single") return;
        const val = v => { const x = v.a && v.a[qid]; return typeof x === "string" ? aliasOf(q, x) : null; };
        const all = new Map(); votes.forEach(v => { const x = val(v); if (x != null) all.set(x, (all.get(x) || 0) + 1); });
        const top = Math.max(0, ...all.values());
        const tied = [...all.keys()].filter(k => all.get(k) === top);
        const labels = [...new Set((it.labels || []).map(String))];
        if (top < 1 || tied.length < 2 || labels.length !== tied.length || !labels.every(l => tied.includes(l))) return;
        // membros dos empatados (opção ligada ao membro ou com o nome dele)
        // mesma regra de dono da tela do criador: ligação (ref/ref2) → rótulo é um membro → primeiro membro citado no texto
        const mem = new Set(labels.flatMap(l => optOwnersSrv(q.o.find(x => x.l === l), l, cfg)).map(norm));
        const c = Object.fromEntries(labels.map(l => [l, 0]));
        votes.forEach(v => { if (mem.has(norm(v.n || ""))) return; const x = val(v); if (x in c) c[x]++; });
        res[qid] = c;
      });
      return send(200, { ok: true, res });
    }

    // telão da cerimônia → página ao vivo. Só manda o que já apareceu no telão.
    if (a === "setlive" && req.method === "POST") {
      const lv = body.live && typeof body.live === "object" ? body.live : null;
      if (!lv) { await redis("DEL", LIVE); return send(200, { ok: true }); }
      // com a votação aberta (ensaio), nada vai para a página ao vivo
      if (!stateOf(await settings()).closed) return send(403, { error: "votacao_aberta" });
      const clean = cleanLive(lv, parse(await redis("GET", K("config"))));
      if (!clean) return send(400, { error: "ao_vivo_invalido" });
      const txt = JSON.stringify({ ...clean, t: Date.now() });
      if (txt.length > 20000) return send(413, { error: "grande_demais" });
      await redis("SET", LIVE, txt, "EX", 6 * 3600);
      return send(200, { ok: true });
    }

    // ---------- repositório (criador e admins) ----------
    if (a.startsWith("repo")) {
      const ano = String((req.query.ano || body.ano || "")).replace(/[^0-9a-z-]/gi, "").slice(0, 12);
      if (!ano) return send(400, { error: "ano" });
      const H = RK("items:" + ano);
      const id = String(req.query.id || body.id || "").replace(/[^a-f0-9]/g, "").slice(0, 32);
      const canEdit = m => s.role === "owner" || m.by === s.user;
      if (a === "repolist") {
        const [all, ys] = await Promise.all([redis("HGETALL", H), redis("HKEYS", RK("years"))]);
        const items = [];
        for (let i = 0; i < (all || []).length; i += 2) { const m = parse(all[i + 1]); if (m) items.push({ id: all[i], ...m, mine: m.by === s.user }); }
        items.sort((x, y) => y.em - x.em);
        return send(200, { ok: true, items, years: ys || [], user: s.user, role: s.role, usado: await repoUsage(), limite: REPO_TOTAL });
      }
      if (a === "repoadd" && req.method === "POST") {
        const tipo = REPO_TIPOS.includes(body.tipo) ? body.tipo : "texto";
        const size = Math.max(0, Number(body.size) || 0);
        if (size > MAX_FILE) return send(413, { error: "arquivo_grande_demais" });
        if (size && (await repoUsage()) + size > REPO_TOTAL) return send(413, { error: "repositorio_cheio", limite: REPO_TOTAL });
        const chunks = tipo === "texto" ? 0 : Math.max(1, Math.min(60, Number(body.chunks) || 0));
        const m = { tipo, titulo: clip(body.titulo, 140), texto: clip(body.texto, 4000), cat: clip(body.cat, 80), quem: clip(body.quem, 200),
          nome: clip(body.nome, 120), mime: clip(body.mime, 80), size, chunks, recebidos: 0, status: "novo", by: s.user, byName: s.name, em: Date.now() };
        if (tipo !== "texto" && !/^(image|video|audio)\/[a-z0-9.+-]+$|^application\/[a-z0-9.+-]+$/.test(m.mime)) return send(400, { error: "tipo_invalido" });
        if (tipo === "texto" && !m.texto && !m.titulo) return send(400, { error: "vazio" });
        const thumb = String(body.thumb || "");
        const nid = crypto.randomBytes(8).toString("hex");
        if (/^data:image\/(jpeg|webp|png);base64,[A-Za-z0-9+/=]+$/.test(thumb) && thumb.length < 120000) { await redis("SET", RK("thumb:" + nid), thumb); m.thumb = true; }
        await redis("HSET", H, nid, JSON.stringify(m));
        await redis("HSET", RK("years"), ano, "1");
        return send(200, { ok: true, id: nid });
      }
      const m = id && parse(await redis("HGET", H, id));
      if (!m) return send(404, { error: "nao_existe" });
      if (a === "repochunk" && req.method === "POST") {
        if (m.by !== s.user) return send(403, { error: "so_autor" });
        const i = Number(body.i), data = String(body.data || "");
        if (!(Number.isInteger(i) && i >= 0 && i < m.chunks) || !data || data.length > CHUNK + 8 || !/^[A-Za-z0-9+/=]+$/.test(data)) return send(400, { error: "pedaco_invalido" });
        await redis("SET", RK(`file:${id}:${i}`), data);
        m.recebidos = Math.max(m.recebidos || 0, i + 1);
        await redis("HSET", H, id, JSON.stringify(m));
        return send(200, { ok: true, completo: m.recebidos >= m.chunks });
      }
      if (a === "repofile") {
        const i = Number(req.query.i) || 0;
        if (!(i >= 0 && i < m.chunks)) return send(400, { error: "pedaco_invalido" });
        const data = await redis("GET", RK(`file:${id}:${i}`));
        return data ? send(200, { ok: true, data, mime: m.mime, chunks: m.chunks }) : send(404, { error: "sem_arquivo" });
      }
      if (a === "repothumb") {
        const t = m.thumb && await redis("GET", RK("thumb:" + id));
        const x = t && /^data:(image\/[a-z]+);base64,(.+)$/.exec(t);
        if (!x) { res.status(404); return res.end(); }
        res.setHeader("Content-Type", x[1]); res.setHeader("Cache-Control", "private, max-age=86400");
        res.status(200); return res.end(Buffer.from(x[2], "base64"));
      }
      if (a === "repoupd" && req.method === "POST") {
        if (body.status != null) { if (!REPO_STATUS.includes(body.status)) return send(400, { error: "status" }); m.status = body.status; }
        if (body.cat != null) m.cat = clip(body.cat, 80);
        if (body.nota != null) m.nota = clip(body.nota, 400);
        if (body.usadoEm != null) m.usadoEm = clip(body.usadoEm, 80);
        if (body.publico != null) { if (s.role !== "owner") return send(403, { error: "so_criador" }); m.publico = !!body.publico; }
        if (body.titulo != null || body.texto != null || body.quem != null) {
          if (!canEdit(m)) return send(403, { error: "so_autor" });
          if (body.titulo != null) m.titulo = clip(body.titulo, 140);
          if (body.texto != null) m.texto = clip(body.texto, 4000);
          if (body.quem != null) m.quem = clip(body.quem, 200);
        }
        m.editado = { por: s.name, em: Date.now() };
        await redis("HSET", H, id, JSON.stringify(m));
        return send(200, { ok: true, item: { id, ...m, mine: m.by === s.user } });
      }
      if (a === "repodel" && req.method === "POST") {
        if (!canEdit(m)) return send(403, { error: "so_autor" });
        for (let i = 0; i < (m.chunks || 0); i++) await redis("DEL", RK(`file:${id}:${i}`));
        await redis("DEL", RK("thumb:" + id));
        await redis("HDEL", H, id);
        return send(200, { ok: true });
      }
      return send(404, { error: "acao_desconhecida" });
    }

    if (s.role !== "owner") return send(403, { error: "so_criador" });

    // ---------- só o criador ----------
    if (a === "imgsearch" && req.method === "POST") {
      const q = String(body.q || "").replace(/\s+/g, " ").trim().slice(0, 120);
      if (!q) return send(400, { error: "vazio" });
      if (await tooMany(K("rl:img:" + s.user), 60, 600)) return send(429, { error: "muitas_buscas" });
      // as três fontes em paralelo, com prazo curto (a função da Vercel tem limite de tempo); vale a primeira da lista que trouxer resultado
      const fontes = [["DuckDuckGo", ddgImages], ["Bing", bingImages], ["Wikimedia Commons", commonsImages]];
      const res = await Promise.all(fontes.map(([, fn]) => Promise.race([fn(q).catch(() => []), new Promise(ok => setTimeout(() => ok([]), 6500))])));
      for (let i = 0; i < fontes.length; i++) {
        const seen = new Set();
        const items = (res[i] || []).filter(x => x.img && /^https?:/.test(x.img) && !seen.has(x.img) && seen.add(x.img)).slice(0, 40);
        if (items.length) return send(200, { ok: true, fonte: fontes[i][0], items });
      }
      return send(200, { ok: true, fonte: null, items: [] });
    }
    if (a === "imgfetch" && req.method === "POST") {
      const u = publicUrl(body.url); if (!u) return send(400, { error: "endereco_invalido" });
      let r; try { r = await tfetch(u.href, { headers: { "user-agent": UA, accept: "image/avif,image/webp,image/png,image/jpeg,image/*;q=0.8", referer: u.origin + "/" }, redirect: "follow" }, 10000); } catch { return send(502, { error: "nao_baixou" }); }
      if (!r.ok) return send(502, { error: "nao_baixou", status: r.status });
      const ct = String(r.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
      if (!/^image\/(jpeg|jpg|png|webp|gif|avif)$/.test(ct)) return send(415, { error: "nao_e_imagem" });
      const buf = Buffer.from(await r.arrayBuffer());
      if (buf.length > 3 * 1024 * 1024) return send(413, { error: "grande_demais" });   // a resposta da Vercel tem limite de 4,5 MB
      return send(200, { ok: true, data: `data:${ct === "image/jpg" ? "image/jpeg" : ct};base64,${buf.toString("base64")}` });
    }
    if (a === "import" && req.method === "POST") {
      let novos = 0, atual = 0, ign = 0;
      const cfg = parse(await redis("GET", K("config")));
      const membros = cfg && Array.isArray(cfg.membros) ? new Set(cfg.membros.map(m => norm(m.n))) : null;
      for (const raw of (Array.isArray(body.votes) ? body.votes : []).slice(0, 300)) {
        const v = cleanVote(raw, "código"); if (!v) { ign++; continue; }
        const key = norm(v.n);
        if (membros && !membros.has(key)) { ign++; continue; }          // só membros
        if (v.t > Date.now() + 5 * 60e3) { ign++; continue; }          // data no futuro = código adulterado
        const prev = parse(await redis("HGET", K("votes"), key));
        if (prev && prev.src === "site") { ign++; continue; }           // nunca passa por cima de um voto feito pelo site
        if (prev && (prev.t || 0) >= v.t) { ign++; continue; }
        if (prev && prev.dev) v.dev = prev.dev;
        await redis("HSET", K("votes"), key, JSON.stringify(v));
        prev ? atual++ : novos++;
      }
      return send(200, { novos, atual, ign });
    }
    if (a === "reassign" && req.method === "POST") {
      const from = String(body.key || ""), to = String(body.to || "").trim().slice(0, 40);
      const prev = parse(await redis("HGET", K("votes"), from));
      if (!prev || !to) return send(404, { error: "nao_existe" });
      const nk = norm(to);
      if (nk === from) return send(200, { ok: true });
      if (await redis("HEXISTS", K("votes"), nk)) return send(409, { error: "destino_ja_votou" });
      prev.moved = { de: from, em: Date.now() }; prev.n = to;
      await redis("HSET", K("votes"), nk, JSON.stringify(prev));
      await redis("HDEL", K("votes"), from);
      return send(200, { ok: true });
    }
    if (a === "delvote" && req.method === "POST") { await redis("HDEL", K("votes"), String(body.key || "")); return send(200, { ok: true }); }
    if (a === "wipe" && req.method === "POST") {
      if (body.confirm !== "APAGAR") return send(400, { error: "confirmacao" });
      // começar do zero: votos, resultados (inclusive o desta edição no Hall) e a votação volta a "aguardando início".
      // Formulário, membros, convites, administradores, datas e abertura automática continuam.
      await redis("DEL", K("votes"), K("results"), K("results-oculto"), LIVE, K("began"));
      const cfg = parse(await redis("GET", K("config")));
      const ano = String((cfg && cfg.ano) || "").replace(/[^0-9a-z-]/gi, "").slice(0, 12);
      if (ano) { await redis("HDEL", ARCH, ano); await redis("HDEL", ARCH_HIDDEN, ano); }
      const st = await settings(); st.started = false; st.closed = false; st.closedAt = null; st.startedAt = null;
      st.round = crypto.randomBytes(6).toString("hex");                  // rascunhos guardados nos aparelhos antes de zerar não voltam
      await redis("SET", K("settings"), JSON.stringify(st));
      return send(200, { ok: true, ...pubSettings(st) });
    }
    if (a === "settings" && req.method === "POST") {
      const st = await settings();
      for (const f of ["opensAt", "closesAt"]) if (body[f] !== undefined) { const d = cleanDate(body[f]); if (d === undefined) return send(400, { error: "data_invalida" }); st[f] = d; }
      if (body.autoOpen != null) st.autoOpen = !!body.autoOpen;
      if (body.hidePrizes != null) st.hidePrizes = !!body.hidePrizes;
      if (body.started === true) { if (!st.started) st.startedAt = new Date().toISOString(); st.started = true; st.closed = false; st.closedAt = null; }
      if (body.started === false) { st.started = false; st.autoOpen = false; }          // "voltar a aguardar" desliga a abertura automática
      if (body.closed === true) { st.closed = true; st.closedAt = new Date().toISOString(); }
      if (body.closed === false) { st.closed = false; st.closedAt = null; }
      const opening = body.started === true || body.closed === false || body.autoOpen === true;
      // com os resultados publicados a votação não reabre (despublique antes, se precisar mesmo)
      if ((body.started === true || body.closed === false) && await redis("EXISTS", K("results"))) return send(409, { error: "publicado" });
      // abrir exige o formulário salvo no servidor: é com ele que cada voto é conferido
      if (opening && !(await redis("EXISTS", K("config")))) return send(409, { error: "sem_formulario" });
      const S = stateOf(st);
      if ((body.started === true || body.closed === false) && S.timeUp) return send(400, { error: "fim_no_passado" });
      if (st.autoOpen && st.opensAt && st.closesAt && Date.parse(st.closesAt) <= Date.parse(st.opensAt)) return send(400, { error: "datas_invertidas" });
      await redis("SET", K("settings"), JSON.stringify(st));
      return send(200, { ok: true, ...pubSettings(st) });
    }
    // convites pessoais (um link por membro)
    if (a === "invites") {
      const all = await redis("HGETALL", INV) || []; const items = [];
      for (let i = 0; i < all.length; i += 2) { const x = parse(all[i + 1]); if (x) items.push({ name: all[i], tok: x.tok, t: x.t }); }
      return send(200, { ok: true, items });
    }
    if (a === "geninvite" && req.method === "POST") {
      const names = (Array.isArray(body.names) ? body.names : []).map(n => String(n || "").trim().slice(0, 40)).filter(Boolean).slice(0, 60);
      const out = [];
      for (const name of names) {
        const prev = parse(await redis("HGET", INV, name));
        if (prev && !body.fresh) { out.push({ name, tok: prev.tok, t: prev.t }); continue; }
        if (prev) await redis("HDEL", INVTOK, sha(prev.tok));
        const tok = inviteCode(), t = Date.now();
        await redis("HSET", INV, name, JSON.stringify({ tok, t }));
        await redis("HSET", INVTOK, sha(tok), name);
        out.push({ name, tok, t });
      }
      return send(200, { ok: true, items: out });
    }
    if (a === "delinvite" && req.method === "POST") {
      const name = String(body.name || "");
      const prev = parse(await redis("HGET", INV, name));
      if (prev) await redis("HDEL", INVTOK, sha(prev.tok));
      await redis("HDEL", INV, name);
      return send(200, { ok: true });
    }
    if (a === "saveconfig" && req.method === "POST") {
      if (body.reset) {
        const S = stateOf(await settings());
        if (S.started && !S.closed) return send(409, { error: "votacao_aberta" });   // os votos são conferidos contra o formulário salvo
        // "original" = o formulário que o criador marcou como original; sem marcação, o do código
        const base = await redis("GET", K("config-base"));
        if (base) { await redis("SET", K("config"), base); return send(200, { ok: true, reset: true, config: parse(base) }); }
        await redis("DEL", K("config")); return send(200, { ok: true, reset: true });
      }
      if (body.setBase && !body.config) {
        // marca o formulário salvo agora como o "original" (Restaurar original volta para ele)
        const cur = await redis("GET", K("config"));
        if (!cur) { await redis("DEL", K("config-base"), K("config-base-at")); return send(200, { ok: true, baseAt: null }); }
        const t = Date.now();
        await redis("SET", K("config-base"), cur); await redis("SET", K("config-base-at"), String(t));
        return send(200, { ok: true, baseAt: t });
      }
      if (body.clearBase) { await redis("DEL", K("config-base"), K("config-base-at")); return send(200, { ok: true, baseAt: null }); }
      const c = body.config;
      if (!c || typeof c !== "object" || !Array.isArray(c.secoes) || !Array.isArray(c.membros)) return send(400, { error: "config_invalida" });
      const txt = JSON.stringify({ ...c, savedAt: Date.now() });
      if (txt.length > MAX_CONFIG) return send(413, { error: "config_grande_demais" });
      // com votos guardados, ninguém some nem muda de nome (o voto ficaria órfão e a pessoa poderia votar de novo)
      const old = parse(await redis("GET", K("config")));
      if (old && Array.isArray(old.membros) && await redis("HKEYS", K("votes")).then(k => (k || []).length)) {
        const novos = new Set(c.membros.map(m => norm(m && m.n)));
        const sumiu = old.membros.map(m => m.n).filter(n => !novos.has(norm(n)));
        if (sumiu.length) return send(409, { error: "membros_travados", nomes: sumiu });
      }
      await redis("SET", K("config"), txt);
      if (body.setBase) { const t = Date.now(); await redis("SET", K("config-base"), txt); await redis("SET", K("config-base-at"), String(t)); return send(200, { ok: true, baseAt: t }); }
      return send(200, { ok: true });
    }
    if (a === "upimg" && req.method === "POST") {
      const data = String(body.data || "");
      if (!/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(data)) return send(400, { error: "imagem_invalida" });
      if (data.length > MAX_IMG) return send(413, { error: "imagem_grande_demais" });
      const id = crypto.randomBytes(8).toString("hex");
      await redis("SET", K("img:" + id), data);
      return send(200, { ok: true, id });
    }
    if (a === "publish" && req.method === "POST") {
      const anoOf = r => String((r && r.ano) || "").replace(/[^0-9a-z-]/gi, "").slice(0, 12);
      // despublicar é temporário: os resultados saem do site e do Hall, mas ficam guardados escondidos
      if (!body.results) {
        const cur = await redis("GET", K("results"));
        if (cur) {
          await redis("SET", K("results-oculto"), cur);
          const ano = anoOf(parse(cur));
          const arch = ano && await redis("HGET", ARCH, ano);
          if (arch) { await redis("HSET", ARCH_HIDDEN, ano, arch); await redis("HDEL", ARCH, ano); }
          await redis("DEL", K("results"));
        }
        return send(200, { ok: true, published: false });
      }
      const st = await settings(), S = stateOf(st);
      if (!S.closed) return send(409, { error: "votacao_aberta" });
      // alguém ainda está terminando o voto dentro da tolerância: só publica se o criador confirmar
      const pend = (await pendingVoters(S))[0];
      if (pend && !body.force) return send(409, { error: "votos_pendentes", keys: pend.keys, until: pend.until });
      const results = { ...body.results };
      // ata da apuração: número de cédulas, datas e um lacre (impressão digital das cédulas)
      const votes = (await voteList()).sort((x, y) => x.key < y.key ? -1 : 1);
      results.ata = { cedulas: votes.length, encerradaEm: S.closedAt, publicadaEm: new Date().toISOString(),
        lacre: sha(JSON.stringify(votes.map(v => [v.key, v.t, v.a]))).slice(0, 12).toUpperCase() };
      const txt = JSON.stringify(results);
      if (txt.length > MAX_CONFIG) return send(413, { error: "grande_demais" });
      await redis("SET", K("results"), txt);
      await redis("DEL", K("results-oculto"));
      // guarda também no arquivo de edições (não some quando os votos forem zerados para o ano seguinte)
      const ano = anoOf(results);
      if (ano) { await redis("HSET", ARCH, ano, txt); await redis("HDEL", ARCH_HIDDEN, ano); }
      return send(200, { ok: true, published: true, ata: results.ata });
    }
    if (a === "addadmin" && req.method === "POST") {
      const name = String(body.name || "").trim().slice(0, 40);
      if (!name) return send(400, { error: "nome" });
      let user = slug(name) + ".adm";
      while (await redis("HEXISTS", K("admins"), user)) user = slug(name) + (Math.floor(Math.random() * 90) + 10) + ".adm";
      const pass = randomPass(), salt = crypto.randomBytes(16).toString("hex");
      await redis("HSET", K("admins"), user, JSON.stringify({ name, salt, hash: hashPass(pass, salt), t: Date.now() }));
      return send(200, { user, pass, name });
    }
    if (a === "resetadmin" && req.method === "POST") {
      const user = String(body.user || "");
      const ad = parse(await redis("HGET", K("admins"), user));
      if (!ad) return send(404, { error: "nao_existe" });
      const pass = randomPass(); ad.salt = crypto.randomBytes(16).toString("hex"); ad.hash = hashPass(pass, ad.salt);
      await redis("HSET", K("admins"), user, JSON.stringify(ad));
      return send(200, { user, pass, name: ad.name });
    }
    if (a === "deladmin" && req.method === "POST") { await redis("HDEL", K("admins"), String(body.user || "")); return send(200, { ok: true }); }

    return send(404, { error: "acao_desconhecida" });
  } catch (e) {
    console.error(e);
    return send(500, { error: "erro_interno" });
  }
};
