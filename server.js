const express = require('express');
const crypto = require('crypto');
const { execFile } = require('child_process');
const { Readable } = require('stream');

const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.json({ limit: '1mb' }));
app.use(express.static(__dirname));

const streamTokenStore = new Map();
const TOKEN_TTL_MS = 30 * 60 * 1000;

setInterval(() => {
  const now = Date.now();
  for (const [token, entry] of streamTokenStore.entries()) {
    if (now - entry.createdAt > TOKEN_TTL_MS) {
      streamTokenStore.delete(token);
    }
  }
}, 5 * 60 * 1000).unref();

const DESKTOP_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const MOBILE_UA =
  'com.zhiliaoapp.musically/2023501030 (Linux; U; Android 13; en_US; Pixel 7; Build/TD1A.220804.031; Cronet/58.0.2991.0)';

function isSafeExternalUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
    const host = parsed.hostname.toLowerCase();
    if (
      host === 'localhost' ||
      host === '0.0.0.0' ||
      host === '::1' ||
      host.startsWith('127.') ||
      host.startsWith('10.') ||
      host.startsWith('192.168.') ||
      host.startsWith('169.254.') ||
      /^172\.(1[6-9]|2\d|3[0-1])\./.test(host)
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

function isValidTikTokUrl(rawUrl) {
  try {
    const u = new URL(rawUrl.trim());
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return false;
    const host = u.hostname.toLowerCase();
    return (
      host === 'tiktok.com' ||
      host.endsWith('.tiktok.com') ||
      host === 'douyin.com' ||
      host.endsWith('.douyin.com')
    );
  } catch {
    return false;
  }
}

function issueDownloadToken(data) {
  const token = crypto.randomBytes(18).toString('hex');
  streamTokenStore.set(token, { ...data, createdAt: Date.now() });
  return token;
}

function mergeCookies(jar, setCookieHeaders) {
  if (!Array.isArray(setCookieHeaders)) return;
  for (const raw of setCookieHeaders) {
    const part = String(raw || '').split(';')[0].trim();
    const eqIdx = part.indexOf('=');
    if (eqIdx > 0) jar.set(part.slice(0, eqIdx).trim(), part.slice(eqIdx + 1).trim());
  }
}

function cookieHeaderFromJar(jar) {
  if (!jar || jar.size === 0) return '';
  return Array.from(jar.entries()).map(([k, v]) => `${k}=${v}`).join('; ');
}

async function fetchWithTimeout(url, options = {}, timeoutMs = 10000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: ctrl.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function resolveCanonicalTikTokUrl(inputUrl, cookieJar) {
  let current = inputUrl.trim();
  for (let hop = 0; hop < 5; hop++) {
    const res = await fetchWithTimeout(
      current,
      {
        method: 'GET',
        redirect: 'manual',
        headers: {
          'User-Agent': DESKTOP_UA,
          Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'Accept-Language': 'en-US,en;q=0.9',
          ...(cookieJar.size ? { Cookie: cookieHeaderFromJar(cookieJar) } : {})
        }
      },
      8000
    );

    if (typeof res.headers.getSetCookie === 'function') {
      mergeCookies(cookieJar, res.headers.getSetCookie());
    }

    const loc = res.headers.get('location');
    if (res.status >= 300 && res.status < 400 && loc) {
      current = new URL(loc, current).toString();
      continue;
    }

    const html = res.ok ? await res.text() : '';
    return { finalUrl: current, html };
  }
  return { finalUrl: current, html: '' };
}

function extractVideoId(urlStr) {
  const match =
    String(urlStr).match(/\/(?:video|photo|v)\/(\d{10,25})/) ||
    String(urlStr).match(/[?&]item_id=(\d{10,25})/);
  return match ? match[1] : null;
}

/* ============================================================================
   PURE JS ISO-BMFF (MP4) HEADER PARSER
   ============================================================================ */
function readAscii(buf, offset, len) {
  return buf.toString('ascii', offset, offset + len);
}

function readUInt64AsNumber(buf, offset) {
  return buf.readUInt32BE(offset) * 4294967296 + buf.readUInt32BE(offset + 4);
}

function parseBoxes(buf, start, end) {
  const boxes = [];
  let pos = start;
  while (pos + 8 <= end) {
    let size = buf.readUInt32BE(pos);
    const type = readAscii(buf, pos + 4, 4);
    let hdrLen = 8;

    if (size === 1) {
      if (pos + 16 > end) break;
      size = readUInt64AsNumber(buf, pos + 8);
      hdrLen = 16;
    } else if (size === 0) {
      size = end - pos;
    }

    if (size < hdrLen) break;
    const boxEnd = pos + size;
    boxes.push({
      type,
      start: pos,
      payloadStart: pos + hdrLen,
      end: Math.min(boxEnd, end),
      complete: boxEnd <= end
    });
    if (boxEnd > end) break;
    pos = boxEnd;
  }
  return boxes;
}

function findBoxesRecursive(buf, start, end, targetType, out = []) {
  const containers = new Set(['moov', 'trak', 'mdia', 'minf', 'stbl', 'edts', 'udta']);
  for (const box of parseBoxes(buf, start, end)) {
    if (box.type === targetType) out.push(box);
    if (containers.has(box.type) && box.complete) {
      findBoxesRecursive(buf, box.payloadStart, box.end, targetType, out);
    }
  }
  return out;
}

function parseMp4MetadataFromBuffer(buf) {
  const result = { width: 0, height: 0, fps: 0, durationSec: 0, codec: '' };
  if (!buf || buf.length < 16) return result;
  const topBoxes = parseBoxes(buf, 0, buf.length);
  const moovBox = topBoxes.find((b) => b.type === 'moov' && b.complete);
  if (!moovBox) return result;

  const mvhdBoxes = findBoxesRecursive(buf, moovBox.payloadStart, moovBox.end, 'mvhd');
  if (mvhdBoxes.length) {
    const p = mvhdBoxes[0].payloadStart;
    if (p + 20 <= mvhdBoxes[0].end) {
      const version = buf[p];
      if (version === 0 && p + 20 <= mvhdBoxes[0].end) {
        const timescale = buf.readUInt32BE(p + 12);
        const duration = buf.readUInt32BE(p + 16);
        if (timescale > 0 && duration > 0) result.durationSec = duration / timescale;
      } else if (version === 1 && p + 32 <= mvhdBoxes[0].end) {
        const timescale = buf.readUInt32BE(p + 20);
        const duration = readUInt64AsNumber(buf, p + 24);
        if (timescale > 0 && duration > 0) result.durationSec = duration / timescale;
      }
    }
  }

  const trakBoxes = findBoxesRecursive(buf, moovBox.payloadStart, moovBox.end, 'trak');
  for (const trak of trakBoxes) {
    const hdlrBoxes = findBoxesRecursive(buf, trak.payloadStart, trak.end, 'hdlr');
    const isVideoTrack = hdlrBoxes.some(
      (h) => h.payloadStart + 12 <= h.end && readAscii(buf, h.payloadStart + 8, 4) === 'vide'
    );
    if (!isVideoTrack) continue;

    const tkhdBoxes = findBoxesRecursive(buf, trak.payloadStart, trak.end, 'tkhd');
    if (tkhdBoxes.length) {
      const p = tkhdBoxes[0].payloadStart;
      const version = buf[p];
      const wOffset = version === 1 ? p + 88 : p + 76;
      if (wOffset + 8 <= tkhdBoxes[0].end) {
        const w = Math.round(buf.readUInt32BE(wOffset) / 65536);
        const h = Math.round(buf.readUInt32BE(wOffset + 4) / 65536);
        if (w > 0 && h > 0) {
          result.width = w;
          result.height = h;
        }
      }
    }

    const stsdBoxes = findBoxesRecursive(buf, trak.payloadStart, trak.end, 'stsd');
    if (stsdBoxes.length && stsdBoxes[0].payloadStart + 44 <= stsdBoxes[0].end) {
      const p = stsdBoxes[0].payloadStart;
      const rawCodec = readAscii(buf, p + 12, 4).toLowerCase();
      if (rawCodec.startsWith('avc')) result.codec = 'h264';
      else if (rawCodec.startsWith('hvc') || rawCodec.startsWith('hev')) result.codec = 'h265';
      else if (rawCodec.startsWith('vp09')) result.codec = 'vp9';
      else if (rawCodec.startsWith('av01')) result.codec = 'av1';
      else result.codec = rawCodec;

      if (!result.width || !result.height) {
        const codedW = buf.readUInt16BE(p + 40);
        const codedH = buf.readUInt16BE(p + 42);
        if (codedW > 0 && codedH > 0) {
          result.width = codedW;
          result.height = codedH;
        }
      }
    }

    let mediaTimescale = 0;
    const mdhdBoxes = findBoxesRecursive(buf, trak.payloadStart, trak.end, 'mdhd');
    if (mdhdBoxes.length) {
      const p = mdhdBoxes[0].payloadStart;
      const version = buf[p];
      if (version === 0 && p + 20 <= mdhdBoxes[0].end) {
        mediaTimescale = buf.readUInt32BE(p + 12);
        const dur = buf.readUInt32BE(p + 16);
        if (!result.durationSec && mediaTimescale > 0 && dur > 0) result.durationSec = dur / mediaTimescale;
      } else if (version === 1 && p + 32 <= mdhdBoxes[0].end) {
        mediaTimescale = buf.readUInt32BE(p + 20);
        const dur = readUInt64AsNumber(buf, p + 24);
        if (!result.durationSec && mediaTimescale > 0 && dur > 0) result.durationSec = dur / mediaTimescale;
      }
    }

    const sttsBoxes = findBoxesRecursive(buf, trak.payloadStart, trak.end, 'stts');
    if (sttsBoxes.length && mediaTimescale > 0 && sttsBoxes[0].payloadStart + 8 <= sttsBoxes[0].end) {
      const p = sttsBoxes[0].payloadStart;
      const entryCount = Math.min(buf.readUInt32BE(p + 4), 4096);
      let totalSamples = 0;
      let totalTicks = 0;
      let entryPos = p + 8;
      for (let i = 0; i < entryCount && entryPos + 8 <= sttsBoxes[0].end; i++) {
        const count = buf.readUInt32BE(entryPos);
        const delta = buf.readUInt32BE(entryPos + 4);
        totalSamples += count;
        totalTicks += count * delta;
        entryPos += 8;
      }
      if (totalSamples > 0 && totalTicks > 0) {
        const rawFps = (totalSamples * mediaTimescale) / totalTicks;
        if (rawFps > 1 && rawFps <= 240) result.fps = Math.round(rawFps * 100) / 100;
      }
    }
    break;
  }

  return result;
}

function parseTotalSizeFromContentRange(headerVal) {
  if (!headerVal) return 0;
  const m = String(headerVal).match(/\/(\d+)$/);
  return m ? Number(m[1]) || 0 : 0;
}

async function probeMp4Stream(url, headers = {}, fallbackDuration = 0) {
  const info = {
    url,
    fileSize: 0,
    width: 0,
    height: 0,
    fps: 0,
    bitrate: 0,
    codec: '',
    durationSec: fallbackDuration || 0,
    mimeType: 'video/mp4',
    reachable: false
  };

  if (!url || !isSafeExternalUrl(url)) return info;

  try {
    const headChunkRes = await fetchWithTimeout(
      url,
      {
        method: 'GET',
        headers: { 'User-Agent': DESKTOP_UA, Range: 'bytes=0-262143', ...headers }
      },
      9000
    );

    if (!headChunkRes.ok && headChunkRes.status !== 206) return info;

    info.reachable = true;
    info.mimeType = headChunkRes.headers.get('content-type') || 'video/mp4';

    const contentRange = headChunkRes.headers.get('content-range');
    const contentLength = Number(headChunkRes.headers.get('content-length')) || 0;
    info.fileSize =
      parseTotalSizeFromContentRange(contentRange) || (headChunkRes.status === 200 ? contentLength : 0);

    const headBuf = Buffer.from(await headChunkRes.arrayBuffer());
    if (!info.fileSize && headChunkRes.status === 200) info.fileSize = headBuf.length;

    let parsed = parseMp4MetadataFromBuffer(headBuf);

    if ((!parsed.width || !parsed.height) && info.fileSize > headBuf.length) {
      const tailStart = Math.max(0, info.fileSize - 393216);
      const tailRes = await fetchWithTimeout(
        url,
        {
          method: 'GET',
          headers: {
            'User-Agent': DESKTOP_UA,
            Range: `bytes=${tailStart}-${info.fileSize - 1}`,
            ...headers
          }
        },
        9000
      );

      if (tailRes.ok || tailRes.status === 206) {
        const tailBuf = Buffer.from(await tailRes.arrayBuffer());
        const moovIdx = tailBuf.indexOf(Buffer.from('moov'));
        if (moovIdx >= 4) {
          const tailParsed = parseMp4MetadataFromBuffer(tailBuf.subarray(moovIdx - 4));
          if (tailParsed.width && tailParsed.height) parsed = tailParsed;
        }
      }
    }

    info.width = parsed.width || 0;
    info.height = parsed.height || 0;
    info.fps = parsed.fps || 0;
    info.codec = parsed.codec || '';
    if (parsed.durationSec > 0) info.durationSec = parsed.durationSec;
    if (info.fileSize > 0 && info.durationSec > 0) {
      info.bitrate = Math.round((info.fileSize * 8) / info.durationSec);
    }
  } catch {}

  return info;
}

/* ============================================================================
   PROVIDER 0: YT-DLP EXTRACTOR (Full TikTok Rendition Ladder: 1080p/2K/4K/60fps)
   ============================================================================ */
function extractFromYtDlp(inputUrl) {
  return new Promise((resolve) => {
    execFile(
      'yt-dlp',
      ['--dump-single-json', '--no-warnings', '--no-playlist', '--socket-timeout', '10', inputUrl],
      { timeout: 14000, maxBuffer: 10 * 1024 * 1024 },
      (err, stdout) => {
        if (err || !stdout) return resolve({ meta: null, candidates: [] });
        try {
          const d = JSON.parse(stdout);
          const durationSec = Number(d.duration) || 0;
          const formats = Array.isArray(d.formats) ? d.formats : [];
          const candidates = [];

          for (const f of formats) {
            if (!f.url || !f.vcodec || f.vcodec === 'none') continue;
            // Must include audio+video (muxed) and must NOT be watermarked
            if (f.acodec === 'none') continue;
            const fid = String(f.format_id || '').toLowerCase();
            const fnote = String(f.format_note || '').toLowerCase();
            if (fid === 'download' || fnote.includes('watermark')) continue;

            const rawCodec = String(f.vcodec || '').toLowerCase();
            const codec =
              rawCodec.includes('hev') || rawCodec.includes('hvc') || rawCodec.includes('bytevc1')
                ? 'h265'
                : 'h264';

            const headers = { ...(f.http_headers || {}) };
            if (f.cookies) headers.Cookie = f.cookies;

            candidates.push({
              url: f.url,
              headers,
              source: 'ytdlp',
              tierHint: 'variant',
              gearName: f.format_id || '',
              qualityType: 0,
              width: Number(f.width) || 0,
              height: Number(f.height) || 0,
              bitrate: f.tbr ? Math.round(Number(f.tbr) * 1000) : f.vbr ? Math.round(Number(f.vbr) * 1000) : 0,
              fps: Number(f.fps) || 0,
              fileSize: Number(f.filesize || f.filesize_approx) || 0,
              codec,
              durationSec
            });
          }

          const audioFmt = formats.find((f) => f.url && (!f.vcodec || f.vcodec === 'none') && f.acodec && f.acodec !== 'none');

          resolve({
            meta: {
              id: String(d.id || 'tiktok'),
              title: d.description || d.title || 'TikTok Video',
              cover: d.thumbnail || '',
              durationSec,
              playCount: Number(d.view_count) || 0,
              diggCount: Number(d.like_count) || 0,
              author: {
                uniqueId: d.uploader_id || d.uploader || 'creator',
                nickname: d.creator || d.uploader || 'creator',
                avatar: ''
              },
              audioUrl: audioFmt?.url || '',
              audioHeaders: audioFmt?.http_headers || {}
            },
            candidates
          });
        } catch {
          resolve({ meta: null, candidates: [] });
        }
      }
    );
  });
}

/* ============================================================================
   PROVIDER 1: TIKTOK WEB REHYDRATION
   ============================================================================ */
async function extractFromTikTokWeb(canonicalUrl, html, cookieJar) {
  const candidates = [];
  let meta = null;

  const parseJsonIsland = (sourceHtml) => {
    const universalMatch = sourceHtml.match(
      /<script[^>]+id=["']__UNIVERSAL_DATA_FOR_REHYDRATION__["'][^>]*>([\s\S]*?)<\/script>/i
    );
    if (universalMatch) {
      try {
        const parsed = JSON.parse(universalMatch[1]);
        const item = parsed?.__DEFAULT_SCOPE__?.['webapp.video-detail']?.itemInfo?.itemStruct;
        if (item) return item;
      } catch {}
    }

    const sigiMatch = sourceHtml.match(/<script[^>]+id=["']SIGI_STATE["'][^>]*>([\s\S]*?)<\/script>/i);
    if (sigiMatch) {
      try {
        const parsed = JSON.parse(sigiMatch[1]);
        const itemModule = parsed?.ItemModule;
        if (itemModule && typeof itemModule === 'object') {
          const firstKey = Object.keys(itemModule)[0];
          if (firstKey) return itemModule[firstKey];
        }
      } catch {}
    }
    return null;
  };

  let item = html ? parseJsonIsland(html) : null;

  if (!item) {
    const vid = extractVideoId(canonicalUrl);
    if (vid) {
      try {
        const fallbackRes = await fetchWithTimeout(
          `https://www.tiktok.com/@i/video/${vid}`,
          {
            headers: {
              'User-Agent': DESKTOP_UA,
              Accept: 'text/html,application/xhtml+xml',
              ...(cookieJar.size ? { Cookie: cookieHeaderFromJar(cookieJar) } : {})
            }
          },
          8000
        );
        if (typeof fallbackRes.headers.getSetCookie === 'function') {
          mergeCookies(cookieJar, fallbackRes.headers.getSetCookie());
        }
        if (fallbackRes.ok) item = parseJsonIsland(await fallbackRes.text());
      } catch {}
    }
  }

  if (!item) return { meta: null, candidates: [], isSlideshow: false };
  if (item.imagePost && Array.isArray(item.imagePost.images) && item.imagePost.images.length > 0 && !item.video?.playAddr) {
    return { meta: null, candidates: [], isSlideshow: true };
  }

  const video = item.video || {};
  const cookieHeader = cookieHeaderFromJar(cookieJar);
  const reqHeaders = {
    Referer: 'https://www.tiktok.com/',
    ...(cookieHeader ? { Cookie: cookieHeader } : {})
  };

  meta = {
    id: item.id || extractVideoId(canonicalUrl) || 'tiktok',
    title: item.desc || 'TikTok Video',
    cover: video.originCover || video.cover || '',
    durationSec: Number(video.duration) || 0,
    playCount: Number(item.stats?.playCount) || 0,
    diggCount: Number(item.stats?.diggCount) || 0,
    author: {
      uniqueId: item.author?.uniqueId || 'creator',
      nickname: item.author?.nickname || item.author?.uniqueId || 'creator',
      avatar: item.author?.avatarThumb || item.author?.avatarMedium || ''
    },
    audioUrl: item.music?.playUrl || '',
    audioTitle: item.music?.title || '',
    audioHeaders: reqHeaders
  };

  const bitrateList = Array.isArray(video.bitrateInfo) ? video.bitrateInfo : [];
  for (const b of bitrateList) {
    const playAddr = b?.PlayAddr || {};
    const urls = Array.isArray(playAddr.UrlList) ? playAddr.UrlList : [];
    const directUrl = urls.find((u) => typeof u === 'string' && u.startsWith('http'));
    if (!directUrl) continue;

    candidates.push({
      url: directUrl,
      headers: reqHeaders,
      source: 'tiktok-web',
      tierHint: 'variant',
      gearName: b.GearName || '',
      qualityType: Number(b.QualityType) || 0,
      width: Number(playAddr.Width) || Number(video.width) || 0,
      height: Number(playAddr.Height) || Number(video.height) || 0,
      bitrate: Number(b.Bitrate) || 0,
      fps: Number(b.BitrateFPS) || 0,
      fileSize: Number(playAddr.DataSize) || 0,
      codec: String(b.CodecType || '').toLowerCase(),
      durationSec: meta.durationSec
    });
  }

  const mainUrl =
    video.PlayAddrStruct?.UrlList?.find((u) => typeof u === 'string' && u.startsWith('http')) ||
    (typeof video.playAddr === 'string' && video.playAddr.startsWith('http') ? video.playAddr : '');

  if (mainUrl) {
    candidates.push({
      url: mainUrl,
      headers: reqHeaders,
      source: 'tiktok-web-main',
      tierHint: 'standard',
      gearName: 'playAddr',
      qualityType: 0,
      width: Number(video.PlayAddrStruct?.Width) || Number(video.width) || 0,
      height: Number(video.PlayAddrStruct?.Height) || Number(video.height) || 0,
      bitrate: Number(video.bitrate) || 0,
      fps: 0,
      fileSize: Number(video.PlayAddrStruct?.DataSize) || 0,
      codec: String(video.codecType || '').toLowerCase(),
      durationSec: meta.durationSec
    });
  }

  return { meta, candidates, isSlideshow: false };
}

/* ============================================================================
   PROVIDER 2: TIKTOK MOBILE FEED API
   ============================================================================ */
async function extractFromMobileFeed(videoId) {
  if (!videoId) return { meta: null, candidates: [] };
  const candidates = [];
  let meta = null;

  try {
    const res = await fetchWithTimeout(
      `https://api16-normal-c-useast1a.tiktokv.com/aweme/v1/feed/?aweme_id=${encodeURIComponent(videoId)}`,
      { headers: { 'User-Agent': MOBILE_UA, Accept: 'application/json' } },
      7500
    );

    if (!res.ok) return { meta: null, candidates: [] };
    const json = await res.json();
    const aweme = Array.isArray(json?.aweme_list)
      ? json.aweme_list.find((a) => String(a?.aweme_id) === String(videoId)) || json.aweme_list[0]
      : null;

    if (!aweme || !aweme.video) return { meta: null, candidates: [] };
    const v = aweme.video;
    const durationSec = v.duration ? Number(v.duration) / 1000 : 0;

    meta = {
      id: String(aweme.aweme_id || videoId),
      title: aweme.desc || 'TikTok Video',
      cover: v.origin_cover?.url_list?.[0] || v.cover?.url_list?.[0] || '',
      durationSec,
      playCount: Number(aweme.statistics?.play_count) || 0,
      diggCount: Number(aweme.statistics?.digg_count) || 0,
      author: {
        uniqueId: aweme.author?.unique_id || 'creator',
        nickname: aweme.author?.nickname || 'creator',
        avatar: aweme.author?.avatar_thumb?.url_list?.[0] || ''
      },
      audioUrl: aweme.music?.play_url?.url_list?.[0] || '',
      audioTitle: aweme.music?.title || '',
      audioHeaders: {}
    };

    const bitRates = Array.isArray(v.bit_rate) ? v.bit_rate : [];
    for (const br of bitRates) {
      const pa = br?.play_addr || {};
      const url = pa.url_list?.find((u) => typeof u === 'string' && u.startsWith('http'));
      if (!url) continue;

      candidates.push({
        url,
        headers: { 'User-Agent': MOBILE_UA },
        source: 'tiktok-feed',
        tierHint: 'variant',
        gearName: br.gear_name || '',
        qualityType: Number(br.quality_type) || 0,
        width: Number(pa.width) || Number(v.width) || 0,
        height: Number(pa.height) || Number(v.height) || 0,
        bitrate: Number(br.bit_rate) || 0,
        fps: Number(br.FPS) || 0,
        fileSize: Number(pa.data_size) || 0,
        codec: br.is_bytevc1 === 1 ? 'h265' : 'h264',
        durationSec
      });
    }

    const stdUrl = v.play_addr?.url_list?.find((u) => typeof u === 'string' && u.startsWith('http'));
    if (stdUrl) {
      candidates.push({
        url: stdUrl,
        headers: { 'User-Agent': MOBILE_UA },
        source: 'tiktok-feed-play',
        tierHint: 'standard',
        gearName: 'play_addr',
        qualityType: 0,
        width: Number(v.play_addr?.width) || Number(v.width) || 0,
        height: Number(v.play_addr?.height) || Number(v.height) || 0,
        bitrate: 0,
        fps: 0,
        fileSize: Number(v.play_addr?.data_size) || 0,
        codec: 'h264',
        durationSec
      });
    }
  } catch {}

  return { meta, candidates };
}

/* ============================================================================
   PROVIDER 3: TIKWM API (hd=1)
   ============================================================================ */
async function extractFromTikWM(inputUrl) {
  const candidates = [];
  let meta = null;
  let isSlideshow = false;

  const res = await fetchWithTimeout(
    'https://www.tikwm.com/api/',
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'User-Agent': DESKTOP_UA
      },
      body: new URLSearchParams({ url: inputUrl, hd: '1' }).toString()
    },
    10000
  );

  if (!res.ok) throw new Error(`Media provider returned HTTP ${res.status}`);

  const json = await res.json();
  if (json.code !== 0 || !json.data) {
    throw new Error(json.msg || 'Could not retrieve TikTok video. Make sure the video is public.');
  }

  const d = json.data;
  if (Array.isArray(d.images) && d.images.length > 0 && !d.play && !d.hdplay) isSlideshow = true;

  const durationSec = Number(d.duration) || 0;
  meta = {
    id: String(d.id || 'tiktok'),
    title: d.title || 'TikTok Video',
    cover: d.origin_cover || d.cover || '',
    durationSec,
    playCount: Number(d.play_count) || 0,
    diggCount: Number(d.digg_count) || 0,
    author: {
      uniqueId: d.author?.unique_id || 'creator',
      nickname: d.author?.nickname || d.author?.unique_id || 'creator',
      avatar: d.author?.avatar || ''
    },
    audioUrl: d.music || d.music_info?.play || '',
    audioTitle: d.music_info?.title || '',
    audioHeaders: {}
  };

  if (d.play) {
    candidates.push({
      url: d.play,
      headers: {},
      source: 'tikwm-standard',
      tierHint: 'standard',
      gearName: 'tikwm_play',
      qualityType: 0,
      width: 0,
      height: 0,
      bitrate: 0,
      fps: 0,
      fileSize: Number(d.size) || 0,
      codec: '',
      durationSec
    });
  }

  if (d.hdplay) {
    candidates.push({
      url: d.hdplay,
      headers: {},
      source: 'tikwm-hd',
      tierHint: 'hd-candidate',
      gearName: 'tikwm_hdplay',
      qualityType: 0,
      width: 0,
      height: 0,
      bitrate: 0,
      fps: 0,
      fileSize: Number(d.hd_size) || 0,
      codec: '',
      durationSec
    });
  }

  return { meta, candidates, isSlideshow };
}

/* ============================================================================
   QUALITY VALIDATION & DEDUPLICATION
   ============================================================================ */
function buildResolutionTierLabel(width, height) {
  const shortSide = width > 0 && height > 0 ? Math.min(width, height) : 0;
  if (shortSide >= 2160) return '4K (2160p)';
  if (shortSide >= 1440) return '2K (1440p)';
  if (shortSide >= 1080) return '1080p HD';
  if (shortSide >= 720) return '720p HD';
  if (shortSide > 0) return `${shortSide}p`;
  return 'Standard';
}

function qualityScore(v) {
  const shortSide = v.width > 0 && v.height > 0 ? Math.min(v.width, v.height) : 0;
  const area = v.width * v.height;
  return [shortSide, area, v.bitrate || 0, v.fps || 0, v.fileSize || 0];
}

function compareScores(a, b) {
  const sa = qualityScore(a);
  const sb = qualityScore(b);
  for (let i = 0; i < sa.length; i++) {
    if (sa[i] !== sb[i]) return sa[i] - sb[i];
  }
  return 0;
}

function deduplicateVariants(variants) {
  const byUrl = new Map();
  for (const v of variants) {
    if (!v.url || !v.reachable) continue;
    if (!byUrl.has(v.url)) {
      byUrl.set(v.url, v);
    } else {
      const existing = byUrl.get(v.url);
      byUrl.set(v.url, {
        ...existing,
        width: existing.width || v.width,
        height: existing.height || v.height,
        bitrate: Math.max(existing.bitrate || 0, v.bitrate || 0),
        fps: Math.max(existing.fps || 0, v.fps || 0),
        fileSize: Math.max(existing.fileSize || 0, v.fileSize || 0),
        codec: existing.codec || v.codec
      });
    }
  }

  const unique = [];
  const sigSet = new Set();
  for (const v of byUrl.values()) {
    if (v.width > 0 && v.height > 0 && v.fileSize > 0) {
      const sig = `${v.width}x${v.height}:${v.fileSize}:${v.codec || ''}`;
      if (sigSet.has(sig)) continue;
      sigSet.add(sig);
    }
    unique.push(v);
  }
  return unique;
}

function isGenuinelyBetterThanStandard(hdCandidate, stdStream) {
  if (!hdCandidate || !stdStream) return false;
  if (hdCandidate.url === stdStream.url) return false;

  const hdShort = hdCandidate.width > 0 && hdCandidate.height > 0 ? Math.min(hdCandidate.width, hdCandidate.height) : 0;
  const stdShort = stdStream.width > 0 && stdStream.height > 0 ? Math.min(stdStream.width, stdStream.height) : 0;

  if (
    hdShort > 0 &&
    stdShort > 0 &&
    hdShort === stdShort &&
    hdCandidate.fileSize > 0 &&
    stdStream.fileSize > 0 &&
    Math.abs(hdCandidate.fileSize - stdStream.fileSize) <= 1024 &&
    Math.abs((hdCandidate.bitrate || 0) - (stdStream.bitrate || 0)) <= 10000
  ) {
    return false;
  }

  if (hdShort > 0 && stdShort > 0 && hdShort > stdShort && hdShort >= 720) return true;

  if (hdShort >= 720 && hdShort === stdShort) {
    const bitrateBetter =
      hdCandidate.bitrate > 0 && stdStream.bitrate > 0 && hdCandidate.bitrate >= stdStream.bitrate * 1.15;
    const sizeBetter =
      hdCandidate.fileSize > 0 && stdStream.fileSize > 0 && hdCandidate.fileSize >= stdStream.fileSize * 1.15;
    const fpsBetter =
      hdCandidate.fps > 0 && stdStream.fps > 0 && hdCandidate.fps >= stdStream.fps + 10 && hdCandidate.fileSize >= stdStream.fileSize;
    if (bitrateBetter || sizeBetter || fpsBetter) return true;
  }

  if ((hdShort === 0 || stdShort === 0) && hdCandidate.fileSize > 0 && stdStream.fileSize > 0) {
    if (hdShort > 0 && hdShort < 720) return false;
    return hdCandidate.fileSize >= stdStream.fileSize * 1.2;
  }

  return false;
}

app.post('/api/extract', async (req, res) => {
  try {
    const inputUrl = String(req.body?.url || req.query?.url || '').trim();
    if (!inputUrl || !isValidTikTokUrl(inputUrl)) {
      return res.status(400).json({ ok: false, error: 'Please provide a valid public TikTok video URL.' });
    }

    const cookieJar = new Map();
    const { finalUrl, html } = await resolveCanonicalTikTokUrl(inputUrl, cookieJar).catch(() => ({
      finalUrl: inputUrl,
      html: ''
    }));
    const videoId = extractVideoId(finalUrl) || extractVideoId(inputUrl);

    const [ytdlpSettled, webSettled, feedSettled, tikwmSettled] = await Promise.allSettled([
      extractFromYtDlp(finalUrl),
      extractFromTikTokWeb(finalUrl, html, cookieJar),
      extractFromMobileFeed(videoId),
      extractFromTikWM(finalUrl)
    ]);

    const ytdlpRes = ytdlpSettled.status === 'fulfilled' ? ytdlpSettled.value : { meta: null, candidates: [] };
    const webRes = webSettled.status === 'fulfilled' ? webSettled.value : { meta: null, candidates: [], isSlideshow: false };
    const feedRes = feedSettled.status === 'fulfilled' ? feedSettled.value : { meta: null, candidates: [] };
    const tikwmRes = tikwmSettled.status === 'fulfilled' ? tikwmSettled.value : { meta: null, candidates: [], isSlideshow: false };

    const totalCandidatesCount =
      ytdlpRes.candidates.length +
      webRes.candidates.length +
      feedRes.candidates.length +
      tikwmRes.candidates.length;

    if ((webRes.isSlideshow || tikwmRes.isSlideshow) && totalCandidatesCount === 0) {
      return res.status(422).json({
        ok: false,
        error: 'This post is a photo slideshow without a video stream.'
      });
    }

    const mergedMeta = {
      id: webRes.meta?.id || tikwmRes.meta?.id || ytdlpRes.meta?.id || feedRes.meta?.id || videoId || 'tiktok',
      title: webRes.meta?.title || tikwmRes.meta?.title || ytdlpRes.meta?.title || feedRes.meta?.title || 'TikTok Video',
      cover: webRes.meta?.cover || tikwmRes.meta?.cover || ytdlpRes.meta?.cover || feedRes.meta?.cover || '',
      durationSec: webRes.meta?.durationSec || tikwmRes.meta?.durationSec || ytdlpRes.meta?.durationSec || feedRes.meta?.durationSec || 0,
      playCount: webRes.meta?.playCount || tikwmRes.meta?.playCount || ytdlpRes.meta?.playCount || feedRes.meta?.playCount || 0,
      diggCount: webRes.meta?.diggCount || tikwmRes.meta?.diggCount || ytdlpRes.meta?.diggCount || feedRes.meta?.diggCount || 0,
      author: {
        uniqueId: webRes.meta?.author?.uniqueId || tikwmRes.meta?.author?.uniqueId || ytdlpRes.meta?.author?.uniqueId || feedRes.meta?.author?.uniqueId || 'creator',
        nickname: webRes.meta?.author?.nickname || tikwmRes.meta?.author?.nickname || ytdlpRes.meta?.author?.nickname || feedRes.meta?.author?.nickname || 'creator',
        avatar: webRes.meta?.author?.avatar || tikwmRes.meta?.author?.avatar || feedRes.meta?.author?.avatar || ''
      }
    };

    const rawCandidates = [
      ...ytdlpRes.candidates,
      ...webRes.candidates,
      ...feedRes.candidates,
      ...tikwmRes.candidates
    ];

    if (rawCandidates.length === 0) {
      const errMsg =
        tikwmSettled.status === 'rejected'
          ? tikwmSettled.reason?.message
          : 'Could not retrieve public video streams for this link.';
      return res.status(404).json({ ok: false, error: errMsg });
    }

    const probedCandidates = await Promise.all(
      rawCandidates.map(async (c) => {
        const probed = await probeMp4Stream(c.url, c.headers, c.durationSec || mergedMeta.durationSec);
        const width = probed.width || c.width || 0;
        const height = probed.height || c.height || 0;
        const fileSize = probed.fileSize || c.fileSize || 0;
        const durationSec = probed.durationSec || c.durationSec || mergedMeta.durationSec || 0;
        const bitrate =
          probed.bitrate ||
          c.bitrate ||
          (fileSize > 0 && durationSec > 0 ? Math.round((fileSize * 8) / durationSec) : 0);
        const fps = probed.fps || c.fps || 0;
        const codec = probed.codec || c.codec || '';

        return {
          ...c,
          width,
          height,
          shortSide: width > 0 && height > 0 ? Math.min(width, height) : 0,
          resolution: width > 0 && height > 0 ? `${width}×${height}` : '',
          qualityLabel: buildResolutionTierLabel(width, height),
          bitrate,
          fps,
          fileSize,
          durationSec,
          codec,
          format: 'mp4',
          reachable: probed.reachable
        };
      })
    );

    const uniqueVariants = deduplicateVariants(probedCandidates);
    if (uniqueVariants.length === 0) {
      return res.status(502).json({
        ok: false,
        error: 'Upstream media streams were unreachable or blocked.'
      });
    }

    const sortedBestFirst = [...uniqueVariants].sort((a, b) => compareScores(b, a));

    let standardStream =
      uniqueVariants.find((v) => v.source === 'tikwm-standard') ||
      uniqueVariants.find((v) => v.tierHint === 'standard') ||
      sortedBestFirst[sortedBestFirst.length - 1];

    if (
      sortedBestFirst.length > 1 &&
      standardStream.url === sortedBestFirst[0].url &&
      standardStream.source !== 'tikwm-standard'
    ) {
      const lowerClean = sortedBestFirst.find(
        (v) => v.url !== sortedBestFirst[0].url && v.shortSide > 0 && v.shortSide <= 720
      );
      if (lowerClean) standardStream = lowerClean;
    }

    const bestCandidate = sortedBestFirst[0];
    const hdAvailable = isGenuinelyBetterThanStandard(bestCandidate, standardStream);
    const hdStream = hdAvailable ? bestCandidate : null;

    const audioSource = [
      { url: webRes.meta?.audioUrl, headers: webRes.meta?.audioHeaders || {} },
      { url: tikwmRes.meta?.audioUrl, headers: {} },
      { url: ytdlpRes.meta?.audioUrl, headers: ytdlpRes.meta?.audioHeaders || {} },
      { url: feedRes.meta?.audioUrl, headers: {} }
    ].find((a) => a.url && isSafeExternalUrl(a.url));

    let audioInfo = null;
    if (audioSource) {
      let audioSize = 0;
      let audioMime = 'audio/mpeg';
      try {
        const aHead = await fetchWithTimeout(
          audioSource.url,
          { method: 'HEAD', headers: { 'User-Agent': DESKTOP_UA, ...audioSource.headers } },
          6000
        );
        if (aHead.ok) {
          audioSize = Number(aHead.headers.get('content-length')) || 0;
          audioMime = aHead.headers.get('content-type') || audioMime;
        }
      } catch {}

      const isM4a = audioMime.includes('mp4') || audioMime.includes('aac') || /\.m4a(\?|$)/i.test(audioSource.url);
      const ext = isM4a ? 'm4a' : 'mp3';
      const audioFilename = `TikTok_${mergedMeta.id}_Audio.${ext}`;
      const audioToken = issueDownloadToken({
        url: audioSource.url,
        headers: audioSource.headers,
        filename: audioFilename,
        mimeType: audioMime,
        fileSize: audioSize
      });

      audioInfo = {
        format: ext,
        mimeType: audioMime,
        fileSize: audioSize,
        title: webRes.meta?.audioTitle || tikwmRes.meta?.audioTitle || 'Original Audio',
        filename: audioFilename,
        directUrl: audioSource.url,
        downloadUrl: `/api/download?token=${audioToken}`
      };
    }

    const formatPayload = (v, suffix) => {
      const filename = `TikTok_${mergedMeta.id}_${suffix}.mp4`;
      const token = issueDownloadToken({
        url: v.url,
        headers: v.headers,
        filename,
        mimeType: 'video/mp4',
        fileSize: v.fileSize
      });
      return {
        source: v.source,
        qualityLabel: v.qualityLabel,
        width: v.width,
        height: v.height,
        resolution: v.resolution,
        bitrate: v.bitrate,
        fps: v.fps,
        fileSize: v.fileSize,
        codec: v.codec,
        format: 'mp4',
        gearName: v.gearName,
        directUrl: v.url,
        downloadUrl: `/api/download?token=${token}`,
        filename
      };
    };

    const stdPayload = formatPayload(standardStream, 'NoWatermark');
    const hdPayload = hdStream
      ? formatPayload(
          hdStream,
          hdStream.shortSide >= 2160
            ? 'NoWatermark_4K'
            : hdStream.shortSide >= 1440
            ? 'NoWatermark_2K'
            : hdStream.shortSide >= 1080
            ? 'NoWatermark_1080p_HD'
            : 'NoWatermark_HD'
        )
      : null;

    const availableFormats = sortedBestFirst.map((v, idx) =>
      formatPayload(v, `${v.qualityLabel.replace(/[^a-zA-Z0-9]+/g, '_')}_${idx + 1}`)
    );

    return res.json({
      ok: true,
      meta: mergedMeta,
      hdAvailable,
      hdUnavailableReason: hdAvailable ? '' : 'Original HD quality unavailable',
      hd: hdPayload,
      standard: stdPayload,
      audio: audioInfo,
      availableFormats
    });
  } catch (err) {
    return res.status(500).json({
      ok: false,
      error: err?.message || 'Failed to extract TikTok media metadata.'
    });
  }
});

app.get('/api/download', async (req, res) => {
  const token = String(req.query.token || '');
  const entry = streamTokenStore.get(token);

  if (!entry || !isSafeExternalUrl(entry.url)) {
    return res.status(404).json({ ok: false, error: 'Download session expired. Please fetch the video again.' });
  }

  try {
    const upstreamHeaders = {
      'User-Agent': DESKTOP_UA,
      ...(entry.headers || {})
    };
    if (req.headers.range) upstreamHeaders.Range = req.headers.range;

    const upstream = await fetchWithTimeout(entry.url, { headers: upstreamHeaders }, 25000);
    if (!upstream.ok && upstream.status !== 206) {
      return res.status(upstream.status).json({ ok: false, error: 'Upstream CDN refused stream.' });
    }

    const contentType = upstream.headers.get('content-type') || entry.mimeType || 'application/octet-stream';
    const contentLength = upstream.headers.get('content-length') || (entry.fileSize ? String(entry.fileSize) : '');
    const contentRange = upstream.headers.get('content-range');
    const acceptRanges = upstream.headers.get('accept-ranges');

    res.status(upstream.status);
    res.setHeader('Content-Type', contentType);
    if (contentLength) res.setHeader('Content-Length', contentLength);
    if (contentRange) res.setHeader('Content-Range', contentRange);
    if (acceptRanges) res.setHeader('Accept-Ranges', acceptRanges);
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="${entry.filename.replace(/["\r\n]/g, '')}"`
    );
    res.setHeader('Cache-Control', 'no-store');

    if (!upstream.body) {
      const buf = Buffer.from(await upstream.arrayBuffer());
      return res.end(buf);
    }

    const nodeStream = Readable.fromWeb(upstream.body);
    nodeStream.on('error', () => {
      if (!res.headersSent) res.status(502);
      res.end();
    });
    res.on('close', () => nodeStream.destroy());
    nodeStream.pipe(res);
  } catch {
    if (!res.headersSent) return res.status(502).json({ ok: false, error: 'Failed to stream media file.' });
    res.end();
  }
});

app.listen(PORT, () => {
  console.log(`VIDORA backend listening on http://localhost:${PORT}`);
});