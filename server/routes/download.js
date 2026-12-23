import { Readable } from 'node:stream';
import logger from '../../config/logger.js';
import { formatStreamPayload } from './stream.js';

const MOVIEBOX_SERVICE_URL = process.env.MOVIEBOX_SERVICE_URL;

const BINARY_DOWNLOAD_HEADERS = [
  'content-type',
  'content-length',
  'content-disposition',
  'content-range',
  'accept-ranges',
];

/**
 * Ensures the upstream MovieBox service base URL is configured before making requests.
 * Accepts: nothing.
 * Passes out: nothing if configured; throws an Error if MOVIEBOX_SERVICE_URL is missing.
 */
function ensureServiceUrl() {
  if (!MOVIEBOX_SERVICE_URL) {
    throw new Error('MOVIEBOX_SERVICE_URL is not configured');
  }
}

// Subtitle-only preparation never requests the upstream video download.
export async function prepareDownloadSubtitles({ id, season, episode, quality, includeSubtitle }) {
  if (!includeSubtitle) return { includeSubtitle: false, subtitles: [] };
  ensureServiceUrl();
  const params = new URLSearchParams();
  if (season != null) params.set('season', String(season));
  if (episode != null) params.set('episode', String(episode));
  if (quality) params.set('quality', String(quality));
  try {
    logger.info('[DownloadSubtitle] Stream request sent', { id, season, episode, quality });
    const response = await fetch(`${MOVIEBOX_SERVICE_URL}/stream/${encodeURIComponent(id)}?${params}`);
    logger.info('[DownloadSubtitle] Stream response received', { id, season, episode, status: response.status });
    if (!response.ok) {
      logger.info('[DownloadSubtitle] Stream unavailable', { id, season, episode, quality, status: response.status });
      return { includeSubtitle: false, subtitles: [], subtitleStatus: 'unavailable' };
    }
    const stream = formatStreamPayload(await response.json());
    const subtitles = stream.subtitles.filter(track => typeof track?.url === 'string' && track.url.trim());
    if (!subtitles.length && stream.subtitle_url) {
      subtitles.push({ url: stream.subtitle_url });
    }
    logger.info('[DownloadSubtitle] Stream extracted', {
      id, season, episode, quality: stream.quality || quality, subtitleCount: subtitles.length,
      subtitles: subtitles.map(({ id: trackId, lan, lanName, url }) => {
        let path = null;
        try { const parsed = new URL(url); path = `${parsed.origin}${parsed.pathname}`; } catch { /* Invalid URL. */ }
        return { id: trackId, lan, lanName, path };
      }),
    });
    return { includeSubtitle: subtitles.length > 0, subtitles, subtitleStatus: subtitles.length ? 'available' : 'none' };
  } catch {
    logger.info('[DownloadSubtitle] Stream extraction failed', { id, season, episode, quality });
    return { includeSubtitle: false, subtitles: [], subtitleStatus: 'unavailable' };
  }
}

/**
 * Converts a byte count into standardized byte, decimal MB, and binary MiB values.
 * Accepts: rawBytes (number|string|null|undefined) - raw size in bytes.
 * Passes out: {{ bytes: number|null, mb: number|null, mib: number|null }} - formatted size summary.
 */
export function formatBytesSummary(rawBytes) {
  const bytes = Number(rawBytes);
  if (!Number.isFinite(bytes) || bytes <= 0) {
    return {
      bytes: null,
      mb: null,
      mib: null,
    };
  }

  return {
    bytes,
    mb: Number((bytes / 1_000_000).toFixed(2)),
    mib: Number((bytes / (1024 * 1024)).toFixed(2)),
  };
}

/**
 * Parses truthy/falsy query flags like "true", "false", "1", "0", or booleans.
 * Accepts: value (boolean|string|number|null|undefined) - raw flag value; fallback (boolean) - default when empty/undefined.
 * Passes out: {boolean} - normalized boolean flag.
 */
function parseBooleanFlag(value, fallback = false) {
  if (typeof value === 'boolean') return value;
  if (value === undefined || value === null) return fallback;
  const normalized = String(value).trim().toLowerCase();
  if (normalized === '') return fallback;
  if (normalized === 'true' || normalized === '1' || normalized === 'yes') return true;
  if (normalized === 'false' || normalized === '0' || normalized === 'no') return false;
  return fallback;
}

/**
 * Finds the matching season in data.seasons, reads its episode count, and returns [1, 2, ..., count].
 * Accepts: episodesPayload (object|null|undefined) - response from /episodes/{series_id}; targetSeason (number|string) - seasonNumber to match.
 * Passes out: {number[]} - array of episode numbers from 1 up to the season's episode count.
 */
export function extractEpisodeNumbersForSeason(episodesPayload, targetSeason) {
  const seasonNum = Number(targetSeason);
  const seasons = Array.isArray(episodesPayload?.data?.seasons)
    ? episodesPayload.data.seasons
    : Array.isArray(episodesPayload?.seasons)
      ? episodesPayload.seasons
      : [];

  const matchedSeason = seasons.find(
    (s) => Number(s?.seasonNumber ?? s?.season) === seasonNum
  );

  const episodeCount = Array.isArray(matchedSeason?.episodes)
    ? matchedSeason.episodes.length
    : 0;

  if (!Number.isFinite(episodeCount) || episodeCount <= 0) {
    return [];
  }

  return Array.from({ length: episodeCount }, (_, idx) => idx + 1);
}

/**
 * Fetches download info for a single title or specific season/episode/quality from MovieBox.
 * Accepts: id (string) - subject ID; options ({{ season?: number|string, episode?: number|string, quality?: string }}) - optional query parameters.
 * Passes out: Promise<{ season: number|null, episode: number|null, quality: string, size: object, raw: object }> - parsed download info and size summary.
 */
export async function fetchSingleDownloadInfo(id, { season, episode, quality } = {}) {
  ensureServiceUrl();

  const params = new URLSearchParams();
  if (season !== undefined && String(season).trim() !== '') {
    params.set('season', String(season).trim());
  }
  if (episode !== undefined && String(episode).trim() !== '') {
    params.set('episode', String(episode).trim());
  }
  if (quality !== undefined && String(quality).trim() !== '') {
    params.set('quality', String(quality).trim());
  }

  const queryString = params.toString();
  const url = `${MOVIEBOX_SERVICE_URL}/download-info/${encodeURIComponent(id)}${
    queryString ? `?${queryString}` : ''
  }`;

  const response = await fetch(url);
  const data = await response.json();

  if (!response.ok) {
    const err = new Error(data?.detail || data?.message || `Upstream status ${response.status}`);
    err.status = response.status;
    err.data = data;
    throw err;
  }

  const source = data?.data && typeof data.data === 'object' ? data.data : data;
  const rawSize =
    source?.sizeBytes ??
    source?.size_bytes ??
    source?.size ??
    source?.fileSize ??
    source?.file_size ??
    source?.contentLength ??
    source?.content_length ??
    null;

  return {
    season: episode !== undefined ? Number(season) || 1 : source?.season ?? null,
    episode: episode !== undefined ? Number(episode) : source?.episode ?? null,
    quality: source?.quality || quality || '720p',
    size: formatBytesSummary(rawSize),
    raw: data,
  };
}

/**
 * Orchestrates download info lookup for a single movie/episode or loops across all episodes of a season when series is true.
 * Accepts: params ({{ id: string, season?: number|string, episode?: number|string, quality?: string, series?: boolean|string, single?: boolean|string }}) - lookup options.
 * Passes out: Promise<{ statusCode: number, body: object }> - HTTP status code and structured JSON response payload.
 */
export async function getDownloadInfo({
  id,
  season,
  episode,
  quality,
  series = false,
  single = false,
} = {}) {
  const cleanId = String(id ?? '').trim();
  if (!cleanId) {
    const err = new Error('Subject id is required.');
    err.statusCode = 400;
    throw err;
  }

  ensureServiceUrl();

  const isSeries = parseBooleanFlag(series, false);
  const forceSingle = parseBooleanFlag(single, false);
  const hasSeason = season !== undefined && String(season).trim() !== '';
  const hasEpisode = episode !== undefined && String(episode).trim() !== '';
  const resolvedQuality =
    quality !== undefined && String(quality).trim() !== ''
      ? String(quality).trim()
      : '720p';

  // Movie mode (series=false): single lookup without looping season episodes
  if (!isSeries) {
    const info = await fetchSingleDownloadInfo(cleanId, {
      season: hasSeason ? String(season).trim() : undefined,
      episode: hasEpisode ? String(episode).trim() : undefined,
      quality: resolvedQuality,
    });

    logger.info('[DownloadInfo] Single movie download info fetched', {
      id: cleanId,
      quality: info.quality,
      size: info.size,
    });

    return {
      statusCode: 200,
      body: {
        success: true,
        id: cleanId,
        series: false,
        type: 'movie',
        quality: info.quality,
        size: info.size,
        data: info.raw,
      },
    };
  }

  const seasonNum = hasSeason
    ? Math.max(1, Number.parseInt(String(season).trim(), 10) || 1)
    : 1;

  // Series single-episode mode when single=true or a specific episode is requested
  if (forceSingle || hasEpisode) {
    const targetEpisode = hasEpisode
      ? Math.max(1, Number.parseInt(String(episode).trim(), 10) || 1)
      : 1;

    const info = await fetchSingleDownloadInfo(cleanId, {
      season: seasonNum,
      episode: targetEpisode,
      quality: resolvedQuality,
    });

    logger.info('[DownloadInfo] Single series episode download info fetched', {
      id: cleanId,
      series: true,
      season: seasonNum,
      episode: targetEpisode,
      quality: info.quality,
      size: info.size,
    });

    return {
      statusCode: 200,
      body: {
        success: true,
        id: cleanId,
        series: true,
        type: 'series-episode',
        season: seasonNum,
        episode: targetEpisode,
        quality: info.quality,
        size: info.size,
        data: info.raw,
      },
    };
  }

  // Series season loop: fetch /episodes/{id}, get episode count for seasonNum, loop 1..count
  let episodeNumbers = [];

  try {
    const epRes = await fetch(`${MOVIEBOX_SERVICE_URL}/episodes/${encodeURIComponent(cleanId)}`);
    if (epRes.ok) {
      const epJson = await epRes.json();
      episodeNumbers = extractEpisodeNumbersForSeason(epJson, seasonNum);
      logger.info('[DownloadInfo] Season episode discovery', {
        id: cleanId,
        season: seasonNum,
        discoveredCount: episodeNumbers.length,
      });
    } else {
      logger.warn('[DownloadInfo] /episodes endpoint returned non-OK status', {
        id: cleanId,
        season: seasonNum,
        status: epRes.status,
      });
    }
  } catch (epErr) {
    logger.warn('[DownloadInfo] Could not load /episodes for season discovery', {
      id: cleanId,
      season: seasonNum,
      error: epErr instanceof Error ? epErr.message : String(epErr),
    });
  }

  if (episodeNumbers.length === 0) {
    episodeNumbers = [1];
  }

  const settled = await Promise.allSettled(
    episodeNumbers.map((epNum) =>
      fetchSingleDownloadInfo(cleanId, {
        season: seasonNum,
        episode: epNum,
        quality: resolvedQuality,
      })
    )
  );

  const episodes = [];
  const errors = [];
  let totalBytes = 0;

  settled.forEach((outcome, idx) => {
    const epNum = episodeNumbers[idx];
    if (outcome.status === 'fulfilled') {
      if (typeof outcome.value.size?.bytes === 'number') {
        totalBytes += outcome.value.size.bytes;
      }
      episodes.push({
        episode: epNum,
        season: seasonNum,
        quality: outcome.value.quality,
        size: outcome.value.size,
        data: outcome.value.raw,
      });
    } else {
      errors.push({
        episode: epNum,
        message:
          outcome.reason instanceof Error
            ? outcome.reason.message
            : String(outcome.reason),
      });
    }
  });

  if (episodes.length === 0) {
    return {
      statusCode: 502,
      body: {
        success: false,
        id: cleanId,
        series: true,
        season: seasonNum,
        quality: resolvedQuality,
        message: 'Could not retrieve download info for any episode in this season.',
        errors,
      },
    };
  }

  logger.info('[DownloadInfo] Season download info fetched', {
    id: cleanId,
    series: true,
    season: seasonNum,
    quality: resolvedQuality,
    episodeCount: episodes.length,
    totalSize: formatBytesSummary(totalBytes),
  });

  return {
    statusCode: 200,
    body: {
      success: true,
      id: cleanId,
      series: true,
      type: 'series-season',
      season: seasonNum,
      quality: resolvedQuality,
      episodeCount: episodes.length,
      totalSize: formatBytesSummary(totalBytes),
      episodes,
      ...(errors.length > 0 ? { errors } : {}),
    },
  };
}

/**
 * Proxies a binary video download from MovieBox to the Express response with stream/disconnect handling.
 * Accepts: params ({{ id: string, season?: number|string, episode?: number|string, quality?: string, title?: string, req: Request, res: Response }}) - download query params and Express req/res objects.
 * Passes out: Promise<void> - pipes binary stream or writes JSON error response directly to res.
 */
export async function proxyDownloadStream({
  id,
  season,
  episode,
  quality,
  title,
  req,
  res,
}) {
  const cleanId = String(id ?? '').trim();

  try {
    ensureServiceUrl();

    const params = new URLSearchParams();
    if (season !== undefined && String(season).trim() !== '') {
      params.set('season', String(season).trim());
    }
    if (episode !== undefined && String(episode).trim() !== '') {
      params.set('episode', String(episode).trim());
    }
    if (quality !== undefined && String(quality).trim() !== '') {
      params.set('quality', String(quality).trim());
    }
    if (title !== undefined && String(title).trim() !== '') {
      params.set('title', String(title).trim());
    }

    const queryString = params.toString();
    const downloadUrl = `${MOVIEBOX_SERVICE_URL}/download/${encodeURIComponent(cleanId)}${
      queryString ? `?${queryString}` : ''
    }`;

    const response = await fetch(downloadUrl);
    const rawContentLength = response.headers.get('content-length');
    const contentLengthBytes = rawContentLength ? Number(rawContentLength) : null;
    const sizeSummary = formatBytesSummary(contentLengthBytes);

    logger.info('[Download] upstream response received', {
      id: cleanId,
      status: response.status,
      contentType: response.headers.get('content-type'),
      contentLength: rawContentLength,
      sizeMb: sizeSummary.mb,
      sizeMib: sizeSummary.mib,
      query: Object.fromEntries(params.entries()),
    });

    if (!response.ok || !response.body) {
      const errorText = await response.text().catch(() => '');
      let message = 'Download could not be retrieved.';
      try {
        const parsed = JSON.parse(errorText);
        message = parsed?.detail || parsed?.message || message;
      } catch {
        if (errorText) message = errorText.slice(0, 200);
      }

      return res.status(response.status || 502).json({
        success: false,
        message,
      });
    }

    res.status(response.status);
    for (const header of BINARY_DOWNLOAD_HEADERS) {
      const value = response.headers.get(header);
      if (value) res.setHeader(header, value);
    }
    res.setHeader('Cache-Control', 'no-store');

    const bodyStream = Readable.fromWeb(response.body);

    bodyStream.on('error', (streamError) => {
      logger.warn('[Download] stream interrupted', {
        id: cleanId,
        error: streamError instanceof Error ? streamError.message : String(streamError),
      });
      if (!res.headersSent) {
        res.status(502).json({ success: false, message: 'Download stream interrupted.' });
      } else if (!res.writableEnded) {
        res.end();
      }
    });

    req.on('aborted', () => {
      bodyStream.destroy(new Error('Client aborted download'));
    });

    res.on('close', () => {
      if (!res.writableEnded) {
        bodyStream.destroy(new Error('Client closed download connection'));
      }
    });

    bodyStream.pipe(res);
  } catch (error) {
    logger.error('[Download] request failed', {
      endpoint: `/download/${cleanId}`,
      error: error instanceof Error ? error.message : String(error),
    });
    if (!res.headersSent) {
      return res.status(502).json({ success: false, message: 'Download request failed.' });
    }
    if (!res.writableEnded) {
      res.end();
    }
  }
}
