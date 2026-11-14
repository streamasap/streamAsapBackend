import dotenv from 'dotenv';
import express from 'express';
import jwt from 'jsonwebtoken';

import logger from "../config/logger.js";
import { User } from "../config/models.js";
import redis from '../config/redis.js';
import twilioClient from '../config/twilio.js';

dotenv.config({ quiet: true });

const router = express.Router();

const MOVIEZONE_BASE_URL = process.env.MOVIEZONE_BASE_URL;
const MOVIEZONE_API_KEY = process.env.MOVIEZONE_API_KEY;

// Cache TTL Configurations (in seconds)
const TTL_HOME = 15 * 60;          // 15 Minutes for Home Catalog
const TTL_TITLE = 60 * 60;         // 1 Hour for Title Metadata
const TTL_SEASONS = 2 * 60 * 60;    // 2 Hours for Season Episode Lists
const TTL_STREAMS = 5 * 60;        // 5 Minutes for verified playable stream links
const STREAM_PROVIDER_TIMEOUT_MS = 45_000;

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

    const responsePayload = {
      success: true,
      data: payload.data,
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

// GET /api/movies/search?query=...&genre=...
router.get('/movies/search', async (req, res) => {
  const { query = '', genre = '' } = req.query;
  const cleanQuery = query.trim().toLowerCase();
  const cleanGenre = genre === 'All' ? '' : genre.trim().toLowerCase();

  const cacheKey = `moviezone:search:q=${cleanQuery}:g=${cleanGenre}`;

  try {
    // 1. Check Redis Cache
    const cachedData = await redis.get(cacheKey);
    if (cachedData) {
      logger.info(`Serving search from Redis: q="${cleanQuery}", g="${cleanGenre}"`);
      return res.status(200).json(JSON.parse(cachedData));
    }

    let searchList = [];

    // 2. Query MovieZone Partner Search API
    if (cleanQuery || cleanGenre) {
      let searchUrl = `${MOVIEZONE_BASE_URL}/search?`;
      if (cleanQuery) searchUrl += `query=${encodeURIComponent(cleanQuery)}&`;
      if (cleanGenre) searchUrl += `genre=${encodeURIComponent(cleanGenre)}`;

      const response = await fetch(searchUrl, {
        headers: { 'X-API-Key': MOVIEZONE_API_KEY },
      });

      if (response.ok) {
        const payload = await response.json();
        searchList =
          payload.data?.results ||
          payload.data?.subjects ||
          payload.data?.trending ||
          payload.data ||
          payload.results ||
          (Array.isArray(payload) ? payload : []);
      }
    }

    // 3. Fallback Layer: If provider API returned 0 items (e.g. for "action", "vikings", "aquaman")
    if (!Array.isArray(searchList) || searchList.length === 0) {
      logger.info(`Provider API returned empty for "${cleanQuery}". Executing fallback catalog filter...`);

      // Fetch fresh or cached home catalog
      const homeRes = await fetch(`${MOVIEZONE_BASE_URL}/home`, {
        headers: { 'X-API-Key': MOVIEZONE_API_KEY },
      });
      const homePayload = await homeRes.json();

      const catalogPool = [
        ...(homePayload.data?.trending || []),
        ...(homePayload.data?.recommendations || []),
        ...(homePayload.data?.continueWatching || []),
      ];

      // Remove duplicates by ID
      const uniqueCatalog = Array.from(
        new Map(catalogPool.map((item) => [item.id, item])).values()
      );

      searchList = uniqueCatalog.filter((item) => {
        const itemTitle = (item.title || item.name || '').toLowerCase();
        const itemGenre = (item.genre || '').toLowerCase();
        const itemOverview = (item.overview || item.description || '').toLowerCase();

        // Check if query matches Title, Genre, or Overview description
        const matchesQuery = cleanQuery
          ? itemTitle.includes(cleanQuery) ||
            itemGenre.includes(cleanQuery) ||
            itemOverview.includes(cleanQuery) ||
            // Handle plural singular stem variations (e.g., "vikings" matches "viking")
            cleanQuery.startsWith(itemTitle) ||
            itemTitle.startsWith(cleanQuery.slice(0, 4))
          : true;

        // Check if selected chip genre matches
        const matchesGenre = cleanGenre
          ? itemGenre.includes(cleanGenre)
          : true;

        return matchesQuery && matchesGenre;
      });
    }

    const responsePayload = {
      status: 'success',
      data: searchList,
    };

    // 4. Store in Redis for 15 mins
    if (searchList.length > 0) {
      await redis.set(cacheKey, JSON.stringify(responsePayload), 'EX', 15 * 60);
    }

    return res.status(200).json(responsePayload);
  } catch (error) {
    logger.error('Error in search route:', error);
    return res.status(500).json({ status: 'error', message: 'Search execution failed' });
  }
});

export default router;
