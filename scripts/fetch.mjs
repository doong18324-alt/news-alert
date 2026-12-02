// 구글 뉴스 분야별 피드를 모아 새 기사를 ntfy 알림으로 보내고, 웹앱용 목록(data/feed.json)을 갱신한다.
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';

const cfg = JSON.parse(readFileSync('config.json', 'utf8'));
const DRY = process.argv.includes('--dry');
mkdirSync('data', { recursive: true });
const load = (f, d) => existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) : d;
const feed = load('data/feed.json', { updated: null, items: [] });
const state = load('data/state.json', { seen: {}, rr: 0, lastDigest: '' });

const G = 'hl=ko&gl=KR&ceid=KR:ko';
const urlOf = s => s.topic
  ? `https://news.google.com/rss/headlines/section/topic/${s.topic}?${G}`
  : `https://news.google.com/rss/search?q=${encodeURIComponent(s.query + ' when:1d')}&${G}`;

const ent = s => s.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&apos;/g, "'").replace(/&nbsp;/g, ' ').replace(/&#(\d+);/g, (m, n) => String.fromCharCode(+n)).replace(/&amp;/g, '&');
const tag = (x, t) => { const m = x.match(new RegExp(`<${t}[^>]*>([\\s\\S]*?)</${t}>`)); return m ? ent(m[1]).trim() : ''; };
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
for (const i of all) {
  if (state.seen[i.id] || fresh.some(f => f.id === i.id)) continue;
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
  for (let n = 0; n < ids.length * 3 && pick.length < cfg.perRun; n++) {
    const sid = ids[(state.rr + n) % ids.length];
    const c = pool.find(i => i.sec === sid && !pick.includes(i));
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
}

feed.items = feed.items.slice(0, cfg.keep);
feed.updated = now;
feed.sections = cfg.sections.map(({ id, name }) => ({ id, name }));
for (const [k, t] of Object.entries(state.seen)) if (now - t > 4 * 86400e3) delete state.seen[k];
writeFileSync('data/feed.json', JSON.stringify(feed));
writeFileSync('data/state.json', JSON.stringify(state));
console.log(`알림 ${sent}건 보냄`);
