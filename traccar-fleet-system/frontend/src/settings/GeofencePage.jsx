import { useState } from 'react';

import { useDispatch } from 'react-redux';
import {
  Accordion,
  AccordionSummary,
  AccordionDetails,
  Typography,
  TextField,
  FormControlLabel,
  Checkbox,
} from '@mui/material';
import ExpandMoreIcon from '@mui/icons-material/ExpandMore';
import EditItemView from './components/EditItemView';
import { useTranslation } from '../common/components/LocalizationProvider';
import { useAttributePreference } from '../common/util/preferences';
import { speedFromKnots, speedToKnots, speedUnitString } from '../common/util/converter';
import { geofencesActions } from '../store';
import useSettingsStyles from './common/useSettingsStyles';

const GeofencePage = () => {
  const { classes } = useSettingsStyles();
  const dispatch = useDispatch();
  const t = useTranslation();

  const speedUnit = useAttributePreference('speedUnit', 'kn');

  const [item, setItem] = useState();

  const onItemSaved = (result) => {
    dispatch(geofencesActions.update([result]));
  };

  const validate = () => item && item.name;

  const setAttribute = (key, value) => {
    const attributes = { ...item.attributes, [key]: value };
    if (!value) delete attributes[key];
    setItem({ ...item, attributes });
  };

  return (
    <EditItemView
      endpoint="geofences"
      item={item}
      setItem={setItem}
      validate={validate}
      onItemSaved={onItemSaved}
    >
      {item && (
        <>
          <Accordion defaultExpanded>
            <AccordionSummary expandIcon={<ExpandMoreIcon />}>
              <Typography variant="subtitle1">
                {t('sharedRequired')}
              </Typography>
            </AccordionSummary>
            <AccordionDetails className={classes.details}>
              <TextField
                value={item.name || ''}
                onChange={(event) => setItem({ ...item, name: event.target.value })}
                label={t('sharedName')}
              />
              <FormControlLabel
                control={<Checkbox checked={[true, 'true'].includes(item.attributes.numzRestricted)} onChange={(e) => setAttribute('numzRestricted', e.target.checked)} />}
                label="Restricted area (send an urgent alert when a vehicle crosses it)"
              />
              <TextField
                type="number"
                value={item.attributes.speedLimit ? Math.round(speedFromKnots(item.attributes.speedLimit, speedUnit)) : ''}
                onChange={(e) => setAttribute('speedLimit', e.target.value ? speedToKnots(Number(e.target.value), speedUnit) : null)}
                label={`${t('attributeSpeedLimit')} (${speedUnitString(speedUnit, t)})`}
                helperText="Optional. Applies only inside this zone."
              />
            </AccordionDetails>
          </Accordion>
          <Accordion>
            <AccordionSummary expandIcon={<ExpandMoreIcon />}>
              <Typography variant="subtitle1">
                {t('sharedExtra')}
              </Typography>
            </AccordionSummary>
            <AccordionDetails className={classes.details}>
              <TextField
                value={item.description || ''}
                onChange={(event) => setItem({ ...item, description: event.target.value })}
                label={t('sharedDescription')}
              />
              <FormControlLabel
                control={<Checkbox checked={item.attributes.hide} onChange={(e) => setItem({ ...item, attributes: { ...item.attributes, hide: e.target.checked } })} />}
                label={t('sharedFilterMap')}
              />
            </AccordionDetails>
          </Accordion>
        </>
      )}
    </EditItemView>
  );
};

export default GeofencePage;
