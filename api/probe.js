'use strict';

// TEMPORARY: preview-only probe to inspect broadcaster on-air APIs. Not for main.
const https = require('https');
const { URL } = require('url');

const UA = 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36';

const TARGETS = {
  kbs_onair_now: { url: 'https://static.api.kbs.co.kr/mediafactory/v1/schedule/onair_now?rtype=json&local_station_code=00&channel_code=21,22,24,25', ref: 'https://onair.kbs.co.kr/' },
  kbs_landing25: { url: 'https://cfpwwwapi.kbs.co.kr/api/v1/landing/live/channel_code/25', ref: 'https://onair.kbs.co.kr/' },
  mbc_miniunit: { url: 'https://miniunit.imbc.com/Schedule?rtype=json', ref: 'https://mini.imbc.com/' },
  mbc_control: { url: 'https://control.imbc.com/Schedule/Radio?sType=FM4U', ref: 'https://mini.imbc.com/' },
  mbc_mini_html: { url: 'https://mini.imbc.com/', ref: '', scan: true },
  mbc_radio_html: { url: 'https://www.imbc.com/broad/radio/', ref: '', scan: true },
  sbs_onair_s07: { url: 'https://apis.sbs.co.kr/play-api/1.0/onair/channel/S07?v_type=2&platform=pcweb&protocol=hls&ssl=Y&jwt-token=', ref: 'https://www.sbs.co.kr/' },
  sbs_onair_channels: { url: 'https://static.apis.sbs.co.kr/play-api/1.0/onair/channels?v_type=2&platform=pcweb&protocol=hls&ssl=Y&jwt-token=&rnd=1', ref: 'https://www.sbs.co.kr/' },
  sbs_radio_html: { url: 'https://radio.sbs.co.kr/', ref: '', scan: true },
  cbs_html: { url: 'https://www.cbs.co.kr/', ref: '', scan: true },
  cbs_radio_html: { url: 'https://www.cbs.co.kr/radio', ref: '', scan: true },
  mbc_stfm: { url: 'https://control.imbc.com/Schedule/Radio?sType=STFM', ref: 'https://mini.imbc.com/' },
  mbc_chm: { url: 'https://control.imbc.com/Schedule/Radio?sType=CHM', ref: 'https://mini.imbc.com/' },
  mbc_champ: { url: 'https://control.imbc.com/Schedule/Radio?sType=CHAMP', ref: 'https://mini.imbc.com/' },
  cbs_sched_radio: { url: 'https://www.cbs.co.kr/schedule/radio/ajax', ref: 'https://www.cbs.co.kr/radio' },
  cbs_sched_all: { url: 'https://www.cbs.co.kr/schedule/all/ajax', ref: 'https://www.cbs.co.kr/' },
  cbs_onair_musicfm: { url: 'https://www.cbs.co.kr/onair/musicfm', ref: '', scan: true }
};

function get(urlStr, ref, depth) {
  return new Promise((resolve) => {
    let parsed;
    try { parsed = new URL(urlStr); } catch (e) { resolve({ error: 'bad_url' }); return; }
    const headers = { 'User-Agent': UA, Accept: '*/*', 'Accept-Language': 'ko-KR,ko;q=0.9' };
    if (ref) { headers.Referer = ref; headers.Origin = new URL(ref).origin; }
    const req = https.request({ hostname: parsed.hostname, path: parsed.pathname + parsed.search, method: 'GET', headers }, (res) => {
      const status = res.statusCode || 0;
      if (status >= 300 && status < 400 && res.headers.location && (depth || 0) < 3) {
        res.resume();
        resolve(get(new URL(res.headers.location, parsed).href, ref, (depth || 0) + 1));
        return;
      }
      const chunks = [];
      let total = 0;
      res.on('data', (c) => { total += c.length; if (total <= 600000) chunks.push(c); });
      res.on('end', () => resolve({ status, type: res.headers['content-type'] || '', finalUrl: parsed.href, body: Buffer.concat(chunks).toString('utf8') }));
      res.on('error', (e) => resolve({ error: String(e && e.message) }));
    });
    req.setTimeout(6000, () => req.destroy(new Error('timeout')));
    req.on('error', (e) => resolve({ error: String(e && e.message) }));
    req.end();
  });
}

function scanUrls(text) {
  const out = new Set();
  const re = /["'`](https?:)?\/\/[^"'`\s]{4,200}["'`]|["'`]\/[A-Za-z0-9_\-./]*(?:[Ss]chedule|[Oo]n[Aa]ir|onair|program|Program|timetable|TimeTable)[^"'`\s]{0,120}["'`]/g;
  let m;
  while ((m = re.exec(text))) {
    const s = m[0].slice(1, -1);
    if (/schedule|onair|program|timetable|api/i.test(s)) out.add(s);
    if (out.size > 80) break;
  }
  return Array.from(out);
}

function scriptSrcs(html, base) {
  const out = [];
  const re = /<script[^>]+src=["']([^"']+)["']/gi;
  let m;
  while ((m = re.exec(html))) {
    try { out.push(new URL(m[1], base).href); } catch (e) {}
  }
  return out.slice(0, 12);
}

module.exports = async function handler(req, res) {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  const only = (new URL(req.url, 'http://x').searchParams.get('only') || '').split(',').filter(Boolean);
  const keys = Object.keys(TARGETS).filter((k) => !only.length || only.includes(k));
  const results = {};
  await Promise.all(keys.map(async (k) => {
    const t = TARGETS[k];
    const r = await get(t.url, t.ref);
    if (r.error) { results[k] = { error: r.error }; return; }
    const entry = { status: r.status, type: r.type, finalUrl: r.finalUrl, len: r.body.length };
    if (t.scan) {
      entry.urls = scanUrls(r.body);
      const srcs = scriptSrcs(r.body, r.finalUrl).filter((s) => /imbc|sbs|cbs|kbs/.test(s));
      entry.scripts = {};
      await Promise.all(srcs.map(async (s) => {
        const js = await get(s, '');
        entry.scripts[s] = js.error ? js.error : scanUrls(js.body || '');
      }));
    } else {
      entry.head = r.body.slice(0, 3500);
    }
    results[k] = entry;
  }));
  res.statusCode = 200;
  res.end(JSON.stringify({ now: new Date().toISOString(), results }));
};
