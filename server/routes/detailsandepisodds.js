export function parseSeriesInfo(rawSeriesInfo) {
  if (rawSeriesInfo === undefined || rawSeriesInfo === null) return false;
  const normalized = String(rawSeriesInfo).trim().toLowerCase();
  return normalized === 'true' || normalized === '1';
}

