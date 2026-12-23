import logger from '../../config/logger.js';
import redis from '../../config/redis.js';

const MOVIEBOX_SERVICE_URL = process.env.MOVIEBOX_SERVICE_URL;

// prefetch data
const ENDPOINTS = ['home', 'trending', 'western', 'asian', 'nollywood', 'anime'];

const HERO_SOURCE_TITLES = [
  'Action Movies',
  'Romance',
  'Nollywood Movie',
  'Christmas Movies 2026',
  'Coming Soon',
  'K-Drama',
];

const HOME_TOPPICK_MAP = {
  nollywood: ['Nollywood Movie', 'Nollywood'],
  action: ['Action Movies'],
  romance: ['Romance'],
  kdrama: ['K-Drama', 'Kdrama', 'Korean Drama'],
  anime: ['Classic Anime', 'Seasonal Anime', 'Anime'],
};

const GLOBAL_HITS_SOURCE_TITLES = [
  'Global Hits',
  'Banner Africa',
  'Christmas Season',
  'Christmas Movies 2026',
  'Coming Soon',
  'Must Watch Black',
  'K-Drama',
  'C-Drama',
  'Nollywood',
  'Nollywood Movie',
  'Action Movies',
  'New Release',
  'New Releases',
  'Hot Returning',
  'Hot Returnings',
  'Classic Anime',
  'Seasonal Anime',
  'Anime',
  'Horror',
  'Romance',
  'Kids and Family',
  'Kids & Family',
];

const IGNORED_TITLES = [
  'Short Drama',
  'Short Dramas',
  'Trending Club & Competition Picks',
  'Trending Club and Competition Picks',
  'Music Video',
  'Music Videos',
  'First Words, Numbers and Life Skills',
];

const TOP_PICKS_CACHE_KEY = 'streamAsap:topPicks:v1';
const TOP_PICKS_CACHE_TTL_SECONDS = 24 * 60 * 60; // 24 hours max cap
const TOP_PICKS_BATCH_1_LIMIT = 24;

function getSecondsUntilNextMidnight(now = new Date()) {
  // Africa/Lagos (WAT) is fixed at UTC+1 (3600000 ms)
  const LAGOS_OFFSET_MS = 60 * 60 * 1000;
  const lagosNowMs = now.getTime() + LAGOS_OFFSET_MS;
  const lagosDate = new Date(lagosNowMs);

  const nextMidnightLagosMs = Date.UTC(
    lagosDate.getUTCFullYear(),
    lagosDate.getUTCMonth(),
    lagosDate.getUTCDate() + 1,
    0,
    0,
    0,
    0
  );

  const remainingSeconds = Math.ceil((nextMidnightLagosMs - lagosNowMs) / 1000);
  return Math.min(TOP_PICKS_CACHE_TTL_SECONDS, Math.max(1, remainingSeconds));
}

function normalizeTitle(title = '') {
  return String(title)
    .replace(/[^\p{L}\p{N}\s-]/gu, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function isIgnoredLabel(value = '') {
  const norm = normalizeTitle(value);
  if (!norm) return false;
  return IGNORED_TITLES.some((ignored) => {
    const normIgnored = normalizeTitle(ignored);
    return norm === normIgnored || norm.includes(normIgnored);
  });
}

function isIgnoredItem(item) {
  if (!item || typeof item !== 'object') return false;
  return (
    isIgnoredLabel(item.title) ||
    isIgnoredLabel(item.genre) ||
    isIgnoredLabel(item.category) ||
    isIgnoredLabel(item.categoryName) ||
    isIgnoredLabel(item.actionType)
  );
}
 
function hasMedia(item) {
  if (!item || typeof item !== 'object') return false;
  return Boolean(item.poster || item.thumbnail || item.cover);
}

function getItemUniqueKey(item) {
  return String(item.subjectId ?? item.id ?? item.title ?? '');
}

function getItemScore(item) {
  if (!item || typeof item !== 'object') return 0;
  const rawScore =
    item.score ?? item.rating ?? item.imdbScore ?? item.doubanScore ?? item.hotScore ?? 0;
  const parsed = Number(rawScore);
  return Number.isFinite(parsed) ? parsed : 0;
}

function getHomeSections(homeData) {
  if (Array.isArray(homeData?.data?.list)) return homeData.data.list;
  if (Array.isArray(homeData?.list)) return homeData.list;
  return [];
}

function extractRawList(sectionData) {
  if (!sectionData || typeof sectionData !== 'object') return [];
  if (Array.isArray(sectionData?.data?.list)) return sectionData.data.list;
  if (Array.isArray(sectionData?.data?.items)) return sectionData.data.items;
  if (Array.isArray(sectionData?.data)) return sectionData.data;
  if (Array.isArray(sectionData?.items)) return sectionData.items;
  if (Array.isArray(sectionData?.list)) return sectionData.list;
  return [];
}

function flattenSectionOrItems(list) {
  if (!Array.isArray(list) || list.length === 0) return [];
  const hasNestedItems = list.some(
    (entry) => Array.isArray(entry?.items) && entry.items.length > 0
  );
  return hasNestedItems
    ? list.flatMap((entry) => (Array.isArray(entry?.items) ? entry.items : []))
    : list;
}

function extractSectionsFromPayload(payload) {
  const rawList = extractRawList(payload);
  return rawList.filter((entry) => entry && typeof entry === 'object' && Array.isArray(entry.items));
}

function extractItemsFromGroupedOrFlat(payload) {
  const rawList = extractRawList(payload);
  if (rawList.length === 0) return [];

  const sections = extractSectionsFromPayload(payload);
  if (sections.length > 0) {
    return sections
      .filter((sec) => !isIgnoredLabel(sec?.title))
      .flatMap((sec) => sec.items);
  }

  return flattenSectionOrItems(rawList);
}

function matchesKoreanGenreOrCountry(item) {
  if (!item || typeof item !== 'object') return false;

  const countryNorm = normalizeTitle(item.countryName ?? '');
  const rawGenre = item.genre;
  const genreList = Array.isArray(rawGenre)
    ? rawGenre
    : typeof rawGenre === 'string'
      ? rawGenre.split(/[,/|]/)
      : [];
  const genreNorm = normalizeTitle(genreList.join(' '));

  const combined = `${countryNorm} ${genreNorm}`.trim();
  if (!combined) return false;

  return (
    combined.includes('korea') ||
    combined.includes('kdrama') ||
    combined.includes('k-drama')
  );
}

function extractAsianKdramaItems(asianData) {
  const sections = extractSectionsFromPayload(asianData);
  const kdramaTargets = HOME_TOPPICK_MAP.kdrama.map(normalizeTitle);
  const matched = [];

  for (const section of sections) {
    if (isIgnoredLabel(section?.title)) continue;
    const normTitle = normalizeTitle(section?.title);
    const isKdramaSection = kdramaTargets.some(
      (target) => normTitle === target || normTitle.includes(target)
    );
    if (isKdramaSection) {
      matched.push(...section.items);
    }
  }

  const allAsianItems = extractItemsFromGroupedOrFlat(asianData);
  for (const item of allAsianItems) {
    if (matchesKoreanGenreOrCountry(item)) {
      matched.push(item);
    }
  }

  return matched;
}

function findSectionItems(sections, targetTitles) {
  const normalizedTargets = targetTitles.map(normalizeTitle);
  const matched = [];

  for (const section of sections) {
    if (isIgnoredLabel(section?.title)) continue;
    const normTitle = normalizeTitle(section?.title);
    const isMatch = normalizedTargets.some(
      (target) => normTitle === target || normTitle.includes(target)
    );
    if (isMatch && Array.isArray(section?.items)) {
      matched.push(...section.items);
    }
  }

  return matched;
}

function getAllHomeItems(sections) {
  const all = [];
  for (const section of sections) {
    if (isIgnoredLabel(section?.title)) continue;
    if (Array.isArray(section?.items)) {
      all.push(...section.items);
    }
  }
  return all;
}

function hasGenre(item, targetGenre) {
  if (!item || typeof item !== 'object') return false;
  const target = normalizeTitle(targetGenre);
  const rawGenre = item.genre;

  const genres = Array.isArray(rawGenre)
    ? rawGenre
    : typeof rawGenre === 'string'
      ? rawGenre.split(/[,/|]/)
      : [];

  return genres.some((g) => {
    const norm = normalizeTitle(g);
    return norm === target || norm.includes(target);
  });
}

function collectUniqueMediaItems(items, limit = Infinity) {
  const result = [];
  const seen = new Set();

  for (const item of items) {
    if (result.length >= limit) break;
    if (!hasMedia(item) || isIgnoredItem(item)) continue;
    const key = getItemUniqueKey(item);
    if (key && seen.has(key)) continue;
    if (key) seen.add(key);
    result.push(item);
  }

  return result;
}

function buildHeroCarousel(homeData, limit = 6) {
  const sections = getHomeSections(homeData);
  const seen = new Set();
  const carousel = [];

  for (const title of HERO_SOURCE_TITLES) {
    if (carousel.length >= limit) break;
    const candidates = findSectionItems(sections, [title]);
    for (const item of candidates) {
      if (!hasMedia(item) || isIgnoredItem(item)) continue;
      const key = getItemUniqueKey(item);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      carousel.push(item);
      break;
    }
  }

  if (carousel.length < limit) {
    for (const title of HERO_SOURCE_TITLES) {
      if (carousel.length >= limit) break;
      const candidates = findSectionItems(sections, [title]);
      for (const item of candidates) {
        if (carousel.length >= limit) break;
        if (!hasMedia(item) || isIgnoredItem(item)) continue;
        const key = getItemUniqueKey(item);
        if (!key || seen.has(key)) continue;
        seen.add(key);
        carousel.push(item);
      }
    }
  }

  return carousel.slice(0, limit);
}

function buildHeroCarouselFromTopPicks(topPicks, limit = 6) {
  // All 6 topPicks categories except nollywood
  const orderedPools = [
    topPicks?.globalHits ?? [],
    topPicks?.action ?? [],
    topPicks?.romance ?? [],
    topPicks?.kdrama ?? [],
    topPicks?.anime ?? [],
    topPicks?.western ?? [],
  ];

  const seen = new Set();
  const carousel = [];

  for (const pool of orderedPools) {
    if (carousel.length >= limit) break;
    for (const item of pool) {
      if (!hasMedia(item) || isIgnoredItem(item)) continue;
      const key = getItemUniqueKey(item);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      carousel.push(item);
      break;
    }
  }

  if (carousel.length < limit) {
    for (const pool of orderedPools) {
      if (carousel.length >= limit) break;
      for (const item of pool) {
        if (carousel.length >= limit) break;
        if (!hasMedia(item) || isIgnoredItem(item)) continue;
        const key = getItemUniqueKey(item);
        if (!key || seen.has(key)) continue;
        seen.add(key);
        carousel.push(item);
      }
    }
  }

  return carousel.slice(0, limit);
}

function buildNewTrending(trendingData, limit = 6) {
  const rawList = extractRawList(trendingData);
  const candidates = flattenSectionOrItems(rawList);
  return collectUniqueMediaItems(candidates, limit);
}

function buildTrendingFromGlobalHits(topPicks, limit = 6) {
  const globalHits = Array.isArray(topPicks?.globalHits) ? topPicks.globalHits : [];
  const uniqueEligible = collectUniqueMediaItems(globalHits);

  return uniqueEligible
    .slice()
    .sort((a, b) => getItemScore(b) - getItemScore(a))
    .slice(0, limit);
}

function buildTopPicks({ homeData, westernData, asianData, nollywoodData, animeData }) {
  const sections = getHomeSections(homeData);
  const homeItems = getAllHomeItems(sections);
  const westernItems = extractItemsFromGroupedOrFlat(westernData);
  const asianItems = extractItemsFromGroupedOrFlat(asianData);
  const nollywoodEndpointItems = extractItemsFromGroupedOrFlat(nollywoodData);
  const animeEndpointItems = extractItemsFromGroupedOrFlat(animeData);

  const crossSourceItems = [
    ...homeItems,
    ...westernItems,
    ...nollywoodEndpointItems,
    ...asianItems,
  ];

  const actionBySection = findSectionItems(sections, HOME_TOPPICK_MAP.action);
  const actionByGenre = crossSourceItems.filter((item) => hasGenre(item, 'action'));
  const action = collectUniqueMediaItems([...actionBySection, ...actionByGenre]);

  const romanceBySection = findSectionItems(sections, HOME_TOPPICK_MAP.romance);
  const romanceByGenre = crossSourceItems.filter((item) => hasGenre(item, 'romance'));
  const romance = collectUniqueMediaItems([...romanceBySection, ...romanceByGenre]);

  const nollywood = collectUniqueMediaItems([
    ...nollywoodEndpointItems,
    ...findSectionItems(sections, HOME_TOPPICK_MAP.nollywood),
  ]);

  const kdramaByKoreanField = [...homeItems, ...asianItems, ...westernItems].filter(
    matchesKoreanGenreOrCountry
  );
  const kdrama = collectUniqueMediaItems([
    ...findSectionItems(sections, HOME_TOPPICK_MAP.kdrama),
    ...extractAsianKdramaItems(asianData),
    ...kdramaByKoreanField,
  ]);

  const anime = collectUniqueMediaItems([
    ...animeEndpointItems,
    ...findSectionItems(sections, HOME_TOPPICK_MAP.anime),
  ]);

  // Strictly from the specified section titles inside the home result
  const globalHits = collectUniqueMediaItems([
    ...findSectionItems(sections, GLOBAL_HITS_SOURCE_TITLES),
  ]);

  return {
    globalHits,
    nollywood,
    action,
    romance,
    kdrama,
    anime,
    western: collectUniqueMediaItems(westernItems),
  };
}

async function getRedisTopPicks(forceRefresh = false) {
  if (forceRefresh) return null;

  try {
    const rawCached = await redis.get(TOP_PICKS_CACHE_KEY);
    if (!rawCached) return null;
    return JSON.parse(rawCached);
  } catch (err) {
    logger.warn('[MovieBox] Redis get failed for topPicks', {
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

async function setRedisTopPicks(topPicks) {
  try {
    const ttlSeconds = getSecondsUntilNextMidnight();
    await redis.set(
      TOP_PICKS_CACHE_KEY,
      JSON.stringify(topPicks),
      'EX',
      ttlSeconds
    );
    logger.info('[MovieBox] Stored topPicks in Redis until 00:00', {
      key: TOP_PICKS_CACHE_KEY,
      ttlSeconds,
    });
  } catch (err) {
    logger.warn('[MovieBox] Redis set failed for topPicks', {
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

async function getCachedOrBuildTopPicks(sources, { forceRefresh = false } = {}) {
  const cached = await getRedisTopPicks(forceRefresh);
  if (cached) {
    return {
      topPicks: cached,
      cachedTopPicks: false,
      redisServed: true,
    };
  }

  const topPicks = buildTopPicks(sources);
  await setRedisTopPicks(topPicks);

  return {
    topPicks,
    cachedTopPicks: true,
    redisServed: false,
  };
}

function buildTopPicksBatch1(topPicks, limit = TOP_PICKS_BATCH_1_LIMIT) {
  return Object.fromEntries(
    Object.entries(topPicks).map(([key, items]) => [
      key,
      Array.isArray(items) ? items.slice(0, limit) : [],
    ])
  );
}

function mapListCounts(listObj = {}) {
  const counts = {};
  for (const [key, value] of Object.entries(listObj)) {
    counts[key] = Array.isArray(value) ? value.length : 0;
  }
  return counts;
}

function countLists({ heroCarousel, newTrending, topPicks, topPicksBatch1 }) {
  return {
    heroCarousel: Array.isArray(heroCarousel) ? heroCarousel.length : 0,
    newTrending: Array.isArray(newTrending) ? newTrending.length : 0,
    topPicks: mapListCounts(topPicks),
    topPicksBatch1: mapListCounts(topPicksBatch1),
  };
}

export async function prefetchCatalogue({
  forceRefresh = false,
  includeHero = true,
} = {}) {
  const shouldIncludeHero = Boolean(includeHero);
  const cachedTopPicks = await getRedisTopPicks(forceRefresh);

  if (cachedTopPicks) {
    const heroCarousel = shouldIncludeHero
      ? buildHeroCarouselFromTopPicks(cachedTopPicks, 6)
      : null;
    const newTrending = buildTrendingFromGlobalHits(cachedTopPicks, 6);
    const topPicksBatch1 = buildTopPicksBatch1(cachedTopPicks);
    const counts = countLists({
      heroCarousel,
      newTrending,
      topPicks: cachedTopPicks,
      topPicksBatch1,
    });

    return {
      cachedTopPicks: false,
      redisServed: true,
      includeHero: shouldIncludeHero,
      data: {
        heroCarousel,
        newTrending,
        topPicksBatch1,
        topPicks: cachedTopPicks,
        counts,
      },
    };
  }

  const results = await Promise.allSettled(
    ENDPOINTS.map(async (section) => {
      const response = await fetch(`${MOVIEBOX_SERVICE_URL}/${section}`);

      logger.info(`[${section}] Data received`, {
        status: response.status,
      });

      if (!response.ok) {
        throw new Error(`Upstream status ${response.status}`);
      }

      return response.json();
    })
  );

  const raw = {
    home: null,
    trending: null,
    western: null,
    asian: null,
    nollywood: null,
    anime: null,
  };
  const errors = {};
  let hasSuccess = false;

  ENDPOINTS.forEach((section, index) => {
    const outcome = results[index];
    if (outcome.status === 'fulfilled') {
      raw[section] = outcome.value;
      hasSuccess = true;
    } else {
      raw[section] = null;
      errors[section] =
        outcome.reason instanceof Error
          ? outcome.reason.message
          : String(outcome.reason);
    }
  });

  if (!hasSuccess) {
    const allFailedError = new Error('MovieBox request failed.');
    allFailedError.code = 'ALL_ENDPOINTS_FAILED';
    allFailedError.errors = errors;
    throw allFailedError;
  }

  const heroCarousel = shouldIncludeHero ? buildHeroCarousel(raw.home, 6) : null;
  const newTrending = buildNewTrending(raw.trending, 6);
  const { topPicks, cachedTopPicks: wroteToRedis, redisServed } =
    await getCachedOrBuildTopPicks(
      {
        homeData: raw.home,
        westernData: raw.western,
        asianData: raw.asian,
        nollywoodData: raw.nollywood,
        animeData: raw.anime,
      },
      { forceRefresh }
    );
  const topPicksBatch1 = buildTopPicksBatch1(topPicks);
  const counts = countLists({
    heroCarousel,
    newTrending,
    topPicks,
    topPicksBatch1,
  });

  return {
    cachedTopPicks: wroteToRedis,
    redisServed,
    includeHero: shouldIncludeHero,
    data: {
      heroCarousel,
      newTrending,
      topPicksBatch1,
      topPicks,
      counts,
    },
    ...(Object.keys(errors).length > 0 ? { errors } : {}),
  };
}

export function parseIncludeHero(rawIncludeHero) {
  if (rawIncludeHero === undefined || rawIncludeHero === null || rawIncludeHero === '') {
    return true;
  }
  const normalized = String(rawIncludeHero).trim().toLowerCase();
  if (normalized === '0' || normalized === 'false') {
    return false;
  }
  if (normalized === '1' || normalized === 'true') {
    return true;
  }
  return true;
}

// prefetch batch next
export const TOP_PICK_PILLS = [
  'globalHits',
  'nollywood',
  'action',
  'romance',
  'kdrama',
  'anime',
  'western',
];

const PILL_ALIASES = {
  globalhits: 'globalHits',
  global_hits: 'globalHits',
  'global-hits': 'globalHits',
  nollywood: 'nollywood',
  action: 'action',
  romance: 'romance',
  kdrama: 'kdrama',
  'k-drama': 'kdrama',
  koreandrama: 'kdrama',
  'korean-drama': 'kdrama',
  anime: 'anime',
  western: 'western',
};

export function resolveTopPickPill(pill) {
  if (pill === undefined || pill === null) return null;
  const raw = String(pill).trim();
  if (!raw) return null;

  if (TOP_PICK_PILLS.includes(raw)) return raw;

  const compact = raw.toLowerCase().replace(/\s+/g, '');
  if (PILL_ALIASES[compact]) return PILL_ALIASES[compact];

  const normalized = normalizeTitle(raw).replace(/\s+/g, '');
  return PILL_ALIASES[normalized] ?? null;
}

function buildSinglePillBatch(items, { batch = 2, limit = TOP_PICKS_BATCH_1_LIMIT } = {}) {
  const safeBatch = Math.max(1, Number.parseInt(batch, 10) || 1);
  const safeLimit = Math.max(1, Number.parseInt(limit, 10) || TOP_PICKS_BATCH_1_LIMIT);
  const list = Array.isArray(items) ? items : [];

  const seenInPreviousBatches = new Set();
  const priorCount = (safeBatch - 1) * safeLimit;

  for (const item of list) {
    if (seenInPreviousBatches.size >= priorCount) break;
    if (!hasMedia(item) || isIgnoredItem(item)) continue;
    const key = getItemUniqueKey(item);
    if (key && !seenInPreviousBatches.has(key)) {
      seenInPreviousBatches.add(key);
    }
  }

  const batchItems = [];
  const seenInCurrentBatch = new Set();

  for (const item of list) {
    if (batchItems.length >= safeLimit) break;
    if (!hasMedia(item) || isIgnoredItem(item)) continue;
    const key = getItemUniqueKey(item);
    if (key && (seenInPreviousBatches.has(key) || seenInCurrentBatch.has(key))) {
      continue;
    }
    if (key) seenInCurrentBatch.add(key);
    batchItems.push(item);
  }

  return batchItems;
}

export function buildTopPicksBatch(
  topPicks,
  { pill = null, batch = 2, limit = TOP_PICKS_BATCH_1_LIMIT } = {}
) {
  const resolvedPill = resolveTopPickPill(pill);

  if (resolvedPill) {
    return {
      [resolvedPill]: buildSinglePillBatch(topPicks?.[resolvedPill], { batch, limit }),
    };
  }

  return Object.fromEntries(
    TOP_PICK_PILLS.map((key) => [
      key,
      buildSinglePillBatch(topPicks?.[key], { batch, limit }),
    ])
  );
}

export async function getTopPicksPillBatch({
  pill = null,
  batch = 2,
  limit = TOP_PICKS_BATCH_1_LIMIT,
  forceRefresh = false,
} = {}) {
  const resolvedPill = resolveTopPickPill(pill);
  const safeBatch = Math.max(1, Number.parseInt(batch, 10) || 2);
  const safeLimit = Math.max(1, Number.parseInt(limit, 10) || TOP_PICKS_BATCH_1_LIMIT);

  let topPicks = await getRedisTopPicks(forceRefresh);
  let cachedTopPicks = false;
  let redisServed = Boolean(topPicks);

  if (!topPicks) {
    const results = await Promise.allSettled(
      ENDPOINTS.map(async (section) => {
        const response = await fetch(`${MOVIEBOX_SERVICE_URL}/${section}`);
        if (!response.ok) {
          throw new Error(`Upstream status ${response.status}`);
        }
        return response.json();
      })
    );

    const raw = {
      home: null,
      trending: null,
      western: null,
      asian: null,
      nollywood: null,
      anime: null,
    };
    let hasSuccess = false;

    ENDPOINTS.forEach((section, index) => {
      if (results[index].status === 'fulfilled') {
        raw[section] = results[index].value;
        hasSuccess = true;
      }
    });

    if (!hasSuccess) {
      const err = new Error('MovieBox request failed.');
      err.code = 'ALL_ENDPOINTS_FAILED';
      throw err;
    }

    const built = await getCachedOrBuildTopPicks(
      {
        homeData: raw.home,
        westernData: raw.western,
        asianData: raw.asian,
        nollywoodData: raw.nollywood,
        animeData: raw.anime,
      },
      { forceRefresh }
    );
    topPicks = built.topPicks;
    cachedTopPicks = built.cachedTopPicks;
    redisServed = built.redisServed;
  }

  const batchData = buildTopPicksBatch(topPicks, {
    pill: resolvedPill,
    batch: safeBatch,
    limit: safeLimit,
  });
  const counts = mapListCounts(batchData);

  return {
    pill: resolvedPill ?? 'all',
    batch: safeBatch,
    limit: safeLimit,
    cachedTopPicks,
    redisServed,
    data: {
      topPicksBatch: batchData,
      counts,
    },
  };
}