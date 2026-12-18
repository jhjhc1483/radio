'use strict';

// 지금 방송 중인 프로그램 (KBS · MBC · SBS 공식 웹 플레이어가 쓰는 편성 API를 서버에서 모아 전달)
// GET /api/onair → { ok, programs: { 'mbc-mfm': { title, start, end, host }, ... } }

const https = require('https');
const { URL } = require('url');

const REQUEST_TIMEOUT_MS = 4000;
const MAX_BYTES = 524288;
const UA = 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36';

const KBS_CHANNELS = { '21': 'kbs-1radio', '22': 'kbs-2radio', '24': 'kbs-1fm', '25': 'kbs-2fm' };
const KBS_URL = 'https://static.api.kbs.co.kr/mediafactory/v1/schedule/onair_now?rtype=json&local_station_code=00&channel_code=' +
  Object.keys(KBS_CHANNELS).join(',');

// 앞의 값부터 시도해서 편성이 나오는 이름을 사용
const MBC_CHANNELS = {
  'mbc-mfm': ['FM4U'],
  'mbc-sfm': ['STFM', 'SFM'],
  'mbc-chm': ['CHM', 'CHAMP']
};

const SBS_URL = 'https://static.apis.sbs.co.kr/play-api/1.0/onair/channels?v_type=2&platform=pcweb&protocol=hls&ssl=Y&jwt-token=';

function fetchJson(urlStr, referer) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(urlStr);
    const headers = { 'User-Agent': UA, Accept: 'application/json, text/plain, */*', 'Accept-Language': 'ko-KR,ko;q=0.9' };
    if (referer) {
      headers.Referer = referer;
      headers.Origin = new URL(referer).origin;
    }
    const req = https.request(
      { hostname: parsed.hostname, path: parsed.pathname + parsed.search, method: 'GET', headers },
      (res) => {
        const chunks = [];
        let total = 0;
        res.on('data', (chunk) => {
          total += chunk.length;
          if (total > MAX_BYTES) {
            req.destroy(new Error('too_large'));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          const status = res.statusCode || 0;
          if (status < 200 || status >= 300) {
            reject(new Error('upstream_http_' + status));
            return;
          }
          try {
            const text = Buffer.concat(chunks).toString('utf8').replace(/^\uFEFF/, '').trim();
            resolve(JSON.parse(text));
          } catch (err) {
            reject(new Error('bad_json'));
          }
        });
        res.on('error', reject);
      }
    );
    req.setTimeout(REQUEST_TIMEOUT_MS, () => req.destroy(new Error('upstream_timeout')));
    req.on('error', reject);
    req.end();
  });
}

// 한국 시간 기준 오늘 0시부터 지난 분
function kstMinutesNow() {
  const d = new Date(Date.now() + 9 * 3600 * 1000);
  return d.getUTCHours() * 60 + d.getUTCMinutes();
}

// "1530", "15:30", "15300000" → 930 (분)
function toMinutes(value) {
  const digits = String(value || '').replace(/[^0-9]/g, '');
  if (digits.length < 3) return null;
  const hh = Number(digits.slice(0, 2));
  const mm = Number(digits.slice(2, 4));
  if (!Number.isFinite(hh) || !Number.isFinite(mm) || hh > 48 || mm > 59) return null;
  return hh * 60 + mm;
}

function formatHm(mins) {
  if (mins === null || mins === undefined) return '';
  const m = ((mins % 1440) + 1440) % 1440;
  return String(Math.floor(m / 60)).padStart(2, '0') + ':' + String(m % 60).padStart(2, '0');
}

function isNowWithin(startMin, endMin, nowMin) {
  if (startMin === null || endMin === null) return false;
  let end = endMin;
  if (end <= startMin) end += 1440; // 자정을 넘기는 프로그램
  return (nowMin >= startMin && nowMin < end) || (nowMin + 1440 >= startMin && nowMin + 1440 < end);
}

function cleanText(str, max) {
  return String(str || '').replace(/\s+/g, ' ').trim().slice(0, max || 80);
}

function makeProgram(title, startMin, endMin, host) {
  const t = cleanText(title, 80);
  if (!t) return null;
  return { title: t, start: formatHm(startMin), end: formatHm(endMin), host: cleanText(host, 60) };
}

async function loadKbs(nowMin) {
  const out = {};
  const data = await fetchJson(KBS_URL, 'https://onair.kbs.co.kr/');
  const list = Array.isArray(data) ? data : [];
  list.forEach((ch) => {
    const key = ch && KBS_CHANNELS[String(ch.channel_code)];
    const schedules = ch && Array.isArray(ch.schedules) ? ch.schedules : [];
    if (!key || !schedules.length) return;
    const current = schedules.find((s) => isNowWithin(toMinutes(s.service_start_time), toMinutes(s.service_end_time), nowMin)) || schedules[0];
    const program = makeProgram(
      current.programming_table_title || current.program_title,
      toMinutes(current.service_start_time),
      toMinutes(current.service_end_time),
      current.program_actor
    );
    if (program) out[key] = program;
  });
  return out;
}

async function loadMbcChannel(sTypes, nowMin) {
  for (const sType of sTypes) {
    let list;
    try {
      list = await fetchJson('https://control.imbc.com/Schedule/Radio?sType=' + encodeURIComponent(sType), 'https://mini.imbc.com/');
    } catch (err) {
      continue;
    }
    if (!Array.isArray(list) || !list.length) continue;
    const today = list.filter((p) => p && p.IsToday !== 'N');
    const pool = today.length ? today : list;
    const current = pool.find((p) => p.IsOnAirNow === 'Y') ||
      pool.find((p) => isNowWithin(toMinutes(p.StartTime), toMinutes(p.EndTime), nowMin));
    if (!current) return null;
    return makeProgram(current.Title || current.SubTitle, toMinutes(current.StartTime), toMinutes(current.EndTime), current.Players);
  }
  return null;
}

async function loadMbc(nowMin) {
  const out = {};
  const keys = Object.keys(MBC_CHANNELS);
  const results = await Promise.all(keys.map((k) => loadMbcChannel(MBC_CHANNELS[k], nowMin).catch(() => null)));
  keys.forEach((k, i) => {
    if (results[i]) out[k] = results[i];
  });
  return out;
}

function sbsKeyFor(ch) {
  const id = String(ch.channelid || '').toUpperCase();
  const name = String(ch.channelname || '').toUpperCase();
  if (id === 'S07' || name.includes('POWER')) return 'sbs-powerfm';
  if (name.includes('LOVE')) return 'sbs-lovefm';
  if (name.includes('고릴라') || name.includes('GORILLA') || name.includes('DMB')) return 'sbs-gorillam';
  return '';
}

async function loadSbs() {
  const out = {};
  const data = await fetchJson(SBS_URL, 'https://www.sbs.co.kr/');
  const list = data && Array.isArray(data.list) ? data.list : [];
  list.forEach((ch) => {
    if (!ch || String(ch.type || '').toLowerCase() !== 'radio') return;
    const key = sbsKeyFor(ch);
    if (!key || out[key]) return;
    const program = makeProgram(
      ch.title || (ch.program && ch.program.programtitle),
      toMinutes(ch.starttime),
      toMinutes(ch.endtime),
      ch.guest_name
    );
    if (program) out[key] = program;
  });
  return out;
}

module.exports = async function handler(req, res) {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');

  if (req.method !== 'GET') {
    res.statusCode = 405;
    res.end(JSON.stringify({ ok: false, error: 'method_not_allowed' }));
    return;
  }

  const nowMin = kstMinutesNow();
  const settled = await Promise.allSettled([loadKbs(nowMin), loadMbc(nowMin), loadSbs()]);
  const programs = {};
  const failed = [];
  ['kbs', 'mbc', 'sbs'].forEach((name, i) => {
    if (settled[i].status === 'fulfilled') {
      Object.assign(programs, settled[i].value);
    } else {
      failed.push(name);
    }
  });

  // 프로그램은 보통 정시·30분에 바뀌므로 1분 캐시
  res.setHeader('Cache-Control', 'public, s-maxage=60, stale-while-revalidate=60');
  res.statusCode = 200;
  res.end(JSON.stringify({ ok: true, kstTime: formatHm(nowMin), programs, failed }));
};

module.exports._internal = { toMinutes, isNowWithin, formatHm, sbsKeyFor };
