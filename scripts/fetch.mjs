// 구글 뉴스 분야별 피드를 모아 새 기사를 ntfy 알림으로 보내고, 웹앱용 목록(data/feed.json)을 갱신한다.
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';

const cfg = JSON.parse(readFileSync('config.json', 'utf8'));
const DRY = process.argv.includes('--dry');
mkdirSync('data', { recursive: true });
const load = (f, d) => existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) : d;
const feed = load('data/feed.json', { updated: null, items: [] });
const state = load('data/state.json', { seen: {}, rr: 0, lastDigest: '' });
state.prr = state.prr || 0;

const G = 'hl=ko&gl=KR&ceid=KR:ko';
const urlOf = s => s.topic
  ? `https://news.google.com/rss/headlines/section/topic/${s.topic}?${G}`
  : `https://news.google.com/rss/search?q=${encodeURIComponent(s.query + ' when:1d')}&${G}`;

const ent = s => s.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&apos;/g, "'").replace(/&nbsp;/g, ' ').replace(/&#(\d+);/g, (m, n) => String.fromCharCode(+n)).replace(/&amp;/g, '&');
const tag = (x, t) => { const m = x.match(new RegExp(`<${t}[^>]*>([\\s\\S]*?)</${t}>`)); return m ? ent(m[1]).trim() : ''; };
const bg = t => { const n = t.replace(/\s*-\s*[^-]+$/, '').replace(/\[[^\]]*\]|\([^)]*\)/g, '').replace(/[^0-9A-Za-z가-힣]/g, ''); const b = new Set(); for (let k = 0; k < n.length - 1; k++) b.add(n.slice(k, k + 2)); return b; };
// 제목 글자쌍이 짧은 쪽 기준 65% 이상 겹치면 같은 기사로 본다
const similar = (a, b) => { const A = bg(a), B = bg(b); if (A.size < 6 || B.size < 6) return false; let c = 0; for (const x of A) if (B.has(x)) c++; return c / Math.min(A.size, B.size) >= 0.65; };
const norm = t => t.replace(/\s*-\s*[^-]+$/, '').replace(/[^0-9A-Za-z가-힣]/g, '').slice(0, 40);
const hash = s => { let h = 2166136261; for (const c of s) { h ^= c.codePointAt(0); h = Math.imul(h, 16777619); } return (h >>> 0).toString(36); };

function parse(xml, sec) {
  return [...xml.matchAll(/<item>([\s\S]*?)<\/item>/g)].map(([, x]) => {
    const src = tag(x, 'source');
    let t = tag(x, 'title');
    if (src && t.endsWith(' - ' + src)) t = t.slice(0, -(src.length + 3));
    const time = Date.parse(tag(x, 'pubDate')) || Date.now();
    return { id: hash(norm(t)), t, src, url: tag(x, 'link'), time, sec: sec.id };
  }).filter(i => i.t && i.url && /[가-힣]/.test(i.t) && !/[\u0600-\u06FF]/.test(i.src));
}

async function get(sec) {
  if (process.env.MOCK) { try { return parse(readFileSync(`${process.env.MOCK}/${sec.id}.xml`, 'utf8'), sec); } catch (e) { return []; } }
  for (let k = 0; k < 2; k++) {
    try {
      const r = await fetch(urlOf(sec), { headers: { 'User-Agent': 'Mozilla/5.0 news-alert' } });
      if (r.ok) return parse(await r.text(), sec);
      console.log(sec.name, 'HTTP', r.status);
    } catch (e) { console.log(sec.name, e.message); }
  }
  return [];
}

async function push(body) {
  if (DRY) { console.log('[알림]', body.title, '|', body.message); return true; }
  const r = await fetch('https://ntfy.sh/', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ topic: cfg.ntfyTopic, ...body }) });
  if (!r.ok) console.log('ntfy', r.status, await r.text());
  return r.ok;
}


/* ---------- 최신 해외 연구(PubMed) + 한글 번역 ---------- */
const sleep = ms => new Promise(r => setTimeout(r, ms));
const EU = 'https://eutils.ncbi.nlm.nih.gov/entrez/eutils/';
async function tr(text) {
  if (!text) return '';
  if (process.env.MOCK) return '[번역] ' + text;
  try {
    const e = cfg.papers.translateEmail ? `&de=${encodeURIComponent(cfg.papers.translateEmail)}` : '';
    const r = await fetch(`https://api.mymemory.translated.net/get?q=${encodeURIComponent(text.slice(0, 480))}&langpair=en|ko${e}`);
    const j = await r.json();
    const t = j?.responseData?.translatedText || '';
    if (j?.responseStatus !== 200 || !t || /MYMEMORY WARNING|QUOTA/i.test(t)) { console.log('번역 실패', j?.responseStatus, t.slice(0, 60)); return ''; }
    return t;
  } catch (e) { console.log('번역 오류', e.message); return ''; }
}
async function esearch(q) {
  if (process.env.MOCK) return [];
  const u = `${EU}esearch.fcgi?db=pubmed&retmode=json&retmax=10&sort=pub_date&datetype=edat&reldate=${cfg.papers.reldate}&term=${encodeURIComponent(q + ' AND hasabstract AND english[la]')}`;
  try { const j = await (await fetch(u)).json(); return j?.esearchresult?.idlist || []; } catch (e) { console.log('PubMed 검색 오류', e.message); return []; }
}
async function efetch(ids) {
  const xml = await (await fetch(`${EU}efetch.fcgi?db=pubmed&retmode=xml&id=${ids.join(',')}`)).text();
  return [...xml.matchAll(/<PubmedArticle>([\s\S]*?)<\/PubmedArticle>/g)].map(([, a]) => {
    const pmid = (a.match(/<PMID[^>]*>(\d+)<\/PMID>/) || [])[1];
    const strip = x => ent((x || '').replace(/<[^>]+>/g, '')).replace(/\s+/g, ' ').trim();
    const title = strip((a.match(/<ArticleTitle>([\s\S]*?)<\/ArticleTitle>/) || [])[1]);
    const jn = strip((a.match(/<ISOAbbreviation>([\s\S]*?)<\/ISOAbbreviation>/) || a.match(/<Title>([\s\S]*?)<\/Title>/) || [])[1]);
    const parts = [...a.matchAll(/<AbstractText([^>]*)>([\s\S]*?)<\/AbstractText>/g)].map(m => ({ label: (m[1].match(/Label="([^"]+)"/) || [])[1] || '', text: strip(m[2]) }));
    const concl = parts.find(p => /CONCLUSION|INTERPRETATION|SIGNIFICANCE/i.test(p.label)) || null;
    let key = concl ? concl.text : (parts.map(p => p.text).join(' ').split(/(?<=\.)\s+/).slice(-2).join(' '));
    const type = /<PublicationType[^>]*>(Randomized Controlled Trial|Meta-Analysis|Systematic Review)<\/PublicationType>/.exec(a)?.[1] || '';
    return { pmid, title, jn, key: key.slice(0, 420), type };
  }).filter(x => x.pmid && x.title);
}
const TYPE_KO = { 'Randomized Controlled Trial': 'RCT', 'Meta-Analysis': '메타분석', 'Systematic Review': '체계적 고찰' };
async function papers() {
  const P = cfg.papers; if (!P) return [];
  const fam = P.families, out = [];
  // 세 계열 중 2곳을 돌아가며 고른다: (1,2) → (3,1) → (2,3) ...
  for (let n = 0; n < fam.length && out.length < P.perRun; n++) {
    const f = fam[(state.prr + n) % fam.length];
    const ids = (await esearch(`${f.ta} AND ${P.topic}`)).filter(id => !state.seen['p' + id]);
    await sleep(400);
    if (!ids.length) { console.log(f.name, '새 논문 없음'); continue; }
    const [a] = await efetch([ids[0]]); await sleep(400);
    if (!a) continue;
    state.seen['p' + a.pmid] = Date.now();
    const ko = await tr(a.title), sum = await tr(a.key);
    out.push({ id: 'p' + a.pmid, pmid: a.pmid, sec: 'paper', sub: f.name, t: ko || a.title, en: a.title, sum: sum || a.key, src: a.jn, kind: TYPE_KO[a.type] || '', url: `${cfg.appUrl}#/p/${a.pmid}`, orig: `https://pubmed.ncbi.nlm.nih.gov/${a.pmid}/`, time: Date.now(), added: Date.now(), sent: false });
  }
  state.prr = (state.prr + P.perRun) % fam.length;
  return out;
}

const now = Date.now();
const kst = new Date(now + 9 * 3600e3);
const hour = kst.getUTCHours(), today = kst.toISOString().slice(0, 10);
const quiet = cfg.quietStart > cfg.quietEnd ? (hour >= cfg.quietStart || hour < cfg.quietEnd) : (hour >= cfg.quietStart && hour < cfg.quietEnd);
const secName = Object.fromEntries(cfg.sections.map(s => [s.id, s]));

const all = (await Promise.all(cfg.sections.map(get))).flat()
  .filter(i => now - i.time < cfg.maxAgeHours * 3600e3)
  .sort((a, b) => b.time - a.time);
const firstRun = !Object.keys(state.seen).length;
const fresh = [];
const recent = feed.items.filter(r => r.sec !== 'paper' && now - (r.added || r.time) < 2 * 86400e3);
for (const i of all) {
  if (state.seen[i.id] || fresh.some(f => f.id === i.id || similar(f.t, i.t))) continue;
  if (recent.some(r => similar(r.t, i.t))) { state.seen[i.id] = now; continue; }
  fresh.push({ ...i, added: now, sent: false });
}
fresh.forEach(i => state.seen[i.id] = now);
feed.items = [...fresh, ...feed.items];
console.log(`수집 ${all.length}건, 새 기사 ${fresh.length}건, KST ${hour}시${quiet ? ' (방해 금지)' : ''}`);

let sent = 0;
if (!quiet && hour === cfg.digestHour && state.lastDigest !== today) {
  // 밤사이 쌓인 기사를 아침에 한 번에 알린다
  const night = feed.items.filter(i => !i.sent && now - i.added < 10 * 3600e3);
  if (night.length) {
    const ok = await push({ title: `밤사이 기사 ${night.length}건`, message: night.slice(0, 6).map(i => `· ${i.t}`).join('\n'), click: cfg.appUrl, tags: ['sunrise'] });
    if (ok) night.forEach(i => i.sent = 'digest');
  }
  state.lastDigest = today;
}
if (!quiet) {
  // 분야를 돌아가며 골고루 고른다. 첫 실행 때는 쌓인 기사로 알림 폭탄이 나지 않게 몇 개만.
  const pool = feed.items.filter(i => !i.sent && now - i.time < 6 * 3600e3);
  const ids = cfg.sections.map(s => s.id);
  const pick = [];
  const sentRecent = feed.items.filter(r => r.sent === true && r.sec !== 'paper' && now - (r.added || r.time) < 2 * 86400e3);
  for (let n = 0; n < ids.length * 3 && pick.length < cfg.perRun; n++) {
    const sid = ids[(state.rr + n) % ids.length];
    const c = pool.find(i => i.sec === sid && !pick.includes(i) && !pick.some(q => similar(q.t, i.t)) && !sentRecent.some(r => similar(r.t, i.t)));
    if (c) pick.push(c);
  }
  state.rr = (state.rr + pick.length) % ids.length;
  for (const i of pick) {
    const s = secName[i.sec];
    const ok = await push({
      title: i.t,
      message: `${s.name} · ${i.src}`,
      click: i.url,
      tags: [s.emoji],
      actions: [{ action: 'view', label: '목록 보기', url: cfg.appUrl }]
    });
    if (ok) { i.sent = true; sent++; }
  }
  if (firstRun) feed.items.forEach(i => { if (!i.sent) i.sent = 'skip'; });
  const ps = await papers();
  feed.items = [...ps, ...feed.items];
  for (const p of ps.slice(0, cfg.papers.perRun)) {
    const ok = await push({
      title: `[최신 연구] ${p.t}`,
      message: `${p.sum}\n출처: ${p.src}${p.kind ? ' · ' + p.kind : ''} · ${p.sub}`,
      click: p.url,
      tags: ['microscope'],
      actions: [{ action: 'view', label: '목록 보기', url: cfg.appUrl }]
    });
    if (ok) { p.sent = true; sent++; }
  }
  ps.forEach(p => { if (!p.sent) p.sent = 'skip'; });
  console.log(`논문 ${ps.length}건 추가`);
}

feed.items = feed.items.slice(0, cfg.keep);
feed.updated = now;
feed.sections = [{ id: 'paper', name: '최신 연구' }, ...cfg.sections.map(({ id, name }) => ({ id, name }))];
for (const [k, t] of Object.entries(state.seen)) if (now - t > 4 * 86400e3) delete state.seen[k];
writeFileSync('data/feed.json', JSON.stringify(feed));
writeFileSync('data/state.json', JSON.stringify(state));
console.log(`알림 ${sent}건 보냄`);
