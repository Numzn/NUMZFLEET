import { Container, Stack } from '@mui/material';
import FleetWorkspaceShell from '../common/components/FleetWorkspaceShell';
import PageHeader from '../common/components/PageHeader.jsx';
import { RUNTIME_CONTAINER_PY, RUNTIME_STACK_GAP } from '../common/styles/runtimeDensity';
import OperationReportsSection from '../operationSessions/components/OperationReportsSection.jsx';
import ReportTabs from './components/ReportTabs';

const FuelOperationsReportPage = () => (
  <Container maxWidth="md" disableGutters sx={{ py: RUNTIME_CONTAINER_PY }}>
    <FleetWorkspaceShell>
      <ReportTabs />
        <Stack spacing={RUNTIME_STACK_GAP} sx={{ minWidth: 0, pt: 2 }}>
          <PageHeader
            title="Fuel reports"
            inAppBar
          />
          <OperationReportsSection />
        </Stack>
    </FleetWorkspaceShell>
  </Container>
);

export default FuelOperationsReportPage;
