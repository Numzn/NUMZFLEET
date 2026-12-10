/** What the phone's bottom bar and top bar show. Pure, so it can be tested. */

const PREFERRED = [
  ['/', 'Home'],
  ['/map', 'Map'],
  ['/fleet/vehicles', 'Vehicles'],
  ['/fleet/operation-sessions/prepare', 'Fueling'],
  ['/fuel-requests', 'Requests'],
];

const SECTION = { '/fleet/operation-sessions/prepare': '/fleet/operation-sessions' };

/** The first four preferred places this person's own navigation offers. */
export function pickTabs(navGroups) {
  const offered = new Map(navGroups.flatMap((group) => group.items).map((item) => [item.path, item]));
  return PREFERRED
    .filter(([path]) => offered.has(path))
    .slice(0, 4)
    .map(([path, label]) => ({ path, label, icon: offered.get(path).icon }));
}

export function activeTab(tabs, pathname) {
  const hit = tabs.find(({ path }) => {
    if (path === '/') return pathname === '/';
    const base = SECTION[path] || path;
    return pathname === base || pathname.startsWith(`${base}/`);
  });
  return hit ? hit.path : 'more';
}

/** Name shown in the phone's top bar for pages that do not set one themselves. */
export function phoneTitle(pathname) {
  if (pathname === '/') return 'Dashboard';
  if (pathname === '/fleet/vehicles') return 'Vehicles';
  if (pathname === '/fleet/drivers') return 'Drivers';
  if (pathname === '/maintenance') return 'Maintenance';
  if (pathname === '/fuel-requests') return 'Driver requests';
  if (pathname.startsWith('/reports/')) return 'Reports';
  return null;
}

/** A vehicle's own page has its own bottom bar; replay and zones need the whole screen. */
export function hidesTabBar(pathname, workspaceType) {
  return workspaceType === 'fullscreen' || /^\/fleet\/vehicles\/[^/]+$/.test(pathname);
}
