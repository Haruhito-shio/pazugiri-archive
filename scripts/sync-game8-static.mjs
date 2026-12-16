#!/usr/bin/env node
/**
 * GitHub Pages 静态站专用：每天同步 Game8 目录与详情，生成同源 game8-live.json。
 * 部署仓库根目录直接运行即可，不需要构建。新头像下载到 game8/ 下。
 */
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const OUT = path.join(ROOT, 'game8-live.json');
const CHAR_LIST = 'https://game8.jp/touken-puzzle/817374';
const EMA_LIST = 'https://game8.jp/touken-puzzle/817550';
const HOME = 'https://game8.jp/touken-puzzle';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126 Safari/537.36';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const skipImages = process.argv.includes('--no-images');

async function fetchText(url) {
  for (let i = 0; i < 3; i += 1) {
    try {
      const res = await fetch(url, {
        headers: {
          'user-agent': UA,
          referer: 'https://game8.jp/',
          'cache-control': 'no-cache',
          pragma: 'no-cache',
          accept: 'text/html,application/xhtml+xml',
        },
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.text();
    } catch (err) {
      if (i === 2) throw err;
      await sleep(1400 * (i + 1));
    }
  }
}

function parseList(html) {
  const rows = [];
  const re = /<a[^>]*class="[^"]*a-link[^"]*"[^>]*href="(https:\/\/game8\.jp\/touken-puzzle\/\d+)"[^>]*>\s*<img([^>]*)>/g;
  for (const m of html.matchAll(re)) {
    const alt = m[2].match(/alt="([^"]*?)画像"/);
    const remote = m[2].match(/data-src="(https:\/\/img\.game8\.jp[^"]+)"/) || m[2].match(/src="(https:\/\/img\.game8\.jp[^"]+)"/);
    if (alt && remote) rows.push({ pageUrl: m[1], rawName: alt[1].trim(), remote: remote[1] });
  }
  // 按「显示名」去重，不能按页面地址：活动异名版会复用本体的旧页面地址
  // （例如「五虎退（ほうき係）」和「五虎退」都指向同一个 id），按地址去重会把新角色吃掉。
  const seen = new Set();
  return rows.filter((r) => {
    const key = r.rawName.replace(/\s+/g, '');
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * 公告栏里会先出现「新限定キャラ / 新イベントキャラ / 新絵巻」。
 * 列表单元格如果还复用旧页面地址、或者标记结构变了，解析就会漏；这里按名字补齐。
 */
function parseAnnouncements(html) {
  const out = [];
  const seen = new Set();
  // 只认公告区自己的链接（开标签带 announce_link 标记），别把整页导航和列表都当成公告
  const re = /<a\s([^>]*)>([^<]{2,40})<\/a>/g;
  for (const m of html.matchAll(re)) {
    const attrs = m[1];
    if (!attrs.includes('announce_link')) continue;
    const href = attrs.match(/href="(?:https:\/\/game8\.jp)?\/touken-puzzle\/(\d+)"/);
    if (!href) continue;
    const name = m[2].replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();
    if (!name || seen.has(name)) continue;
    if (/[?？]|Q&A|質問|攻略|一覧|評価|ランキング|計算|用語|掲示板|ホーム|トップ/.test(name)) continue;
    seen.add(name);
    out.push({ pageUrl: `https://game8.jp/touken-puzzle/${href[1]}`, rawName: name, remote: '' });
  }
  return out;
}


function parseMechanicLinks(html) {
  const start = html.indexOf('お役立ち記事一覧');
  if (start < 0) return [];
  const end = html.indexOf('</table>', start);
  const slice = html.slice(start, end < 0 ? undefined : end);
  const out = [];
  const seen = new Set();
  const re = /<a[^>]*class="[^"]*a-link[^"]*"[^>]*href="(?:https:\/\/game8\.jp)?\/touken-puzzle\/(\d+)"[^>]*>([\s\S]*?)<\/a>/g;
  for (const m of slice.matchAll(re)) {
    const title = m[2].replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();
    const pageUrl = `https://game8.jp/touken-puzzle/${m[1]}`;
    if (!title || seen.has(pageUrl)) continue;
    seen.add(pageUrl);
    out.push({ title, pageUrl });
  }
  return out;
}

function mechanicCategoryForTitle(title) {
  if (/ボム|爆弾|炸弹/i.test(title)) return 'bomb';
  if (/乱舞/i.test(title)) return 'ranbu';
  return 'other';
}

function parseMechanicDescription(html) {
  const text = htmlToText(html);
  const m = html.match(/<h2[^>]*>([\s\S]*?)<\/h2>/i);
  const h2 = m ? m[1].replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim() : '';
  let start = -1;
  if (h2) {
    const first = text.indexOf(`${h2}\n`);
    const second = first >= 0 ? text.indexOf(`${h2}\n`, first + h2.length + 1) : -1;
    start = second >= 0 ? second : first;
  }
  if (start < 0) start = 0;
  let body = text.slice(start, start + 1000).trim();
  if (h2 && body.startsWith(h2)) body = body.slice(h2.length).trim();
  const cut = Math.max(body.lastIndexOf('\n', 780), body.lastIndexOf('。', 780));
  if (cut > 240) body = body.slice(0, cut + 1);
  return body.replace(/\n+/g, '\n').trim();
}

function slugify(text) {
  return text.normalize('NFKC').replace(/[\s/\\:*?"<>|]+/g, '_').replace(/[（）()]/g, '').slice(0, 60);
}

async function download(remote, file) {
  if (existsSync(file)) return true;
  for (let i = 0; i < 2; i += 1) {
    try {
      const res = await fetch(remote, { headers: { 'user-agent': UA, referer: 'https://game8.jp/' } });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      await writeFile(file, Buffer.from(await res.arrayBuffer()));
      return true;
    } catch (err) {
      if (i === 1) { console.warn(`图片跳过：${remote} ${err.message}`); return false; }
      await sleep(900);
    }
  }
  return false;
}

const ENTITIES = { nbsp: ' ', amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'", '#x27': "'" };
function decode(text) {
  return text
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&([a-z0-9#]+);/gi, (m, k) => ENTITIES[k.toLowerCase()] ?? m);
}
function htmlToText(html) {
  const cleaned = html.replace(/<(script|style|noscript|svg|header|footer|nav|form)[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<(br|hr)\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|tr|h[1-6]|section|article|td|th|dd|dt)>/gi, '\n');
  return decode(cleaned.replace(/<[^>]+>/g, '\n')).replace(/\r/g, '').replace(/[ \t]+/g, ' ').replace(/\n\s*\n+/g, '\n').trim();
}
function pick(text, re) { const m = text.match(re); return m ? m[1].trim() : null; }
function num(value) { if (value == null) return null; const n = Number(String(value).replace(/[^\d.-]/g, '')); return Number.isFinite(n) ? n : null; }
const COLOR = { 赤: 'red', 青: 'blue', 緑: 'green', 黄: 'yellow', 紫: 'purple', 白: 'white', 黒: 'black' };
function color(value) { if (!value) return null; for (const [ja, en] of Object.entries(COLOR)) if (value.includes(ja)) return en; return 'unknown'; }
function category(value) {
  const raw = value || '';
  if (/回復|heal/i.test(raw)) return 'heal';
  if (/防御|シールド|shield/i.test(raw)) return 'buff_def';
  if (/攻撃|attack/i.test(raw)) return 'buff_atk';
  if (/弱体|デバフ|debuff/i.test(raw)) return 'debuff_atk';
  return 'other';
}
function parseCharacter(text) {
  const table = text.match(/レア度\n([^\n]+)\n刀種\n奥義色\n奥義チャージ\n([^\n]+)\n([^\n]+)\n(\d+)/);
  const sword = table ? table[2] : pick(text, /刀種\n([^\n]+)/);
  const ultColor = table ? table[3] : null;
  const charge = table ? num(table[4]) : num(pick(text, /奥義チャージ\n(\d+)/));
  const ult = text.match(/色／チャージ\n奥義名／効果\n([^\n]+)\n(\d+)\n([^\n]+)\n([^\n]+)/);
  const stats = text.match(/の性能・ステータス\n体力\n攻撃力\n(\d+)\n(\d+)/) || text.match(/の性能・ステータス\n攻撃力\n体力\n(\d+)\n(\d+)/);
  return {
    rarity: table ? table[1] : pick(text, /レア度\n([^\n]+)/), swordType: sword,
    ultimate: ult ? { color: color(ult[1]) ?? color(ultColor), charge: num(ult[2]), name: ult[3], description: ult[4] } : (ultColor ? { color: color(ultColor), charge, name: null, description: null } : null),
    hp: stats ? num(stats[1]) : null, attack: stats ? num(stats[2]) : null,
  };
}
function parseEma(text) {
  const level = num(pick(text, /等級\n(\d+)/));
  const cat = pick(text, /カテゴリ\n([^\n]+)/);
  const stats = text.match(/の性能・ステータス\n体力\n攻撃\n(\d+)\n(\d+)\n効果\n([^\n]+)\n([^\n]+)/);
  const effect = text.match(/の性能・ステータス\n体力\n攻撃\n\d+\n\d+\n効果\n([^\n]+)\n([^\n]+)/);
  // 効果下面是「效果名 / 说明」，再往下是「関連記事」这类导航，不能当说明用
  const describe = (value) => (value && !/^(関連記事|一覧|コメント|▶)/.test(value.trim()) ? value.trim() : null);
  return {
    level, category: cat, effectCategory: category(describe(effect?.[2]) ?? cat),
    hp: stats ? num(stats[1]) : null, attack: stats ? num(stats[2]) : null,
    effectName: effect?.[1] ?? null, effectDescription: describe(effect?.[2]),
  };
}

async function main() {
  const old = existsSync(OUT) ? JSON.parse(await readFile(OUT, 'utf8')) : null;
  const oldDetails = old?.details ?? { characters: {}, emas: {} };
  const charHtml = await fetchText(CHAR_LIST);
  const emaHtml = await fetchText(EMA_LIST);
  const chars = parseList(charHtml);
  const emaRows = parseList(emaHtml);
  // 公告里出现的短名字（新限定キャラ / 新イベントキャラ / 新絵巻），用来补列表和改指向。
  const seenAnn = new Set();
  const announced = [...parseAnnouncements(charHtml), ...parseAnnouncements(emaHtml)].filter((r) => {
    const k = r.rawName.replace(/\s+/g, '');
    if (seenAnn.has(k)) return false;
    seenAnn.add(k);
    return true;
  });
  if (announced.length) console.log(`公告栏补充：${announced.map((r) => r.rawName).join('、')}`);
  console.log(`目录：${chars.length} 角色 / ${emaRows.length} 绘马 / 公告 ${announced.length} 条`);
  if (old && chars.length < (old.characters?.length ?? 0) && chars.length === 0) {
    throw new Error('角色目录解析为 0 条，Game8 页面结构可能变了；已中止，避免覆盖旧数据。');
  }

  const key = (name) => name.replace(/[（(].*?[）)]/g, '').replace(/\s+/g, '');
  const announcedByName = new Map(announced.map((r) => [r.rawName.replace(/\s+/g, ''), r.pageUrl]));

  // 一、活动异名版会复用本体页面地址：公告给了独立页面就改指向，否则详情会拿成本体的。
  const urlCount = new Map();
  for (const r of [...chars, ...emaRows]) urlCount.set(r.pageUrl, (urlCount.get(r.pageUrl) || 0) + 1);
  for (const r of [...chars, ...emaRows]) {
    const k = r.rawName.replace(/\s+/g, '');
    if ((urlCount.get(r.pageUrl) || 0) > 1 && announcedByName.has(k) && announcedByName.get(k) !== r.pageUrl) {
      console.log(`改指向独立页面：${r.rawName} → ${announcedByName.get(k)}`);
      r.pageUrl = announcedByName.get(k);
    }
  }

  // 二、列表里完全没有的公告条目：抓详情确认它真是角色/绘马，事件页这类要丢掉。
  const listed = new Set([...chars, ...emaRows].map((r) => r.rawName.replace(/\s+/g, '')));
  for (const item of announced) {
    const k = item.rawName.replace(/\s+/g, '');
    if (listed.has(k)) continue;
    const related = [...chars, ...emaRows].some((r) => key(r.rawName) === key(item.rawName));
    if (related) continue;
    try {
      const text = htmlToText(await fetchText(item.pageUrl));
      const charBody = parseCharacter(text);
      if (charBody.swordType || charBody.ultimate?.name || charBody.hp != null) {
        chars.push({ pageUrl: item.pageUrl, rawName: item.rawName, remote: '' });
        listed.add(k);
        console.log(`公告补充角色：${item.rawName}`);
      } else {
        const emaBody = parseEma(text);
        if (emaBody.level != null || emaBody.effectName) {
          emaRows.push({ pageUrl: item.pageUrl, rawName: item.rawName, remote: '' });
          listed.add(k);
          console.log(`公告补充绘马：${item.rawName}`);
        } else {
          console.log(`公告条目不是角色/绘马，跳过：${item.rawName}`);
        }
      }
    } catch (err) { console.warn(`公告条目失败：${item.rawName} ${err.message}`); }
    await sleep(650);
  }

  const IMG = existsSync(path.join(ROOT, 'public')) ? path.join(ROOT, 'public', 'game8') : path.join(ROOT, 'game8');
  await mkdir(path.join(IMG, 'characters'), { recursive: true });
  await mkdir(path.join(IMG, 'emas'), { recursive: true });

  const characters = [];
  for (const row of chars) {
    const rare = /（レア）/.test(row.rawName);
    const name = row.rawName.replace(/（レア）/g, '').trim();
    const slug = `${slugify(name)}${rare ? '-color' : ''}`;
    const rel = `./game8/characters/${slug}.webp`;
    const file = path.join(IMG, 'characters', `${slug}.webp`);
    const ok = !skipImages && await download(row.remote, file);
    characters.push({ name, form: rare ? 'color' : 'normal', image: ok ? rel : row.remote, pageUrl: row.pageUrl, remote: row.remote });
    await sleep(120);
  }
  const emas = [];
  for (const row of emaRows) {
    const name = row.rawName.trim();
    const slug = slugify(name);
    const rel = `./game8/emas/${slug}.webp`;
    const file = path.join(IMG, 'emas', `${slug}.webp`);
    const ok = !skipImages && await download(row.remote, file);
    emas.push({ name, image: ok ? rel : row.remote, pageUrl: row.pageUrl, remote: row.remote });
    await sleep(120);
  }

  // 源码工程里顺手更新构建期图片索引，避免打包进去的索引还是旧的
  if (existsSync(path.join(ROOT, 'src', 'data'))) {
    await writeFile(path.join(ROOT, 'src', 'data', 'game8-index.json'), `${JSON.stringify({
      version: 2, source: 'game8.jp/touken-puzzle', syncedAt: new Date().toISOString(), characters, emas,
    }, null, 2)}\n`);
    console.log(`索引写入 src/data/game8-index.json：${characters.length} 角色 / ${emas.length} 绘马`);
  }

  const oldMechanics = Array.isArray(old?.mechanics) ? old.mechanics : [];
  const mechanicLinks = parseMechanicLinks(await fetchText(HOME));
  const mechanics = [];
  for (const link of mechanicLinks) {
    const known = oldMechanics.find((m) => m.pageUrl === link.pageUrl);
    if (known) { mechanics.push(known); continue; }
    try {
      const html = await fetchText(link.pageUrl);
      mechanics.push({
        title: link.title,
        category: mechanicCategoryForTitle(link.title),
        description: parseMechanicDescription(html),
        pageUrl: link.pageUrl,
      });
      console.log(`新增机制：${link.title}`);
    } catch (err) {
      mechanics.push({ title: link.title, category: mechanicCategoryForTitle(link.title), description: '', pageUrl: link.pageUrl });
      failures.push(`${link.title}: ${err.message}`);
    }
    await sleep(650);
  }

  const details = { characters: { ...(oldDetails.characters ?? {}) }, emas: { ...(oldDetails.emas ?? {}) } };
  const failures = [];
  for (const row of characters) {
    if (details.characters[row.pageUrl]) continue;
    try {
      const text = htmlToText(await fetchText(row.pageUrl));
      details.characters[row.pageUrl] = { kind: 'character', name: row.name, form: row.form, pageUrl: row.pageUrl, ...parseCharacter(text) };
      console.log(`新增详情：${row.name}`);
    } catch (err) { failures.push(`${row.name}: ${err.message}`); }
    await sleep(650);
  }
  for (const row of emas) {
    const cached = details.emas[row.pageUrl];
    // 早前版本把「関連記事」当成效果说明存下来了，这类缓存要重新抓
    if (cached && !/^(関連記事|一覧|コメント|▶)/.test(String(cached.effectDescription ?? ''))) continue;
    if (cached) delete details.emas[row.pageUrl];
    try {
      const text = htmlToText(await fetchText(row.pageUrl));
      details.emas[row.pageUrl] = { kind: 'ema', name: row.name, pageUrl: row.pageUrl, ...parseEma(text) };
      console.log(`新增详情：${row.name}`);
    } catch (err) { failures.push(`${row.name}: ${err.message}`); }
    await sleep(650);
  }

  const unchanged = old
    && JSON.stringify({ characters: old.characters ?? [], emas: old.emas ?? [], mechanics: oldMechanics, details: old.details ?? {} })
      === JSON.stringify({ characters, emas, mechanics, details });
  const out = { version: 1, source: 'game8.jp/touken-puzzle', syncedAt: unchanged && old.syncedAt ? old.syncedAt : new Date().toISOString(), characters, emas, mechanics, details };
  await writeFile(OUT, JSON.stringify(out));
  console.log(`写入 game8-live.json：${characters.length} 角色 / ${emas.length} 绘马 / ${mechanics.length} 机制 / ${Object.keys(details.characters).length + Object.keys(details.emas).length} 详情`);
  if (failures.length) { console.warn(`失败 ${failures.length} 条`); process.exitCode = 1; }
}
main().catch((err) => { console.error(err); process.exit(1); });
