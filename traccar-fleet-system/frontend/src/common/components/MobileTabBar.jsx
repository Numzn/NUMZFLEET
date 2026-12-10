import { useLayoutEffect } from 'react';
import { BottomNavigation, BottomNavigationAction, Box } from '@mui/material';
import MoreHorizIcon from '@mui/icons-material/MoreHoriz';
import { useLocation, useNavigate } from 'react-router-dom';
import { useSelector } from 'react-redux';
import { useAdministrator, useManager, useRestriction } from '../util/permissions';
import useFeatures from '../util/useFeatures';
import { getCustomerNavigation } from '../util/navigationResolver';
import { pickTabs, activeTab } from '../util/mobileNav.js';

const HEIGHT = 58;

/**
 * Phone navigation: the places used most, one thumb tap away. It offers only what the
 * sidebar offers this person, and "More" opens that sidebar for everything else.
 */
export default function MobileTabBar({ onMore }) {
  const { pathname } = useLocation();
  const navigate = useNavigate();
  const admin = useAdministrator();
  const manager = useManager();
  const readonly = useRestriction('readonly');
  const features = useFeatures();
  const user = useSelector((state) => state.session.user);

  const tabs = pickTabs(user
    ? getCustomerNavigation({
      admin, manager, readonly, features,
    })
    : []);

  // Floating buttons sit above the bar rather than on it.
  useLayoutEffect(() => {
    document.documentElement.style.setProperty('--app-tabbar-height', `${HEIGHT}px`);
    return () => document.documentElement.style.removeProperty('--app-tabbar-height');
  }, []);

  return (
    <Box
      component="nav"
      aria-label="Main"
      sx={{
        flexShrink: 0,
        borderTop: '1px solid var(--surface-border)',
        backgroundColor: 'var(--surface-card)',
        pb: 'env(safe-area-inset-bottom, 0px)',
        '@media print': { display: 'none' },
      }}
    >
      <BottomNavigation
        showLabels
        value={activeTab(tabs, pathname)}
        onChange={(_, next) => (next === 'more' ? onMore() : navigate(next))}
        sx={{
          height: HEIGHT,
          backgroundColor: 'transparent',
          '& .MuiBottomNavigationAction-root': { minWidth: 0, px: 0.5 },
          '& .MuiBottomNavigationAction-label, & .MuiBottomNavigationAction-label.Mui-selected': { fontSize: '0.7rem' },
          '& .Mui-selected': { fontWeight: 700 },
        }}
      >
        {tabs.map(({ path, label, icon: Icon }) => (
          <BottomNavigationAction key={path} value={path} label={label} icon={<Icon />} />
        ))}
        <BottomNavigationAction value="more" label="More" icon={<MoreHorizIcon />} />
      </BottomNavigation>
    </Box>
  );
}
