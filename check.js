/**
 * 备用检查脚本：在 GitHub Actions 的海外网络里运行。
 * 1) 把站点里待解析的频道链接（@用户名/自定义链接/视频链接）解析成频道 ID 并回传；
 * 2) 从 YouTube 公共 RSS 读取各频道最新视频，再回传给 PWA 服务发送通知。
 * 所需环境变量：SITE_URL、INGEST_TOKEN；可选 SHARE_CODE、CHANNEL_IDS（逗号分隔，留空则从站点读取频道列表）。
 */

const SITE_URL = (process.env.SITE_URL || '').replace(/\/$/, '');
const INGEST_TOKEN = process.env.INGEST_TOKEN || '';
const SHARE_CODE = process.env.SHARE_CODE || '';
const CHANNEL_IDS = (process.env.CHANNEL_IDS || '').split(',').map(s => s.trim()).filter(Boolean);

function apiUrl(path) {
  return SITE_URL + path + (SHARE_CODE ? `?sharecode=${encodeURIComponent(SHARE_CODE)}` : '');
}

function decodeXml(value) {
  return String(value || '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function pick(block, tag) {
  const m = block.match(new RegExp(`<${tag}>([\\s\\S]*?)<\\/${tag}>`));
  return m ? decodeXml(m[1]).trim() : '';
}

function parseEntries(xml) {
  const blocks = xml.match(/<entry>[\s\S]*?<\/entry>/g) || [];
  return blocks.map((block) => {
    const videoId = pick(block, 'yt:videoId') || pick(block, 'id').replace('yt:video:', '');
    const linkMatch = block.match(/<link[^>]*rel="alternate"[^>]*href="([^"]+)"/) || block.match(/<link[^>]*href="([^"]+)"[^>]*rel="alternate"/);
    return {
      videoId,
      title: pick(block, 'title') || '未命名视频',
      url: linkMatch ? decodeXml(linkMatch[1]) : `https://www.youtube.com/watch?v=${videoId}`,
      publishedAt: pick(block, 'published') || new Date().toISOString()
    };
  }).filter(e => e.videoId);
}

/* ---------- 频道链接解析（海外网络） ---------- */

function text(value) {
  return String(value || '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&').trim();
}

// 从 YouTube 频道页 HTML 中提取频道 ID / 标题 / 头像
function extractChannel(html) {
  let channelId = '';
  const patterns = [
    /"externalId":"(UC[\w-]{22})"/,
    /"channelId":"(UC[\w-]{22})"/,
    /channel_id=(UC[\w-]{22})/,
    /<link rel="canonical" href="https:\/\/www\.youtube\.com\/channel\/(UC[\w-]{22})"/
  ];
  for (const re of patterns) {
    const m = html.match(re);
    if (m) { channelId = m[1]; break; }
  }
  let title = '';
  const tm = html.match(/<meta property="og:title" content="([^"]*)"/) || html.match(/<title>([^<]*)<\/title>/);
  if (tm) title = text(tm[1]).replace(/\s*-\s*YouTube\s*$/i, '');
  let thumbnail = '';
  const im = html.match(/<meta property="og:image" content="([^"]*)"/);
  if (im) thumbnail = text(im[1]);
  return { channelId, title, thumbnail };
}

async function resolveInput(raw) {
  const value = String(raw || '').trim();
  if (!value) throw new Error('输入为空');
  const direct = value.match(/UC[\w-]{22}/);
  if (direct && /^UC[\w-]{22}$/.test(value)) return { channelId: value, title: '', thumbnail: '' };

  let url;
  try {
    url = new URL(value.startsWith('http') ? value : `https://www.youtube.com/${value.replace(/^\//, '')}`);
  } catch (_) {
    throw new Error('链接格式无法识别');
  }
  if (!/(^|\.)youtube\.com$|(^|\.)youtu\.be$/.test(url.hostname)) {
    throw new Error('请输入 youtube.com 的频道链接');
  }
  const channelMatch = url.pathname.match(/^\/channel\/(UC[\w-]{22})/);
  if (channelMatch) return { channelId: channelMatch[1], title: '', thumbnail: '' };

  const res = await fetch(url.toString(), {
    headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120 Safari/537.36', 'Accept-Language': 'en-US,en;q=0.9' },
    signal: AbortSignal.timeout(25000)
  });
  if (!res.ok) throw new Error(`频道页 HTTP ${res.status}`);
  const html = await res.text();
  const info = extractChannel(html);
  if (!info.channelId) throw new Error('未能从页面提取频道 ID');
  return info;
}

async function resolvePending() {
  const res = await fetch(apiUrl('/api/pending'), { signal: AbortSignal.timeout(20000) });
  if (!res.ok) throw new Error(`读取待解析列表失败: ${res.status}`);
  const data = await res.json().catch(() => ({}));
  const items = Array.isArray(data.items) ? data.items : [];
  if (!items.length) { console.log('无待解析频道'); return; }
  console.log(`待解析频道 ${items.length} 个`);
  const results = [];
  for (const p of items) {
    try {
      const info = await resolveInput(p.input);
      console.log('解析成功:', p.input, '->', info.channelId, info.title);
      results.push({ id: p.id, channelId: info.channelId, title: info.title, thumbnail: info.thumbnail });
    } catch (err) {
      console.error('解析失败:', p.input, err.message);
      results.push({ id: p.id, error: err.message });
    }
  }
  const post = await fetch(apiUrl('/api/resolve'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: INGEST_TOKEN, items: results }),
    signal: AbortSignal.timeout(20000)
  });
  const out = await post.json().catch(() => ({}));
  console.log('解析结果已回传:', post.status, JSON.stringify(out));
}

async function main() {
  if (!SITE_URL || !INGEST_TOKEN) throw new Error('缺少 SITE_URL 或 INGEST_TOKEN 环境变量');
  // 先处理待解析频道，再检查更新，这样新频道下一轮就能抓到 RSS
  try { await resolvePending(); } catch (err) { console.error('解析阶段失败:', err.message); }
  let ids = CHANNEL_IDS;
  if (!ids.length) {
    const res = await fetch(apiUrl('/api/channels'), { signal: AbortSignal.timeout(20000) });
    if (!res.ok) throw new Error(`读取频道列表失败: ${res.status}`);
    ids = (await res.json()).filter(c => c.enabled).map(c => c.channelId);
  }
  console.log(`检查 ${ids.length} 个频道`);
  for (const channelId of ids) {
    try {
      const res = await fetch(`https://www.youtube.com/feeds/videos.xml?channel_id=${channelId}`, {
        headers: { 'User-Agent': 'Mozilla/5.0 (compatible; YouTube-Notify/1.0)' },
        signal: AbortSignal.timeout(20000)
      });
      if (!res.ok) throw new Error(`RSS HTTP ${res.status}`);
      const entries = parseEntries(await res.text());
      const post = await fetch(apiUrl('/api/ingest'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: INGEST_TOKEN, channelId, entries }),
        signal: AbortSignal.timeout(20000)
      });
      const result = await post.json().catch(() => ({}));
      console.log(channelId, entries.length, '条 ->', post.status, result.added || 0, '条新增');
    } catch (err) {
      console.error(channelId, '失败:', err.message);
    }
  }
}

main().catch((err) => { console.error(err); process.exitCode = 1; });
