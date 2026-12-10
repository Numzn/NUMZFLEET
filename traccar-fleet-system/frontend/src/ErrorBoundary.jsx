import React from 'react';
import {
  Box, Button, Typography,
} from '@mui/material';

class ErrorBoundary extends React.Component {
  constructor(props) {
    super(props);
    this.state = {
      error: null,
    };
  }

  static getDerivedStateFromError(error) {
    return { error };
  }

  componentDidCatch(error) {
    // The technical detail belongs in the console, not on the screen.
    console.error(error);
  }

  render() {
    const { error } = this.state;
    if (error) {
      return (
        <Box sx={{ minHeight: '100svh', display: 'grid', placeContent: 'center', textAlign: 'center', p: 3, gap: 1.5 }}>
          <Typography variant="h6" fontWeight={700}>Something went wrong</Typography>
          <Typography variant="body2" color="text.secondary">
            Reload the page. If it keeps happening, tell us what you were doing.
          </Typography>
          <Box>
            <Button variant="contained" onClick={() => window.location.reload()}>Reload</Button>
          </Box>
        </Box>
      );
    }
    const { children } = this.props;
    return children;
  }
}

export default ErrorBoundary;
