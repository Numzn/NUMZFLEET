import { grey } from '@mui/material/colors';
import { lightTokens } from './designTokens';
import { darkSurfaces, lightSurfaces } from './surfaceTokens';

const { colors: c } = lightTokens;

export default (server, darkMode) => {
  if (darkMode) {
    return {
      mode: 'dark',
      background: {
        default: darkSurfaces.app,
        paper: darkSurfaces.card,
      },
      primary: {
        main: '#D6B14A',
        light: '#E6C970',
        dark: '#BF9B38',
        contrastText: '#1D1C19',
      },
      secondary: {
        main: '#E6C970',
        light: '#F0DA94',
        dark: '#BF9B38',
        contrastText: '#1D1C19',
      },
      text: {
        primary: darkSurfaces.textOnSurface,
        secondary: darkSurfaces.textMutedOnSurface,
        disabled: '#6F6D66',
      },
      success: {
        main: '#4DBA85',
        light: '#34D399',
      },
      warning: {
        main: '#E8924A',
        light: '#FBBF24',
      },
      error: {
        main: '#EA6F63',
        light: '#F87171',
      },
      info: {
        main: '#6EA8E8',
      },
      divider: darkSurfaces.border,
      neutral: {
        main: grey[500],
      },
      geometry: {
        main: '#5B93D6',
      },
      alwaysDark: {
        main: darkSurfaces.elevated,
      },
    };
  }

  return {
    mode: 'light',
    background: {
      default: lightSurfaces.app,
      paper: lightSurfaces.card,
    },
    primary: {
      main: c.primary,
      light: c.primaryLight,
      dark: c.primaryDark,
    },
    secondary: {
      main: '#7A6119',
      light: '#F3EBD0',
      dark: '#5E4A12',
    },
    text: {
      primary: lightSurfaces.textOnSurface,
      secondary: lightSurfaces.textMutedOnSurface,
      disabled: c.textDisabled,
    },
    success: {
      main: c.success,
      light: c.successLight,
    },
    warning: {
      main: c.warning,
      light: c.warningLight,
    },
    error: {
      main: c.critical,
      light: c.criticalLight,
    },
    info: {
      main: c.info,
    },
    divider: lightSurfaces.border,
    neutral: {
      main: grey[500],
    },
    geometry: {
      main: c.info,
    },
    alwaysDark: {
      main: lightSurfaces.textOnSurface,
    },
  };
};
