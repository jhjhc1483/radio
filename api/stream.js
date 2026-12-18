'use strict';

const https = require('https');
const { URL } = require('url');

const REQUEST_TIMEOUT_MS = 5000;

const CHANNELS = {
  'mbc-sfm': {
    type: 'text',
    url: 'https://sminiplay.imbc.com/aacplay.ashx?agent=webapp&channel=sfm',
    headers: { Referer: 'https://mini.imbc.com/', Origin: 'https://mini.imbc.com' }
  },
  'mbc-mfm': {
    type: 'text',
    url: 'https://sminiplay.imbc.com/aacplay.ashx?agent=webapp&channel=mfm',
    headers: { Referer: 'https://mini.imbc.com/', Origin: 'https://mini.imbc.com' }
  },
  'mbc-chm': {
    type: 'text',
    url: 'https://sminiplay.imbc.com/aacplay.ashx?agent=webapp&channel=chm',
    headers: { Referer: 'https://mini.imbc.com/', Origin: 'https://mini.imbc.com' }
  },
  'sbs-lovefm': {
    type: 'text',
    url: 'https://apis.sbs.co.kr/play-api/1.0/livestream/lovepc/lovefm?protocol=hls&ssl=Y',
    headers: { Referer: 'https://www.sbs.co.kr/' }
  },
  'sbs-powerfm': {
    type: 'text',
    url: 'https://apis.sbs.co.kr/play-api/1.0/livestream/powerpc/powerfm?protocol=hls&ssl=Y',
    headers: { Referer: 'https://www.sbs.co.kr/' }
  },
  'sbs-gorillam': {
    type: 'text',
    url: 'https://apis.sbs.co.kr/play-api/1.0/livestream/sbsdmbpc/sbsdmb?protocol=hls&ssl=Y',
    headers: { Referer: 'https://www.sbs.co.kr/' }
  },
  'kbs-1radio': {
    type: 'kbs-json',
    url: 'https://cfpwwwapi.kbs.co.kr/api/v1/landing/live/channel_code/21',
    headers: { Referer: 'https://onair.kbs.co.kr/' }
  },
  'kbs-2radio': {
    type: 'kbs-json',
    url: 'https://cfpwwwapi.kbs.co.kr/api/v1/landing/live/channel_code/22',
    headers: { Referer: 'https://onair.kbs.co.kr/' }
  },
  'kbs-3radio': {
    type: 'kbs-json',
    url: 'https://cfpwwwapi.kbs.co.kr/api/v1/landing/live/channel_code/23',
    headers: { Referer: 'https://onair.kbs.co.kr/' }
  },
  'kbs-1fm': {
    type: 'kbs-json',
    url: 'https://cfpwwwapi.kbs.co.kr/api/v1/landing/live/channel_code/24',
    headers: { Referer: 'https://onair.kbs.co.kr/' }
  },
  'kbs-2fm': {
    type: 'kbs-json',
    url: 'https://cfpwwwapi.kbs.co.kr/api/v1/landing/live/channel_code/25',
    headers: { Referer: 'https://onair.kbs.co.kr/' }
  }
};

function fetchText(urlStr, extraHeaders) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(urlStr);
    const req = https.request(
      {
        protocol: parsed.protocol,
        hostname: parsed.hostname,
        port: parsed.port || undefined,
        path: parsed.pathname + parsed.search,
        method: 'GET',
        headers: Object.assign(
          {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36',
            Accept: '*/*'
          },
          extraHeaders || {}
        )
      },
      (res) => {
        const chunks = [];
        let total = 0;
        res.on('data', (chunk) => {
          total += chunk.length;
          if (total <= 65536) chunks.push(chunk);
        });
        res.on('end', () => {
          const body = Buffer.concat(chunks).toString('utf8').trim();
          if ((res.statusCode || 0) >= 200 && (res.statusCode || 0) < 300) {
            resolve(body);
          } else {
            reject(new Error('upstream_http_' + res.statusCode));
          }
        });
        res.on('error', reject);
      }
    );

    req.setTimeout(REQUEST_TIMEOUT_MS, () => {
      req.destroy(new Error('upstream_timeout'));
    });
    req.on('error', reject);
    req.end();
  });
}

function extractStreamUrl(type, body) {
  if (!body) return '';
  if (type === 'kbs-json') {
    const data = JSON.parse(body);
    const items = Array.isArray(data && data.channel_item) ? data.channel_item : [];
    const hlsItem = items.find((item) => item && typeof item.service_url === 'string' && item.service_url.includes('.m3u8'));
    const anyItem = hlsItem || items.find((item) => item && typeof item.service_url === 'string' && item.service_url.startsWith('https://'));
    return anyItem ? anyItem.service_url.trim() : '';
  }

  const candidate = body.split(/\s+/)[0].replace(/^["']|["']$/g, '').trim();
  if (candidate.startsWith('https://')) return candidate;
  if (candidate.startsWith('http://')) return 'https://' + candidate.slice(7);
  return '';
}

module.exports = async function handler(req, res) {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'public, s-maxage=60, stale-while-revalidate=120');

  if (req.method !== 'GET') {
    res.statusCode = 405;
    res.end(JSON.stringify({ ok: false, error: 'method_not_allowed' }));
    return;
  }

  const channelKey = req.query && typeof req.query.channel === 'string'
    ? req.query.channel.trim().toLowerCase()
    : (new URL(req.url, 'http://localhost').searchParams.get('channel') || '').trim().toLowerCase();

  const spec = CHANNELS[channelKey];
  if (!spec) {
    res.statusCode = 400;
    res.end(JSON.stringify({ ok: false, error: 'unsupported_channel' }));
    return;
  }

  try {
    const body = await fetchText(spec.url, spec.headers);
    const streamUrl = extractStreamUrl(spec.type, body);
    if (!streamUrl || !streamUrl.startsWith('https://')) {
      res.statusCode = 502;
      res.end(JSON.stringify({ ok: false, error: 'empty_stream_url' }));
      return;
    }

    res.statusCode = 200;
    res.end(JSON.stringify({ ok: true, channel: channelKey, url: streamUrl }));
  } catch (err) {
    res.statusCode = 502;
    res.end(JSON.stringify({ ok: false, error: err.message || 'resolve_failed' }));
  }
};

module.exports._internal = {
  CHANNELS,
  extractStreamUrl
};
