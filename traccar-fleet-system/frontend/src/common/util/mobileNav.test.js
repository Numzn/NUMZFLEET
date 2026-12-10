import test from 'node:test';
import assert from 'node:assert/strict';
import {
  pickTabs, activeTab, phoneTitle, hidesTabBar,
} from './mobileNav.js';

const nav = (...paths) => [{ items: paths.map((path) => ({ path, icon: 'i' })) }];

test('a manager gets home, map, vehicles and fueling', () => {
  const tabs = pickTabs(nav('/', '/map', '/fleet/vehicles', '/fleet/operation-sessions/prepare', '/fuel-requests'));
  assert.deepEqual(tabs.map((t) => t.label), ['Home', 'Map', 'Vehicles', 'Fueling']);
});

test('only places the person can open are offered', () => {
  const tabs = pickTabs(nav('/', '/map', '/fuel-requests'));
  assert.deepEqual(tabs.map((t) => t.label), ['Home', 'Map', 'Requests']);
});

test('the right tab is highlighted, otherwise More', () => {
  const tabs = pickTabs(nav('/', '/map', '/fleet/vehicles', '/fleet/operation-sessions/prepare'));
  assert.equal(activeTab(tabs, '/'), '/');
  assert.equal(activeTab(tabs, '/fleet/operation-sessions/history'), '/fleet/operation-sessions/prepare');
  assert.equal(activeTab(tabs, '/settings/profile'), 'more');
});

test('titles and where the bar is hidden', () => {
  assert.equal(phoneTitle('/reports/trips'), 'Reports');
  assert.equal(phoneTitle('/settings'), null);
  assert.equal(hidesTabBar('/fleet/vehicles/4', 'default'), true);
  assert.equal(hidesTabBar('/fleet/vehicles', 'default'), false);
  assert.equal(hidesTabBar('/replay', 'fullscreen'), true);
});
