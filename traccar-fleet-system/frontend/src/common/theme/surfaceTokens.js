/**
 * Mode-aware surface hierarchy for NUMZFLEET.
 * app = page canvas; workspace = recessed panels; card = primary content blocks.
 */

export const lightSurfaces = {
  app: '#F6F6F4',
  workspace: '#EFEEEB',
  card: '#FFFFFF',
  cardHover: '#FAFAF8',
  elevated: '#FFFFFF',
  border: '#E3E2DD',
  borderSubtle: '#EFEEEA',
  textOnSurface: '#1D1C19',
  textMutedOnSurface: '#65635C',
};

export const darkSurfaces = {
  app: '#121211',
  workspace: '#181817',
  card: '#1C1C1A',
  cardHover: '#222220',
  elevated: '#262624',
  border: '#31312E',
  borderSubtle: '#272725',
  textOnSurface: '#ECEBE6',
  textMutedOnSurface: '#A3A199',
};

/**
 * @param {boolean} isDark
 */
export function getSurfaces(isDark) {
  return isDark ? darkSurfaces : lightSurfaces;
}
