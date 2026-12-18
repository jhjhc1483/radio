'use strict';

const http = require('http');
const https = require('https');
const dns = require('dns').promises;
const net = require('net');
const { URL } = require('url');

const REQUEST_TIMEOUT_MS = 4500;
const MAX_REDIRECTS = 4;
const MAX_STREAM_BYTES = 262144; // 256 KB cap for ICY metadata inspection
const MAX_TEXT_BYTES = 98304;    // 96 KB cap for JSON/HTML/M3U8 status responses

function isPrivateIpv4(ip) {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) return true;
  if (parts[0] === 10) return true;
  if (parts[0] === 127) return true;
  if (parts[0] === 0) return true;
  if (parts[0] === 169 && parts[1] === 254) return true;
  if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
  if (parts[0] === 192 && parts[1] === 168) return true;
  if (parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127) return true;
  if (parts[0] >= 224) return true;
  return false;
}

function isPrivateIp(ip) {
  if (!ip) return true;
  const normalized = ip.toLowerCase();
  if (net.isIPv4(normalized)) return isPrivateIpv4(normalized);
  if (net.isIPv6(normalized)) {
    if (normalized === '::1' || normalized === '::') return true;
    if (normalized.startsWith('fc') || normalized.startsWith('fd')) return true;
    if (normalized.startsWith('fe80:')) return true;
    if (normalized.startsWith('::ffff:')) {
      return isPrivateIpv4(normalized.slice(7));
    }
    return false;
  }
  return true;
}

async function validatePublicUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch (err) {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  const host = parsed.hostname.toLowerCase();
  if (!host || host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) {
    return null;
  }
  if (net.isIP(host)) {
    return isPrivateIp(host) ? null : parsed;
  }
  try {
    const records = await dns.lookup(host, { all: true });
    if (!records || !records.length) return null;
    for (const rec of records) {
      if (isPrivateIp(rec.address)) return null;
    }
  } catch (err) {
    return null;
  }
  return parsed;
}

function decodeBufferSmart(buf) {
  if (!buf || !buf.length) return '';
  // Trim trailing null bytes
  let end = buf.length;
  while (end > 0 && buf[end - 1] === 0) end -= 1;
  const sliced = buf.subarray(0, end);
  if (!sliced.length) return '';

  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(sliced);
  } catch (err) {
    // Korean SHOUTcast / Icecast stations frequently send EUC-KR / CP949
    try {
      return new TextDecoder('euc-kr', { fatal: false }).decode(sliced);
    } catch (e2) {
      return sliced.toString('latin1');
    }
  }
}

function decodeHtmlEntities(str) {
  return String(str || '')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&#(\d+);/g, (_, code) => {
      const n = Number(code);
      return Number.isFinite(n) && n > 0 && n < 0x10ffff ? String.fromCodePoint(n) : '';
    });
}

function cleanTrackString(raw) {
  if (!raw) return '';
  let text = decodeHtmlEntities(String(raw))
    .replace(/[\u0000-\u001F\u007F]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (!text) return '';
  // Strip common audio filename suffixes if a server emits raw filenames
  text = text.replace(/\.(mp3|aac|m4a|flac|wav|ogg)$/i, '').trim();

  // Filter out empty/placeholder titles
  const lower = text.toLowerCase();
  const useless = new Set([
    '-', '--', 'unknown', 'unknown - unknown', 'untitled',
    'live', 'live stream', 'radio', 'stream', 'on air', 'n/a', 'none'
  ]);
  if (useless.has(lower) || text.length < 2) return '';
  return text;
}

function parseNowPlaying(raw, source, stationName) {
  const cleaned = cleanTrackString(raw);
  if (!cleaned) return null;

  // Ignore if the metadata is literally just the station name
  if (stationName && cleaned.toLowerCase() === String(stationName).trim().toLowerCase()) {
    return null;
  }

  let artist = '';
  let title = cleaned;
  const sepIdx = cleaned.indexOf(' - ');
  if (sepIdx > 0 && sepIdx < cleaned.length - 3) {
    artist = cleaned.slice(0, sepIdx).trim();
    title = cleaned.slice(sepIdx + 3).trim();
  }

  return {
    raw: cleaned,
    artist,
    title,
    source: source || 'icy'
  };
}

function extractStreamTitleFromIcyBlock(metaBuf) {
  const text = decodeBufferSmart(metaBuf);
  if (!text) return '';
  const match = text.match(/StreamTitle='([\s\S]*?)';/i) || text.match(/StreamTitle='([^']*)'/i);
  return match && match[1] ? match[1] : '';
}

function requestOnce(parsedUrl, headers, timeoutMs) {
  return new Promise((resolve, reject) => {
    const client = parsedUrl.protocol === 'https:' ? https : http;
    const req = client.request(
      {
        protocol: parsedUrl.protocol,
        hostname: parsedUrl.hostname,
        port: parsedUrl.port || undefined,
        path: parsedUrl.pathname + parsedUrl.search,
        method: 'GET',
        headers: Object.assign(
          {
            'User-Agent': 'Mozilla/5.0 (compatible; WaveFreeRadio/1.0)',
            Accept: '*/*',
            Connection: 'close'
          },
          headers || {}
        )
      },
      (res) => resolve({ req, res })
    );

    req.setTimeout(timeoutMs || REQUEST_TIMEOUT_MS, () => {
      req.destroy(new Error('timeout'));
    });
    req.on('error', reject);
    req.end();
  });
}

async function openWithRedirects(initialUrl, headers, timeoutMs) {
  let currentUrl = initialUrl;
  for (let i = 0; i <= MAX_REDIRECTS; i++) {
    const validated = await validatePublicUrl(currentUrl);
    if (!validated) throw new Error('blocked_url');

    const { req, res } = await requestOnce(validated, headers, timeoutMs);
    const status = res.statusCode || 0;

    if (status >= 300 && status < 400 && res.headers.location) {
      req.destroy();
      res.resume();
      currentUrl = new URL(res.headers.location, validated).href;
      continue;
    }

    return { req, res, finalUrl: validated };
  }
  throw new Error('too_many_redirects');
}

function readTextBody(req, res, maxBytes, timeoutMs) {
  return new Promise((resolve) => {
    const chunks = [];
    let total = 0;
    let settled = false;

    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { req.destroy(); } catch (e) {}
      resolve(Buffer.concat(chunks, total));
    };

    const timer = setTimeout(finish, timeoutMs || REQUEST_TIMEOUT_MS);

    res.on('data', (chunk) => {
      const remaining = maxBytes - total;
      if (remaining <= 0) {
        finish();
        return;
      }
      const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
      chunks.push(slice);
      total += slice.length;
      if (total >= maxBytes) finish();
    });
    res.on('end', finish);
    res.on('error', finish);
  });
}

async function readIcyOrHlsMetadata(streamUrl) {
  const { req, res, finalUrl } = await openWithRedirects(
    streamUrl,
    { 'Icy-MetaData': '1' },
    REQUEST_TIMEOUT_MS
  );

  const status = res.statusCode || 0;
  if (status < 200 || status >= 300) {
    req.destroy();
    res.resume();
    return { nowPlaying: null, finalUrl };
  }

  const icyName = res.headers['icy-name'] ? decodeBufferSmart(Buffer.from(String(res.headers['icy-name']), 'latin1')) : '';
  const metaIntRaw = res.headers['icy-metaint'];
  const metaInt = metaIntRaw ? parseInt(String(metaIntRaw), 10) : 0;

  if (Number.isFinite(metaInt) && metaInt > 0 && metaInt <= MAX_STREAM_BYTES) {
    const title = await new Promise((resolve) => {
      let settled = false;
      let totalRead = 0;
      let bytesUntilMeta = metaInt;
      let readingMetaLen = false;
      let metaRemaining = 0;
      let metaChunks = [];
      let emptyMetaBlocks = 0;

      const finish = (val) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try { req.destroy(); } catch (e) {}
        resolve(val || '');
      };

      const timer = setTimeout(() => finish(''), REQUEST_TIMEOUT_MS);

      res.on('data', (chunk) => {
        if (settled) return;
        let offset = 0;
        totalRead += chunk.length;

        while (offset < chunk.length && !settled) {
          if (metaRemaining > 0) {
            const take = Math.min(metaRemaining, chunk.length - offset);
            metaChunks.push(chunk.subarray(offset, offset + take));
            offset += take;
            metaRemaining -= take;

            if (metaRemaining === 0) {
              const block = Buffer.concat(metaChunks);
              metaChunks = [];
              const extracted = extractStreamTitleFromIcyBlock(block);
              if (extracted) {
                finish(extracted);
                return;
              }
              emptyMetaBlocks += 1;
              if (emptyMetaBlocks >= 2) {
                finish('');
                return;
              }
              bytesUntilMeta = metaInt;
            }
          } else if (readingMetaLen) {
            const lenByte = chunk[offset];
            offset += 1;
            readingMetaLen = false;
            const metaLen = lenByte * 16;
            if (metaLen > 0) {
              metaRemaining = metaLen;
              metaChunks = [];
            } else {
              emptyMetaBlocks += 1;
              if (emptyMetaBlocks >= 2) {
                finish('');
                return;
              }
              bytesUntilMeta = metaInt;
            }
          } else {
            const skip = Math.min(bytesUntilMeta, chunk.length - offset);
            offset += skip;
            bytesUntilMeta -= skip;
            if (bytesUntilMeta === 0) {
              readingMetaLen = true;
            }
          }
        }

        if (!settled && totalRead >= MAX_STREAM_BYTES) {
          finish('');
        }
      });

      res.on('end', () => finish(''));
      res.on('error', () => finish(''));
    });

    return {
      nowPlaying: parseNowPlaying(title, 'icy', icyName),
      finalUrl,
      icyName
    };
  }

  // Check if this is an HLS playlist (.m3u8) with EXTINF track titles
  const contentType = String(res.headers['content-type'] || '').toLowerCase();
  const isM3u8 =
    finalUrl.pathname.toLowerCase().includes('.m3u8') ||
    contentType.includes('mpegurl');

  if (isM3u8) {
    const bodyBuf = await readTextBody(req, res, MAX_TEXT_BYTES, 3500);
    const playlist = decodeBufferSmart(bodyBuf);
    const hlsTitle = extractTitleFromHlsPlaylist(playlist);
    if (hlsTitle) {
      return { nowPlaying: parseNowPlaying(hlsTitle, 'hls', icyName), finalUrl, icyName };
    }
    // If master playlist, try first variant playlist once
    const variantLine = playlist
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => l && !l.startsWith('#') && l.toLowerCase().includes('.m3u8'));
    if (variantLine) {
      try {
        const variantUrl = new URL(variantLine, finalUrl).href;
        const vConn = await openWithRedirects(variantUrl, {}, 3000);
        if ((vConn.res.statusCode || 0) >= 200 && (vConn.res.statusCode || 0) < 300) {
          const vBuf = await readTextBody(vConn.req, vConn.res, MAX_TEXT_BYTES, 3000);
          const vTitle = extractTitleFromHlsPlaylist(decodeBufferSmart(vBuf));
          if (vTitle) {
            return { nowPlaying: parseNowPlaying(vTitle, 'hls', icyName), finalUrl, icyName };
          }
        } else {
          vConn.req.destroy();
          vConn.res.resume();
        }
      } catch (e) {
        // Ignore variant lookup errors
      }
    }
    return { nowPlaying: null, finalUrl, icyName };
  }

  req.destroy();
  res.resume();
  return { nowPlaying: null, finalUrl, icyName };
}

function extractTitleFromHlsPlaylist(text) {
  if (!text) return '';
  const lines = text.split(/\r?\n/);

  // 1) Look for EXT-X-DATERANGE SCTE35 / ICY title attributes
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (line.startsWith('#EXT-X-DATERANGE:')) {
      const m = line.match(/(?:X-TITLE|TITLE|ICY-TITLE)="([^"]+)"/i);
      if (m && m[1]) return m[1];
    }
  }

  // 2) Look for #EXTINF:<dur>,<title> (ignore generic segment names)
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (line.startsWith('#EXTINF:')) {
      const comma = line.indexOf(',');
      if (comma >= 0) {
        const title = line.slice(comma + 1).trim();
        if (title && !/^(segment|chunk|media|audio|live|no desc|title)?[-_\s\d]*$/i.test(title)) {
          return title;
        }
      }
    }
  }
  return '';
}

async function fetchStatusEndpoint(urlStr) {
  try {
    const { req, res } = await openWithRedirects(urlStr, {}, 2500);
    const status = res.statusCode || 0;
    if (status < 200 || status >= 300) {
      req.destroy();
      res.resume();
      return '';
    }
    const buf = await readTextBody(req, res, MAX_TEXT_BYTES, 2500);
    return decodeBufferSmart(buf);
  } catch (err) {
    return '';
  }
}

async function tryShoutcastIcecastFallback(finalUrl, icyName) {
  if (!finalUrl) return null;
  const origin = finalUrl.origin;
  const targetPath = finalUrl.pathname;

  // 1) Icecast /status-json.xsl
  const iceRaw = await fetchStatusEndpoint(origin + '/status-json.xsl');
  if (iceRaw && iceRaw.trim().startsWith('{')) {
    try {
      const data = JSON.parse(iceRaw);
      const sources = data && data.icestats && data.icestats.source;
      const list = Array.isArray(sources) ? sources : sources ? [sources] : [];
      if (list.length) {
        const matched =
          list.find((s) => s && typeof s.listenurl === 'string' && s.listenurl.includes(targetPath)) ||
          (list.length === 1 ? list[0] : null);
        if (matched) {
          const combined =
            matched.artist && matched.title
              ? matched.artist + ' - ' + matched.title
              : matched.title || matched.yp_currently_playing || '';
          const parsed = parseNowPlaying(combined, 'icecast', icyName);
          if (parsed) return parsed;
        }
      }
    } catch (e) {}
  }

  // 2) SHOUTcast v2 /stats?json=1
  const sc2Raw = await fetchStatusEndpoint(origin + '/stats?json=1');
  if (sc2Raw && sc2Raw.trim().startsWith('{')) {
    try {
      const data = JSON.parse(sc2Raw);
      if (data && data.songtitle) {
        const parsed = parseNowPlaying(data.songtitle, 'shoutcast', icyName);
        if (parsed) return parsed;
      }
    } catch (e) {}
  }

  // 3) SHOUTcast v1 /7.html
  const sc1Raw = await fetchStatusEndpoint(origin + '/7.html');
  if (sc1Raw) {
    const bodyMatch = sc1Raw.match(/<body[^>]*>([\s\S]*?)<\/body>/i);
    const content = (bodyMatch ? bodyMatch[1] : sc1Raw).trim();
    const parts = content.split(',');
    if (parts.length >= 7) {
      const songTitle = parts.slice(6).join(',').trim();
      const parsed = parseNowPlaying(songTitle, 'shoutcast', icyName);
      if (parsed) return parsed;
    }
  }

  return null;
}

module.exports = async function handler(req, res) {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'public, s-maxage=8, stale-while-revalidate=10');

  if (req.method !== 'GET') {
    res.statusCode = 405;
    res.end(JSON.stringify({ ok: false, error: 'method_not_allowed' }));
    return;
  }

  const rawUrl = req.query && typeof req.query.url === 'string'
    ? req.query.url.trim()
    : new URL(req.url, 'http://localhost').searchParams.get('url');

  if (!rawUrl || rawUrl.length > 1024) {
    res.statusCode = 400;
    res.end(JSON.stringify({ ok: false, error: 'missing_url' }));
    return;
  }

  try {
    const primary = await readIcyOrHlsMetadata(rawUrl);
    if (primary.nowPlaying) {
      res.statusCode = 200;
      res.end(JSON.stringify({ ok: true, nowPlaying: primary.nowPlaying }));
      return;
    }

    // Only attempt Icecast/SHOUTcast stats fallback for non-HLS audio streams
    const isHls = primary.finalUrl && primary.finalUrl.pathname.toLowerCase().includes('.m3u8');
    if (!isHls && primary.finalUrl) {
      const fallback = await tryShoutcastIcecastFallback(primary.finalUrl, primary.icyName);
      if (fallback) {
        res.statusCode = 200;
        res.end(JSON.stringify({ ok: true, nowPlaying: fallback }));
        return;
      }
    }

    res.statusCode = 200;
    res.end(JSON.stringify({ ok: true, nowPlaying: null }));
  } catch (err) {
    res.statusCode = 200;
    res.end(JSON.stringify({ ok: true, nowPlaying: null }));
  }
};

// Export internals for local unit testing
module.exports._internal = {
  isPrivateIp,
  decodeBufferSmart,
  extractStreamTitleFromIcyBlock,
  extractTitleFromHlsPlaylist,
  parseNowPlaying
};
