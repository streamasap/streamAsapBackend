export function formatStreamPayload(rawData) {
  const source =
    rawData && typeof rawData === 'object' && rawData.data && typeof rawData.data === 'object'
      ? rawData.data
      : rawData ?? {};

  const cookie = typeof source.cookie === 'string' && source.cookie.trim() ? source.cookie.trim() : null;
  const referer = typeof source.referer === 'string' && source.referer.trim() ? source.referer.trim() : null;
  const rawHeaders = source.headers && typeof source.headers === 'object' ? source.headers : {};

  const headers = {
    ...rawHeaders,
    ...(rawHeaders['User-Agent'] || rawHeaders['user-agent']
      ? {}
      : { 'User-Agent': 'ExoPlayerLib/2.19.1' }),
    ...(cookie && !rawHeaders.Cookie && !rawHeaders.cookie ? { Cookie: cookie } : {}),
  };

  return {
    url: source.url ?? null,
    cookie,
    referer,
    headers,
    duration: source.duration ?? null,
    subtitle_url: source.subtitle_url ?? null,
    subtitles: Array.isArray(source.subtitles) ? source.subtitles : [],
    isHls: Boolean(source.isHls),
    quality: source.quality ?? null,
    codec: source.codec ?? null,
    qualityList: Array.isArray(source.qualityList) ? source.qualityList : [],
    episode: source.episode ?? null,
    season: source.season ?? null,
    isMovie: Boolean(source.isMovie),
  };
}