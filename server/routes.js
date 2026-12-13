import dotenv from 'dotenv';
import express from 'express';
import jwt from 'jsonwebtoken';
import { Readable } from 'node:stream';

import logger from "../config/logger.js";
import { User } from "../config/models.js";
import redis from '../config/redis.js';
import twilioClient from '../config/twilio.js';

dotenv.config({ quiet: true });

const router = express.Router();

const MOVIEZONE_BASE_URL = process.env.MOVIEZONE_BASE_URL;
const MOVIEZONE_API_KEY = process.env.MOVIEZONE_API_KEY;
const MOVIEBOX_SERVICE_URL = (process.env.MOVIEBOX_SERVICE_URL || 'http://127.0.0.1:8000').replace(/\/+$/, '');
let movieBoxServiceCookie = null;
let movieBoxSessionBootstrapPromise = null;

// Cache TTL Configurations (in seconds)
const TTL_HOME = 15 * 60;          // 15 Minutes for Home Catalog
const TTL_TITLE = 60 * 60;         // 1 Hour for Title Metadata
const TTL_SEASONS = 2 * 60 * 60;    // 2 Hours for Season Episode Lists
const TTL_STREAMS = 5 * 60;        // 5 Minutes for verified playable stream links
const TTL_MOVIEBOX_CATALOG = 24 * 60 * 60;
const STREAM_PROVIDER_TIMEOUT_MS = 45_000;
const movieBoxFeedRequests = new Map();

function updateMovieBoxServiceCookie(response) {
  const setCookie = response.headers.get('set-cookie') || '';
  const match = setCookie.match(/(?:^|[,;]\s*)session_id=([^;]+)/);
  if (match) movieBoxServiceCookie = `session_id=${match[1]}`;
}

function getMovieBoxDownloadResponseMetadata(response) {
  const disposition = response.headers.get('content-disposition') || '';
  const filenameMatch = disposition.match(/filename\*?=(?:UTF-8'')?['"]?([^;'"]+)/i);
  let filename = filenameMatch?.[1] || null;
  if (filename) {
    try { filename = decodeURIComponent(filename); } catch {}
    filename = filename.split(/[\\/]/).pop().replace(/[\u0000-\u001f]/g, '').slice(0, 140) || null;
  }
  const rawLength = response.headers.get('content-length');
  const contentLength = rawLength && /^\d+$/.test(rawLength) ? Number(rawLength) : null;
  return {
    status: response.status,
    contentType: response.headers.get('content-type') || null,
    contentLength,
    contentRange: response.headers.get('content-range') || null,
    filename,
    acceptRanges: response.headers.get('accept-ranges') || null,
  };
}

async function ensureMovieBoxServiceSession() {
  if (movieBoxServiceCookie) return;
  if (!movieBoxSessionBootstrapPromise) {
    movieBoxSessionBootstrapPromise = (async () => {
      const response = await fetch(`${MOVIEBOX_SERVICE_URL}/trending`);
      updateMovieBoxServiceCookie(response);
      if (!response.ok) throw new Error(`MovieBox session bootstrap failed (${response.status})`);
      await response.arrayBuffer();
    })().finally(() => {
      movieBoxSessionBootstrapPromise = null;
    });
  }
  await movieBoxSessionBootstrapPromise;
}

async function requestMovieBoxService(path, options = {}) {
  await ensureMovieBoxServiceSession();

  const headers = new Headers(options.headers || {});
  if (movieBoxServiceCookie) headers.set('Cookie', movieBoxServiceCookie);
  const response = await fetch(`${MOVIEBOX_SERVICE_URL}${path}`, { ...options, headers });
  updateMovieBoxServiceCookie(response);
  return response;
}

const MOVIEBOX_EXCLUDED_SECTION = /banner[\s_-]*africa|short[\s_-]*drama|clubs?|football|trending[\s_-]*music|first[\s_-]*words|numbers?|life[\s_-]*skills/i;

function getMovieBoxSections(payload) {
  const data = payload?.data;
  const sections = Array.isArray(data?.list)
    ? data.list
    : Array.isArray(data?.items)
      ? data.items
      : Array.isArray(data)
        ? data
        : [];
  if (sections.some((section) =>
    ['items', 'list', 'subjects', 'movieList'].some((key) => Array.isArray(section?.[key]) && section[key].length > 0)
  )) {
    return sections;
  }
  return sections.length ? [{ title: 'Content', items: sections }] : [];
}

function getMovieBoxSectionItems(section) {
  return section?.items || section?.list || section?.subjects || section?.movieList || [];
}

function normalizeMovieBoxItem(item, sectionName = '') {
  if (!item || typeof item !== 'object') return null;
  const id = String(item.subjectId || item.id || '').trim();
  const poster = item.poster || item.backdrop || item.cover || item.thumbnail || '';
  if (!id) return null;
  const year = item.year ?? item.releaseTime;
  return {
    ...item,
    id,
    subjectId: id,
    movieboxId: id,
    provider: 'moviebox',
    title: item.title || item.name || 'Untitled',
    name: item.name || item.title || 'Untitled',
    category: item.category || sectionName,
    genre: item.genre || item.genres || '',
    countryName: item.countryName || item.country || '',
    language: item.language || '',
    poster,
    backdrop: item.backdrop || poster,
    thumbnail: item.thumbnail || poster,
    overview: item.overview || item.description || '',
    year: year == null || year === 'N/A' ? '' : String(year).slice(0, 4),
    score: item.score ?? item.imdbRating ?? null,
    subjectType: Number(item.subjectType ?? 1) || 1,
  };
}

function flattenMovieBoxFeed(payload, itemFilter = () => true, sectionFilter = () => true) {
  const items = [];
  const seen = new Set();
  for (const section of getMovieBoxSections(payload)) {
    const sectionName = String(section?.title || section?.name || section?.type || '');
    if (MOVIEBOX_EXCLUDED_SECTION.test(sectionName) || !sectionFilter(sectionName, section)) continue;
    const entries = getMovieBoxSectionItems(section);
    if (!Array.isArray(entries)) continue;
    for (const entry of entries) {
      const raw = entry?.subject || entry;
      if (!raw || typeof raw !== 'object' || String(raw.type || '').toUpperCase() === 'BANNER' || !itemFilter(raw, sectionName)) continue;
      const normalized = normalizeMovieBoxItem(raw, sectionName);
      if (!normalized || seen.has(normalized.id)) continue;
      seen.add(normalized.id);
      items.push(normalized);
    }
  }
  return items;
}

function movieBoxGenreHas(item, genre) {
  const raw = item?.genre ?? item?.genres ?? item?.genre_ids ?? item?.genreIds ?? [];
  const values = Array.isArray(raw) ? raw : [raw];
  const tokens = values.flatMap((value) => {
    if (value && typeof value === 'object') value = value.name || value.title || '';
    return String(value || '').toLowerCase().split(/[,/|&]+/).map((token) => token.trim()).filter(Boolean);
  });
  return tokens.includes(genre.toLowerCase());
}

const MOVIEBOX_FEEDS = {
  home: '/home',
  asian: '/asian',
  western: '/western',
  nollywood: '/nollywood',
  movies: '/movies',
  anime: '/anime',
};

const MOVIEBOX_CATEGORY_FEED = {
  globalHits: 'home',
  western: 'western',
  kdrama: 'asian',
  action: 'home',
  anime: 'anime',
  nollywood: 'nollywood',
  romance: 'movies',
};

async function getCachedMovieBoxFeed(feedKey, page) {
  const cacheKey = `moviebox:catalog:v2:${feedKey}:page:${page}`;
  const cached = await redis.get(cacheKey);
  if (cached) {
    try {
      return JSON.parse(cached);
    } catch {
      await redis.del(cacheKey);
    }
  }

  const pendingKey = `${feedKey}:${page}`;
  if (movieBoxFeedRequests.has(pendingKey)) return movieBoxFeedRequests.get(pendingKey);

  const request = (async () => {
    const path = `${MOVIEBOX_FEEDS[feedKey]}?page=${page}`;
    const response = await requestMovieBoxService(path);
    const payload = await response.json();
    if (!response.ok || Number(payload?.code) !== 0) {
      throw new Error(`MovieBox ${feedKey} page ${page} failed (${response.status}).`);
    }
    // Cache the complete service response. Frontend chunking happens only after this point.
    await redis.set(cacheKey, JSON.stringify(payload), 'EX', TTL_MOVIEBOX_CATALOG);
    return payload;
  })().finally(() => movieBoxFeedRequests.delete(pendingKey));

  movieBoxFeedRequests.set(pendingKey, request);
  return request;
}

function getMovieBoxCategoryItems(category, payload) {
  switch (category) {
    case 'globalHits':
    case 'western':
    case 'anime':
    case 'nollywood':
      return flattenMovieBoxFeed(payload);
    case 'kdrama':
      return flattenMovieBoxFeed(payload, (item, sectionName) =>
        /k[\s-]*drama|korean[\s-]*drama/i.test(sectionName) ||
        /korea|south korea/i.test(String(item.countryName || item.country || '')));
    case 'action':
      return flattenMovieBoxFeed(payload).filter((item) =>
        movieBoxGenreHas(item, 'action') && Number(item.subjectType) === 1);
    case 'romance':
      return flattenMovieBoxFeed(payload).filter((item) => movieBoxGenreHas(item, 'romance'));
    default:
      return [];
  }
}

function makeMovieBoxCategoryChunk(category, sourcePage, offset, pageSize, payload) {
  const items = getMovieBoxCategoryItems(category, payload);
  const safeOffset = Math.max(0, offset);
  const chunk = items.slice(safeOffset, safeOffset + pageSize);
  const consumed = safeOffset + chunk.length;
  const hasRemainder = consumed < items.length;
  const sourceHasItems = getMovieBoxSections(payload).some((section) => {
    const entries = getMovieBoxSectionItems(section);
    return Array.isArray(entries) && entries.length > 0;
  });
  return {
    items: chunk,
    page: sourcePage,
    pageSize,
    nextCursor: hasRemainder
      ? { sourcePage, offset: consumed }
      : { sourcePage: sourcePage + 1, offset: 0 },
    // Probe the following upstream page only after the current cached page is consumed.
    hasMore: hasRemainder || sourceHasItems,
  };
}

function normalizeMovieBoxHeroItems(feeds) {
  const horrorOrNew = flattenMovieBoxFeed(feeds.home, (item, sectionName) =>
    movieBoxGenreHas(item, 'horror') || /new[\s-]*release|latest|newest/i.test(sectionName) || item.isNew || item.newRelease);
  const categoryLists = [
    feeds.topPicks.kdrama.items,
    feeds.topPicks.anime.items,
    feeds.topPicks.action.items,
    feeds.topPicks.romance.items,
    feeds.topPicks.nollywood.items,
    horrorOrNew,
  ];
  const selected = [];
  const seen = new Set();
  for (const list of categoryLists) {
    const item = list.find((candidate) =>
      !seen.has(candidate.id) && (candidate.backdrop || candidate.thumbnail || candidate.poster)
    );
    if (!item) continue;
    seen.add(item.id);
    selected.push(item);
  }
  return selected;
}

async function loadMovieBoxTopPicks(pageSize = 24, sourcePage = 1) {
  const responses = await Promise.all(Object.keys(MOVIEBOX_FEEDS).map(async (key) => {
    try {
      const payload = await getCachedMovieBoxFeed(key, sourcePage);
      return {
        key,
        payload,
        status: 200,
      };
    } catch (error) {
      return { key, payload: null, status: 0, error: error?.message || 'Request failed' };
    }
  }));
  const feeds = Object.fromEntries(responses.map(({ key, payload }) => [key, payload]));
  const availableFeeds = Object.values(feeds).filter(Boolean).length;
  if (availableFeeds === 0) throw new Error('All MovieBox catalog feeds failed.');

  const topPicks = Object.fromEntries(Object.keys(MOVIEBOX_CATEGORY_FEED).map((category) => {
    const feedKey = MOVIEBOX_CATEGORY_FEED[category];
    return [category, makeMovieBoxCategoryChunk(category, sourcePage, 0, pageSize, feeds[feedKey])];
  }));
  return {
    topPicks,
    trending: normalizeMovieBoxHeroItems({ home: feeds.home, topPicks }),
    failedFeeds: responses.filter(({ payload }) => !payload).map(({ key }) => key),
  };
}

async function loadMovieBoxCategoryChunk(category, sourcePage, offset, pageSize) {
  const feedKey = MOVIEBOX_CATEGORY_FEED[category];
  if (!feedKey) throw new Error('Unknown MovieBox catalog category.');
  const payload = await getCachedMovieBoxFeed(feedKey, sourcePage);
  return makeMovieBoxCategoryChunk(category, sourcePage, offset, pageSize, payload);
}

function summarizeStreamUrl(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  try {
    const parsed = new URL(value.trim(), MOVIEZONE_BASE_URL);
    return parsed.href;
  } catch {
    return `[INVALID_URL] ${value}`;
  }
}

function getProviderPendingDetails(payload) {
  const data = payload?.data && typeof payload.data === 'object' ? payload.data : payload;
  const operationId = [
    payload?.operationId, payload?.operation_id, payload?.taskId, payload?.task_id,
    payload?.jobId, payload?.job_id, payload?.requestId, payload?.request_id,
    data?.operationId, data?.operation_id, data?.taskId, data?.task_id,
    data?.jobId, data?.job_id, data?.requestId, data?.request_id,
  ].find((value) => typeof value === 'string' || typeof value === 'number');
  const retryAfterValue = payload?.retryAfterMs ?? payload?.retry_after_ms ??
    data?.retryAfterMs ?? data?.retry_after_ms;
  const retryAfterMs = Number(retryAfterValue);

  return {
    operationId: operationId == null ? null : String(operationId),
    retryAfterMs: Number.isFinite(retryAfterMs) && retryAfterMs > 0 ? retryAfterMs : null,
    message: payload?.message || data?.message || null,
    state: payload?.status || payload?.state || data?.status || data?.state || null,
    providerCode: payload?.code ?? payload?.errorCode ?? data?.code ?? data?.errorCode ?? null,
    responseKeys: payload && typeof payload === 'object' ? Object.keys(payload) : [],
    dataKeys: data && typeof data === 'object' ? Object.keys(data) : [],
  };
}

function summarizeStreamSources(payload) {
  return getStreamSources(payload).map((source) => ({
    provider: source?.provider || source?.name || null,
    quality: source?.quality ?? null,
    status: source?.status || source?.state || null,
    canStream: source?.canStream ?? null,
    active: source?.active ?? source?.isActive ?? null,
    url: summarizeStreamUrl(source?.streamUrl ?? source?.directUrl ?? source?.url),
  }));
}

function getStreamSources(payload) {
  const data = payload?.data ?? payload;
  const sources = [data?.processedSources, data?.sources]
    .find((candidate) => Array.isArray(candidate) && candidate.length > 0);
  return sources || (Array.isArray(data) ? data : []);
}

function getSourceUrl(source) {
  for (const value of [source?.streamUrl, source?.directUrl, source?.url]) {
    if (typeof value !== 'string' || !value.trim()) continue;
    try {
      const parsed = new URL(value.trim(), MOVIEZONE_BASE_URL);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') return parsed.href;
    } catch {
      // Try the next supported URL field.
    }
  }
  return null;
}

function absolutizeStreamSourceUrls(payload) {
  for (const source of getStreamSources(payload)) {
    const resolvedUrl = getSourceUrl(source);
    if (!resolvedUrl) continue;
    if (typeof source.streamUrl === 'string' && source.streamUrl.trim()) source.streamUrl = resolvedUrl;
    else if (typeof source.directUrl === 'string' && source.directUrl.trim()) source.directUrl = resolvedUrl;
    else if (typeof source.url === 'string' && source.url.trim()) source.url = resolvedUrl;
  }
  return payload;
}

function getStreamState(payload) {
  const data = payload?.data ?? payload;
  const states = [payload?.status, payload?.state, data?.status, data?.state,
    data?.processingStatus, data?.taskStatus]
    .filter(Boolean)
    .map((state) => String(state).toLowerCase().replace(/[\s-]+/g, '_'));
  if (states.some((state) => ['pending', 'processing', 'queued', 'building', 'not_ready', 'in_progress'].includes(state))) {
    return 'pending';
  }
  if (states.some((state) => ['error', 'temporary_error'].includes(state))) return 'error';
  if (states.some((state) => ['unavailable', 'not_found', 'failed', 'failure', 'cancelled', 'canceled'].includes(state))) {
    return 'unavailable';
  }

  const hasReadySource = getStreamSources(payload).some(
    (source) => {
      const sourceState = String(source?.status ?? source?.state ?? '').toLowerCase();
      return source?.canStream !== false && source?.active !== false && source?.isActive !== false &&
        !['pending', 'processing', 'inactive', 'expired', 'unavailable', 'failed'].includes(sourceState) &&
        getSourceUrl(source);
    }
  );
  if (hasReadySource) return 'ready';

  // Empty source lists are ambiguous: the provider may still be preparing them.
  // Let the client poll with a bounded retry window instead of caching a false failure.
  return 'pending';
}

// ==========================================
// AUTHENTICATION ROUTES
// ==========================================

// Send OTP
router.post('/auth/send-otp', async (req, res) => {
  const { phone } = req.body;
  if (!phone) return res.status(400).json({ error: "Phone number is required." });

  try {
    const code = Math.floor(100000 + Math.random() * 900000).toString();
    const redisKey = `otp:${phone}`;

    await redis.set(redisKey, code, 'EX', 300);

    logger.info(`OTP generated for ${phone}: ${code}`);
    
    // send code to user phone using twilio

    return res.status(200).json({
      success: true,
      message: "OTP dispatched successfully.",
    });

  } catch (error) {
    logger.error("Send OTP Error:", error);
    return res.status(500).json({ success: false, error: error.message });
  }
});

// Verify OTP, Save to Redis & Database with Device Key Validation
router.post('/auth/verify-otp', async (req, res) => {
  const { phone, code, deviceKey, country } = req.body;

  if (!phone || !code) {
    return res.status(400).json({ error: "Phone number and code are required." });
  }

  try {
    const redisKey = `otp:${phone}`;
    const storedCode = await redis.get(redisKey);

    if (!storedCode || storedCode !== code) {
      return res.status(400).json({ success: false, message: "Invalid or expired OTP." });
    }

    const clientIp = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || req.ip || '').toString().split(',')[0].trim();
    const userCountry = country || req.headers['cf-ipcountry'] || 'NG';

    // Check if user exists in database
    let dbUser = await User.findOne({ where: { phone } });

    // 1. Unregistered / First-time user
    if (!dbUser) {
      if (!deviceKey) {
        // Prompt frontend to generate and send deviceKey
        await redis.set(`pending_otp:${phone}`, code, 'EX', 300);
        logger.info(`[Auth] First-time user verified: ${phone}. Setting allowGenerateDeviceKey: true`);
        return res.status(200).json({
          success: true,
          isNewUser: true,
          allowGenerateDeviceKey: true,
          message: "Device key generation required for new registration.",
        });
      }

      // First-time user provided deviceKey -> register user
      dbUser = await User.create({
        phone,
        deviceKey,
        lastIp: clientIp,
        country: userCountry,
        name: `User_${phone.slice(-4)}`,
        email: `${phone.replace(/[^0-9]/g, '')}@streamasap.com`,
        status: 'Active',
        subStatus: 'Free',
        role: 'user',
      });

      await redis.del(redisKey);
      await redis.del(`pending_otp:${phone}`);
      logger.info(`[Auth] Registered first-time user ${phone} bound to deviceKey: ${deviceKey}`);
    } else {
      // 2. Existing User: Check if deviceKey matches database record
      if (dbUser.deviceKey && deviceKey && dbUser.deviceKey !== deviceKey) {
        // Device mismatch! User is logging in from a new/second device.
        await redis.set(`transfer_pending:${phone}`, code, 'EX', 300);
        logger.warn(`[Auth] Device key mismatch for ${phone}. DB Key: ${dbUser.deviceKey}, Incoming: ${deviceKey}`);

        return res.status(200).json({
          success: false,
          transferRequired: true,
          message: "This account is active on another device. Would you like to transfer your session to this device?",
        });
      }

      // Device keys match or initial bind
      if (!dbUser.deviceKey && deviceKey) {
        dbUser.deviceKey = deviceKey;
      }
      dbUser.lastIp = clientIp;
      if (userCountry) dbUser.country = userCountry;
      await dbUser.save();

      await redis.del(redisKey);
      await redis.del(`pending_otp:${phone}`);
      logger.info(`[Auth] User ${phone} verified successfully on deviceKey: ${deviceKey}`);
    }

    const userPayload = {
      id: dbUser.id,
      name: dbUser.name,
      email: dbUser.email,
      phone: dbUser.phone,
      country: dbUser.country,
      status: dbUser.status,
      subStatus: dbUser.subStatus,
      role: dbUser.role,
      deviceKey: dbUser.deviceKey,
      joinDate: dbUser.joinDate,
    };

    await redis.set(`user:session:${dbUser.id}`, JSON.stringify(userPayload), 'EX', 30 * 24 * 60 * 60);

    const token = jwt.sign(
      userPayload,
      process.env.JWT_SECRET || 'secret_key',
      { expiresIn: '30d' }
    );

    return res.status(200).json({
      success: true,
      message: "OTP verified successfully!",
      token,
      user: userPayload,
      isNewUser: !dbUser.createdAt || dbUser.createdAt === dbUser.updatedAt,
    });

  } catch (error) {
    logger.error("Verify OTP Error:", error);
    return res.status(500).json({ success: false, error: error.message });
  }
});

// Transfer Session to New Device & Invalidate Old Device
router.post('/auth/transfer-session', async (req, res) => {
  const { phone, code, deviceKey, country } = req.body;

  if (!phone || !deviceKey) {
    return res.status(400).json({ success: false, message: "Phone and deviceKey are required." });
  }

  try {
    const redisKey = `otp:${phone}`;
    const transferKey = `transfer_pending:${phone}`;
    const storedCode = (await redis.get(transferKey)) || (await redis.get(redisKey));

    if (code && storedCode && storedCode !== code) {
      return res.status(400).json({ success: false, message: "Invalid verification code for transfer." });
    }

    const dbUser = await User.findOne({ where: { phone } });
    if (!dbUser) {
      return res.status(404).json({ success: false, message: "User account not found." });
    }

    const oldDeviceKey = dbUser.deviceKey;
    const clientIp = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || req.ip || '').toString().split(',')[0].trim();

    // Overwrite deviceKey in database with new device's key
    dbUser.deviceKey = deviceKey;
    dbUser.lastIp = clientIp;
    if (country) dbUser.country = country;
    await dbUser.save();

    // Invalidate previous Redis session so old device is instantly logged out
    await redis.del(`user:session:${dbUser.id}`);
    if (oldDeviceKey) {
      await redis.set(`revoked_device:${oldDeviceKey}`, 'transferred', 'EX', 30 * 24 * 60 * 60);
    }

    await redis.del(redisKey);
    await redis.del(transferKey);

    logger.info(`[Auth] Session transferred for ${phone}. Old Device: ${oldDeviceKey} -> New Device: ${deviceKey}`);

    const userPayload = {
      id: dbUser.id,
      name: dbUser.name,
      email: dbUser.email,
      phone: dbUser.phone,
      country: dbUser.country,
      status: dbUser.status,
      subStatus: dbUser.subStatus,
      role: dbUser.role,
      deviceKey: dbUser.deviceKey,
      joinDate: dbUser.joinDate,
    };

    await redis.set(`user:session:${dbUser.id}`, JSON.stringify(userPayload), 'EX', 30 * 24 * 60 * 60);

    const token = jwt.sign(
      userPayload,
      process.env.JWT_SECRET || 'secret_key',
      { expiresIn: '30d' }
    );

    return res.status(200).json({
      success: true,
      message: "Session successfully transferred to this device!",
      token,
      user: userPayload,
    });
  } catch (error) {
    logger.error("Transfer Session Error:", error);
    return res.status(500).json({ success: false, error: error.message });
  }
});

// Validate Active Session (Checks for single-device validity)
router.get('/auth/validate-session', async (req, res) => {
  try {
    const authHeader = req.headers.authorization;
    const incomingDeviceKey = req.headers['x-device-key'] || req.query.deviceKey;

    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      return res.status(401).json({ success: false, message: 'Missing token' });
    }

    const token = authHeader.split(' ')[1];
    let decoded;
    try {
      decoded = jwt.verify(token, process.env.JWT_SECRET || 'secret_key');
    } catch (e) {
      return res.status(401).json({ success: false, message: 'Invalid or expired token' });
    }

    const dbUser = await User.findByPk(decoded.id);
    if (!dbUser) {
      return res.status(401).json({ success: false, message: 'User not found' });
    }

    // Check if device key is revoked or does not match current active deviceKey in DB
    if (incomingDeviceKey && dbUser.deviceKey && dbUser.deviceKey !== incomingDeviceKey) {
      return res.status(401).json({
        success: false,
        sessionTransferred: true,
        message: 'Your session was transferred to another device. Please log in again.',
      });
    }

    return res.status(200).json({
      success: true,
      valid: true,
      subStatus: dbUser.subStatus,
    });
  } catch (error) {
    logger.error('Validate Session Error:', error);
    return res.status(500).json({ success: false, error: error.message });
  }
});

// Update Subscription Status (e.g. Free)
router.patch('/auth/subscription-status', async (req, res) => {
  try {
    const { phone, subStatus } = req.body;

    if (!phone) {
      return res.status(400).json({ success: false, message: 'Phone number is required.' });
    }

    const dbUser = await User.findOne({ where: { phone } });
    if (!dbUser) {
      return res.status(404).json({ success: false, message: 'User not found.' });
    }

    dbUser.subStatus = subStatus || 'Free';
    await dbUser.save();

    logger.info(`[Subscription] Updated subStatus for ${phone} to: ${dbUser.subStatus}`);

    // Update Redis session
    const sessionKey = `user:session:${dbUser.id}`;
    const cached = await redis.get(sessionKey);
    if (cached) {
      const sessionData = JSON.parse(cached);
      sessionData.subStatus = dbUser.subStatus;
      await redis.set(sessionKey, JSON.stringify(sessionData), 'EX', 30 * 24 * 60 * 60);
    }

    return res.status(200).json({
      success: true,
      message: `Subscription status set to ${dbUser.subStatus}`,
      subStatus: dbUser.subStatus,
    });
  } catch (error) {
    logger.error('Update Subscription Status Error:', error);
    return res.status(500).json({ success: false, error: error.message });
  }
});

// Personalization Profile Update
router.patch('/auth/profile1', async (req, res) => {
  try {
    const { phone, name } = req.body;

    if (!phone) {
      return res.status(400).json({ success: false, message: 'Phone number required' });
    }

    let user = await User.findOne({ where: { phone } });
    if (!user) {
      return res.status(404).json({ success: false, message: 'User not found' });
    }

    if (name) {
      user.name = name;
      await user.save();
    }

    const sessionKey = `session:${phone}`;
    const existingSession = await redis.get(sessionKey);

    let sessionData = existingSession ? JSON.parse(existingSession) : {};
    sessionData = {
      ...sessionData,
      id: user.id,
      phone: user.phone,
      name: user.name,
      joinDate: user.joinDate,
      updatedAt: new Date().toISOString(),
    };

    await redis.set(sessionKey, JSON.stringify(sessionData), 'EX', 30 * 24 * 60 * 60);

    return res.status(200).json({
      success: true,
      user: {
        id: user.id,
        phone: user.phone,
        name: user.name,
        email: user.email,
        joinDate: user.joinDate,
      },
    });
  } catch (error) {
    console.error('Error updating profile:', error);
    return res.status(500).json({ success: false, message: 'Server error updating profile' });
  }
});

// ==========================================
// MOVIEZONE CATALOG & STREAM ROUTES (WITH REDIS CACHING)
// ==========================================

// 1. Fetch Home Catalog (Trending, Recommendations)
router.get('/movies/home', async (req, res) => {
  const cacheKey = 'moviezone:home';

  try {
    // Check Redis cache first
    const cachedData = await redis.get(cacheKey);
    if (cachedData) {
      logger.info('Serving /movies/home from Redis cache');
      return res.status(200).json(JSON.parse(cachedData));
    }

    // Cache miss - Fetch from MovieZone API
    const response = await fetch(`${MOVIEZONE_BASE_URL}/home`, {
      headers: { 'X-API-Key': MOVIEZONE_API_KEY },
    });

    const payload = await response.json();

    if (!response.ok) {
      logger.error(`MovieZone API Error: ${response.status}`, payload);
      return res.status(response.status).json({
        success: false,
        message: payload.message || 'MovieZone API Error',
      });
    }

    // Normalize genre IDs → human-readable names on the trending list before
    // caching so every consumer (TopPicks, Home screen) gets clean genre text.
    const rawTrending = payload.data?.trending;
    const normalizedTrending = Array.isArray(rawTrending)
      ? rawTrending.map(normalizeItemGenre)
      : rawTrending;

    const responsePayload = {
      success: true,
      data: { ...payload.data, trending: normalizedTrending },
    };

    // Store in Redis (15 mins TTL)
    await redis.set(cacheKey, JSON.stringify(responsePayload), 'EX', TTL_HOME);

    return res.status(200).json(responsePayload);
  } catch (error) {
    logger.error('Error fetching MovieZone homepage data:', error);
    return res.status(500).json({
      success: false,
      message: 'Server failed to connect to MovieZone API',
    });
  }
});

// GET /api/movies/trending?offset=0&limit=18&genre=Action
// MovieZone documents /home without paging, so page its complete trending list
// here while preserving the existing /movies/home contract for other screens.
router.get('/movies/trending', async (req, res) => {
  const offsetValue = Number.parseInt(String(req.query.offset ?? '0'), 10);
  const limitValue = Number.parseInt(String(req.query.limit ?? '18'), 10);
  const offset = Number.isFinite(offsetValue) ? Math.max(0, offsetValue) : 0;
  const limit = Number.isFinite(limitValue) ? Math.min(18, Math.max(1, limitValue)) : 18;
  const genreValue = String(req.query.genre || '').trim();
  const genre = genreValue.toLowerCase() === 'all' ? '' : genreValue;
  const cacheKey = 'moviezone:home';

  try {
    let homePayload = null;
    const cachedHome = await redis.get(cacheKey);
    if (cachedHome) homePayload = JSON.parse(cachedHome);

    if (!homePayload) {
      const response = await fetch(`${MOVIEZONE_BASE_URL}/home`, {
        headers: { 'X-API-Key': MOVIEZONE_API_KEY },
      });
      const payload = await response.json();
      if (!response.ok) {
        return res.status(response.status).json({
          success: false,
          message: payload.message || 'MovieZone API Error',
        });
      }

      const rawTrending = payload.data?.trending;
      const normalizedTrending = Array.isArray(rawTrending)
        ? rawTrending.map(normalizeItemGenre)
        : [];
      homePayload = { success: true, data: { ...payload.data, trending: normalizedTrending } };
      await redis.set(cacheKey, JSON.stringify(homePayload), 'EX', TTL_HOME);
    }

    const trending = Array.isArray(homePayload?.data?.trending) ? homePayload.data.trending : [];
    const filtered = genre ? trending.filter((item) => itemMatchesGenre(item, genre)) : trending;
    const items = filtered.slice(offset, offset + limit);
    const hasMore = offset + items.length < filtered.length;
    return res.status(200).json({
      status: 'success',
      success: true,
      data: {
        items,
        pagination: {
          offset,
          limit,
          total: filtered.length,
          hasMore,
          nextOffset: hasMore ? offset + items.length : null,
        },
      },
    });
  } catch (error) {
    logger.error('Error fetching paged trending catalog:', error);
    return res.status(500).json({ success: false, message: 'Server failed to load trending titles' });
  }
});

// Fetch each MovieBox feed concurrently and return one page for every Top Picks tab.
router.get('/movies/moviebox/catalog', async (req, res) => {
  const pageValue = Number.parseInt(String(req.query.page ?? '1'), 10);
  const pageSizeValue = Number.parseInt(String(req.query.pageSize ?? '24'), 10);
  const page = Number.isFinite(pageValue) ? Math.max(1, pageValue) : 1;
  const pageSize = Number.isFinite(pageSizeValue) ? Math.min(24, Math.max(1, pageSizeValue)) : 24;

  try {
    const category = typeof req.query.category === 'string' ? req.query.category : '';
    if (category) {
      const sourcePageValue = Number.parseInt(String(req.query.sourcePage ?? '1'), 10);
      const offsetValue = Number.parseInt(String(req.query.offset ?? '0'), 10);
      const sourcePage = Number.isFinite(sourcePageValue) ? Math.max(1, sourcePageValue) : 1;
      const offset = Number.isFinite(offsetValue) ? Math.max(0, offsetValue) : 0;
      const categoryPage = await loadMovieBoxCategoryChunk(category, sourcePage, offset, pageSize);
      return res.status(200).json({ success: true, data: { category, categoryPage } });
    }

    const catalog = await loadMovieBoxTopPicks(pageSize, page);
    if (catalog.failedFeeds.length > 0) {
      logger.warn('[MovieBox] Some catalog feeds failed', { failedFeeds: catalog.failedFeeds, page });
    }
    logger.info('[MovieBox] Aggregated catalog page ready', {
      page,
      pageSize,
      heroCount: catalog.trending.length,
      categories: Object.fromEntries(Object.entries(catalog.topPicks).map(([key, value]) => [key, value.items.length])),
    });
    return res.status(200).json({
      success: true,
      data: {
        trending: catalog.trending,
        topPicks: catalog.topPicks,
        page,
        pageSize,
        failedFeeds: catalog.failedFeeds,
      },
    });
  } catch (error) {
    logger.error('[MovieBox] Aggregated catalog request failed', { page, error: error?.message });
    return res.status(502).json({ success: false, message: 'MovieBox catalog is unavailable.' });
  }
});

// Keep the existing hero endpoint compatible while sharing the aggregate fetch.
router.get('/movies/moviebox/trending', async (_req, res) => {
  try {
    const response = await requestMovieBoxService('/trending');
    const payload = await response.json();
    if (!response.ok || Number(payload?.code) !== 0) throw new Error(`MovieBox trending failed (${response.status})`);
    const rawItems = Array.isArray(payload?.data) ? payload.data : Array.isArray(payload?.data?.items) ? payload.data.items : [];
    const seen = new Set();
    const items = [];
    for (const raw of rawItems) {
      const item = normalizeMovieBoxItem(raw);
      if (!item || !(item.poster || item.thumbnail || item.backdrop) || seen.has(item.id)) continue;
      seen.add(item.id);
      items.push(item);
      if (items.length === 6) break;
    }
    return res.status(200).json({ success: true, data: { items } });
  } catch (error) {
    logger.error('[MovieBox] Trending Now request error', { error: error?.message });
    return res.status(502).json({ success: false, message: 'MovieBox trending is unavailable.' });
  }
});

// Search pages stay uncached in Redis; the app persists full provider pages locally.
router.get('/movies/moviebox/search', async (req, res) => {
  const query = typeof req.query.q === 'string' ? req.query.q.trim() : '';
  const genre = typeof req.query.genre === 'string' ? req.query.genre.trim() : '';
  const pageValue = Number.parseInt(String(req.query.page ?? '1'), 10);
  const page = Number.isFinite(pageValue) ? Math.max(1, pageValue) : 1;
  if (!query && !genre) return res.status(400).json({ success: false, message: 'A query or genre is required.' });
  try {
    const path = query
      ? `/search?q=${encodeURIComponent(query)}&page=${page}`
      : `/filter?genre=${encodeURIComponent(genre)}&page=${page}`;
    const response = await requestMovieBoxService(path);
    const payload = await response.json();
    if (!response.ok || Number(payload?.code) !== 0) throw new Error(`MovieBox search page ${page} failed (${response.status})`);
    const rawItems = Array.isArray(payload?.data?.items) ? payload.data.items : [];
    let items = rawItems.map((item) => normalizeMovieBoxItem(item)).filter(Boolean);
    if (query && genre && genre.toLowerCase() !== 'all') items = items.filter((item) => movieBoxGenreHas(item, genre));
    return res.status(200).json({
      success: true,
      data: {
        items,
        page: Number(payload?.data?.page) || page,
        nextPage: Number(payload?.data?.nextPage) || page + 1,
        hasMore: Boolean(payload?.data?.hasMore),
      },
    });
  } catch (error) {
    logger.error('[MovieBox] Search request error', { page, genre, error: error?.message });
    return res.status(502).json({ success: false, message: 'MovieBox search is unavailable.' });
  }
});

router.get('/movies/moviebox/titles/:id', async (req, res) => {
  const { id } = req.params;
  try {
    const response = await requestMovieBoxService(`/detail/${encodeURIComponent(id)}`);
    const payload = await response.json();
    const raw = payload?.data;
    if (!response.ok || Number(payload?.code) !== 0 || !raw || typeof raw !== 'object') {
      return res.status(response.ok ? 404 : response.status).json({
        status: 'error',
        message: payload?.detail || payload?.msg || 'MovieBox title details are unavailable.',
      });
    }

    const poster = raw.poster || raw.cover || raw.thumbnail || '';
    const subject = {
      ...raw,
      id: String(raw.subjectId || raw.id || id),
      movieboxId: String(raw.subjectId || raw.id || id),
      title: raw.title || raw.name || 'Untitled',
      name: raw.name || raw.title || 'Untitled',
      backdrop: poster,
      thumbnail: poster,
      overview: raw.overview || raw.description || '',
      year: raw.year || raw.releaseTime || '',
      subjectType: Number(raw.subjectType || 1),
    };
    return res.status(200).json({ status: 'success', data: { subject, resource: {} } });
  } catch (error) {
    logger.error('[MovieBox] Title detail request error', { titleId: id, error: error?.message });
    return res.status(502).json({ status: 'error', message: 'MovieBox title details are unavailable.' });
  }
});

router.get('/movies/moviebox/streams/:id', async (req, res) => {
  const { id } = req.params;
  const season = Number(req.query.season) || 1;
  const episode = Number(req.query.episode) || 1;
  const quality = String(req.query.quality || '1080p');
  const attempt = Number(req.get('x-stream-attempt')) || null;
  const requestId = req.get('x-stream-request-id') || null;
  const startedAt = Date.now();
  const query = new URLSearchParams({ season: String(season), episode: String(episode), quality });

  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), STREAM_PROVIDER_TIMEOUT_MS);
    let response;
    let payload;
    try {
      response = await requestMovieBoxService(`/stream/${encodeURIComponent(id)}?${query}`, { signal: controller.signal });
      payload = await response.json();
    } finally {
      clearTimeout(timeout);
    }

    const data = payload?.data && typeof payload.data === 'object' ? payload.data : payload;
    const url = typeof data?.url === 'string' ? data.url.trim() : '';
    if (!response.ok || !url) {
      const message = payload?.detail || payload?.message || 'MovieBox did not return a playable stream URL.';
      logger.info('[MovieBox] Stream provider response', {
        titleId: id, requestId, attempt, season, episode, quality,
        httpStatus: response.status, state: url ? 'ready' : 'unavailable',
        sourceCount: 0, durationMs: Date.now() - startedAt, message,
      });
      return res.status(response.ok ? 200 : (response.status >= 500 ? 503 : response.status)).json({
        status: response.ok ? 'unavailable' : 'error',
        retryable: !response.ok && response.status >= 500,
        retryAfterMs: 4000,
        message,
      });
    }

    const source = {
      provider: 'MovieBox',
      url,
      quality: data.quality || quality,
      format: data.isHls ? 'hls' : (url.toLowerCase().includes('.mpd') ? 'dash' : 'mp4'),
      codec: data.codec || null,
      headers: data.headers && typeof data.headers === 'object' ? data.headers : {},
      canStream: true,
      active: true,
      status: 'ready',
    };
    logger.info('[MovieBox] Stream provider response', {
      titleId: id, requestId, attempt, season, episode, quality,
      httpStatus: response.status, state: 'ready', sourceCount: 1,
      sources: [{ provider: source.provider, quality: source.quality, url: source.url }],
      durationMs: Date.now() - startedAt,
    });
    return res.status(200).json({ status: 'ready', data: { sources: [source], duration: data.duration } });
  } catch (error) {
    const timedOut = error?.name === 'AbortError';
    logger.warn('[MovieBox] Stream request failed', {
      titleId: id, requestId, attempt, season, episode, quality, timedOut,
      durationMs: Date.now() - startedAt, error: error?.message || 'Unknown MovieBox error',
    });
    return res.status(503).json({
      status: 'error', retryable: true, retryAfterMs: 4000,
      message: timedOut ? 'MovieBox stream request timed out.' : 'MovieBox stream request failed.',
    });
  }
});

router.get('/movies/moviebox/episodes/:id', async (req, res) => {
  try {
    const response = await requestMovieBoxService(`/episodes/${encodeURIComponent(req.params.id)}`);
    const payload = await response.json();
    const rawSeasons = Array.isArray(payload?.data?.seasons) ? payload.data.seasons : [];
    if (!response.ok || Number(payload?.code) !== 0) {
      return res.status(response.status || 502).json({ status: 'error', message: payload?.detail || 'MovieBox episode list is unavailable.' });
    }
    const seasons = rawSeasons.map((season) => ({
      seasonNumber: Number(season.seasonNumber || season.season || season.se) || 1,
      episodes: (Array.isArray(season.episodes) ? season.episodes : []).map((episode) => ({
        id: episode.id,
        episode: Number(episode.episodeNumber || episode.episode || episode.ep),
        season: Number(season.seasonNumber || season.season || season.se) || 1,
        title: episode.title || `Episode ${episode.episodeNumber || episode.episode || ''}`,
        runtime: Number(episode.runtime) || undefined,
      })).filter((episode) => Number.isInteger(episode.episode) && episode.episode > 0),
    }));
    return res.status(200).json({ status: 'success', data: { seasons } });
  } catch (error) {
    logger.error('[MovieBox] Episode list request error', { titleId: req.params.id, error: error?.message });
    return res.status(502).json({ status: 'error', message: 'MovieBox episode list is unavailable.' });
  }
});

router.get('/movies/moviebox/download-info/:id', async (req, res) => {
  const query = new URLSearchParams({
    season: String(Number(req.query.season) || 1),
    episode: String(Number(req.query.episode) || 1),
    quality: String(req.query.quality || '720p'),
  });
  try {
    const response = await requestMovieBoxService(`/download-info/${encodeURIComponent(req.params.id)}?${query}`);
    const payload = await response.json();
    if (!response.ok || Number(payload?.code) !== 0) {
      logger.warn('[MovieBox] Download metadata response', {
        titleId: req.params.id,
        quality: query.get('quality'),
        responseStatus: response.status,
        responseContentType: response.headers.get('content-type') || null,
        format: payload?.data?.format || null,
        sizeBytes: Number(payload?.data?.sizeBytes) || null,
        sizeAvailable: Boolean(payload?.data?.sizeAvailable),
      });
      return res.status(response.status || 502).json({ status: 'error', message: payload?.detail || 'Download size is unavailable.' });
    }
    logger.info('[MovieBox] Download metadata response', {
      titleId: req.params.id,
      quality: query.get('quality'),
      responseStatus: response.status,
      responseContentType: response.headers.get('content-type') || null,
      format: payload.data?.format || null,
      sizeBytes: Number(payload.data?.sizeBytes) || null,
      sizeAvailable: Boolean(payload.data?.sizeAvailable),
    });
    return res.status(200).json({ status: 'success', data: payload.data || {} });
  } catch (error) {
    logger.warn('[MovieBox] Download size lookup failed', { titleId: req.params.id, error: error?.message });
    return res.status(502).json({ status: 'error', message: 'Download size is unavailable.' });
  }
});

router.get('/movies/moviebox/download/:id', async (req, res) => {
  const query = new URLSearchParams({
    season: String(Number(req.query.season) || 1),
    episode: String(Number(req.query.episode) || 1),
    quality: String(req.query.quality || '720p'),
    title: String(req.query.title || 'Movie').slice(0, 120),
  });
  let upstream;
  try {
    upstream = await requestMovieBoxService(`/download/${encodeURIComponent(req.params.id)}?${query}`);
    const responseMetadata = getMovieBoxDownloadResponseMetadata(upstream);
    if (!upstream.ok || !upstream.body) {
      logger.warn('[MovieBox] Download response unavailable', {
        titleId: req.params.id,
        quality: query.get('quality'),
        season: query.get('season'),
        episode: query.get('episode'),
        ...responseMetadata,
      });
      const body = await upstream.text();
      let message = 'MovieBox could not provide this download.';
      try { message = JSON.parse(body)?.detail || message; } catch {}
      return res.status(upstream.status || 502).json({ status: 'error', message });
    }

    logger.info('[MovieBox] Download response received', {
      titleId: req.params.id,
      quality: query.get('quality'),
      season: query.get('season'),
      episode: query.get('episode'),
      ...responseMetadata,
    });

    res.status(upstream.status);
    for (const header of ['content-type', 'content-length', 'content-disposition', 'content-range', 'accept-ranges']) {
      const value = upstream.headers.get(header);
      if (value) res.setHeader(header, value);
    }
    res.setHeader('Cache-Control', 'no-store');
    const bodyStream = Readable.fromWeb(upstream.body);
    bodyStream.on('error', (error) => {
      logger.warn('[MovieBox] Download stream interrupted', { titleId: req.params.id, error: error?.message });
      if (!res.headersSent) res.status(502);
      res.end();
    });
    req.on('aborted', () => bodyStream.destroy(new Error('Client cancelled MovieBox download.')));
    res.on('close', () => {
      if (!res.writableEnded) bodyStream.destroy(new Error('Client closed MovieBox download.'));
    });
    bodyStream.pipe(res);
  } catch (error) {
    logger.error('[MovieBox] Download proxy failed', { titleId: req.params.id, error: error?.message });
    if (!res.headersSent) res.status(502).json({ status: 'error', message: 'MovieBox download failed.' });
    else res.end();
  }
});

// 2. Fetch Title Metadata (Details, Subject, Seasons)
function logTitleSeasonMetadata(payload, titleId, responseSource, httpStatus) {
  const subject = payload?.data?.subject ?? payload?.subject ?? payload?.data ?? {};
  const resource = payload?.data?.resource ?? payload?.resource ?? {};
  const subjectType = Number(subject.subjectType ?? subject.subject_type);
  if (subjectType !== 2) return;

  const rawSeasons = resource.seasons ?? subject.seasons ?? null;
  logger.info(`[MovieZone] Series title metadata ${JSON.stringify({
    titleId,
    responseSource,
    httpStatus,
    tmdbId: subject.tmdbId ?? subject.tmdb_id ?? null,
    subjectType,
    resourceKeys: Object.keys(resource),
    rawSeasons,
    rawSeasonCount: Array.isArray(rawSeasons)
      ? rawSeasons.length
      : rawSeasons && typeof rawSeasons === 'object'
        ? Object.keys(rawSeasons).length
        : 0,
  })}`);
}

router.get('/movies/titles/:id', async (req, res) => {
  const { id } = req.params;
  const cacheKey = `moviezone:title:${id}`;

  try {
    const cachedData = await redis.get(cacheKey);
    if (cachedData) {
      const payload = JSON.parse(cachedData);
      logTitleSeasonMetadata(payload, id, 'redis-cache', 200);
      return res.status(200).json(payload);
    }

    const response = await fetch(`${MOVIEZONE_BASE_URL}/titles/${id}`, {
      headers: { 'X-API-Key': MOVIEZONE_API_KEY },
    });
    const payload = await response.json();
    logTitleSeasonMetadata(payload, id, 'moviezone-upstream', response.status);

    if (response.ok) {
      await redis.set(cacheKey, JSON.stringify(payload), 'EX', TTL_TITLE);
    }

    return res.status(response.status).json(payload);
  } catch (error) {
    logger.error(`Error fetching title ${req.params.id}:`, error);
    return res.status(500).json({ status: 'error', message: 'Failed to fetch title details' });
  }
});

// 3. Fetch Series Season Episodes
router.get('/movies/series/:tmdbId/seasons/:season', async (req, res) => {
  const { tmdbId, season } = req.params;
  const cacheKey = `moviezone:series:${tmdbId}:season:${season}`;

  try {
    const cachedData = await redis.get(cacheKey);
    if (cachedData) {
      return res.status(200).json(JSON.parse(cachedData));
    }

    const response = await fetch(`${MOVIEZONE_BASE_URL}/series/${tmdbId}/seasons/${season}`, {
      headers: { 'X-API-Key': MOVIEZONE_API_KEY },
    });
    const payload = await response.json();

    if (response.ok) {
      await redis.set(cacheKey, JSON.stringify(payload), 'EX', TTL_SEASONS);
    }

    return res.status(response.status).json(payload);
  } catch (error) {
    logger.error(`Error fetching season ${season} for series ${tmdbId}:`, error);
    return res.status(500).json({ status: 'error', message: 'Failed to fetch season episodes' });
  }
});

// 4. Fetch Video Stream URL (Movie or Series Episode)
router.get('/movies/streams/:id', async (req, res) => {
  const { id } = req.params;
  const { season, episode } = req.query;
  const attempt = Number(req.get('x-stream-attempt')) || null;
  const clientRequestId = req.get('x-stream-request-id') || null;
  const requestStartedAt = Date.now();

  const cacheKey = season && episode
    ? `moviezone:stream:${id}:s${season}:e${episode}`
    : `moviezone:stream:${id}`;

  try {
    // Check Redis cache first
    const cachedData = await redis.get(cacheKey);
    if (cachedData) {
      const cachedPayload = absolutizeStreamSourceUrls(JSON.parse(cachedData));
      if (getStreamState(cachedPayload) === 'ready') {
        logger.info('Stream response served from cache', {
          titleId: id,
          clientRequestId,
          season: season || null,
          episode: episode || null,
          attempt,
          state: 'ready',
          sourceCount: getStreamSources(cachedPayload).length,
          sources: summarizeStreamSources(cachedPayload),
        });
        return res.status(200).json({ status: 'ready', data: cachedPayload });
      }
      await redis.del(cacheKey);
    }

    let url = `${MOVIEZONE_BASE_URL}/streams/${id}`;
    if (season && episode) {
      url += `?season=${season}&episode=${episode}`;
    }

    const providerController = new AbortController();
    const providerTimeout = setTimeout(() => providerController.abort(), STREAM_PROVIDER_TIMEOUT_MS);
    let response;
    let payload;
    try {
      response = await fetch(url, {
        headers: { 'X-API-Key': MOVIEZONE_API_KEY },
        signal: providerController.signal,
      });
      payload = absolutizeStreamSourceUrls(await response.json());
    } catch (error) {
      if (providerController.signal.aborted) throw new Error('Stream provider request timed out.');
      if (error instanceof SyntaxError) {
        logger.warn('Stream provider returned invalid JSON', {
          titleId: id,
          season: season || null,
          episode: episode || null,
          attempt,
          durationMs: Date.now() - requestStartedAt,
        });
        return res.status(502).json({ status: 'error', retryable: true, message: 'The stream provider returned an invalid response.' });
      }
      throw error;
    } finally {
      clearTimeout(providerTimeout);
    }

    const streamState = getStreamState(payload);
    const sources = summarizeStreamSources(payload);
    const pendingDetails = getProviderPendingDetails(payload);
    logger.info('Stream provider response', {
      titleId: id,
      clientRequestId,
      season: season || null,
      episode: episode || null,
      attempt,
      httpStatus: response.status,
      state: streamState,
      providerState: pendingDetails.state,
      providerMessage: pendingDetails.message,
      providerCode: pendingDetails.providerCode,
      providerOperationId: pendingDetails.operationId,
      providerRetryAfterMs: pendingDetails.retryAfterMs,
      providerResponseKeys: pendingDetails.responseKeys,
      providerDataKeys: pendingDetails.dataKeys,
      sourceCount: sources.length,
      sources,
      durationMs: Date.now() - requestStartedAt,
    });

    if (!response.ok) {
      const isTemporary = response.status === 408 || response.status === 429 || response.status >= 500;
      return res.status(isTemporary ? 503 : response.status).json({
        status: isTemporary ? 'error' : 'unavailable',
        message: payload?.message || 'The stream provider could not supply this title.',
      });
    }

    if (streamState === 'ready') {
      // Cache only verified playable sources. Signed URL freshness is unknown,
      // so keep the existing short cache window for ready results only.
      await redis.set(cacheKey, JSON.stringify(payload), 'EX', TTL_STREAMS);
      return res.status(200).json({ status: 'ready', data: payload });
    }

    if (streamState === 'unavailable') {
      return res.status(200).json({
        status: 'unavailable',
        message: payload?.message || 'No playable stream is available for this title.',
      });
    }

    if (streamState === 'error') {
      return res.status(503).json({
        status: 'error',
        retryable: true,
        retryAfterMs: pendingDetails.retryAfterMs || 4000,
        message: pendingDetails.message || 'The stream provider is temporarily unavailable.',
        ...(pendingDetails.operationId ? { providerOperationId: pendingDetails.operationId } : {}),
      });
    }

    return res.status(200).json({
      status: 'pending',
      retryAfterMs: pendingDetails.retryAfterMs || 4000,
      message: pendingDetails.message || 'The stream is still being prepared.',
      ...(pendingDetails.operationId ? { providerOperationId: pendingDetails.operationId } : {}),
    });
  } catch (error) {
    const timedOut = error?.message === 'Stream provider request timed out.';
    logger.error('Error fetching stream from provider', {
      titleId: id,
      clientRequestId,
      season: season || null,
      episode: episode || null,
      attempt,
      timedOut,
      durationMs: Date.now() - requestStartedAt,
      error: error?.message || 'Unknown stream provider error',
    });
    return res.status(503).json({
      status: 'error',
      retryable: true,
      retryAfterMs: 4000,
      message: timedOut ? 'The stream provider took too long to respond.' : 'Failed to fetch video stream.',
    });
  }
});

// GET /api/movies/cache/flush-streams
router.get('/movies/cache/flush-streams', async (req, res) => {
  try {
    const keys = await redis.keys('moviezone:stream:*');
    if (keys.length > 0) {
      await redis.del(...keys);
    }
    logger.info(`Flushed ${keys.length} cached stream keys from Redis`);
    return res.status(200).json({
      success: true,
      message: `Successfully cleared ${keys.length} cached stream keys.`,
    });
  } catch (error) {
    logger.error('Error flushing stream cache:', error);
    return res.status(500).json({ success: false, error: error.message });
  }
});

// GET /api/movies/titles/:id/related
router.get('/movies/titles/:id/related', async (req, res) => {
  const { id } = req.params;
  const forceRefresh = req.query.refresh === 'true';
  const cacheKey = `moviezone:title:${id}:related`;

  try {
    // 1. Check Redis Cache
    const cachedData = forceRefresh ? null : await redis.get(cacheKey);
    if (!forceRefresh && cachedData) {
      return res.status(200).json(JSON.parse(cachedData));
    }

    // 2. Query MovieZone Partner API for related / recommendations
    let response = await fetch(`${MOVIEZONE_BASE_URL}/titles/${id}/related`, {
      headers: { 'X-API-Key': MOVIEZONE_API_KEY },
    });

    let payload = await response.json();

    // 3. Fallback: If MovieZone has no specific related list, fetch home recommendations
    if (!response.ok || !payload.data || payload.data.length === 0) {
      const homeRes = await fetch(`${MOVIEZONE_BASE_URL}/home`, {
        headers: { 'X-API-Key': MOVIEZONE_API_KEY },
      });
      const homePayload = await homeRes.json();
      
      payload = {
        status: 'success',
        data: homePayload.data?.recommendations || homePayload.data?.trending || [],
      };
    }

    // 4. Save to Redis for 1 Hour
    await redis.set(cacheKey, JSON.stringify(payload), 'EX', TTL_TITLE);

    return res.status(200).json(payload);
  } catch (error) {
    logger.error(`Error fetching related content for ${id}:`, error);
    return res.status(500).json({ status: 'error', message: 'Failed to fetch related movies' });
  }
});

// Standard TMDB Genre ID to Name Mapping
const TMDB_GENRE_MAP = {
  28: 'action',
  12: 'adventure',
  16: 'animation',
  35: 'comedy',
  80: 'crime',
  99: 'documentary',
  18: 'drama',
  10751: 'family',
  14: 'fantasy',
  36: 'history',
  27: 'horror',
  10402: 'music',
  9648: 'mystery',
  10749: 'romance',
  878: 'sci-fi',
  10770: 'tv movie',
  53: 'thriller',
  10752: 'war',
  37: 'western',
  10759: 'action',
  10762: 'family',
  10765: 'sci-fi',
  10768: 'war',
};

// Helper function for multi-genre matching (supporting "Drama, Crime", "Sci-Fi & Fantasy", arrays, and TMDB IDs)
function itemMatchesGenre(item, targetGenre) {
  if (!targetGenre) return true;
  const target = targetGenre.trim().toLowerCase();
  if (!target || target === 'all') return true;

  const rawGenre = item?.genre ?? item?.genres ?? item?.genre_ids ?? item?.genreIds;
  if (!rawGenre) return false;

  const tokens = [];

  const addToken = (token) => {
    if (token == null) return;
    const clean = String(token).trim().toLowerCase();
    if (!clean) return;
    tokens.push(clean);
    const num = Number(clean);
    if (!isNaN(num) && TMDB_GENRE_MAP[num]) {
      tokens.push(TMDB_GENRE_MAP[num]);
    }
  };

  const processValue = (val) => {
    if (val == null) return;
    if (typeof val === 'number') {
      addToken(val);
    } else if (typeof val === 'string') {
      const parts = val.split(/[,/|•&]+/).map((p) => p.trim()).filter(Boolean);
      for (const part of parts) {
        addToken(part);
      }
    } else if (typeof val === 'object' && val !== null) {
      if (val.name) processValue(val.name);
      if (val.id) processValue(val.id);
    }
  };

  if (Array.isArray(rawGenre)) {
    rawGenre.forEach(processValue);
  } else {
    processValue(rawGenre);
  }

  return tokens.some((token) => {
    if (token === target) return true;
    if (token.includes(target) || target.includes(token)) return true;
    if ((target === 'sci-fi' || target === 'science fiction') && (token.includes('sci-fi') || token.includes('science fiction'))) {
      return true;
    }
    return false;
  });
}

function itemHasExactKDramaTag(item) {
  const tokens = [];

  const collect = (value) => {
    if (value == null) return;
    if (Array.isArray(value)) {
      value.forEach(collect);
      return;
    }
    if (typeof value === 'object') {
      if (value.name != null) collect(value.name);
      if (value.id != null) collect(value.id);
      return;
    }
    if (typeof value === 'string') {
      value.split(/[,/|•&]+/).forEach((part) => tokens.push(part.trim().toLowerCase()));
      return;
    }
    tokens.push(String(value).trim().toLowerCase());
  };

  collect(item?.genre);
  collect(item?.genres);
  collect(item?.genre_ids);
  collect(item?.genreIds);
  return tokens.some((token) => token === 'k-drama' || token === 'kdrama');
}

// Convert numeric genre IDs or comma-delimited strings to human-readable names for API consumers
function normalizeItemGenre(item) {
  if (!item || typeof item !== 'object') return item;
  const rawGenre = item.genre ?? item.genres ?? item.genre_ids ?? item.genreIds;
  if (!rawGenre) return item;

  const names = [];

  const addName = (val) => {
    if (val == null) return;
    if (typeof val === 'number') {
      if (TMDB_GENRE_MAP[val]) names.push(TMDB_GENRE_MAP[val]);
    } else if (typeof val === 'string') {
      const parts = val.split(/[,/|•&]+/).map((p) => p.trim()).filter(Boolean);
      for (const p of parts) {
        const num = Number(p);
        if (!isNaN(num) && TMDB_GENRE_MAP[num]) {
          names.push(TMDB_GENRE_MAP[num]);
        } else if (p.toLowerCase() !== 'all') {
          names.push(p);
        }
      }
    } else if (typeof val === 'object' && val !== null) {
      if (val.name) addName(val.name);
      else if (val.id) addName(val.id);
    }
  };

  if (Array.isArray(rawGenre)) {
    rawGenre.forEach(addName);
  } else {
    addName(rawGenre);
  }

  if (names.length > 0) {
    const uniqueNames = [...new Set(names)].map(
      (n) => n.charAt(0).toUpperCase() + n.slice(1)
    );
    item.genre = uniqueNames.join(', ');
  }

  return item;
}

// GET /api/movies/genres
router.get('/movies/genres', async (req, res) => {
  const cacheKey = 'moviezone:genres';
  const TTL_GENRES = 24 * 60 * 60; // 24 Hours

  try {
    const cachedData = await redis.get(cacheKey);
    if (cachedData) {
      return res.status(200).json(JSON.parse(cachedData));
    }

    const response = await fetch(`${MOVIEZONE_BASE_URL}/genres`, {
      headers: { 'X-API-Key': MOVIEZONE_API_KEY },
    });

    let genres = [];
    if (response.ok) {
      const payload = await response.json();
      genres = payload.data?.genres || payload.genres || [];
    }

    // Default fallback if API returned empty
    if (!Array.isArray(genres) || genres.length === 0) {
      genres = [
        'action', 'adventure', 'animation', 'comedy', 'crime', 'documentary',
        'drama', 'family', 'fantasy', 'history', 'horror', 'music',
        'mystery', 'romance', 'sci-fi', 'thriller', 'war', 'western',
      ];
    }

    const responsePayload = {
      status: 'success',
      success: true,
      data: { genres },
    };

    await redis.set(cacheKey, JSON.stringify(responsePayload), 'EX', TTL_GENRES);
    return res.status(200).json(responsePayload);
  } catch (error) {
    logger.error('Error fetching genres:', error);
    return res.status(200).json({
      status: 'success',
      success: true,
      data: {
        genres: [
          'action', 'adventure', 'animation', 'comedy', 'crime', 'documentary',
          'drama', 'family', 'fantasy', 'history', 'horror', 'music',
          'mystery', 'romance', 'sci-fi', 'thriller', 'war', 'western',
        ],
      },
    });
  }
});

// GET /api/movies/search?q=...&genre=...
router.get('/movies/search', async (req, res) => {
  const queryParam = req.query.q || req.query.query || '';
  const genreParam = req.query.genre || '';

  const cleanQuery = String(queryParam).trim().toLowerCase();
  const cleanGenre = String(genreParam).trim().toLowerCase() === 'all' ? '' : String(genreParam).trim().toLowerCase();
  const isKDramaRequest = cleanGenre === 'k-drama' || cleanGenre === 'kdrama';
  const offsetValue = Number.parseInt(String(req.query.offset ?? '0'), 10);
  const limitValue = Number.parseInt(String(req.query.limit ?? '18'), 10);
  const offset = Number.isFinite(offsetValue) ? Math.max(0, offsetValue) : 0;
  const limit = Number.isFinite(limitValue) ? Math.min(18, Math.max(1, limitValue)) : 18;
  const cacheKey = `moviezone:search:v3:q=${encodeURIComponent(cleanQuery)}:g=${encodeURIComponent(cleanGenre)}`;

  try {
    // Cache the complete filtered provider result. The client receives slices
    // from this stable snapshot as it requests later batches.
    const cachedData = await redis.get(cacheKey);
    if (cachedData) {
      const cachedItems = JSON.parse(cachedData);
      if (Array.isArray(cachedItems)) {
        const items = cachedItems.slice(offset, offset + limit);
        const hasMore = offset + items.length < cachedItems.length;
        return res.status(200).json({
          status: 'success',
          success: true,
          data: {
            items,
            pagination: {
              offset,
              limit,
              total: cachedItems.length,
              hasMore,
              nextOffset: hasMore ? offset + items.length : null,
            },
          },
        });
      }
    }

    let searchList = [];
    let providerReturnedItems = false;

    // 2. Query MovieZone Partner API
    if (cleanQuery) {
      // 2A. Search by title / keyword: GET /search?q=...&type=all
      const searchUrl = `${MOVIEZONE_BASE_URL}/search?q=${encodeURIComponent(cleanQuery)}&type=all`;
      const response = await fetch(searchUrl, {
        headers: { 'X-API-Key': MOVIEZONE_API_KEY },
      });

      if (response.ok) {
        const payload = await response.json();
        const items =
          payload.data?.items ||
          payload.data?.results ||
          payload.data?.subjects ||
          payload.items ||
          (Array.isArray(payload.data) ? payload.data : []);

        if (Array.isArray(items) && items.length > 0) {
          searchList = items;
          providerReturnedItems = true;
        }
      }

      // If user typed a genre name (e.g. "action", "western") and direct title search returned 0 items,
      // attempt genre browsing as an intelligent query resolution
      if (!providerReturnedItems) {
        try {
          const genreBrowseRes = await fetch(`${MOVIEZONE_BASE_URL}/genres/${encodeURIComponent(cleanQuery)}`, {
            headers: { 'X-API-Key': MOVIEZONE_API_KEY },
          });
          if (genreBrowseRes.ok) {
            const genreBrowsePayload = await genreBrowseRes.json();
            const genreItems = genreBrowsePayload.data?.items || genreBrowsePayload.data || [];
            if (Array.isArray(genreItems) && genreItems.length > 0) {
              searchList = genreItems;
              providerReturnedItems = true;
            }
          }
        } catch {
          // Ignore and continue
        }
      }

      // If a genre pill was also selected, filter the search results by genre (multi-genre support)
      if (cleanGenre && searchList.length > 0) {
        searchList = isKDramaRequest
          ? searchList.filter(itemHasExactKDramaTag)
          : searchList.filter((item) => itemMatchesGenre(item, cleanGenre));
      }
    } else if (cleanGenre) {
      // 2B. Browse by selected genre pill: GET /genres/:genre
      const genreUrl = `${MOVIEZONE_BASE_URL}/genres/${encodeURIComponent(cleanGenre)}`;
      const response = await fetch(genreUrl, {
        headers: { 'X-API-Key': MOVIEZONE_API_KEY },
      });

      if (response.ok) {
        const payload = await response.json();
        const items =
          payload.data?.items ||
          payload.data?.results ||
          (Array.isArray(payload.data) ? payload.data : []);

        if (Array.isArray(items) && items.length > 0) {
          searchList = items;
          providerReturnedItems = true;
        }
      }

      // K-drama is a strict source category: only explicit k-drama/kdrama
      // genre tags qualify. Do not broaden it to generic Drama or the home feed.
      if (isKDramaRequest) {
        searchList = searchList.filter(itemHasExactKDramaTag);
        providerReturnedItems = searchList.length > 0;
      }
    }

    // 3. Fallback Layer: Only execute if provider completely returned 0 items from the start
    if (!providerReturnedItems && cleanQuery && !isKDramaRequest) {
      logger.info(`Provider API returned empty for q="${cleanQuery}", g="${cleanGenre}". Executing fallback catalog filter...`);

      const homeRes = await fetch(`${MOVIEZONE_BASE_URL}/home`, {
        headers: { 'X-API-Key': MOVIEZONE_API_KEY },
      });
      const homePayload = await homeRes.json();

      const catalogPool = [
        ...(homePayload.data?.trending || []),
        ...(homePayload.data?.movies || []),
        ...(homePayload.data?.series || []),
        ...(homePayload.data?.recommendations || []),
        ...(homePayload.data?.continueWatching || []),
      ];

      // Remove duplicates by ID
      const uniqueCatalog = Array.from(
        new Map(catalogPool.map((item) => [item.id, item])).values()
      );

      searchList = uniqueCatalog.filter((item) => {
        const itemTitle = (item.title || item.name || '').toLowerCase();
        // Search fallback remains title based, matching MovieZone's documented
        // /search behavior instead of returning unrelated overview/genre hits.
        const matchesQuery = cleanQuery
          ? itemTitle.includes(cleanQuery)
          : true;

        // Check if selected chip genre matches (multi-genre support)
        const matchesGenre = cleanGenre
          ? itemMatchesGenre(item, cleanGenre)
          : true;

        return matchesQuery && matchesGenre;
      });
    }

    const formattedList = searchList.map(normalizeItemGenre);
    await redis.set(cacheKey, JSON.stringify(formattedList), 'EX', 15 * 60);
    const items = formattedList.slice(offset, offset + limit);
    const hasMore = offset + items.length < formattedList.length;

    return res.status(200).json({
      status: 'success',
      success: true,
      data: {
        items,
        pagination: {
          offset,
          limit,
          total: formattedList.length,
          hasMore,
          nextOffset: hasMore ? offset + items.length : null,
        },
      },
    });
  } catch (error) {
    logger.error('Error in search route:', error);
    return res.status(500).json({ status: 'error', success: false, message: 'Search execution failed' });
  }
});

export default router;
