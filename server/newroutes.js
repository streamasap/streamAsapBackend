import express from 'express';
import logger from '../config/logger.js';
import authRouter from './routes/auth.js';
import { prefetchCatalogue, getTopPicksPillBatch, parseIncludeHero } from './routes/moviecatalogue.js';
import { extractSearchItems } from './routes/moviesearch.js';
import { parseSeriesInfo } from './routes/detailsandepisodds.js';
import { formatStreamPayload } from './routes/stream.js';
import { getDownloadInfo, proxyDownloadStream, prepareDownloadSubtitles } from './routes/download.js';
import redis from '../config/redis.js';

const router = express.Router();

router.use('/auth', authRouter);


const MOVIEBOX_SERVICE_URL = process.env.MOVIEBOX_SERVICE_URL;

// api to get catalogue for home contents by having prepared herocarousel, toppicks, toppicks batch 1, trending items, then caches full top picks
router.get('/prefetchdatav1', async (req, res) => {
    try {
        const forceRefresh = req.query?.refresh === '1' || req.query?.refresh === 'true';
        const includeHero = parseIncludeHero(req.query?.includeHero);
        const result = await prefetchCatalogue({ forceRefresh, includeHero });

        return res.status(200).json({
            success: true,
            ...result,
        });
    } catch (error) {
        if (error?.code === 'ALL_ENDPOINTS_FAILED') {
            logger.error('[MovieBox] all prefetch requests failed', { errors: error.errors });
            return res.status(502).json({
                success: false,
                message: 'MovieBox request failed.',
                errors: error.errors,
            });
        }

        logger.error('[MovieBox] request failed', {
            error: error instanceof Error ? error.message : String(error),
        });
        return res.status(502).json({
            success: false,
            message: 'MovieBox request failed.',
        });
    }
});

// api to get next batches whether pill is empty/all or present
router.get('/toppicksv1/:pill', async (req, res) => {
    try {
        const rawPill = typeof req.params?.pill === 'string' ? req.params.pill.trim() : '';
        const pill = rawPill === '' || rawPill === '_' || rawPill === 'all' ? null : rawPill;

        const rawBatch = req.query?.batch;
        const batch =
            rawBatch !== undefined && rawBatch !== ''
                ? Number.parseInt(rawBatch, 10)
                : 2;
        const forceRefresh = req.query?.refresh === '1' || req.query?.refresh === 'true';

        if (Number.isNaN(batch) || batch < 1) {
            return res.status(400).json({
                success: false,
                message: 'Invalid batch number. Pass a positive integer in ?batch=N.',
            });
        }

        const result = await getTopPicksPillBatch({ pill, batch, forceRefresh });

        return res.status(200).json({
            success: true,
            ...result,
        });
    } catch (error) {
        logger.error('[MovieBox] pill batch request failed', {
            error: error instanceof Error ? error.message : String(error),
        });
        return res.status(502).json({
            success: false,
            message: 'MovieBox pill batch request failed.',
        });
    }
});

// API to pull cached top picks (Global Hits) for search when text input is empty and a genre pill is active
router.get('/getToppicksv1', async (req, res) => {
    try {
        if (!MOVIEBOX_SERVICE_URL) {
            throw new Error('MOVIEBOX_SERVICE_URL is not configured');
        }

        const TOP_PICKS_CACHE_KEY = 'streamAsap:topPicks:v1';
        const rawCached = await redis.get(TOP_PICKS_CACHE_KEY);

        if (!rawCached) {
            logger.info('[Search] getToppicksv1 cache miss:', TOP_PICKS_CACHE_KEY);
            return res.status(200).json({
                success: true,
                source: 'redis',
                data: [],
            });
        }

        const parsedData = JSON.parse(rawCached);
        const globalHits = Array.isArray(parsedData?.data?.globalHits)
            ? parsedData.data.globalHits
            : Array.isArray(parsedData?.globalHits)
                ? parsedData.globalHits
                : [];

        logger.info('[Search] getToppicksv1 globalHits count:', globalHits.length);
        logger.info('[Search] getToppicksv1 globalHits:', globalHits);

        return res.status(200).json({
            success: true,
            source: 'redis',
            data: globalHits,
        });
    } catch (error) {
        logger.error('[Search] Fetch top picks failed for global hits', {
            error: error instanceof Error ? error.message : String(error),
        });
        return res.status(502).json({
            success: false,
            message: 'MovieBox Fetch top picks failed for global hits.',
        });
    }
});

// api to search for items by query text (q) and optional page
router.get('/searchmoviev1', async (req, res) => {
    const q = typeof req.query?.q === 'string' ? req.query.q.trim() : '';
    const rawPage = req.query?.page;
    const parsedPage =
        rawPage !== undefined && rawPage !== '' ? Number.parseInt(String(rawPage), 10) : 1;
    const page = Number.isFinite(parsedPage) && parsedPage > 0 ? parsedPage : 1;

    logger.info('[Search] Query received', { q, page });

    if (!q) {
        return res.status(400).json({
            success: false,
            message: 'Query parameter "q" is required.',
        });
    }

    try {
        if (!MOVIEBOX_SERVICE_URL) {
            throw new Error('MOVIEBOX_SERVICE_URL is not configured');
        }

        const params = new URLSearchParams({
            q,
            page: String(page),
        });

        const upstreamUrl = `${MOVIEBOX_SERVICE_URL}/search?${params.toString()}`;
        const response = await fetch(upstreamUrl);
        const data = await response.json();
        const items = extractSearchItems(data);
        const total = items.length;

        logger.info('[Search] Data received', {
            status: response.status,
            q,
            page,
            total,
        });

        if (!response.ok) {
            return res.status(response.status).json({
                success: false,
                q,
                page,
                total,
                data,
            });
        }

        return res.status(200).json({
            success: true,
            q,
            page,
            total,
            data,
        });
    } catch (error) {
        logger.error('[Search] request failed', {
            endpoint: '/search',
            q,
            page,
            error: error instanceof Error ? error.message : String(error),
        });
        return res.status(502).json({ success: false, message: 'Search request failed.' });
    }
});

// api to fetch details for a title by id, plus episodes when seriesInfo is true
router.get('/detailsv1/:id', async (req, res) => {
    const { id } = req.params;
    const includeSeriesInfo = parseSeriesInfo(req.query?.seriesInfo);
    const endpoints = includeSeriesInfo ? ['detail', 'episodes'] : ['detail'];

    try {
        if (!MOVIEBOX_SERVICE_URL) {
            throw new Error('MOVIEBOX_SERVICE_URL is not configured');
        }

        const results = await Promise.allSettled(
            endpoints.map(async (section) => {
                const response = await fetch(
                    `${MOVIEBOX_SERVICE_URL}/${section}/${encodeURIComponent(id)}`
                );

                logger.info(`[Details:${section}] Data received`, {
                    id,
                    status: response.status,
                });

                if (!response.ok) {
                    throw new Error(`Upstream status ${response.status}`);
                }

                return response.json();
            })
        );

        const payload = {};
        const errors = {};
        let hasSuccess = false;

        endpoints.forEach((section, index) => {
            const outcome = results[index];
            if (outcome.status === 'fulfilled') {
                payload[section] = outcome.value;
                hasSuccess = true;
            } else {
                payload[section] = null;
                errors[section] =
                    outcome.reason instanceof Error
                        ? outcome.reason.message
                        : String(outcome.reason);
            }
        });

        if (!hasSuccess) {
            logger.error('[Details] All upstream detail requests failed', { id, errors });
            return res.status(502).json({
                success: false,
                message: 'MovieBox request failed.',
                errors,
            });
        }

        return res.status(200).json({
            success: true,
            id,
            seriesInfo: includeSeriesInfo,
            data: payload,
            ...(Object.keys(errors).length > 0 ? { errors } : {}),
        });
    } catch (error) {
        logger.error('[Details] request failed', {
            endpoint: `/details/${id}`,
            error: error instanceof Error ? error.message : String(error),
        });
        return res.status(502).json({ success: false, message: 'Details request failed.' });
    }
});

// api for stream via subject id with optional season, episode, quality, and resource params
router.get('/streamv1/:id', async (req, res) => {
    const { id } = req.params;

    try {
        if (!MOVIEBOX_SERVICE_URL) {
            throw new Error('MOVIEBOX_SERVICE_URL is not configured');
        }

        const params = new URLSearchParams();
        const { season, episode, quality, resource_id, quality_first } = req.query ?? {};

        if (season !== undefined && String(season).trim() !== '') {
            params.set('season', String(season).trim());
        }
        if (episode !== undefined && String(episode).trim() !== '') {
            params.set('episode', String(episode).trim());
        }
        if (quality !== undefined && String(quality).trim() !== '') {
            params.set('quality', String(quality).trim());
        }
        if (resource_id !== undefined && String(resource_id).trim() !== '') {
            params.set('resource_id', String(resource_id).trim());
        }
        if (quality_first !== undefined && String(quality_first).trim() !== '') {
            params.set('quality_first', String(quality_first).trim().toLowerCase());
        }

        const queryString = params.toString();
        const upstreamUrl = `${MOVIEBOX_SERVICE_URL}/stream/${encodeURIComponent(id)}${queryString ? `?${queryString}` : ''
            }`;

        const response = await fetch(upstreamUrl);
        const data = await response.json();

        logger.info('[Stream] data received', {
            id,
            status: response.status,
            query: Object.fromEntries(params.entries()),
        });

        if (!response.ok) {
            return res.status(response.status).json(data);
        }

        // return res.status(200).json({
        //     success: true,
        //     stream: formatStreamPayload(data),
        // });

        return res.status(response.status).json(data);

    } catch (error) {
        logger.error('[Stream] request failed', {
            endpoint: `/stream/${id}`,
            error: error instanceof Error ? error.message : String(error),
        });
        return res.status(502).json({ success: false, message: 'Stream request failed.' });
    }
});

// api to proxy download for a title by subject id
router.get('/downloadv1/:id', async (req, res) => {
  const { id } = req.params;
  const { season, episode, quality, title, includeSubtitle, metadataOnly } = req.query ?? {};
  logger.info('[Download] Request received', { id, season, episode, quality,
    mode: metadataOnly === 'true' ? 'subtitle-metadata' : 'video', includeSubtitle });

  if (metadataOnly === 'true') {
    if ([season, episode].some(value => value != null && !/^[1-9]\d*$/.test(String(value)))) {
      return res.status(400).json({ success: false, message: 'Invalid season or episode.' });
    }
    const metadata = await prepareDownloadSubtitles({
      id, season, episode, quality, includeSubtitle: includeSubtitle === 'true',
    });
    logger.info('[DownloadSubtitle] Metadata response sent', { id, season, episode,
      includeSubtitle: metadata.includeSubtitle, status: metadata.subtitleStatus,
      subtitleCount: metadata.subtitles.length });
    return res.json({ success: true, season: season ? Number(season) : null,
      episode: episode ? Number(episode) : null, ...metadata });
  }
  if (includeSubtitle === 'true') {
    return res.status(400).json({ success: false, message: 'Subtitle metadata requires metadataOnly=true.' });
  }

  return proxyDownloadStream({
    id,
    season,
    episode,
    quality,
    title,
    req,
    res,
  });
});

// api to fetch download info: single movie, single series episode, or all episodes in a season
router.get('/downloadInfov1/:id', async (req, res) => {
  const { id } = req.params;
  const { season, episode, quality, series, single } = req.query ?? {};

  try {
    const result = await getDownloadInfo({
      id,
      season,
      episode,
      quality,
      series,
      single,
    });

    return res.status(result.statusCode).json(result.body);
  } catch (error) {
    if (error?.statusCode === 400) {
      return res.status(400).json({
        success: false,
        message: error.message,
      });
    }

    logger.error('[DownloadInfo] request failed', {
      endpoint: `/download-info/${id}`,
      error: error instanceof Error ? error.message : String(error),
    });
    return res.status(502).json({
      success: false,
      message: 'Download info request failed.',
    });
  }
});



router.get('/', async (req, res) => { });
export default router;
