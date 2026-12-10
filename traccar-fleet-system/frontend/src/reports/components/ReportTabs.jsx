import { Box, Tab, Tabs } from '@mui/material';
import { Link, useLocation } from 'react-router-dom';
import { useTranslation } from '../../common/components/LocalizationProvider';

/**
 * Moves between the reports. A scrollable strip so it works the same on a phone
 * and a desktop; the chosen vehicle and period carry over between tabs.
 */
const ReportTabs = () => {
  const t = useTranslation();
  const { pathname, search } = useLocation();

  const tabs = [
    { path: '/reports/trips', label: t('reportTrips') },
    { path: '/reports/stops', label: t('reportStops') },
    { path: '/reports/events', label: t('reportEvents') },
    { path: '/reports/summary', label: t('reportSummary') },
    { path: '/reports/route', label: t('reportPositions') },
    { path: '/reports/fuel-operations', label: 'Fuel' },
    { path: '/replay', label: t('reportReplay') },
  ];

  const linkTo = (path) => {
    const source = new URLSearchParams(search);
    const params = new URLSearchParams();
    const single = path === '/reports/route' || path === '/replay';
    const deviceIds = source.getAll('deviceId');
    (single ? deviceIds.slice(0, 1) : deviceIds).forEach((id) => params.append('deviceId', id));
    ['from', 'to'].forEach((key) => {
      if (source.get(key)) params.set(key, source.get(key));
    });
    const query = params.toString();
    return query ? `${path}?${query}` : path;
  };

  return (
    <Box sx={{ borderBottom: 1, borderColor: 'divider', flexShrink: 0, '@media print': { display: 'none' } }}>
      <Tabs
        value={tabs.some((tab) => tab.path === pathname) ? pathname : false}
        variant="scrollable"
        scrollButtons={false}
        aria-label="Reports"
      >
        {tabs.map((tab) => (
          <Tab key={tab.path} value={tab.path} label={tab.label} component={Link} to={linkTo(tab.path)} />
        ))}
      </Tabs>
    </Box>
  );
};

export default ReportTabs;
